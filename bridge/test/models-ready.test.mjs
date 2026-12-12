// #65 / #81 单测：模型清单未就绪不门禁 + ⟳ 永不自启引擎
//
// 用户口径（2026-12-10 / 2026-12-12）：
//   「有什么模型就给什么」→ 引擎没就绪也要 200（清单来自磁盘 + 全部 loaded:false）；
//   「模型表永不重启，也没问题」→ ⟳ 只重读磁盘 + 重取引擎表打标，结构上不存在重启路径。
//
// 被测的是 bridge/src/models-api.mjs（端点判定与编排的唯一实现；index.mjs 只接线）。
import test from "node:test";
import assert from "node:assert/strict";
import {
  MODELS_NOT_READY_STATES,
  isModelsEngineReady,
  markLoaded,
  modelsPayload,
  needsEngineRestart,
  needsEngineRestartOf,
  reloadModels,
  respondModels,
} from "../src/models-api.mjs";

const noopLog = () => {};

/** 假引擎：state/pid/模型表都可控（不 spawn 真进程） */
function fakeEngine({ state = "idle", pid = 1000, models = [{ provider: "fake", id: "model-fake" }] } = {}) {
  const rpc = {
    state,
    pid,
    models,
    _pending: new Map(),
    _openUiRequests: new Map(),
    snapshot: () => ({ pid: rpc.pid, state: rpc.state }),
    request: async (type) => {
      if (type !== "get_available_models") throw new Error(`unexpected command: ${type}`);
      return { models: rpc.models };
    },
  };
  return { id: "c1", owner: "c1", rpc, extra: {}, state: rpc.state };
}

function collect() {
  const sent = [];
  return { sent, send: (status, body) => sent.push({ status, body }) };
}

/** 磁盘清单夹具：两个 fake 模型（一个在引擎表里、一个不在） */
const DISK = () => ({
  models: [
    { provider: "fake", id: "m-a", name: "A", reasoning: false, loaded: false, configured: true },
    { provider: "fake", id: "m-b", name: "B", reasoning: true, loaded: false, configured: true },
  ],
  files: ["models-store.json"],
});

const fetchOf = (target) => target.rpc.request("get_available_models");
const fastRetry = { retryDelays: [], sleep: async () => {} };

function respondDeps(engine, overrides = {}) {
  return { listDisk: DISK, fetchModels: fetchOf, log: noopLog, ...fastRetry, ...overrides };
}

test("就绪判定：not_started/starting/crashed/failed/stopping 都算未就绪；没有 rpc 也算", () => {
  assert.deepEqual([...MODELS_NOT_READY_STATES].sort(), ["crashed", "failed", "not_started", "starting", "stopping"]);
  for (const state of MODELS_NOT_READY_STATES) {
    assert.equal(isModelsEngineReady({ rpc: {}, state }), false, `${state} 不应算就绪`);
  }
  assert.equal(isModelsEngineReady({ rpc: {}, state: "idle" }), true);
  assert.equal(isModelsEngineReady({ rpc: {}, state: "streaming" }), true);
  assert.equal(isModelsEngineReady({ rpc: null, state: "idle" }), false);
  assert.equal(isModelsEngineReady(null), false);
});

test("T5 未就绪引擎 → /api/models 仍然 200 + 磁盘清单 + 全 loaded:false（绝不允许 4xx/5xx）", async () => {
  for (const state of ["starting", "crashed", "failed", "stopping", "not_started"]) {
    const engine = fakeEngine({ state, models: [{ provider: "fake", id: "m-a" }] });
    const { sent, send } = collect();
    const body = await respondModels(engine, respondDeps(engine, { send }));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].status, 200, `${state} 必须 200`);
    assert.equal(body.stale, true);
    assert.equal(body.engineState, state);
    assert.equal(body.starting, state === "starting");
    assert.deepEqual(body.models.map((m) => m.id), ["m-a", "m-b"], "清单来自磁盘（不是空数组）");
    assert.ok(body.models.every((m) => m.loaded === false), "引擎没就绪 → 一个都不能标已加载");
    assert.equal(body.sources.engine, "not-ready");
  }
});

test("T5b 没有引擎 / 没有 rpc（桥刚起、引导引擎没接上）→ 200 + 磁盘清单 + stale:true", async () => {
  const { sent, send } = collect();
  const body = await respondModels({ rpc: null, state: "starting", extra: {} }, respondDeps(null, { send }));
  assert.equal(sent[0].status, 200);
  assert.equal(body.models.length, 2);
  assert.equal(body.stale, true);
  assert.equal(body.engineState, "starting");
});

test("T6 引擎就绪 → loaded 标按引擎表打；引擎随后转未就绪 → 仍然 200（标回落到全 false）", async () => {
  const engine = fakeEngine({ state: "idle", models: [{ provider: "fake", id: "m-a" }] });
  const first = collect();
  const okBody = await respondModels(engine, respondDeps(engine, { send: first.send }));
  assert.equal(first.sent[0].status, 200);
  assert.equal(okBody.stale, false, "就绪时的响应要明确 stale:false");
  assert.deepEqual(okBody.models.map((m) => `${m.id}:${m.loaded}`), ["m-a:true", "m-b:false"]);
  assert.equal(okBody.configuredCount, 2);

  // 引擎崩了/重启中：清单照旧来自磁盘，loaded 标降级为 false（不再报旧表「已加载」）
  engine.rpc.state = "crashed";
  engine.state = "crashed";
  const second = collect();
  const staleBody = await respondModels(engine, respondDeps(engine, { send: second.send }));
  assert.equal(second.sent[0].status, 200);
  assert.equal(staleBody.stale, true);
  assert.deepEqual(staleBody.models.map((m) => m.id), ["m-a", "m-b"]);
  assert.ok(staleBody.models.every((m) => m.loaded === false));

  // ?all=1 也是同一份磁盘清单（含无凭据的 provider）
  const third = collect();
  const allBody = await respondModels(engine, respondDeps(engine, { send: third.send, all: true, listDisk: () => ({
    models: [{ ...DISK().models[0], configured: false }, ...DISK().models.slice(1)],
    files: ["models-store.json"],
  }) }));
  assert.equal(allBody.all, true);
  assert.equal(allBody.models.length, 2);
  assert.equal(allBody.configuredCount, 1, "configuredCount 只数有凭据的");
});

test("modelsPayload 字段契约：total / configuredCount / starting / sources 与入参一致", () => {
  const payload = modelsPayload({
    models: [
      { provider: "fake", id: "a", configured: true, loaded: true },
      { provider: "other", id: "b", configured: false, loaded: false },
    ],
    all: true,
    stale: false,
    warming: false,
    engineState: "starting",
    sources: { disk: ["models-store.json"], engine: "ok" },
  });
  assert.equal(payload.total, 2);
  assert.equal(payload.configuredCount, 1);
  assert.equal(payload.starting, true);
  assert.deepEqual(payload.sources, { disk: ["models-store.json"], engine: "ok" });
});

test("markLoaded：引擎表里没有 = loaded:false（不从清单删掉）", () => {
  const disk = [
    { provider: "fake", id: "a", configured: true, loaded: false },
    { provider: "fake", id: "b", configured: true, loaded: false },
  ];
  assert.deepEqual(markLoaded(disk, [{ provider: "fake", id: "a" }]).map((m) => m.loaded), [true, false]);
  assert.deepEqual(markLoaded(disk, []).map((m) => m.loaded), [false, false]);
});

// ---------- ⟳：只重读 + 打标，永不重启 ----------

const reloadDeps = (overrides = {}) => {
  const calls = { restart: 0, fetch: 0 };
  return {
    calls,
    deps: {
      listDisk: DISK,
      fetchModels: async (target) => {
        calls.fetch += 1;
        return target.rpc.request("get_available_models");
      },
      readConfig: () => ({ providers: new Set(["fake"]), declaredProviders: new Set(["fake"]) }),
      // 塞一个重启桩：编排里没有这条依赖，必须一次都不被调用
      restartEngine: async () => {
        calls.restart += 1;
      },
      log: noopLog,
      ...overrides,
    },
  };
};

test("T7 ⟳ 空闲引擎：只重读磁盘 + 打标，restart 桩计数 = 0（pid 也不变）", async () => {
  const engine = fakeEngine({ pid: 2000, models: [{ provider: "fake", id: "m-a" }] });
  const { deps, calls } = reloadDeps();
  const out = await reloadModels(engine, deps);
  assert.equal(calls.restart, 0, "⟳ 绝不重启引擎");
  assert.equal(engine.rpc.pid, 2000, "子进程没换");
  assert.equal(out.engine, "ok");
  assert.equal(out.needsEngineRestart, false);
  assert.deepEqual(out.models.map((m) => `${m.id}:${m.loaded}`), ["m-a:true", "m-b:false"]);
});

test("T8 ⟳ 在 streaming（用户正在看输出）时同样不重启、只重读磁盘", async () => {
  const engine = fakeEngine({ pid: 3000, state: "streaming", models: [{ provider: "fake", id: "m-a" }] });
  engine.state = "streaming";
  const { deps, calls } = reloadDeps();
  const out = await reloadModels(engine, deps);
  assert.equal(calls.restart, 0, "跑着的时候更不能重启");
  assert.equal(engine.rpc.pid, 3000);
  assert.equal(out.models.length, 2);
});

test("T9 ⟳ 的 needsEngineRestart 只是纯判定：已配置且声明的 provider 在引擎表缺失 → true（但不重启）", async () => {
  const engine = fakeEngine({ pid: 4000, models: [{ provider: "other", id: "x" }] });
  const { deps, calls } = reloadDeps({
    readConfig: () => ({ providers: new Set(["fake"]), declaredProviders: new Set(["fake"]) }),
  });
  const out = await reloadModels(engine, deps);
  assert.equal(out.needsEngineRestart, true, "引擎表里没有 fake 的任何模型 → 提示用户可重启");
  assert.equal(calls.restart, 0, "判据只回给 UI，不驱动动作");
  assert.equal(engine.rpc.pid, 4000);
});

test("T10 needsEngineRestart（兼容签名）/ needsEngineRestartOf：判据同一条", () => {
  const cfg = { providers: new Set(["deepseek", "localrelay"]), declaredProviders: new Set(["deepseek", "localrelay"]) };
  const table = [{ provider: "deepseek", id: "deepseek-chat" }];
  assert.equal(needsEngineRestart({ id: "c1" }, table, cfg), true);
  assert.equal(needsEngineRestartOf(table, cfg), true);
  const full = [...table, { provider: "localrelay", id: "relay-a" }];
  assert.equal(needsEngineRestart({ id: "c1" }, full, cfg), false);
  assert.equal(needsEngineRestartOf(full, { providers: new Set(), declaredProviders: new Set() }), false);
});
