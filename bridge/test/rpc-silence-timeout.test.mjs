// v1.7.1 单测：活跃度静默超时 + 扩展对话框豁免 + 迟到回执对账 + 绝对安全网 + 握手固定超时
// 全部用可控短超时（毫秒级），不真 spawn pi、不 sleep(30000)。
import test from "node:test";
import assert from "node:assert/strict";
import {
  PiRpc,
  REQUEST_TIMEOUT_MS,
  MAX_REQUEST_TIMEOUT_MS,
  HANDSHAKE_TIMEOUT_MS,
} from "../src/rpc.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 假子进程：只记录写入，不真起进程 */
function attachFakeChild(rpc) {
  const writes = [];
  const stdin = {
    writable: true,
    write(buf) {
      writes.push(buf);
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
    kill() {},
  };
  return writes;
}

/** 收集结构化日志（只断言事件名与字段，不碰真实日志文件） */
function makeRpc(overrides = {}) {
  const logs = [];
  const rpc = new PiRpc({
    cliPath: "C:/fake/cli.js",
    agentDir: "C:/fake/agent",
    installDir: "C:/fake/install",
    workspaceCwd: "C:/fake",
    log: (level, event, fields) => logs.push({ level, event, fields: fields ?? {} }),
    ...overrides,
  });
  attachFakeChild(rpc);
  return { rpc, logs };
}

const events = (logs, name) => logs.filter((l) => l.event === name);

test("常量：静默窗口 30s / 绝对上限 1h / 握手 15s", () => {
  assert.equal(REQUEST_TIMEOUT_MS, 30000);
  assert.equal(MAX_REQUEST_TIMEOUT_MS, 3600000);
  assert.equal(HANDSHAKE_TIMEOUT_MS, 15000);
  const { rpc } = makeRpc();
  assert.equal(rpc.requestTimeoutMs, REQUEST_TIMEOUT_MS);
  assert.equal(rpc.maxRequestTimeoutMs, MAX_REQUEST_TIMEOUT_MS);
});

test("活跃保活：持续 pi 事件 / stdout 数据超过 3× 窗口 → 不超时并最终 resolve", async () => {
  const { rpc, logs } = makeRpc({ requestTimeoutMs: 120 });
  const p = rpc.request("get_state", {}, { id: "keep" });

  // 400ms > 3×120ms：每 50ms 来一次活动，记录与 stdout 交替
  for (let i = 0; i < 8; i += 1) {
    await sleep(50);
    if (i % 2 === 0) rpc._onRecord({ type: "message_update", assistantMessageEvent: { type: "text_delta" } });
    else rpc._onRecord({ type: "extension_ui_request", method: "notify", id: `n${i}` });
  }
  assert.equal(rpc._pending.size, 1, "有活动就不能判超时");
  assert.match(String(rpc.lastActivitySource), /^record:/, "最近活跃来源应是刚解析的记录");
  rpc._onRecord({ type: "response", id: "keep", command: "get_state", success: true, data: { sessionId: "s1" } });
  assert.deepEqual(await p, { sessionId: "s1" });
  assert.equal(events(logs, "pi_request_timeout").length, 0);
  assert.equal(rpc.lastActivitySource, "response:get_state");
});

test("stdout 数据块同样保活：50ms 一条数据超过 3× 窗口也不超时", async () => {
  const { rpc } = makeRpc({ requestTimeoutMs: 120 });
  const pushed = [];
  rpc._decoder = { push: (chunk) => pushed.push(chunk) };
  const p = rpc.request("get_state", {}, { id: "stdout-keep" });
  for (let i = 0; i < 8; i += 1) {
    await sleep(50);
    rpc._onStdoutData(`{"type":"message_update","i":${i}}
`);
  }
  assert.equal(rpc._pending.size, 1, "stdout 有数据就不能判超时");
  assert.equal(rpc.lastActivitySource, "stdout");
  assert.equal(pushed.length, 8, "stdout 数据仍要进解码器");
  rpc._onRecord({ type: "response", id: "stdout-keep", command: "get_state", success: true, data: {} });
  assert.deepEqual(await p, {});
});

test("交互对话框豁免：confirm 挂起超过 3× 窗口不超时；notify 不无限暂停计时", async () => {
  // ① confirm 弹窗挂着 → 静默计时暂停
  const { rpc } = makeRpc({ requestTimeoutMs: 120 });
  const p = rpc.request("prompt", { message: "/select-demo" }, { id: "ui-req" });
  let settled = false;
  p.then(() => {
    settled = true;
  }).catch(() => {
    settled = true;
  });
  rpc._onRecord({ type: "extension_ui_request", id: "ui1", method: "confirm", title: "继续？" });
  await sleep(400);
  assert.equal(settled, false, "等用户点弹窗期间不得假超时");
  assert.equal(rpc._pending.size, 1);
  // 回执 + 真实响应 → 正常 resolve
  assert.equal(rpc.sendUiResponse("ui1", { confirmed: true }), true);
  assert.equal(rpc._openUiRequests.size, 0);
  rpc._onRecord({ type: "response", id: "ui-req", command: "prompt", success: true, data: { disposition: "handled" } });
  assert.deepEqual(await p, { disposition: "handled" });

  // ② 纯通知 notify 只算活跃度，不挂起计时 → 沉默后照样超时
  const { rpc: rpc2, logs } = makeRpc({ requestTimeoutMs: 120 });
  const p2 = rpc2.request("get_state", {}, { id: "notify-req" });
  rpc2._onRecord({ type: "extension_ui_request", id: "n1", method: "notify", text: "hi" });
  assert.equal(rpc2._openUiRequests.size, 0, "notify 不进挂起集合");
  await assert.rejects(p2, (err) => err.code === "TIMEOUT");
  assert.equal(events(logs, "pi_request_timeout")[0].fields.reason, "inactivity");
});

test("真实静默超时：无任何活动且无弹窗 → 在窗口附近精准 reject TIMEOUT", async () => {
  const { rpc, logs } = makeRpc({ requestTimeoutMs: 120 });
  const started = Date.now();
  const p = rpc.request("get_state", {}, { id: "quiet" });
  await assert.rejects(p, (err) => err.code === "TIMEOUT");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 100 && elapsed < 1000, `超时应在 120ms 附近（实际 ${elapsed}ms）`);
  assert.equal(rpc._pending.size, 0);
  const timeoutLogs = events(logs, "pi_request_timeout");
  assert.equal(timeoutLogs.length, 1);
  assert.equal(timeoutLogs[0].fields.reason, "inactivity");
  assert.equal(timeoutLogs[0].fields.id, "quiet");
  assert.equal(timeoutLogs[0].fields.type, "get_state");
  assert.ok(rpc._timedOut.has("quiet"), "超时请求必须登记进迟到对账表");
});

test("迟到回执对账：prompt/get_state 自动校准状态 + late_response 事件（不再 unmatched）", async () => {
  const { rpc, logs } = makeRpc({ requestTimeoutMs: 60 });
  const late = [];
  rpc.on("late_response", (ev) => late.push(ev));

  // ① prompt 迟到：disposition=started → streaming
  const p1 = rpc.request("prompt", { message: "hi" }, { id: "p-late" });
  await assert.rejects(p1, (err) => err.code === "TIMEOUT");
  rpc._onRecord({ type: "response", id: "p-late", command: "prompt", success: true, data: { disposition: "started" } });
  assert.equal(rpc.state, "streaming", "prompt 迟到回执必须校准引擎状态");
  assert.equal(late.length, 1);
  assert.equal(late[0].success, true);
  assert.equal(late[0].type, "prompt");
  assert.ok(late[0].lateMs >= 0);
  assert.ok(events(logs, "pi_response_late_reconciled").length === 1);
  assert.equal(events(logs, "pi_response_unmatched").length, 0);
  assert.equal(rpc._timedOut.size, 0, "对账后必须从迟到表移除");

  // ② get_state 迟到：lastGetState 被校准
  const p2 = rpc.request("get_state", {}, { id: "g-late" });
  await assert.rejects(p2, (err) => err.code === "TIMEOUT");
  rpc._onRecord({ type: "response", id: "g-late", command: "get_state", success: true, data: { isStreaming: false, sessionId: "s-late" } });
  assert.equal(rpc.lastGetState.sessionId, "s-late");
  assert.equal(rpc.state, "idle");
  assert.equal(late.length, 2);

  // ③ 完全陌生的 id 才落回 unmatched
  rpc._onRecord({ type: "response", id: "who-knows", command: "get_state", success: true, data: {} });
  assert.equal(events(logs, "pi_response_unmatched").length, 1);
  assert.equal(events(logs, "pi_response_unmatched")[0].fields.id, "who-knows");
});

test("迟到回执：失败回执只对账不校准（success=false 不改状态）", async () => {
  const { rpc, logs } = makeRpc({ requestTimeoutMs: 40 });
  const late = [];
  rpc.on("late_response", (ev) => late.push(ev));
  const p = rpc.request("prompt", {}, { id: "p-fail" });
  await assert.rejects(p, (err) => err.code === "TIMEOUT");
  const before = rpc.state;
  rpc._onRecord({ type: "response", id: "p-fail", command: "prompt", success: false, error: "boom" });
  assert.equal(late.length, 1);
  assert.equal(late[0].success, false);
  assert.equal(late[0].error, "boom");
  assert.equal(rpc.state, before, "失败回执不得改状态");
  assert.equal(events(logs, "pi_response_late_reconciled")[0].fields.success, false);
});

test("绝对安全网：持续活跃但超过 maxRequestTimeoutMs → TIMEOUT(reason=max_timeout)", async () => {
  const { rpc, logs } = makeRpc({ requestTimeoutMs: 80, maxRequestTimeoutMs: 300 });
  const p = rpc.request("get_state", {}, { id: "max" });
  // 一直有活动，静默计时永远不触发；安全网必须兜住死锁
  const touch = setInterval(() => rpc._onRecord({ type: "message_update" }), 30);
  try {
    await assert.rejects(p, (err) => err.code === "TIMEOUT");
  } finally {
    clearInterval(touch);
  }
  const timeoutLogs = events(logs, "pi_request_timeout");
  assert.equal(timeoutLogs.length, 1);
  assert.equal(timeoutLogs[0].fields.reason, "max_timeout");
  assert.equal(timeoutLogs[0].fields.id, "max");
  assert.ok(rpc._timedOut.has("max"));
});

test("握手固定超时：fixedTimeout 不受持续噪声延后", async () => {
  const { rpc, logs } = makeRpc({ requestTimeoutMs: 5000 });
  const p = rpc.request("get_state", {}, { id: "hs", timeoutMs: 100, fixedTimeout: true });
  const noise = setInterval(() => rpc._onRecord({ type: "message_update" }), 20);
  const started = Date.now();
  try {
    await assert.rejects(p, (err) => err.code === "TIMEOUT");
  } finally {
    clearInterval(noise);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 900, `固定窗口不得被噪声延长（实际 ${elapsed}ms）`);
  const timeoutLogs = events(logs, "pi_request_timeout");
  assert.equal(timeoutLogs.length, 1);
  assert.equal(timeoutLogs[0].fields.reason, "fixed");
});

test("对话框关闭时集合归零 → 在途请求按完整窗口重新计时（不立即超时）", async () => {
  const { rpc } = makeRpc({ requestTimeoutMs: 150 });
  const p = rpc.request("get_state", {}, { id: "resume" });
  rpc._onRecord({ type: "extension_ui_request", id: "u1", method: "input" });
  await sleep(200); // 早已超过窗口，但被弹窗暂停
  assert.equal(rpc._pending.size, 1);
  rpc.sendUiResponse("u1", { value: "ok" });
  // 恢复计时后还应有一整个窗口（150ms）可用
  await sleep(60);
  assert.equal(rpc._pending.size, 1, "恢复后不得立刻超时");
  rpc._onRecord({ type: "response", id: "resume", command: "get_state", success: true, data: { ok: 1 } });
  assert.deepEqual(await p, { ok: 1 });
});