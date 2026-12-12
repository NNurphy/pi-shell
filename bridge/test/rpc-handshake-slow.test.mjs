// #64 单测：慢启动 ≠ 崩溃
//
// 契约（判定「崩溃」的唯一依据 = 子进程 close/exit，不是「15 秒没说话」）：
//   T1 单次 get_state 超时但子进程仍活着 → 不杀 / 不计 crash / 状态保持 starting，每 2s 重发；
//   T2 到总截止（env PI_SHELL_HANDSHAKE_DEADLINE_MS）仍无应答 → 才 kill 一次，按崩溃处理并重试；
//   T3 启动中进程退出 → 立即计一次 crash（close 语义不回归）；
//   T4 迟到应答必须被采纳：转 idle，不再重复 kill。
//
// 时间按比例压缩：真实机上是 15s 单次窗口 / 2s 重发 / 120s 总截止（实测 extension 扩展让握手慢到
// 13.6–19.3s），这里注入 60ms / 30ms / 150ms 的等价参数，断言的是同一套时序契约。
import test from "node:test";
import assert from "node:assert/strict";
import {
  PiRpc,
  HANDSHAKE_TIMEOUT_MS,
  HANDSHAKE_DEADLINE_MS,
  HANDSHAKE_RETRY_MS,
  resolveHandshakeDeadlineMs,
} from "../src/rpc.mjs";

const noopLog = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 把 PiRpc 挂到一个假子进程上：记录写入内容与 kill 调用，不真起进程 */
function attachFakeChild(rpc, killed = []) {
  const writes = [];
  const stdin = {
    writable: true,
    write(buf) {
      writes.push(String(buf));
      return true;
    },
    once() {},
    on() {},
  };
  rpc.child = {
    pid: 4242,
    stdin,
    stdout: { on() {}, setEncoding() {} },
    stderr: { on() {}, setEncoding() {} },
    on() {},
    once() {},
    kill(sig) {
      killed.push(sig);
    },
  };
  rpc.childPid = 4242;
  return writes;
}

function makeRpc(overrides = {}) {
  return new PiRpc({
    cliPath: "C:/fake/cli.js",
    agentDir: "C:/fake/agent",
    installDir: "C:/fake/install",
    workspaceCwd: "C:/fake",
    log: noopLog,
    ...overrides,
  });
}

/** 起一轮「刚 spawn、正在握手」的引擎（不真 spawn：状态与计时手工置齐） */
function startHandshaking(rpc, killed) {
  const writes = attachFakeChild(rpc, killed);
  rpc._setState("starting", { via: "test-spawn" });
  rpc.handshakeStartedAt = Date.now();
  rpc.handshakeAttempts = 0;
  rpc._handshakeDone = false;
  rpc._handshake();
  return writes;
}

test("默认常量：单次 15s / 总截止 120s / 重发 2s", () => {
  assert.equal(HANDSHAKE_TIMEOUT_MS, 15000);
  assert.equal(HANDSHAKE_DEADLINE_MS, 120000);
  assert.equal(HANDSHAKE_RETRY_MS, 2000);
});

test("PI_SHELL_HANDSHAKE_DEADLINE_MS：空 → 默认；合法 → 生效；非法 → 回退默认并 warn", () => {
  assert.equal(resolveHandshakeDeadlineMs(undefined), HANDSHAKE_DEADLINE_MS);
  assert.equal(resolveHandshakeDeadlineMs(""), HANDSHAKE_DEADLINE_MS);
  assert.equal(resolveHandshakeDeadlineMs("  "), HANDSHAKE_DEADLINE_MS);
  assert.equal(resolveHandshakeDeadlineMs("3000"), 3000);
  assert.equal(resolveHandshakeDeadlineMs("2500.7"), 2500);

  const warns = [];
  const log = (level, event, fields) => warns.push({ level, event, fields });
  for (const bad of ["abc", "0", "-5", "NaN"]) {
    assert.equal(resolveHandshakeDeadlineMs(bad, log), HANDSHAKE_DEADLINE_MS, `非法值 ${bad} 必须回退默认`);
  }
  assert.equal(warns.length, 4);
  assert.ok(warns.every((w) => w.level === "warn" && w.event === "pi_handshake_deadline_invalid"));

  // env 入口：构造时读取（显式 opts 优先；这里验 env）
  const prev = process.env.PI_SHELL_HANDSHAKE_DEADLINE_MS;
  try {
    process.env.PI_SHELL_HANDSHAKE_DEADLINE_MS = "4000";
    assert.equal(makeRpc().handshakeDeadlineMs, 4000);
    process.env.PI_SHELL_HANDSHAKE_DEADLINE_MS = "nope";
    assert.equal(makeRpc().handshakeDeadlineMs, HANDSHAKE_DEADLINE_MS);
    delete process.env.PI_SHELL_HANDSHAKE_DEADLINE_MS;
    assert.equal(makeRpc().handshakeDeadlineMs, HANDSHAKE_DEADLINE_MS);
  } finally {
    if (prev === undefined) delete process.env.PI_SHELL_HANDSHAKE_DEADLINE_MS;
    else process.env.PI_SHELL_HANDSHAKE_DEADLINE_MS = prev;
  }
});

test("T1 慢启动：单次超时但子进程活着 → 不 kill、不计 crash、保持 starting 并重发", async () => {
  const rpc = makeRpc({ handshakeTimeoutMs: 60, handshakeRetryMs: 30, handshakeDeadlineMs: 4000 });
  const killed = [];
  const writes = startHandshaking(rpc, killed);

  await sleep(130); // 已过单次窗口（60ms），远未到总截止
  assert.equal(rpc.state, "starting", "慢启动期间状态必须保持 starting（不出现 crashed）");
  assert.deepEqual(killed, [], "子进程还活着：一个字都不许杀");
  assert.deepEqual(rpc.crashTimes, [], "慢启动不是崩溃");
  assert.ok(writes.length >= 2, `超过单次窗口后必须重发 get_state（实际 ${writes.length} 次）`);
  assert.ok(
    writes.every((w) => JSON.parse(w).type === "get_state"),
    "重发只发 get_state（不改协议）",
  );
  // 启动中对外的可读信息：starting + 已等时长
  const snap = rpc.snapshot();
  assert.equal(snap.pid, 4242);
  assert.equal(snap.starting, true);
  assert.ok(snap.startingMs >= 60, `startingMs 应反映已等时长（实际 ${snap.startingMs}）`);
  assert.equal(snap.handshakeDeadlineMs, 4000);

  rpc._rejectPending("test-end"); // 收尾：别把待决请求留给后面的用例
  rpc._clearHandshakeRetry();
});

test("T4 迟到应答被采纳：超时之后才回 get_state → 转 idle，不重复 kill、不再重发", async () => {
  const rpc = makeRpc({ handshakeTimeoutMs: 60, handshakeRetryMs: 30, handshakeDeadlineMs: 4000 });
  const killed = [];
  const writes = startHandshaking(rpc, killed);
  await sleep(90);
  assert.equal(rpc.state, "starting");
  const firstId = JSON.parse(writes[0]).id;

  // 迟到应答（真实链路上就是 extension model probe 跑完才回第一帧）
  rpc._onRecord({ type: "response", id: firstId, command: "get_state", success: true, data: { sessionId: "s-slow", isStreaming: false } });
  assert.equal(rpc.state, "idle", "迟到应答必须让引擎转 idle");
  assert.equal(rpc.lastGetState?.sessionId, "s-slow");
  assert.deepEqual(killed, [], "采纳了应答就绝不能再杀");
  assert.deepEqual(rpc.crashTimes, []);

  const after = writes.length;
  await sleep(140); // 跨过若干个重发间隔
  assert.equal(writes.length, after, "握手完成后不得继续重发");

  rpc._rejectPending("test-end");
  rpc._clearHandshakeRetry();
});

test("T4b 迟到应答是 streaming 态 → 转 streaming 而不是 idle", async () => {
  const rpc = makeRpc({ handshakeTimeoutMs: 40, handshakeRetryMs: 20, handshakeDeadlineMs: 4000 });
  const writes = startHandshaking(rpc, []);
  await sleep(60);
  const firstId = JSON.parse(writes[0]).id;
  rpc._onRecord({ type: "response", id: firstId, command: "get_state", success: true, data: { sessionId: "s2", isStreaming: true } });
  assert.equal(rpc.state, "streaming");
  rpc._rejectPending("test-end");
  rpc._clearHandshakeRetry();
});

test("T2 永不应答：到总截止才 kill 一次，随后按 close 语义计 1 次 crash 并重试", async () => {
  const rpc = makeRpc({ handshakeTimeoutMs: 40, handshakeRetryMs: 20, handshakeDeadlineMs: 150 });
  const killed = [];
  startHandshaking(rpc, killed);

  await sleep(120);
  assert.deepEqual(killed, [], "未到总截止不许杀");
  assert.equal(rpc.state, "starting");

  await sleep(180); // 越过总截止（150ms）
  assert.deepEqual(killed, ["SIGTERM"], `到总截止只杀一次（实际 ${JSON.stringify(killed)}）`);
  assert.equal(rpc.state, "starting", "kill 之后由 close 决定状态：此刻仍在等子进程退出");

  // 子进程真的退了 → 走既有崩溃计数 + 延迟重试
  rpc._onClose(null, "SIGTERM");
  assert.equal(rpc.state, "crashed");
  assert.equal(rpc.crashTimes.length, 1, "只计 1 次崩溃（不是每个重发各计一次）");
  assert.ok(rpc.restartTimer, "按 RESTART_DELAYS_MS 安排重试");
  clearTimeout(rpc.restartTimer);
  rpc.restartTimer = null;
  rpc._clearHandshakeRetry();
});

test("T3 启动中进程退出 → 立即计 crash（close 语义不回归）", async () => {
  const rpc = makeRpc({ handshakeTimeoutMs: 60, handshakeRetryMs: 20, handshakeDeadlineMs: 4000 });
  const writes = startHandshaking(rpc, []);
  const before = writes.length;
  rpc._onClose(1, null);
  assert.equal(rpc.state, "crashed");
  assert.equal(rpc.crashTimes.length, 1);
  assert.ok(rpc.restartTimer);
  // 进程没了：慢启动重发必须停（不许对着空 stdin 继续发）
  await sleep(80);
  assert.equal(writes.length, before, "close 之后不得再重发 get_state");
  clearTimeout(rpc.restartTimer);
  rpc.restartTimer = null;
});

test("慢启动重发也观测总截止：重发定时器到点时已超截止 → 直接 kill（不再发新的 get_state）", async () => {
  // 第一次超时（40ms）时还没到截止 → 安排重发；重发定时器（30ms 后 = 70ms）到点时已超截止 60ms
  const rpc = makeRpc({ handshakeTimeoutMs: 40, handshakeRetryMs: 30, handshakeDeadlineMs: 60 });
  const killed = [];
  const writes = startHandshaking(rpc, killed);
  await sleep(120);
  assert.deepEqual(killed, ["SIGTERM"]);
  assert.equal(writes.length, 1, "到截止后不得再发新的 get_state");
  rpc._clearHandshakeRetry();
});
