// v2.1 单测：关闭标签页 60 秒空闲回收 + 无缝接管判定
import test from "node:test";
import assert from "node:assert/strict";
import {
  Engine,
  EnginePool,
  DEFAULT_DETACH_IDLE_MS,
  recycleReasonKind,
  resolveDetachIdleMs,
} from "../src/engines.mjs";

function fakeRpc({ state = "idle", pid = 2000 } = {}) {
  const rpc = {
    state,
    stopped: 0,
    lastGetState: { sessionFile: null, sessionId: null },
    snapshot: () => ({ pid, state: rpc.state, starting: false, startingMs: 0 }),
    stop: async () => {
      rpc.stopped += 1;
      rpc.state = "stopping";
    },
  };
  return rpc;
}

function makePool({ max = 4, detachIdleMs = DEFAULT_DETACH_IDLE_MS, now = () => 1000 } = {}) {
  const records = [];
  const pool = new EnginePool({
    max,
    idlePolicy: "never",
    idleMs: null,
    detachIdleMs,
    now,
    log: (level, event, fields) => records.push({ level, event, fields }),
    create: (clientId) => {
      const e = new Engine({ id: clientId, owner: clientId, now: now(), rpc: fakeRpc({ pid: 2000 + records.length }) });
      e.extra = { sseClients: new Set(), pendingExtDialogs: new Map(), cwd: "/x", claim: null };
      return e;
    },
  });
  return { pool, records };
}

test("resolveDetachIdleMs：默认 60s；0/off 关闭；正数毫秒覆盖", () => {
  assert.equal(resolveDetachIdleMs(undefined), DEFAULT_DETACH_IDLE_MS);
  assert.equal(resolveDetachIdleMs(""), 60000);
  assert.equal(resolveDetachIdleMs("off"), null);
  assert.equal(resolveDetachIdleMs("0"), null);
  assert.equal(resolveDetachIdleMs("1500"), 1500);
});

test("打开着标签页（sseCount > 0）即使 idlePolicy=never 且空闲很久也不会被回收", () => {
  let clock = 1000;
  const { pool } = makePool({ now: () => clock });
  const a = pool.getOrCreate("tab-a");
  a.extra.sseClients.add("res-1");
  a.noteConnected(clock);

  clock += 3600_000;
  assert.deepEqual(pool.sweep(clock), []);
  assert.equal(pool.get("tab-a"), a);
});

test("关闭标签页后 idle 满 60 秒自动回收；重连或有人接管则取消回收", async () => {
  let clock = 1000;
  const { pool } = makePool({ now: () => clock });
  const a = pool.getOrCreate("tab-a");
  a.extra.sseClients.add("res-1");
  a.noteConnected(clock);

  // 关闭标签页
  a.extra.sseClients.delete("res-1");
  a.noteDisconnected(clock, { explicit: true });
  assert.equal(a.explicitlyDetached, true);
  assert.equal(a.detachedAt, 1000);

  // 未满 60s 不收
  clock = 60999;
  assert.deepEqual(pool.sweep(clock), []);
  assert.equal(pool.get("tab-a"), a);

  // 中途新标签页重连：清空 detach 状态，满 60s 后也不收
  a.extra.sseClients.add("res-2");
  a.noteConnected(clock);
  assert.equal(a.detachedAt, null);
  assert.equal(a.explicitlyDetached, false);
  clock += 120_000;
  assert.deepEqual(pool.sweep(clock), []);

  // 再次关闭并真正超过 60s → detach-idle 回收
  a.extra.sseClients.delete("res-2");
  a.noteDisconnected(clock, { explicit: false });
  clock += 60001;
  assert.deepEqual(pool.sweep(clock), ["tab-a"]);
  assert.equal(pool.get("tab-a"), null);
  await new Promise((r) => setImmediate(r));
  assert.equal(a.lastRecycleReason, "idle");
  assert.equal(recycleReasonKind("detach-idle"), "idle");
  assert.equal(a.rpc.stopped, 1);
});

test("后台继续流式生成：关闭标签页时若正在 streaming 不回收，完成后再开始 60s 倒计时", async () => {
  let clock = 1000;
  const { pool } = makePool({ now: () => clock });
  const a = pool.getOrCreate("tab-a");
  a.extra.sseClients.add("res-1");
  a.noteConnected(clock);
  a.rpc.state = "streaming";
  a.noteStreaming(clock);

  // 关闭标签页（后台跑）
  a.extra.sseClients.delete("res-1");
  a.noteDisconnected(clock, { explicit: true });

  // 跑了 5 分钟还在 streaming → 绝不能提前杀引擎
  clock += 300_000;
  assert.deepEqual(pool.sweep(clock), []);
  assert.equal(pool.get("tab-a"), a);

  // 任务完成 → 从此刻开始算 60s
  a.rpc.state = "idle";
  a.noteSettled(clock);
  assert.equal(a.detachedAt, clock);

  clock += 59_000;
  assert.deepEqual(pool.sweep(clock), []);

  clock += 2_000;
  assert.deepEqual(pool.sweep(clock), ["tab-a"]);
  await new Promise((r) => setImmediate(r));
  assert.equal(a.lastRecycleReason, "idle");
});

test("adoptable：关掉的页面（hadSse 或 explicitlyDetached）立即允许新页面接管，不受 30s graceMs 限制；own 后清 detach 标记", () => {
  let clock = 1000;
  const { pool } = makePool({ now: () => clock });
  const a = pool.getOrCreate("tab-a");
  a.rpc.lastGetState = { sessionFile: "/proj/s1.jsonl", sessionId: "s1" };
  a.extra.sseClients.add("res-1");
  a.noteConnected(clock);

  // 有活跃 SSE 时不能接管
  assert.equal(pool.adoptable({ sessionFile: "/proj/s1.jsonl", now: clock, graceMs: 30000 }), null);

  // 刚断开 100ms（< 30s），但因为曾经连接过 SSE / explicit detach → 立即可接管！
  a.extra.sseClients.delete("res-1");
  a.noteDisconnected(clock, { explicit: true });
  clock += 100;
  const ok = pool.adoptable({ sessionFile: "/proj/s1.jsonl", now: clock, graceMs: 30000 });
  assert.equal(ok, a);

  // own 给新客户端后重置 detach 标记
  pool.own(a, "tab-new", clock);
  assert.equal(a.detachedAt, null);
  assert.equal(a.explicitlyDetached, false);
});
