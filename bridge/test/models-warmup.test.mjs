// #70 / #81 单测：磁盘模型表「刚出现」时退避重读（空表 ≠ 终态空）
//
// 原口径（#70）是「pi 1.9.1 刚起时 get_available_models 会短暂返回 []」；
// #81 起清单来源改成**磁盘**（models-store.json + models.json），同一个坑换了个位置：
// pi 落盘 catalog 之前，磁盘清单也是空的。所以退避重读保留，只是重读对象变成磁盘。
//
// 口径（被测的是 bridge/src/models-api.mjs，index.mjs 只接线）：
//   - 磁盘空 + retryDelays 未用完 → 退避后**重读磁盘**（不是问引擎）；
//   - 重读后拿到非空 → stale/warming 跟着引擎就绪状态走，且清单是磁盘那两份；
//   - 重试用完仍空 → 200 + 空表 + warming:true（前端显示「加载中」再自己退避，不是「终态 0 个」）；
//   - 铁律：loaded 标只能来自引擎表，磁盘清单本身永远是 false。
import test from "node:test";
import assert from "node:assert/strict";
import { MODELS_DISK_RETRY_DELAYS, respondModels } from "../src/models-api.mjs";

/** 假引擎：模型表按调用次数变化（不 spawn 真进程） */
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
  const engine = { id: "c1", owner: "c1", rpc, extra: {}, state };
  let calls = 0;
  engine.nextTable = () => {
    const table = tables[Math.min(calls, tables.length - 1)];
    calls += 1;
    return table;
  };
  engine.fetchCalls = () => calls;
  return engine;
}

const logging = () => {
  const events = [];
  return { events, log: (level, event, fields) => events.push({ level, event, fields }) };
};

/** 磁盘清单按「读了几次」变化：第一次空（文件还没落盘），之后有表 */
function diskSequence(sequence, files = ["models-store.json"]) {
  let calls = 0;
  const read = () => {
    const models = sequence[Math.min(calls, sequence.length - 1)];
    calls += 1;
    return { models, files };
  };
  read.calls = () => calls;
  return read;
}

const ONE = [{ provider: "fake", id: "m-a", name: "A", reasoning: false, loaded: false, configured: true }];

function deps({ disk, engine, retryDelays = [0, 0, 0], log = () => {}, sleep = async () => {} }) {
  return {
    listDisk: disk,
    fetchModels: async (target) => {
      target.rpc.models = target.nextTable();
      return target.rpc.request("get_available_models");
    },
    log,
    retryDelays,
    sleep,
  };
}

test("W1 磁盘空 → 退避重读磁盘，拿到非空就停（只重读磁盘，不重问引擎表）", async () => {
  const engine = fakeEngine({ tables: [[{ provider: "fake", id: "m-a" }]] });
  const disk = diskSequence([[], ONE]);
  const { sent, send } = (() => {
    const sent = [];
    return { sent, send: (status, body) => sent.push({ status, body }) };
  })();
  const sleeps = [];
  const body = await respondModels(
    engine,
    { ...deps({ disk, engine, sleep: async (ms) => sleeps.push(ms) }), send },
  );

  assert.equal(sent[0].status, 200);
  assert.deepEqual(sleeps, [MODELS_DISK_RETRY_DELAYS[0]], "第一次空 → 只退避一次就拿到表");
  assert.equal(disk.calls(), 2, "重读的是磁盘清单");
  assert.equal(engine.fetchCalls(), 1, "引擎表只取一次（重试期间不再追问）");
  assert.deepEqual(body.models.map((m) => `${m.id}:${m.loaded}`), ["m-a:true"]);
  assert.equal(body.warming, false);
  assert.equal(body.stale, false);
});

test("W2 重试用完仍空 → 200 + 空表 + warming:true（不回 5xx，也不缓存成「就绪的 0 个」）", async () => {
  const engine = fakeEngine({ tables: [[]] });
  const disk = diskSequence([[]]);
  const { events, log } = logging();
  const sent = [];
  const body = await respondModels(engine, {
    ...deps({ disk, engine, log }),
    send: (status, payload) => sent.push({ status, payload }),
  });

  assert.equal(sent[0].status, 200);
  assert.deepEqual(body.models, []);
  assert.equal(body.warming, true, "空表 = 可能马上就有（前端退避重试）");
  assert.equal(body.stale, false, "引擎是就绪的：stale 说的是 loaded 标，不是空表");
  assert.equal(disk.calls(), MODELS_DISK_RETRY_DELAYS.length + 1, "重读次数 = 初始 1 次 + 每次退避 1 次");
  assert.ok(events.some((e) => e.event === "models_listed" && e.fields.diskModels === 0));
});

test("W3 引擎未就绪 + 磁盘空 → warming:true 且 stale:true（前端显示「加载中」而不是终态空）", async () => {
  const engine = fakeEngine({ state: "starting", tables: [[]] });
  const disk = diskSequence([[]]);
  const sent = [];
  const body = await respondModels(engine, {
    ...deps({ disk, engine }),
    send: (status, payload) => sent.push({ status, payload }),
  });
  assert.equal(sent[0].status, 200);
  assert.deepEqual(body.models, []);
  assert.equal(body.warming, true);
  assert.equal(body.stale, true);
  assert.equal(body.starting, true);
});

test("W4 retryDelays = [] → 一次都不重读（调用方可关掉退避）", async () => {
  const engine = fakeEngine({ tables: [[]] });
  const disk = diskSequence([[], ONE]);
  const sent = [];
  const body = await respondModels(engine, {
    ...deps({ disk, engine, retryDelays: [] }),
    send: (status, payload) => sent.push({ status, payload }),
  });
  assert.equal(disk.calls(), 1);
  assert.deepEqual(body.models, []);
  assert.equal(body.warming, true);
});
