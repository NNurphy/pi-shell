// #87 单测：资源列表标题取自定义标题（#49 同源）+ cwd/sseCount 事实
//
// 做法：起真实桥（bridge/src/index.mjs），pi 子进程换成夹具里的假 RPC CLI（零真模型、零真实会话）。
// 断言口径全部来自 GET /api/engines/stats 的真实输出（不是内部实现细节）：
//   1) 未命名 → .jsonl 首条 user 消息摘要，isCustomTitle=false
//   2) POST /api/sessions/title 命名 → 自定义标题，isCustomTitle=true
//   3) 清空标题 → 回落到摘要
//   4) fake pi 主动隐藏 get_state.sessionFile（模拟刚 attach / 恢复中）→ 仍按 claimedSessionFile 命中自定义标题
//   5) 每行带 cwd（= 会话 header 的 cwd）与 sseCount（无 SSE=0，连着 SSE>0）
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

const SUMMARY_TITLE = "夹具会话摘要";
const CUSTOM_TITLE = "自定义标题（#87）";

// 假 pi：只实现桥用到的 RPC 命令。文件名含 "hidden" 时 get_state 不带 sessionFile ——
// 复现「刚 attach / 恢复中，rpc.lastGetState.sessionFile 还是空，只有桥侧 claim 占位」。
const FAKE_PI = `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

let runtimeCwd = process.cwd();
let sessionFile = null;
let sessionId = "fake-session-0";
let hideSessionFile = false;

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
    sessionFile: hideSessionFile ? null : sessionFile,
    cwd: runtimeCwd,
    isStreaming: false,
    thinkingLevel: "off",
    model: { provider: "fake", id: "fake-1", name: "Fake" },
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
      const file = path.resolve(String(msg.sessionPath));
      const header = headerOf(file);
      if (header.cwd) runtimeCwd = header.cwd;
      sessionFile = file;
      hideSessionFile = /hidden/.test(path.basename(file));
      sessionId = header.id || "fake-session-switched";
      return reply({ cancelled: false });
    }
    case "new_session":
      sessionFile = null;
      hideSessionFile = false;
      sessionId = "fake-session-new";
      return reply({ cancelled: false });
    default:
      return reply({});
  }
});
`;

let tmpRoot = "";
let paths = null;
let port = 0;
let child = null;
let stderrText = "";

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

function writeSessionFile(file, sessionId) {
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: 1762300000000,
    cwd: paths.project,
  };
  const user = {
    type: "message",
    id: "e1",
    parentId: null,
    timestamp: 1762300001000,
    message: { role: "user", content: SUMMARY_TITLE },
  };
  fs.writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(user)}\n`, "utf8");
  return file;
}

function buildFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-engine-stats-")));
  const agentDir = path.join(root, "agent");
  const pkgDir = path.join(
    agentDir,
    "install",
    "releases",
    "1.5.0",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "install", "current-version"), "1.5.0\n", "utf8");
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "pi-coding-agent", version: "1.5.0", bin: { pi: "cli.js" } }, null, 2),
    "utf8",
  );
  fs.writeFileSync(path.join(pkgDir, "cli.js"), FAKE_PI, "utf8");
  fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }, null, 2), "utf8");

  const project = path.join(root, "proj");
  const sessionsDir = path.join(root, "sessions");
  const sessionDir = path.join(sessionsDir, "--fixture-proj--");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });

  const mcpShellConfig = path.join(root, "pi-shell-mcp.json");
  fs.writeFileSync(mcpShellConfig, JSON.stringify({ default: [], rules: [] }, null, 2), "utf8");

  return {
    root,
    agentDir,
    project,
    sessionsDir,
    sessionDir,
    normalFile: path.join(sessionDir, "normal-session.jsonl"),
    hiddenFile: path.join(sessionDir, "hidden-session.jsonl"),
    mcpShellConfig,
  };
}

async function api(pathname, { method = "GET", client = null, body } = {}) {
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
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

async function waitFor(fn, { ms = 20000, step = 100 } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < ms) {
    last = await fn();
    if (last?.ok) return last;
    await new Promise((r) => setTimeout(r, step));
  }
  return last ?? { ok: false };
}

async function statsRow(client) {
  const rows = (await api("/api/engines/stats")).json?.engines ?? [];
  return rows.find((row) => row.client === client) ?? null;
}

async function openSession(client, file) {
  const opened = await api("/api/session/open", { method: "POST", client, body: { path: file } });
  assert.equal(opened.status, 200, `open 应 200：${opened.text.slice(0, 300)}`);
  // 等 get_state 落地（title 解析要用 sessionFile / claimedSessionFile）
  const settled = await waitFor(async () => {
    const row = await statsRow(client);
    return { ok: !!row && row.cwd === paths.project, row };
  }, { ms: 30000 });
  assert.equal(settled.ok, true, `会话未接管完成：${JSON.stringify(settled.row)}`);
  return opened.json;
}

test.before(async () => {
  paths = buildFixture();
  tmpRoot = paths.root;
  writeSessionFile(paths.normalFile, "01a1aaaa-0000-0000-0000-000000000001");
  writeSessionFile(paths.hiddenFile, "01a1aaaa-0000-0000-0000-000000000002");
  port = await freePort();
  child = spawn(process.execPath, [BRIDGE_ENTRY], {
    cwd: tmpRoot,
    env: {
      ...process.env,
      PI_SHELL_PORT: String(port),
      PI_SHELL_AGENT_DIR: paths.agentDir,
      PI_SHELL_SESSIONS_DIR: paths.sessionsDir,
      PI_SHELL_AGENT_SESSIONS_DIR: "",
      PI_SHELL_MCP_CONFIG: paths.mcpShellConfig,
      PI_SHELL_ORIGINS_FILE: path.join(tmpRoot, "sessions-origins.json"),
      PI_SHELL_TITLES_FILE: path.join(tmpRoot, "sessions-titles.json"),
      PI_SHELL_LOG_DIR: path.join(tmpRoot, "logs"),
      PI_SHELL_LOG_FILE: path.join(tmpRoot, "logs", "bridge.log"),
      PI_SHELL_CWD: tmpRoot,
      PI_SHELL_MAX_ENGINES: "8",
      PI_SHELL_PI_BIN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    if (stderrText.length < 4000) stderrText += chunk;
  });
  const ready = await waitFor(async () => {
    try {
      const body = (await api("/api/health", { client: "t0" })).json;
      return { ok: body?.pi?.state === "idle", body };
    } catch {
      return { ok: false };
    }
  }, { ms: 30000 });
  assert.equal(ready.ok, true, `桥未就绪（stderr: ${stderrText.slice(0, 500)}）`);
});

test.after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  if (tmpRoot) await fsp.rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
});

test("未命名会话：sessionTitle = .jsonl 首条 user 摘要，isCustomTitle=false", { timeout: 60000 }, async () => {
  await openSession("stats-a", paths.normalFile);
  const row = await statsRow("stats-a");
  assert.ok(row, "应有 stats 行");
  assert.equal(row.sessionTitle, SUMMARY_TITLE);
  assert.equal(row.isCustomTitle, false);
});

test("自定义标题优先：isCustomTitle=true；清空后回落摘要", { timeout: 60000 }, async () => {
  const set = await api("/api/sessions/title", {
    method: "POST",
    body: { file: paths.normalFile, title: CUSTOM_TITLE },
  });
  assert.equal(set.status, 200, set.text.slice(0, 300));
  const named = await statsRow("stats-a");
  assert.equal(named.sessionTitle, CUSTOM_TITLE);
  assert.equal(named.isCustomTitle, true);

  const cleared = await api("/api/sessions/title", { method: "POST", body: { file: paths.normalFile, title: "" } });
  assert.equal(cleared.status, 200, cleared.text.slice(0, 300));
  const back = await statsRow("stats-a");
  assert.equal(back.sessionTitle, SUMMARY_TITLE);
  assert.equal(back.isCustomTitle, false);
});

test("claimedSessionFile 兜底：sessionFile 暂空时仍命中自定义标题", { timeout: 60000 }, async () => {
  // 先设标题（此时引擎还停在 normal-session，键口径与文件一致）
  const set = await api("/api/sessions/title", {
    method: "POST",
    body: { file: paths.hiddenFile, title: `${CUSTOM_TITLE}·hidden` },
  });
  assert.equal(set.status, 200, set.text.slice(0, 300));

  const opened = await openSession("stats-b", paths.hiddenFile);
  assert.equal(opened.cwd, paths.project);
  const row = await statsRow("stats-b");
  assert.ok(row, "应有 stats 行");
  // 假 pi 隐藏了 get_state.sessionFile → 桥必须用 claimedSessionFile 才能命中自定义标题
  assert.equal(row.sessionTitle, `${CUSTOM_TITLE}·hidden`);
  assert.equal(row.isCustomTitle, true);
});

test("每行带 cwd 与 sseCount（无 SSE=0，连着 SSE>0）", { timeout: 60000 }, async () => {
  const idle = await statsRow("stats-a");
  assert.equal(idle.cwd, paths.project, "cwd 应为会话 header 的 cwd");
  assert.equal(idle.sseCount, 0, "没有 SSE 连接时应为 0");

  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/events?client=stats-a`, {
    headers: { "x-pi-shell-client": "stats-a" },
    signal: controller.signal,
  });
  assert.equal(res.status, 200, "SSE 应 200");
  const reader = res.body.getReader();
  await reader.read(); // 收到首帧才算真的连上（桥侧登记 sseClients）
  const live = await waitFor(async () => {
    const row = await statsRow("stats-a");
    return { ok: Number(row?.sseCount) > 0, row };
  }, { ms: 10000 });
  assert.equal(live.ok, true, `连着 SSE 时 sseCount 应 > 0：${JSON.stringify(live.row)}`);

  controller.abort();
  await reader.cancel().catch(() => {});
  const back = await waitFor(async () => {
    const row = await statsRow("stats-a");
    return { ok: Number(row?.sseCount) === 0, row };
  }, { ms: 10000 });
  assert.equal(back.ok, true, `断开 SSE 后 sseCount 应回 0：${JSON.stringify(back.row)}`);
});
