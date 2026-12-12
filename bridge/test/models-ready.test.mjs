// #65 / #66 单测：模型清单未就绪不门禁 + ⟳ 自动对齐
//
// 用户口径（2026-12-10）：
//   「有什么模型就给什么」→ 引擎没就绪也要 200（上次清单 + stale:true），不再 4xx/5xx；
//   「为什么模型列表读到新的就要我重启桥」→ ⟳ 命中「引擎表过期」时空闲列自动重启一次、忙列不重启。
//
// 被测的是 bridge/src/models-api.mjs（端点判定与编排的唯一实现；index.mjs 只接线）。
import test from "node:test";
import assert from "node:assert/strict";
import {
  MODELS_NOT_READY_STATES,
  isModelsEngineReady,
  modelsPayload,
  noteModelsCache,
  cachedModels,
  respondModels,
  engineBusyForRestart,
  reloadModelsForEngine,
} from "../src/models-api.mjs";

const noopLog = () => {};

/** 假引擎：state/pid/模型表/在途请求都可控（不 spawn 真进程） */
function fakeEngine({ state = "idle", pid = 1000, models = [{ provider: "fake", id: "model-fake" }], busy = false } = {}) {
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
  return { id: "c1", owner: "c1", rpc, extra: { modelsCache: null, modelsSnapshot: null }, state: rpc.state, busy };
}

function collect() {
  const sent = [];
  return { sent, send: (status, body) => sent.push({ status, body }) };
}

const annotateAll = (raw) => (Array.isArray(raw) ? raw : []).map((m) => ({ ...m, configured: true }));
const cfgOf = (modelsJson = "m1") => ({ providers: new Set(["fake"]), configuredProviders: new Set(["fake"]), files: { "models.json": modelsJson } });

function respondDeps(engine, cfg, log = noopLog) {
  return {
    fetchModels: (target) => target.rpc.request("get_available_models"),
    readConfig: () => cfg,
    annotate: annotateAll,
    remember: (target, raw, conf) => {
      target.extra.modelsSnapshot = { signature: raw.map((m) => m.id).join(","), files: { ...conf.files } };
      return target.extra.modelsSnapshot;
    },
    log,
  };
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

test("T5 未就绪引擎 → /api/models 仍然 200 + stale:true（绝不允许 4xx/5xx）", async () => {
  for (const state of ["starting", "crashed", "failed", "stopping", "not_started"]) {
    const engine = fakeEngine({ state });
    const { sent, send } = collect();
    const body = await respondModels(engine, { all: false, ...respondDeps(engine, cfgOf()), send });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].status, 200, `${state} 必须 200`);
    assert.equal(body.stale, true);
    assert.equal(body.engineState, state);
    assert.equal(body.starting, state === "starting");
    assert.deepEqual(body.models, [], "没有缓存就给空数组（不报错）");
    assert.equal(body.configuredCount, 0);
  }
});

test("T5b 没有引擎 / 没有 rpc（桥刚起、引导引擎没接上）→ 200 + 空表 + stale:true", async () => {
  const { sent, send } = collect();
  const body = await respondModels({ rpc: null, state: "starting", extra: {} }, { ...respondDeps(null, cfgOf()), send });
  assert.equal(sent[0].status, 200);
  assert.deepEqual(body.models, []);
  assert.equal(body.stale, true);
});

test("T6 先就绪取一次清单 → 引擎转未就绪 → 返回上次清单 + stale:true", async () => {
  const engine = fakeEngine({ state: "idle", models: [{ provider: "fake", id: "m-a" }, { provider: "fake", id: "m-b" }] });
  const first = collect();
  const okBody = await respondModels(engine, { all: false, ...respondDeps(engine, cfgOf()), send: first.send });
  assert.equal(first.sent[0].status, 200);
  assert.equal(okBody.stale, false, "就绪时的响应要明确 stale:false");
  assert.equal(okBody.models.length, 2);
  assert.equal(okBody.configuredCount, 2);

  // 引擎崩了/重启中：缓存还在 → 照常给上次清单
  engine.rpc.state = "crashed";
  engine.state = "crashed";
  const second = collect();
  const staleBody = await respondModels(engine, { all: false, ...respondDeps(engine, cfgOf()), send: second.send });
  assert.equal(second.sent[0].status, 200);
  assert.equal(staleBody.stale, true);
  assert.deepEqual(staleBody.models.map((m) => m.id), ["m-a", "m-b"]);
  assert.equal(staleBody.configuredCount, 2);

  // ?all=1 也给上次的全量清单（不是重新问引擎）
  const third = collect();
  const allBody = await respondModels(engine, { all: true, ...respondDeps(engine, cfgOf()), send: third.send });
  assert.equal(allBody.all, true);
  assert.equal(allBody.models.length, 2);
});

test("缓存口径：noteModelsCache 只存内存；modelsPayload 的 total/configured 与 all 一致", () => {
  const engine = fakeEngine();
  assert.deepEqual(cachedModels(engine), { at: null, annotated: [], usable: [] });
  noteModelsCache(engine, [
    { provider: "fake", id: "a", configured: true },
    { provider: "other", id: "b", configured: false },
  ]);
  assert.equal(engine.extra.modelsCache.usable.length, 1);
  const payload = modelsPayload(engine, { all: true, stale: false });
  assert.equal(payload.models.length, 2);
  assert.equal(payload.total, 2);
  assert.equal(payload.configuredCount, 1);
  assert.equal(modelsPayload(engine, { all: false }).models.length, 1);
});

test("忙判定：streaming / 桥侧 busyOps / 在途请求 / 等弹窗 都算忙", () => {
  const streaming = fakeEngine({ state: "streaming" });
  streaming.state = "streaming";
  assert.equal(engineBusyForRestart(streaming), true);

  const idle = fakeEngine();
  assert.equal(engineBusyForRestart(idle), false);

  const attach = fakeEngine();
  attach.busy = true;
  assert.equal(engineBusyForRestart(attach), true);

  const pending = fakeEngine();
  pending.rpc._pending.set("req-1", {});
  assert.equal(engineBusyForRestart(pending), true);

  const dialog = fakeEngine();
  dialog.rpc._openUiRequests.set("dlg-1", "confirm");
  assert.equal(engineBusyForRestart(dialog), true);
});

/** reload 用的 deps（表两版：重启后换成 nextModels，catalogStale 随之清掉） */
function reloadDeps(engine, { nextModels = null, cfg = cfgOf("m2"), log = noopLog } = {}) {
  const calls = { restart: 0, needsRestart: [], remember: [] };
  const deps = {
    readModelsConfig: () => cfg,
    annotate: annotateAll,
    // 与 index.mjs 的 needsEngineRestart 同构：目录文件变了但引擎表还是旧的 → 需要重启
    needsRestart: (target, raw) => {
      const prev = target.extra.modelsSnapshot;
      const signature = raw.map((m) => m.id).join(",");
      calls.needsRestart.push({ prevSignature: prev?.signature ?? null, signature });
      const catalogChanged = !!prev && prev.files?.["models.json"] !== cfg.files["models.json"];
      return catalogChanged && prev.signature === signature;
    },
    remember: (target, raw, conf) => {
      calls.remember.push(raw.map((m) => m.id).join(","));
      target.extra.modelsSnapshot = { signature: raw.map((m) => m.id).join(","), files: { ...conf.files } };
      return target.extra.modelsSnapshot;
    },
    restartEngine: async (target) => {
      calls.restart += 1;
      if (nextModels) target.rpc.models = nextModels; // 换一版模型表（模拟新 provider 生效后重启拿到新表）
      target.rpc.pid += 1;
    },
    log,
  };
  return { deps, calls, engine };
}

test("T7 空闲引擎 + 表过期 → 一次 reload 自动重启该列，返回新表（restarted:true, needsEngineRestart:false）", async () => {
  const engine = fakeEngine({ pid: 2000, models: [{ provider: "fake", id: "m-old" }] });
  // 前提：以前取过一次表（旧版本），此后 models.json 变了 → 引擎表还是旧的
  engine.extra.modelsSnapshot = { signature: "m-old", files: { "models.json": "m1" } };
  const { deps, calls } = reloadDeps(engine, {
    cfg: cfgOf("m2"),
    nextModels: [{ provider: "newprov", id: "m-new" }],
  });

  const out = await reloadModelsForEngine(engine, deps);

  assert.equal(calls.restart, 1, "空闲列必须自动重启一次（且只一次）");
  assert.equal(out.restarted, true);
  assert.equal(out.busy, false);
  assert.equal(out.needsEngineRestart, false, "重启后取到新表 → 不再要求用户点重启");
  assert.deepEqual(out.annotated.map((m) => m.id), ["m-new"], "返回的是重启后的新表");
  assert.equal(engine.rpc.pid, 2001, "确实是换了一个子进程");
  // 缓存同步成新表（下次未就绪时给的就是这份）
  assert.deepEqual(cachedModels(engine).usable.map((m) => m.id), ["m-new"]);
});

test("T7b 先判「旧快照 vs 新文件」再记本次快照（顺序写反就永远不会自动重启）", async () => {
  const engine = fakeEngine({ models: [{ provider: "fake", id: "m-old" }] });
  engine.extra.modelsSnapshot = { signature: "m-old", files: { "models.json": "m1" } };
  const { deps, calls } = reloadDeps(engine, { cfg: cfgOf("m2"), nextModels: [{ provider: "fake", id: "m-new" }] });
  await reloadModelsForEngine(engine, deps);
  assert.equal(calls.needsRestart[0].prevSignature, "m-old", "第一次判定必须看到旧快照");
  assert.equal(calls.needsRestart[0].signature, "m-old");
  assert.equal(calls.remember[0], "m-old");
});

test("T8 忙引擎（streaming）→ 不重启（pid 不变）、busy:true、needsEngineRestart:true", async () => {
  const engine = fakeEngine({ pid: 3000, state: "streaming", models: [{ provider: "fake", id: "m-old" }] });
  engine.state = "streaming";
  engine.extra.modelsSnapshot = { signature: "m-old", files: { "models.json": "m1" } };
  const { deps, calls } = reloadDeps(engine, { cfg: cfgOf("m2"), nextModels: [{ provider: "fake", id: "m-new" }] });

  const out = await reloadModelsForEngine(engine, deps);

  assert.equal(calls.restart, 0, "忙（streaming）时绝不重启");
  assert.equal(engine.rpc.pid, 3000, "子进程 pid 不变");
  assert.equal(out.restarted, false);
  assert.equal(out.busy, true);
  assert.equal(out.needsEngineRestart, true, "留着标记：跑完再点 ⟳");
});

test("T8b 在途请求未决也算忙 → 不重启", async () => {
  const engine = fakeEngine({ pid: 4000, models: [{ provider: "fake", id: "m-old" }] });
  engine.extra.modelsSnapshot = { signature: "m-old", files: { "models.json": "m1" } };
  engine.rpc._pending.set("req-9", {});
  const { deps, calls } = reloadDeps(engine, { cfg: cfgOf("m2"), nextModels: [{ provider: "fake", id: "m-new" }] });
  const out = await reloadModelsForEngine(engine, deps);
  assert.equal(calls.restart, 0);
  assert.equal(engine.rpc.pid, 4000);
  assert.equal(out.busy, true);
});

test("表没过期 → 不重启、needsEngineRestart:false（日常 ⟳ 不白停引擎）", async () => {
  const engine = fakeEngine({ pid: 5000, models: [{ provider: "fake", id: "m-same" }] });
  engine.extra.modelsSnapshot = { signature: "m-same", files: { "models.json": "m2" } };
  const { deps, calls } = reloadDeps(engine, { cfg: cfgOf("m2"), nextModels: [{ provider: "fake", id: "m-new" }] });
  const out = await reloadModelsForEngine(engine, deps);
  assert.equal(calls.restart, 0);
  assert.equal(engine.rpc.pid, 5000);
  assert.equal(out.restarted, false);
  assert.equal(out.busy, false);
  assert.equal(out.needsEngineRestart, false);
});
