// #80 单测：引擎不再自动回收（默认 idlePolicy="never"，用户自己在资源面板释放）
//
// maintainer 决定（2026-12-12）：「回收：可以改为不回收，而且池子 4/4 且要起新列也不用淘汰旧的，
// 就按现在的给提示就好了。让用户自己选择是否要关掉前面的引擎。」
//
// 口径：
//   - 未设置 PI_SHELL_IDLE_MS → never：sweep 不回收任何空闲引擎（old 60s 窗口作废）；
//   - 显式 PI_SHELL_IDLE_MS=<ms> → timed：旧语义回归（仅供测试/低配机器）——既有证据脚本都走这条；
//   - 4/4 且要起新列 → 503 + 可操作文案，**不淘汰**任何在用引擎；
//   - 回收原因可审计：release(reason) → recycleCount + lastRecycleReason（idle/capacity/manual）。
import test from "node:test";
import assert from "node:assert/strict";
import {
  Engine,
  EnginePool,
  DEFAULT_IDLE_MS,
  MAX_PIN_MS,
  recycleReasonKind,
  resolveIdlePolicy,
} from "../src/engines.mjs";

/** 假 PiRpc：只实现池/桥用到的部分 */
function fakeRpc({ state = "idle", pid = 1000 } = {}) {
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

function makePool({ max = 2, idlePolicy = "never", idleMs = 60000, maxPinMs = MAX_PIN_MS, now = () => 1000 } = {}) {
  const created = [];
  const records = [];
  const pool = new EnginePool({
    max,
    idlePolicy,
    idleMs,
    maxPinMs,
    now,
    log: (level, event, fields) => records.push({ level, event, fields }),
    create: (clientId) => {
      const engine = new Engine({ id: clientId, owner: clientId, now: now(), rpc: fakeRpc({ pid: 1000 + created.length }) });
      engine.extra = { sseClients: new Set(), pendingExtDialogs: new Map(), cwd: "/x", claim: null };
      created.push(engine);
      return engine;
    },
  });
  return { pool, created, records };
}

// ---------- 策略解析 ----------

test("#80-7a：未设置 PI_SHELL_IDLE_MS → idlePolicy=never、idleMs=null（默认不回收）", () => {
  assert.deepEqual(resolveIdlePolicy(undefined), { idlePolicy: "never", idleMs: null });
  assert.deepEqual(resolveIdlePolicy(""), { idlePolicy: "never", idleMs: null });
  assert.deepEqual(resolveIdlePolicy("   "), { idlePolicy: "never", idleMs: null });
});

test("#80-7b：显式 PI_SHELL_IDLE_MS → timed（旧语义 opt-in）；非法显式值回落 DEFAULT_IDLE_MS", () => {
  assert.deepEqual(resolveIdlePolicy("1200"), { idlePolicy: "timed", idleMs: 1200 });
  assert.deepEqual(resolveIdlePolicy("600000"), { idlePolicy: "timed", idleMs: 600000 });
  assert.deepEqual(resolveIdlePolicy("abc"), { idlePolicy: "timed", idleMs: DEFAULT_IDLE_MS });
  assert.deepEqual(resolveIdlePolicy("0"), { idlePolicy: "timed", idleMs: DEFAULT_IDLE_MS });
});

test("#80：recycleReasonKind：idle / capacity / manual，其它（restart/adopt/shutdown）→ null", () => {
  assert.equal(recycleReasonKind("idle-sweep"), "idle");
  assert.equal(recycleReasonKind("pin-expired"), "idle");
  assert.equal(recycleReasonKind("capacity"), "capacity");
  assert.equal(recycleReasonKind("manual"), "manual");
  assert.equal(recycleReasonKind("user-release"), "manual");
  assert.equal(recycleReasonKind("adopt-swap"), null);
  assert.equal(recycleReasonKind("bridge-SIGTERM"), null);
});

// ---------- never：不自动回收 ----------

test("#80-1：never + 30 分钟无请求、无 SSE、idle → sweep 不回收（引擎仍在池内）", async () => {
  let clock = 0;
  const { pool } = makePool({ idlePolicy: "never", now: () => clock });
  const a = pool.getOrCreate("a");
  clock = 30 * 60 * 1000; // 比旧 DEFAULT_IDLE_MS 大得多
  assert.deepEqual(pool.sweep(clock), []);
  assert.equal(pool.get("a"), a);
  assert.equal(a.rpc.stopped, 0);
  assert.equal(pool.size, 1);
  assert.equal(pool.isAlive(a, clock), true, "never 策略下池内即活着（槽位仍被占）");
});

test("#80-2：never + 有 SSE → 不回收（回归）", () => {
  let clock = 0;
  const { pool } = makePool({ idlePolicy: "never", now: () => clock });
  const a = pool.getOrCreate("a");
  a.extra.sseClients.add("s1");
  clock = 10 * 60 * 1000;
  assert.deepEqual(pool.sweep(clock), []);
  assert.equal(pool.get("a"), a);
});

test("#80-3a：never + streaming（S1 pin）→ 不回收（回归）", () => {
  let clock = 0;
  const { pool } = makePool({ idlePolicy: "never", now: () => clock });
  const a = pool.getOrCreate("a");
  a.rpc.state = "streaming";
  a.noteStreaming(0);
  clock = 10 * 60 * 1000;
  assert.deepEqual(pool.sweep(clock), []);
  assert.equal(pool.get("a"), a);
});

test("#80-3b：never + pinned 引导引擎（无 SSE / idle）→ 不回收（回归）", () => {
  let clock = 0;
  const { pool } = makePool({ idlePolicy: "never", now: () => clock });
  const boot = new Engine({ id: "boot", owner: null, pinned: true, rpc: fakeRpc() });
  boot.extra = { sseClients: new Set(), pendingExtDialogs: new Map(), cwd: "/x", claim: null };
  pool.add(boot);
  clock = 10 * 60 * 1000;
  assert.deepEqual(pool.sweep(clock), []);
  assert.equal(pool.get("boot"), boot);
});

test("#80：never 下 streaming 超过 MAX_PIN_MS 仍兜底强收（防占死槽位，记 engine_pin_expired）", () => {
  let clock = 0;
  const { pool, records } = makePool({ idlePolicy: "never", maxPinMs: 10000, now: () => clock });
  const a = pool.getOrCreate("a");
  a.rpc.state = "streaming";
  a.noteStreaming(0);
  clock = 10000;
  assert.deepEqual(pool.sweep(clock), []);
  clock = 10001;
  assert.deepEqual(pool.sweep(clock), ["a"]);
  assert.ok(records.some((r) => r.event === "engine_pin_expired" && r.level === "warn"));
});

// ---------- timed：显式 opt-in 的旧语义 ----------

test("#80-4：显式 PI_SHELL_IDLE_MS=1200（timed）→ 1.3s 后回收（旧语义回归）", async () => {
  const { idlePolicy, idleMs } = resolveIdlePolicy("1200");
  let clock = 0;
  const { pool } = makePool({ idlePolicy, idleMs, now: () => clock });
  const a = pool.getOrCreate("a");
  clock = 1200;
  assert.deepEqual(pool.sweep(clock), [], "未超过 idleMs 不收");
  clock = 1300;
  assert.deepEqual(pool.sweep(clock), ["a"]);
  assert.equal(pool.get("a"), null);
  await new Promise((resolve) => setImmediate(resolve)); // release 异步（先记日志再 stop）
  assert.equal(a.rpc.stopped, 1);
});

// ---------- 容量：4/4 不淘汰 ----------

test("#80-5：never 池子 4/4 → 第 5 个 claim 503、message 含「资源」、池内 4 个一个没少（不淘汰）", () => {
  let clock = 0;
  const { pool } = makePool({ idlePolicy: "never", max: 4, now: () => clock });
  const engines = ["a", "b", "c", "d"].map((id) => pool.getOrCreate(id));
  clock = 60 * 60 * 1000; // 全部空闲一小时（旧策略早收光了）

  let err = null;
  try {
    pool.getOrCreate("e");
  } catch (e) {
    err = e;
  }
  assert.ok(err, "第 5 个必须被拒（不静默超限）");
  assert.equal(err.code, "PI_NOT_READY");
  assert.equal(err.status, 503);
  assert.match(err.message, /引擎池已满（4\/4）/);
  assert.match(err.message, /资源/, "503 文案要可操作（指向资源面板）");
  assert.equal(pool.size, 4, "不淘汰任何在用引擎");
  for (const engine of engines) assert.equal(pool.get(engine.id), engine);
  assert.equal(pool.find("e"), null);
});

// ---------- 观测字段 ----------

test("#80-6：release(engine,\"manual\") → recycleCount+1、lastRecycleReason=\"manual\"、日志 engine_recycled", async () => {
  let clock = 0;
  const { pool, records } = makePool({ idlePolicy: "never", now: () => clock });
  const a = pool.getOrCreate("a");
  clock = 90000; // idleSec = 90
  assert.equal(await pool.release(a, "manual"), true);
  assert.equal(a.recycleCount, 1);
  assert.equal(a.lastRecycleReason, "manual");

  const rec = records.find((r) => r.event === "engine_recycled");
  assert.ok(rec, "必须记 engine_recycled（不再只有 pi_exit）");
  assert.equal(rec.level, "info");
  assert.equal(rec.fields.id, "a");
  assert.equal(rec.fields.reason, "manual");
  assert.equal(rec.fields.kind, "manual");
  assert.equal(rec.fields.idleSec, 90);
  assert.equal(rec.fields.rssMB, null, "没有 rssOf 钩子时 rssMB=null（不编数字）");

  // 幂等：重复 release 不再计数
  assert.equal(await pool.release(a, "manual"), false);
  assert.equal(a.recycleCount, 1);
});

test("#80-6b：idle-sweep 回收 → lastRecycleReason=\"idle\"（timed 策略下）", async () => {
  let clock = 0;
  const { pool } = makePool({ idlePolicy: "timed", idleMs: 1000, now: () => clock });
  const a = pool.getOrCreate("a");
  clock = 2000;
  assert.deepEqual(pool.sweep(clock), ["a"]);
  await new Promise((resolve) => setImmediate(resolve)); // release 是异步的（日志/stop）
  assert.equal(a.lastRecycleReason, "idle");
  assert.equal(a.recycleCount, 1);
});

test("#80-6c：回收史跟着列走 —— 该列重新起引擎后 snapshot 仍显示历史回收次数/原因", async () => {
  let clock = 0;
  const { pool } = makePool({ idlePolicy: "timed", idleMs: 1000, now: () => clock });
  pool.getOrCreate("a");
  clock = 2000;
  assert.deepEqual(pool.sweep(clock), ["a"]);
  await new Promise((resolve) => setImmediate(resolve));

  clock = 3000;
  pool.getOrCreate("a"); // 同一列重新起引擎（手动/重连）
  const [row] = pool.snapshot(clock);
  assert.equal(row.client, "a");
  assert.equal(row.recycleCount, 1, "新引擎本身 recycleCount=0，但列的回收史为 1");
  assert.equal(row.lastRecycleReason, "idle");

  // 别的列不受影响
  pool.getOrCreate("b");
  const rowB = pool.snapshot(clock).find((r) => r.client === "b");
  assert.equal(rowB.recycleCount, 0);
  assert.equal(rowB.lastRecycleReason, null);
});

test("#80-7c：snapshot() 两种模式的 idlePolicy/idleMs 取值正确（其它字段形状不变）", () => {
  const never = makePool({ idlePolicy: "never" }).pool;
  never.getOrCreate("a");
  const [neverRow] = never.snapshot();
  assert.equal(neverRow.idlePolicy, "never");
  assert.equal(neverRow.idleMs, null);
  assert.equal(neverRow.recycleCount, 0);
  assert.equal(neverRow.lastRecycleReason, null);
  assert.equal(typeof neverRow.idleSec, "number");
  assert.equal(neverRow.client, "a");
  assert.equal(neverRow.pid, 1000);

  const timed = makePool({ idlePolicy: "timed", idleMs: 4500 }).pool;
  timed.getOrCreate("b");
  const [timedRow] = timed.snapshot();
  assert.equal(timedRow.idlePolicy, "timed");
  assert.equal(timedRow.idleMs, 4500);
});
