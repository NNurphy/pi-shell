// 回归测试：旧会话中跨目录/同目录新建会话不得被并发 /api/session/open 或自动恢复劫持回旧会话
//
// 复现事故：
//   1) 用户在 projA 旧会话里点击「新会话」切到 projB；
//   2) 桥端 restartEngineForCwd 重启新 pi，新 pi 进入 idle 时广播 bridge_state；
//   3) 若 bridge_state 未标 restarting: true 或 handleSessionOpen 未在重启+new_session 期间拦截，
//      前端自动恢复会并发发 POST /api/session/open(旧会话)，与 new_session 撞车并在 new_session 返回后
//      把引擎静默切回 projA 旧会话，导致聊天区显示「新会话 · projB」而实际在跑 projA 旧会话。
//   4) 同目录新建会话若撞上在途 slow switch_session，也必须串行化并作废旧 attachToken。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ENTRY = path.resolve(HERE, "..", "src", "index.mjs");
const COLUMN_JS = path.resolve(HERE, "..", "..", "web", "src", "column.js");

const FAKE_PI = `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

let runtimeCwd = process.cwd();
let sessionFile = null;
let sessionId = "fake-boot-" + process.pid;
let seq = 0;
const NEW_DELAY = Number(process.env.FAKE_NEW_DELAY_MS || 0);
const SWITCH_DELAY = Number(process.env.FAKE_SWITCH_DELAY_MS || 0);

function headerOf(file) {
  try {
    const first = fs.readFileSync(file, "utf8").split("\\n")[0];
    const header = JSON.parse(first);
    return { cwd: typeof header.cwd === "string" ? header.cwd : null, id: header.id || null };
  } catch {
    return { cwd: null, id: null };
  }
}

function state() {
  return {
    sessionId,
    sessionFile,
    cwd: runtimeCwd,
    isStreaming: false,
    thinkingLevel: "off",
    model: { provider: "fake", id: "fake-default", name: "Fake Default" },
  };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg.id === "undefined") return;
  const reply = (data) => process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: msg.type, success: true, data }) + "\\n");
  switch (msg.type) {
    case "get_state":
      return reply(state());
    case "get_entries":
      return reply({ entries: [], leafId: null });
    case "switch_session": {
      const doSwitch = () => {
        const file = path.resolve(String(msg.sessionPath));
        const header = headerOf(file);
        if (header.cwd) runtimeCwd = header.cwd;
        sessionFile = file;
        sessionId = header.id || "fake-switched";
        reply({ cancelled: false });
      };
      if (SWITCH_DELAY > 0) setTimeout(doSwitch, SWITCH_DELAY);
      else doSwitch();
      return;
    }
    case "new_session": {
      const doNew = () => {
        sessionFile = null;
        sessionId = "fake-new-" + process.pid + "-" + ++seq;
        reply({ cancelled: false });
      };
      if (NEW_DELAY > 0) setTimeout(doNew, NEW_DELAY);
      else doNew();
      return;
    }
    default:
      return reply({});
  }
});
`;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (p) => String(p || "").replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();

async function waitFor(fn, { ms = 15000, step = 50 } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < ms) {
    last = await fn();
    if (last?.ok) return last;
    await sleep(step);
  }
  return last ?? { ok: false };
}

function buildFixture(tag) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pi-shell-new-race-${tag}-`)));
  const agentDir = path.join(root, "agent");
  const pkgDir = path.join(agentDir, "install", "releases", "1.5.0", "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "install", "current-version"), "1.5.0\n", "utf8");
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "pi-coding-agent", version: "1.5.0", bin: { pi: "cli.js" } }, null, 2),
    "utf8",
  );
  fs.writeFileSync(path.join(pkgDir, "cli.js"), FAKE_PI, "utf8");
  fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }, null, 2), "utf8");

  const projA = path.join(root, "proj-a");
  const projB = path.join(root, "proj-b");
  const sessionsDir = path.join(root, "sessions");
  const dirA = path.join(sessionsDir, "--fixture-proj-a--");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(dirA, { recursive: true });

  const oldSessionId = "01a2aaaa-1111-2222-3333-444444444444";
  const oldSessionFile = path.join(dirA, `${oldSessionId}.jsonl`);
  fs.writeFileSync(
    oldSessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: oldSessionId, timestamp: 1762300000000, cwd: projA }),
      JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: 1762300001000, message: { role: "user", content: "projA 旧会话" } }),
    ].join("\n") + "\n",
    "utf8",
  );

  const mcpShellConfig = path.join(root, "pi-shell-mcp.json");
  fs.writeFileSync(mcpShellConfig, JSON.stringify({ default: [], rules: [] }, null, 2), "utf8");
  const logFile = path.join(root, "logs", "bridge.log");
  return { root, agentDir, projA, projB, sessionsDir, oldSessionId, oldSessionFile, mcpShellConfig, logFile };
}

async function startBridge(tag, env = {}) {
  const fixture = buildFixture(tag);
  const port = await freePort();
  let stderrText = "";
  const child = spawn(process.execPath, [BRIDGE_ENTRY], {
    cwd: fixture.root,
    env: {
      ...process.env,
      PI_SHELL_PORT: String(port),
      PI_SHELL_AGENT_DIR: fixture.agentDir,
      PI_SHELL_SESSIONS_DIR: fixture.sessionsDir,
      PI_SHELL_AGENT_SESSIONS_DIR: "",
      PI_SHELL_MCP_CONFIG: fixture.mcpShellConfig,
      PI_SHELL_ORIGINS_FILE: path.join(fixture.root, "sessions-origins.json"),
      PI_SHELL_LOG_DIR: path.join(fixture.root, "logs"),
      PI_SHELL_LOG_FILE: fixture.logFile,
      PI_SHELL_CWD: fixture.projA,
      PI_SHELL_MAX_ENGINES: "4",
      PI_SHELL_PI_BIN: "",
      PI_SHELL_ATTACH_SETTLE_MS: "20",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { if (stderrText.length < 4000) stderrText += chunk; });

  const api = async (pathname, { method = "GET", client = null, body } = {}) => {
    const headers = {};
    if (client) headers["x-pi-shell-client"] = client;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };

  const ready = await waitFor(async () => {
    try {
      const r = await api("/api/health", { client: "boot" });
      return { ok: r.status === 200 && r.json?.pi?.state === "idle", r };
    } catch { return { ok: false }; }
  }, { ms: 20000 });
  assert.equal(ready.ok, true, `bridge 未就绪: ${stderrText}`);

  const stop = async () => {
    if (child.exitCode === null) {
      child.kill();
      await waitFor(async () => ({ ok: child.exitCode !== null }), { ms: 5000 });
    }
    await fsp.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
  };

  return { port, fixture, api, stop };
}

function connectSse(port, client) {
  const frames = [];
  const ac = new AbortController();
  const waiters = [];
  const done = (async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/events?client=${encodeURIComponent(client)}`, { signal: ac.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done: eof } = await reader.read();
      if (eof) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = chunk.split(/\r?\n/).find((l) => l.startsWith("data:"));
        if (!dataLine) continue;
        try {
          const obj = JSON.parse(dataLine.slice(5).trim());
          frames.push(obj);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (waiters[i].pred(obj)) {
              const w = waiters.splice(i, 1)[0];
              clearTimeout(w.timer);
              w.resolve(obj);
            }
          }
        } catch {}
      }
    }
  })().catch(() => {});

  const waitFrame = (pred, timeoutMs = 10000) => {
    const existing = frames.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const w = {
        pred,
        resolve,
        timer: setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error("SSE waitFrame timeout"));
        }, timeoutMs),
      };
      waiters.push(w);
    });
  };

  const close = () => {
    ac.abort();
    return done;
  };
  return { frames, waitFrame, close };
}

test("跨目录新建会话期间：bridge_state 标 restarting=true 且拒绝并发旧会话 open，不会劫持回旧会话", async () => {
  const env = await startBridge("cross-cwd", { FAKE_NEW_DELAY_MS: "250" });
  const client = "tab-cross-cwd#c1";
  const sse = connectSse(env.port, client);
  try {
    // 1. 先打开并附着到 projA 的旧会话
    await sse.waitFrame((f) => f.type === "bridge_state" && f.pi?.state === "idle");
    const opened = await env.api("/api/session/open", {
      method: "POST",
      client,
      body: { path: env.fixture.oldSessionFile },
    });
    assert.equal(opened.status, 200);
    await sse.waitFrame((f) => f.type === "session_attached" && f.sessionId === env.fixture.oldSessionId);

    // 2. 发起跨目录新建会话（projA → projB），并监听中途新 pi 进入 idle 的 bridge_state
    const startIdx = sse.frames.length;
    const newPromise = env.api("/api/session/new", {
      method: "POST",
      client,
      body: { cwd: env.fixture.projB },
    });

    // 等新 pi 握手完成进入 idle（此时 new_session 仍在 250ms 延迟中）
    const midIdle = await sse.waitFrame(
      (f) => sse.frames.indexOf(f) >= startIdx && f.type === "bridge_state" && f.to === "idle" && f.from === "starting",
      15000,
    );
    assert.equal(midIdle.restarting, true, "跨目录重启中途的新 pi idle 帧必须携带 restarting: true");

    // 3. 模拟竞态客户端在此瞬间立刻发 POST /api/session/open 重新打开旧会话
    const racingOpen = await env.api("/api/session/open", {
      method: "POST",
      client,
      body: { path: env.fixture.oldSessionFile },
    });
    assert.equal(racingOpen.status, 503, "重启与新建会话期间并发 /api/session/open 必须返回 503 拦截");
    assert.equal(racingOpen.json?.error?.code, "PI_NOT_READY");

    // 4. 新会话正常返回，且后续不会被旧会话静默劫持回去
    const created = await newPromise;
    assert.equal(created.status, 200, `POST /api/session/new 失败: ${created.text}`);
    assert.equal(norm(created.json?.cwd), norm(env.fixture.projB));
    assert.ok(created.json?.sessionId && created.json.sessionId !== env.fixture.oldSessionId);

    const postIdle = await sse.waitFrame(
      (f) => sse.frames.indexOf(f) > sse.frames.indexOf(midIdle) && f.type === "bridge_state" && f.restarting === false,
      5000,
    );
    assert.equal(postIdle.restarting, false);
    assert.equal(postIdle.session?.sessionId, created.json.sessionId);

    await sleep(300);
    const view = await env.api("/api/session/view", { client });
    assert.equal(view.status, 200);
    assert.equal(norm(view.json?.cwd), norm(env.fixture.projB), "引擎 cwd 不得漂移回 projA");
    assert.equal(view.json?.sessionFile, null, "新建空会话的 sessionFile 不得被旧会话路径覆盖");
    const lastBridgeState = [...sse.frames].reverse().find((f) => f.type === "bridge_state");
    assert.equal(lastBridgeState?.session?.sessionId, created.json.sessionId, "最新 bridge_state 的 sessionId 不得被劫持回旧会话");
    const strayAttach = sse.frames.slice(startIdx).find((f) => f.type === "session_attached" && f.sessionId === env.fixture.oldSessionId);
    assert.equal(strayAttach, undefined, "新建会话后不得出现旧会话的 session_attached");

    const list = await env.api("/api/sessions?include=test", { client });
    const allSessions = (list.json?.groups || []).flatMap((g) => g.sessions || []);
    const oldItem = allSessions.find((s) => s.id === env.fixture.oldSessionId);
    assert.ok(oldItem, "旧会话仍应在列表中");
    assert.notEqual(oldItem.openIn, "this", "旧会话不得仍标记为本壳打开");
    assert.notEqual(oldItem.isCurrent, true, "旧会话不得仍标记为当前会话");
  } finally {
    await sse.close();
    await env.stop();
  }
});

test("同目录新建会话撞上在途 slow switch_session：必须串行化并作废旧 switch，最终落在新会话", async () => {
  const env = await startBridge("same-cwd", { FAKE_SWITCH_DELAY_MS: "250" });
  const client = "tab-same-cwd#c1";
  const sse = connectSse(env.port, client);
  try {
    await sse.waitFrame((f) => f.type === "bridge_state" && f.pi?.state === "idle");

    // 1. 打开旧会话（attach 异步进行，switch_session 耗时 250ms）
    const opened = await env.api("/api/session/open", {
      method: "POST",
      client,
      body: { path: env.fixture.oldSessionFile },
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.json?.attach, "pending");

    // 等 settle(20ms) 过掉让 switch_session 进入 inFlight，再立即发同目录 new_session
    await sleep(60);
    const created = await env.api("/api/session/new", {
      method: "POST",
      client,
      body: { cwd: env.fixture.projA },
    });
    assert.equal(created.status, 200, `同目录 new_session 失败: ${created.text}`);
    assert.ok(created.json?.sessionId && created.json.sessionId !== env.fixture.oldSessionId);

    await sleep(350);
    const view = await env.api("/api/session/view", { client });
    assert.equal(view.status, 200);
    assert.equal(view.json?.sessionFile, null, "旧 switch_session 不得晚到覆盖新会话的 sessionFile");
    const lastBridgeState = [...sse.frames].reverse().find((f) => f.type === "bridge_state");
    assert.equal(lastBridgeState?.session?.sessionId, created.json.sessionId, "旧 switch_session 不得晚到覆盖新会话");

    const strayAttach = sse.frames.find((f) => f.type === "session_attached" && f.sessionId === env.fixture.oldSessionId);
    assert.equal(strayAttach, undefined, "被作废的旧 switch_session 不得广播 session_attached");
  } finally {
    await sse.close();
    await env.stop();
  }
});

test("前端 column.js 竞态防护契约：cwdPending/engineRestarting 禁自动恢复 + 拦截漂移发送", () => {
  const src = fs.readFileSync(COLUMN_JS, "utf8");
  assert.match(src, /const needsRestore = \(\) => Boolean\([\s\S]*?!c\.cwdPending[\s\S]*?!c\.engineRestarting/, "needsRestore 必须检查 !c.cwdPending 与 !c.engineRestarting");
  assert.match(src, /function maybeAutoRestore\(reason\)\s*\{\s*if\s*\(c\.cwdPending \|\| c\.engineRestarting/, "maybeAutoRestore 必须在 cwdPending/engineRestarting 时短路");
  assert.match(src, /c\.engineRestarting = frame\.restarting === true;/, "bridge_state 必须同步 engineRestarting");
  assert.match(src, /if \(!c\.sessionId && !c\.sessionPath && c\.bridgeDriftFile\)/, "空新会话遇到后端漂移必须拦截发送");
  assert.match(src, /shell\.list\.setCurrent\(null\);\s*void shell\.list\.load\(undefined, \{ silent: true \}\);/, "新建会话后必须静默刷新侧栏列表以清除旧会话「本壳打开」标记");
});
