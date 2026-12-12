// #70 单测：模型表冷启动（空表 ≠「就绪的 0 个模型」）
//
// 事故：pi 1.9.1 刚起来时 catalog 还在刷，get_available_models 会短暂返回 []。
// 桥把它当「就绪的 0 个模型」缓存并回 stale:false → 前端永远显示空下拉、不再重试。
//
// 口径（被测的是 bridge/src/models-api.mjs，index.mjs 只接线）：
//   - 空表且有旧表 → 不覆盖缓存，回旧表 + stale:true,warming:true；
//   - 空表且无旧表 → 退避重试（次数 = retryDelays.length），仍空 → 200 + 空表 + stale/warming；
//   - 重试后拿到非空 → stale:false,warming:false，且缓存被刷新；
//   - 铁律：空表永不写成缓存。
import test from "node:test";
import assert from "node:assert/strict";
import { MODELS_WARMUP_RETRY_DELAYS, respondModels, cachedModels } from "../src/models-api.mjs";

/** 假引擎：模型表按 fetch 次数变化（不 spawn 真进程） */
function fakeEngine({ state = "idle", tables = [[]] } = {}) {
  const rpc = {
    state,
    models: [],
    _pending: new Map(),
    _openUiRequests: new Map(),
    snapshot: () => ({ pid: 4242, state: rpc.state }),
    request: async (type) => {
      if (type !== "get_available_models") throw new Error(`unexpected command: ${type}`);
      return { models: rpc.models };
    },
  };
  const engine = { id: "c1", owner: "c1", rpc, extra: { modelsCache: null, modelsSnapshot: null }, state };
  let calls = 0;
  engine.nextTable = () => {
    const table = tables[Math.min(calls, tables.length - 1)];
    calls += 1;
    return table;
  };
  engine.fetchCalls = () => calls;
  return engine;
}

const annotateAll = (raw) => (Array.isArray(raw) ? raw : []).map((m) => ({ ...m, configured: true }));
const cfgOf = () => ({ providers: new Set(["fake"]), configuredProviders: new Set(["fake"]), files: { "models.json": "h1" } });
const logging = () => {
  const events = [];
  return { events, log: (level, event, fields) => events.push({ level, event, fields }) };
};

function deps(engine, { retryDelays = [0, 0, 0], log = () => {}, sleep = async () => {} } = {}) {
  return {
    fetchModels: async (target) => {
      target.rpc.models = target.nextTable();
      return target.rpc.request("get_available_models");
    },
    readConfig: () => cfgOf(),
    annotate: annotateAll,
    remember: (target, raw, cfg) => {
      target.extra.modelsSnapshot = { signature: raw.map((m) => m.id).join(","), files: { ...cfg.files } };
      return target.extra.modelsSnapshot;
    },
    log,
    retryDelays,
    sleep,
  };
}

const collect = () => {
  const sent = [];
  return { sent, send: (status, body) => sent.push({ status, body }) };
};

test("T1 就绪但空表且无旧表 → 退避重试后仍空：stale+warming，缓存仍为空（永不缓存空表）", async () => {
  const engine = fakeEngine({ tables: [[]] });
  const { sent, send } = collect();
  const { events, log } = logging();
  const body = await respondModels(engine, { ...deps(engine, { log }), all: false, send });

  assert.equal(sent.length, 1, "只发一次响应");
  assert.equal(sent[0].status, 200);
  assert.equal(body.stale, true, "空表不能当就绪的 fresh 表");
  assert.equal(body.warming, true, "空表期间必须告诉前端「表还在热」");
  assert.deepEqual(body.models, []);
  assert.equal(body.configuredCount, 0);
  assert.equal(engine.fetchCalls(), 1 + MODELS_WARMUP_RETRY_DELAYS.length, "1 次首发 + 3 次重试");
  assert.equal(cachedModels(engine).annotated.length, 0, "空表绝不写进缓存");
  assert.ok(events.some((e) => e.event === "models_empty_warming" && e.fields?.served === "empty"), "要有 models_empty_warming 日志");
});

test("T2 空表 → 重试后拿到非空：stale:false,warming:false 且缓存刷新", async () => {
  const engine = fakeEngine({ tables: [[], [], [{ provider: "fake", id: "m-a" }]] });
  const { sent, send } = collect();
  const { events, log } = logging();
  const body = await respondModels(engine, { ...deps(engine, { log }), all: false, send });

  assert.equal(sent[0].status, 200);
  assert.equal(body.stale, false);
  assert.equal(body.warming, false);
  assert.equal(body.models.length, 1);
  assert.deepEqual(body.models.map((m) => m.id), ["m-a"]);
  assert.equal(engine.fetchCalls(), 3, "第 3 次才拿到表");
  assert.equal(cachedModels(engine).annotated.length, 1, "非空表才写缓存");
  assert.ok(events.some((e) => e.event === "models_warmup_recovered"), "恢复要有日志");
});

test("T3 已有旧表 + 空表 → 不覆盖缓存，回旧表 + stale:true,warming:true", async () => {
  const engine = fakeEngine({ tables: [[{ provider: "fake", id: "old-a" }, { provider: "fake", id: "old-b" }], []] });
  const first = collect();
  const okBody = await respondModels(engine, { ...deps(engine), all: false, send: first.send });
  assert.equal(okBody.stale, false);
  assert.equal(okBody.warming, false, "就绪且有表时 warming 必须为 false");
  assert.equal(okBody.models.length, 2);
  const cachedAt = cachedModels(engine).at;

  const second = collect();
  const { events, log } = logging();
  const warm = await respondModels(engine, { ...deps(engine, { log }), all: false, send: second.send });
  assert.equal(second.sent[0].status, 200);
  assert.equal(warm.stale, true);
  assert.equal(warm.warming, true);
  assert.deepEqual(warm.models.map((m) => m.id), ["old-a", "old-b"], "回上次清单，不是空表");
  assert.equal(cachedModels(engine).at, cachedAt, "缓存不得被空表覆盖（时间戳不变）");
  assert.deepEqual(cachedModels(engine).annotated.map((m) => m.id), ["old-a", "old-b"]);
  assert.equal(engine.fetchCalls(), 2, "有旧表时不做那 3 次退避重试");
  const warmingLog = events.find((e) => e.event === "models_empty_warming");
  assert.ok(warmingLog, "要有 models_empty_warming 日志");
  assert.equal(warmingLog.fields?.served, "cache");
  assert.equal(warmingLog.fields?.retries, 0);

  // ?all=1 同样给旧的全量清单
  const third = collect();
  const allBody = await respondModels(engine, { ...deps(engine), all: true, send: third.send });
  assert.equal(allBody.all, true);
  assert.equal(allBody.models.length, 2);
});

test("T4 未就绪且无缓存 → stale:true + warming:true（前端显示加载中并等）", async () => {
  const engine = fakeEngine({ state: "starting" });
  engine.rpc.state = "starting";
  const { sent, send } = collect();
  const body = await respondModels(engine, { ...deps(engine), all: false, send });
  assert.equal(sent[0].status, 200);
  assert.equal(body.stale, true);
  assert.equal(body.warming, true, "引擎还在起 = 表还在热");
  assert.deepEqual(body.models, []);
  assert.equal(body.starting, true);
});

test("T5 退避重试期间 fetch 报错 → 不吞成 500，按「还在热」返回（stale+warming）", async () => {
  const engine = fakeEngine({ tables: [[]] });
  let calls = 0;
  const depsWithThrow = {
    ...deps(engine),
    fetchModels: async (target) => {
      calls += 1;
      if (calls === 1) return { models: [] };
      throw Object.assign(new Error("引擎重启中"), { code: "PI_NOT_READY" });
    },
    sleep: async () => {},
  };
  const { sent, send } = collect();
  const { events, log } = logging();
  const body = await respondModels(engine, { ...depsWithThrow, log, all: false, send });
  assert.equal(sent[0].status, 200);
  assert.equal(body.stale, true);
  assert.equal(body.warming, true);
  assert.ok(events.some((e) => e.event === "models_warmup_fetch_failed" && e.level === "warn"));
  assert.equal(cachedModels(engine).annotated.length, 0);
});
