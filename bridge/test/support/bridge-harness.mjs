// 测试夹具（不是 *.test.mjs，不会被 `node --test test/*.test.mjs` 收集）
//
// 为什么抽出来：v1.7 的 titles / dir-browser / panel-isolation 三个单测都要「真桥 + 假 pi」，
// 每个文件再抄一遍夹具既慢又容易跑偏（plan-api.test.mjs 里那份是它自己的口径，不动它）。

import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_ENTRY = path.resolve(HERE, "..", "..", "src", "index.mjs");

/** 假 pi：所有响应都带上真实的 process.cwd()（用来证明「这一列在哪个项目」） */
export const FAKE_PI = `"use strict";
const readline = require("node:readline");
const reply = (msg, data) => process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: msg.type, success: true, data }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg.id === "undefined") return;
  switch (msg.type) {
    case "get_state":
      return reply(msg, {
        sessionId: "fake-boot",
        sessionFile: null,
        cwd: process.cwd(),
        isStreaming: false,
        thinkingLevel: "off",
        model: { provider: "fake", id: "fake-default", name: "Fake Default" },
      });
    case "get_tree":
      return reply(msg, {
        tree: [{
          id: "leaf",
          entry: { id: "leaf", type: "message", message: { role: "assistant", content: [{ type: "text", text: "cwd=" + process.cwd() }] } },
          children: [],
        }],
        leafId: "leaf",
      });
    case "get_session_stats":
      return reply(msg, { tokens: { input: 1, output: 2 }, cost: 0, cwd: process.cwd() });
    case "get_available_models":
      return reply(msg, { models: [{ provider: "fake", id: "fake-default", name: "Fake Default" }] });
    case "prompt":
      return reply(msg, { disposition: "started" });
    default:
      return reply(msg, { cwd: process.cwd() });
  }
});
`;

export function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

export async function freePort(base = 8030, span = 60) {
  for (let i = 0; i < span; i += 1) {
    const port = base + i;
    if (await portFree(port)) return port;
  }
  throw new Error(`找不到空闲端口（${base}-${base + span - 1}）`);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(fn, { ms = 30000, step = 100 } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < ms) {
    last = await fn();
    if (last?.ok) return last;
    await sleep(step);
  }
  return last ?? { ok: false };
}

/** 夹具根：agentDir（含假 pi）/ home / sessions / 项目目录 */
export function createFixture(prefix = "pi-shell-harness") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)));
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

  const home = path.join(root, "home");
  const sessionsDir = path.join(root, "sessions");
  for (const dir of [home, sessionsDir]) fs.mkdirSync(dir, { recursive: true });

  const mcpShellConfig = path.join(root, "pi-shell-mcp.json");
  fs.writeFileSync(mcpShellConfig, JSON.stringify({ default: [], rules: [] }, null, 2), "utf8");

  return {
    root,
    agentDir,
    home,
    sessionsDir,
    mcpShellConfig,
    titlesFile: path.join(root, "sessions-titles.json"),
    originsFile: path.join(root, "sessions-origins.json"),
    logFile: path.join(root, "logs", "bridge.log"),
  };
}

/** 建一个项目目录 */
export function makeProject(fixture, name, { git = false } = {}) {
  const dir = path.join(fixture.root, name);
  fs.mkdirSync(dir, { recursive: true });
  fixture.projects = { ...(fixture.projects ?? {}), [name]: dir };
  if (git) {
    const run = (args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    run(["init", "-q"]);
    fs.writeFileSync(path.join(dir, "tracked.txt"), "v1\n", "utf8");
    run(["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"]);
    run(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    fs.writeFileSync(path.join(dir, "tracked.txt"), "v2\n", "utf8");
  }
  return dir;
}

/**
 * 写一个真实会话文件（夹具用）：`<sessionsDir>/<编码 cwd>/<file>.jsonl`
 * @returns {{file:string, relKey:string}}
 */
export function makeSession(fixture, { cwd, sessionId, prompt = "你好", dirName = null, fileName = null }) {
  const folder = dirName || cwd.replace(/[:\\/]/g, "-");
  const directory = path.join(fixture.sessionsDir, folder);
  fs.mkdirSync(directory, { recursive: true });
  const id = sessionId || `sess-${Math.random().toString(16).slice(2, 10)}`;
  const name = fileName || `${id}.jsonl`;
  const file = path.join(directory, name);
  const lines = [
    { type: "session", id, timestamp: Date.now(), cwd },
    {
      type: "message",
      id: `${id}-m1`,
      timestamp: Date.now(),
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    },
  ];
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  return { file, relKey: `${path.basename(fixture.sessionsDir)}/${folder}/${name}` };
}

/** 起真桥（假 pi），返回 { child, port, stderrText() } */
export async function startBridge(fixture, { port, portBase = 8030, env = {}, initialCwd = null } = {}) {
  // 每个测试文件用不同的端口段：node --test 并行跑文件，共享端口段会互相抢到同一个端口
  const listenPort = port ?? (await freePort(portBase));
  const bridgeCwd = initialCwd || fixture.root;
  const child = spawn(process.execPath, [BRIDGE_ENTRY], {
    cwd: bridgeCwd,
    env: {
      ...process.env,
      PI_SHELL_PORT: String(listenPort),
      PI_SHELL_AGENT_DIR: fixture.agentDir,
      PI_SHELL_SESSIONS_DIR: fixture.sessionsDir,
      PI_SHELL_AGENT_SESSIONS_DIR: "",
      PI_SHELL_MCP_CONFIG: fixture.mcpShellConfig,
      PI_SHELL_ORIGINS_FILE: fixture.originsFile,
      PI_SHELL_TITLES_FILE: fixture.titlesFile,
      PI_SHELL_LOG_DIR: path.join(fixture.root, "logs"),
      PI_SHELL_LOG_FILE: fixture.logFile,
      PI_SHELL_CWD: bridgeCwd,
      PI_SHELL_MAX_ENGINES: "4",
      PI_SHELL_IDLE_MS: "600000",
      PI_SHELL_PI_BIN: "",
      HOME: fixture.home,
      USERPROFILE: fixture.home,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderrText = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    if (stderrText.length < 8000) stderrText += chunk;
  });

  const ready = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${listenPort}/api/health`);
      const json = await res.json();
      return { ok: json?.pi?.state === "idle", state: json?.pi?.state };
    } catch {
      return { ok: false, state: "unreachable" };
    }
  }, { ms: 30000 });

  return { child, port: listenPort, ready, stderr: () => stderrText };
}

export async function stopBridge(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** 生成带 client 头的 api 调用器 */
export function apiFor(port) {
  return async function api(pathname, { method = "GET", body, client = null } = {}) {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (client) headers["x-pi-shell-client"] = client;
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
  };
}

export async function cleanupFixture(fixture) {
  if (fixture?.root) await fsp.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
}