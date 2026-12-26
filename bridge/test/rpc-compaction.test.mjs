// Pi 自动/手动压缩期间：状态可见（compacting）、静默超时豁免、可中止，以及 EnginePool / wake-lock 保护
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PiRpc } from "../src/rpc.mjs";
import { Engine, EnginePool } from "../src/engines.mjs";
import { countActiveEngines } from "../src/wake-lock.mjs";
import { createFixture, startBridge, stopBridge, sleep, waitFor } from "./support/bridge-harness.mjs";

const sleepMs = sleep;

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

test("compaction_start → compacting；等待超过 3× 静默窗口不超时；compaction_end 恢复计时并回到 idle", async () => {
  const { rpc, logs } = makeRpc({ requestTimeoutMs: 100 });
  const states = [];
  rpc.on("state", (ev) => states.push(ev));
  const p = rpc.request("prompt", { message: "slow" }, { id: "compact-prompt" });

  rpc.noteEvent({ type: "compaction_start", reason: "auto" });
  assert.equal(rpc.state, "compacting");
  assert.equal(rpc.compacting, true);
  assert.equal(rpc.snapshot().compacting, true);
  assert.equal(events(logs, "pi_state").at(-1).fields.via, "compaction_start");

  await sleepMs(350);
  assert.equal(rpc._pending.size, 1, "压缩期间静默计时器必须暂停，不能超时");
  assert.equal(events(logs, "pi_request_timeout").length, 0);

  rpc.noteEvent({ type: "compaction_end", reason: "auto" });
  assert.equal(rpc.state, "idle");
  assert.equal(rpc.compacting, false);
  assert.equal(rpc.snapshot().compacting, false);
  assert.equal(events(logs, "pi_state").at(-1).fields.via, "compaction_end");
  assert.ok(states.some((s) => s.to === "compacting"));
  assert.ok(states.some((s) => s.to === "idle" && s.via === "compaction_end"));

  // 恢复后仍有完整窗口：不能立刻超时，随后按 inactivity 正常超时
  await sleepMs(50);
  assert.equal(rpc._pending.size, 1, "退出压缩后应重启完整静默窗口");
  await assert.rejects(p, (err) => err.code === "TIMEOUT");
  const timeoutLogs = events(logs, "pi_request_timeout");
  assert.equal(timeoutLogs.length, 1);
  assert.equal(timeoutLogs[0].fields.reason, "inactivity");
});

test("compaction_end aborted:true → 清掉内部 streaming 标记并回到 idle；正常完成保留 streaming 状态", async () => {
  const { rpc } = makeRpc({ requestTimeoutMs: 100 });
  rpc.noteEvent({ type: "agent_start" });
  assert.equal(rpc.state, "streaming");
  assert.equal(rpc._streaming, true);

  rpc.noteEvent({ type: "compaction_start", reason: "manual" });
  assert.equal(rpc.state, "compacting");
  rpc.noteEvent({ type: "compaction_end", reason: "manual", aborted: true });
  assert.equal(rpc._streaming, false, "aborted 必须清掉 streaming 标记");
  assert.equal(rpc.state, "idle");
  assert.equal(rpc.snapshot().compacting, false);

  // 正常完成：原先在跑的任务仍应回到 streaming
  const { rpc: rpc2 } = makeRpc({ requestTimeoutMs: 100 });
  rpc2.noteEvent({ type: "agent_start" });
  rpc2.noteEvent({ type: "compaction_start", reason: "auto" });
  rpc2.noteEvent({ type: "compaction_end", reason: "auto", aborted: false });
  assert.equal(rpc2._streaming, true);
  assert.equal(rpc2.state, "streaming");

  // aborted 同样恢复静默计时
  const { rpc: rpc3 } = makeRpc({ requestTimeoutMs: 100 });
  const p = rpc3.request("prompt", {}, { id: "aborted-resume" });
  rpc3.noteEvent({ type: "agent_start" });
  rpc3.noteEvent({ type: "compaction_start", reason: "manual" });
  await sleepMs(300);
  assert.equal(rpc3._pending.size, 1, "压缩期间不超时");
  rpc3.noteEvent({ type: "compaction_end", reason: "manual", aborted: true });
  assert.equal(rpc3.state, "idle");
  await assert.rejects(p, (err) => err.code === "TIMEOUT");
});

test("noteGetState：isCompacting 切换状态并同步暂停/恢复静默计时", async () => {
  const { rpc, logs } = makeRpc({ requestTimeoutMs: 100 });
  const p = rpc.request("prompt", { message: "hi" }, { id: "gs-prompt" });

  rpc.noteGetState({ isCompacting: true, isStreaming: false });
  assert.equal(rpc.state, "compacting");
  assert.equal(rpc.compacting, true);
  assert.equal(rpc._streaming, false);
  assert.equal(rpc.snapshot().compacting, true);
  assert.equal(events(logs, "pi_state").at(-1).fields.via, "get_state");
  assert.deepEqual(events(logs, "pi_state").at(-1).fields.isCompacting, true);

  await sleepMs(350);
  assert.equal(rpc._pending.size, 1, "get_state.isCompacting=true 必须暂停静默计时");
  assert.equal(events(logs, "pi_request_timeout").length, 0);

  rpc.noteGetState({ isCompacting: false, isStreaming: true });
  assert.equal(rpc.state, "streaming");
  assert.equal(rpc.compacting, false);
  assert.equal(rpc._streaming, true);
  await sleepMs(50);
  assert.equal(rpc._pending.size, 1, "退出压缩后应重启完整静默窗口");
  rpc._onRecord({ type: "response", id: "gs-prompt", command: "prompt", success: true, data: { disposition: "started" } });
  assert.deepEqual(await p, { disposition: "started" });

  // isCompacting=false, isStreaming=false → idle 并恢复计时
  const { rpc: rpc2 } = makeRpc({ requestTimeoutMs: 100 });
  const p2 = rpc2.request("prompt", {}, { id: "gs-idle" });
  rpc2.noteGetState({ isCompacting: true, isStreaming: true });
  assert.equal(rpc2.state, "compacting", "compacting 优先级高于 streaming");
  rpc2.noteGetState({ isCompacting: false, isStreaming: false });
  assert.equal(rpc2.state, "idle");
  await assert.rejects(p2, (err) => err.code === "TIMEOUT");
});

test("压缩期间 fixedTimeout 与 maxRequestTimeoutMs 绝对安全网仍有效", async () => {
  // ① fixedTimeout 不受压缩暂停影响
  const { rpc: rpcFixed, logs: logsFixed } = makeRpc({ requestTimeoutMs: 5000 });
  rpcFixed.noteEvent({ type: "compaction_start", reason: "auto" });
  const startedFixed = Date.now();
  const pFixed = rpcFixed.request("get_state", {}, { id: "fixed-in-compaction", timeoutMs: 120, fixedTimeout: true });
  await assert.rejects(pFixed, (err) => err.code === "TIMEOUT");
  assert.ok(Date.now() - startedFixed < 900, "fixedTimeout 应按时触发");
  const fixedLogs = events(logsFixed, "pi_request_timeout");
  assert.equal(fixedLogs.length, 1);
  assert.equal(fixedLogs[0].fields.reason, "fixed");
  assert.equal(rpcFixed.state, "compacting");

  // ② 普通请求的 maxRequestTimeoutMs 安全网仍会兜底
  const { rpc: rpcMax, logs: logsMax } = makeRpc({ requestTimeoutMs: 80, maxRequestTimeoutMs: 300 });
  rpcMax.noteEvent({ type: "compaction_start", reason: "auto" });
  const startedMax = Date.now();
  await assert.rejects(
    rpcMax.request("prompt", { message: "max" }, { id: "max-in-compaction" }),
    (err) => err.code === "TIMEOUT",
  );
  assert.ok(Date.now() - startedMax < 2000, "maxRequestTimeoutMs 应在合理时间兜底");
  const maxLogs = events(logsMax, "pi_request_timeout");
  assert.equal(maxLogs.length, 1);
  assert.equal(maxLogs[0].fields.reason, "max_timeout");
});

test("EnginePool 与 countActiveEngines 将 compacting 视同运行中（受 maxPinMs 上限约束）", async () => {
  let clock = 1000;
  const rpc = {
    state: "compacting",
    lastGetState: { sessionFile: null, sessionId: null },
    snapshot: () => ({ pid: 2001, state: rpc.state, starting: false, startingMs: 0, compacting: rpc.state === "compacting" }),
    stop: async () => {
      rpc.state = "stopping";
    },
  };
  const pool = new EnginePool({
    max: 2,
    idlePolicy: "timed",
    idleMs: 1000,
    detachIdleMs: 1000,
    maxPinMs: 120000,
    now: () => clock,
    log: () => {},
    create: (clientId) => {
      const engine = new Engine({ id: clientId, owner: clientId, now: clock, rpc });
      engine.extra = { sseClients: new Set(), pendingExtDialogs: new Map(), cwd: "/x", claim: null };
      return engine;
    },
  });
  const engine = pool.getOrCreate("compact-engine");
  engine.noteStreaming(clock);
  engine.lastSeenAt = clock;
  engine.detachedAt = clock;

  // 早超过 idleMs / detachIdleMs，但 compacting 仍视为运行中，不回收
  clock += 60000;
  assert.equal(pool.isDetachedExpired(engine, clock), false, "compacting 不应被 detach 空闲回收");
  assert.equal(pool.isAlive(engine, clock), true);
  assert.deepEqual(pool.sweep(clock), []);
  assert.equal(pool.get("compact-engine"), engine);

  // 超过 maxPinMs 上限仍必须回收（pin-expired）
  clock += 60001;
  assert.equal(pool.isAlive(engine, clock), false);
  assert.deepEqual(pool.sweep(clock), ["compact-engine"]);
  assert.equal(pool.get("compact-engine"), null);
  await new Promise((r) => setImmediate(r));
  assert.equal(rpc.state, "stopping");

  assert.equal(countActiveEngines([]), 0);
  assert.equal(countActiveEngines([{ state: "compacting", busy: false }]), 1);
  assert.equal(
    countActiveEngines([
      { state: "compacting", busy: false },
      { state: "streaming", busy: false },
      { state: "idle", busy: false },
      { state: "idle", busy: true },
    ]),
    3,
  );
});

test("桥接集成：压缩期间 health 暴露 compacting、prompt 409 COMPACTING、abort 可中止且不 504", { timeout: 120000 }, async () => {
  const COMPACT_FAKE_PI = `"use strict";
const readline = require("node:readline");
let isCompacting = false;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reply = (msg, data) => send({ type: "response", id: msg.id, command: msg.type, success: true, data });
const state = () => ({
  sessionId: "compact-fake",
  sessionFile: null,
  cwd: process.cwd(),
  isStreaming: false,
  isCompacting,
  thinkingLevel: "off",
  model: { provider: "fake", id: "fake-default", name: "Fake Default" },
});
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg.id === "undefined") return;
  switch (msg.type) {
    case "get_state":
      return reply(msg, state());
    case "compact":
      isCompacting = true;
      send({ type: "compaction_start", reason: "manual" });
      return reply(msg, { ok: true });
    case "abort":
      isCompacting = false;
      send({ type: "compaction_end", reason: "manual", aborted: true });
      return reply(msg, { ok: true });
    default:
      return reply(msg, {});
  }
});
`;

  const fixture = createFixture("pi-shell-compaction");
  const cliPath = path.join(
    fixture.agentDir, "install", "releases", "1.5.0", "node_modules", "@earendil-works", "pi-coding-agent", "cli.js",
  );
  fs.writeFileSync(cliPath, COMPACT_FAKE_PI, "utf8");

  const bridge = await startBridge(fixture, {
    portBase: 8290,
    env: {
      PI_SHELL_LAST_SESSIONS_FILE: path.join(fixture.root, "last-sessions.json"),
      PI_SHELL_WAKE_LOCK: "0",
    },
  });
  assert.equal(bridge.ready.ok, true, `桥未就绪：${bridge.stderr().slice(0, 500)}`);

  const api = async (pathname, { method = "GET", body } = {}) => {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`http://127.0.0.1:${bridge.port}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  };

  try {
    // 触发 /compact（内置命令），fake pi 发射 compaction_start 且 get_state 返回 isCompacting=true
    const compact = await api("/api/prompt", { method: "POST", body: { message: "/compact" } });
    assert.equal(compact.status, 200, `触发 /compact 应 200：${compact.text.slice(0, 300)}`);

    const compactingHealth = await waitFor(async () => {
      const res = await api("/api/health");
      return { ok: res.json?.pi?.compacting === true && res.json?.pi?.state === "compacting", json: res.json };
    }, { ms: 15000, step: 100 });
    assert.equal(compactingHealth.ok, true, `health 应暴露 compacting：${JSON.stringify(compactingHealth.json?.pi)}`);
    assert.equal(compactingHealth.json.pi.compacting, true);
    assert.equal(compactingHealth.json.pi.state, "compacting");

    // 压缩期间普通 prompt 直接 409 COMPACTING，不把 doomed prompt 丢给 Pi
    const prompt = await api("/api/prompt", { method: "POST", body: { message: "hello" } });
    assert.equal(prompt.status, 409, `压缩期间 prompt 应 409：${prompt.text.slice(0, 300)}`);
    assert.equal(prompt.json?.error?.code, "COMPACTING");
    assert.match(String(prompt.json?.error?.message), /压缩上下文/);

    // 压缩期间新建会话同样 409 CONFLICT
    const created = await api("/api/session/new", { method: "POST", body: {} });
    assert.equal(created.status, 409, `压缩期间新建会话应 409：${created.text.slice(0, 300)}`);
    assert.equal(created.json?.error?.code, "CONFLICT");

    // abort 可中止压缩，实测 200 / 不触发 504
    const aborted = await api("/api/abort", { method: "POST", body: {} });
    assert.notEqual(aborted.status, 504, "abort 不得触发 504");
    assert.equal(aborted.status, 200, `abort 应 200：${aborted.text.slice(0, 300)}`);
    assert.equal(aborted.json?.ok, true);

    const afterAbort = await waitFor(async () => {
      const res = await api("/api/health");
      return {
        ok: res.json?.pi?.compacting === false && res.json?.pi?.state === "idle",
        json: res.json,
      };
    }, { ms: 15000, step: 100 });
    assert.equal(afterAbort.ok, true, `abort 后应回到 idle：${JSON.stringify(afterAbort.json?.pi)}`);
    assert.equal(afterAbort.json.pi.compacting, false);
    const logText = fs.existsSync(fixture.logFile) ? fs.readFileSync(fixture.logFile, "utf8") : "";
    assert.doesNotMatch(logText, /\|pi_request_timeout\|/, "abort 不应因固定超时被误判超时");
  } finally {
    await stopBridge(bridge.child);
    await fsp.rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
