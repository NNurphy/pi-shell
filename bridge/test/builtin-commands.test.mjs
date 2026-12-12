// #77a 命令体系 · 桥侧 26 条内置命令表 + /api/prompt 拦截（单测）
//
// 断言分两层：
//   1) 纯函数层（commands.mjs）：表完整性 / parseBuiltin / routeBuiltin / builtinCommandList —— 不需要桥；
//   2) 接线层（index.mjs）：/api/commands 合并、/api/prompt 拦截、忙碌 409、/plan 改写不回归。
//      手法同 plan-api.test.mjs：真桥 + 假 pi，断言的是**假 pi 实际收到的帧**（拦截若没生效这里就红）。
//
// 设计依据：docs/design/v1.8-interaction-upgrade.md §2.1（§2.1.3 命令矩阵 / §2.1.4 性能预算）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  BUILTIN_COMMANDS,
  builtinCommandList,
  getBuiltinCommand,
  parseBuiltin,
  routeBuiltin,
} from "../src/commands.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..", "src");
const BRIDGE_ENTRY = path.join(SRC, "index.mjs");

// ---------------------------------------------------------------------------
// 设计矩阵的「期望事实」（§2.1.3 逐行抄一遍，作为表完整性的独立判据）
// ---------------------------------------------------------------------------
const MATRIX = [
  ["new", "C2"],
  ["resume", "C2"],
  ["name", "C1"],
  ["session", "C1"],
  ["tree", "C2"],
  ["fork", "C1"],
  ["clone", "C1"],
  ["compact", "C1"],
  ["import", "C2"],
  ["copy", "C1"],
  ["export", "C1"],
  ["share", "C3"],
  ["bug", "C2"],
  ["trust", "C2"],
  ["mcp", "C2"],
  ["reload", "C2"],
  ["hotkeys", "C2"],
  ["changelog", "C2"],
  ["quit", "C2"],
  ["settings", "C2"],
  ["model", "C1"],
  ["thinking", "C1"],
  ["scoped-models", "C2"],
  ["login", "C3"],
  ["logout", "C3"],
  ["llama", "C4"],
];

// 矩阵「跑着时」列（deny 的 6 条，其余 allow）
const BUSY_DENY = new Set(["new", "fork", "clone", "compact", "import", "reload"]);
// 矩阵「生效方式」= 重启后的 3 条
const NEEDS_RESTART = new Set(["trust", "settings", "scoped-models"]);
// 矩阵「能否追加参数」
const ACCEPTS_ARGS = new Set(["name", "compact", "import", "export", "bug", "model", "thinking", "login", "logout"]);

// ---------------------------------------------------------------------------
// 1) 表完整性
// ---------------------------------------------------------------------------

test("BUILTIN_COMMANDS：正好 26 条、名字无重复、顺序/类别与设计矩阵一致", () => {
  assert.equal(BUILTIN_COMMANDS.length, 26);
  const names = BUILTIN_COMMANDS.map((cmd) => cmd.name);
  assert.equal(new Set(names).size, 26, `名字有重复：${names.join(",")}`);
  assert.deepEqual(names, MATRIX.map(([name]) => name));
  for (const [name, cls] of MATRIX) {
    assert.equal(getBuiltinCommand(name)?.cls, cls, `${name} 的 cls 与矩阵不一致`);
  }
  const dist = {};
  for (const cmd of BUILTIN_COMMANDS) dist[cmd.cls] = (dist[cmd.cls] ?? 0) + 1;
  assert.deepEqual(dist, { C1: 9, C2: 13, C3: 3, C4: 1 });
});

test("BUILTIN_COMMANDS：字段齐全（acceptsArgs / needsRestart / busy / piVersion / desc）", () => {
  for (const cmd of BUILTIN_COMMANDS) {
    assert.equal(cmd.piVersion, "1.9.1", `${cmd.name} 的 piVersion 应为 1.9.1`);
    assert.equal(typeof cmd.desc, "string");
    assert.ok(cmd.desc.length > 0, `${cmd.name} 缺中文描述`);
    assert.equal(cmd.acceptsArgs, ACCEPTS_ARGS.has(cmd.name), `${cmd.name} 的 acceptsArgs 与矩阵不一致`);
    assert.equal(cmd.needsRestart, NEEDS_RESTART.has(cmd.name), `${cmd.name} 的 needsRestart 与矩阵不一致`);
    assert.equal(cmd.busy, BUSY_DENY.has(cmd.name) ? "deny" : "allow", `${cmd.name} 的 busy 与矩阵不一致`);
  }
  // C4 只有 /llama，且必须带 reason（面板里灰显 + 一句为什么）
  const c4 = BUILTIN_COMMANDS.filter((cmd) => cmd.cls === "C4");
  assert.deepEqual(c4.map((cmd) => cmd.name), ["llama"]);
  assert.equal(typeof c4[0].reason, "string");
  assert.ok(c4[0].reason.length > 0);
});

test("commands.mjs：模块加载零副作用 —— 没有任何 import（也就没有 IO / 子进程 / 网络）", () => {
  const source = fs.readFileSync(path.join(SRC, "commands.mjs"), "utf8");
  const imports = source.match(/^\s*import\b.*$/gm) ?? [];
  assert.deepEqual(imports, [], `commands.mjs 不应 import 任何模块（当前：${imports.join(" | ")}）`);
  assert.ok(!/require\(/.test(source), "commands.mjs 不应 require");
  assert.ok(!/readFile|spawn|fetch|readdir/.test(source), "commands.mjs 不应读文件 / 起进程 / 联网");
});

// ---------------------------------------------------------------------------
// 2) parseBuiltin
// ---------------------------------------------------------------------------

test("parseBuiltin：命中内置表 → {name,args}；未知 / 非斜杠 / 前导空格 → null", () => {
  assert.deepEqual(parseBuiltin("/reload"), { name: "reload", args: "" });
  assert.deepEqual(parseBuiltin("/compact 保留最近 2 轮"), { name: "compact", args: "保留最近 2 轮" });
  assert.deepEqual(parseBuiltin("/model openai/gpt-5"), { name: "model", args: "openai/gpt-5" });
  assert.deepEqual(parseBuiltin("  /name  x  "), null); // 前导空格不算命令
  assert.deepEqual(parseBuiltin("/RELOAD"), { name: "reload", args: "" }); // 名字大小写不敏感
  for (const message of ["reload", "/unknown", "/reloadx", "普通消息", "", "/", "/ ", null, undefined, 42]) {
    assert.equal(parseBuiltin(message), null, `应返回 null：${JSON.stringify(message)}`);
  }
  // /plan 不在这张表里（它是桥侧改写，行为必须保持现状）
  assert.equal(parseBuiltin("/plan"), null);
});

// ---------------------------------------------------------------------------
// 3) routeBuiltin
// ---------------------------------------------------------------------------

test("routeBuiltin：C1 全部直通 RPC，且命令名是 pi 1.9.1 的真实 RPC", () => {
  const expected = [
    ["/session", "get_session_stats"],
    ["/copy", "get_last_assistant_text"],
    ["/export", "export_html"],
    ["/export /tmp/a.html", "export_html"],
    ["/clone", "clone"],
    ["/compact 说明", "compact"],
    ["/fork", "get_fork_messages"],
    ["/fork abc123", "fork"],
    ["/name 新名字", "set_session_name"],
    ["/name", "get_state"], // 无参 = 回显当前名
    ["/model openai/gpt-5", "set_model"],
    ["/thinking high", "set_thinking_level"],
  ];
  for (const [message, rpcName] of expected) {
    const parsed = parseBuiltin(message);
    const route = routeBuiltin(parsed);
    assert.equal(route?.kind, "rpc", `${message} 应是 rpc`);
    assert.equal(route.command, rpcName, `${message} 的 RPC 名不对`);
    assert.equal(typeof route.params, "object");
  }
  // 参数形状（pi 契约：set_model 用 provider + modelId；compact 用 customInstructions）
  assert.deepEqual(routeBuiltin(parseBuiltin("/model openai/gpt-5")).params, { provider: "openai", modelId: "gpt-5" });
  assert.deepEqual(routeBuiltin(parseBuiltin("/compact 保留最近 2 轮")).params, { customInstructions: "保留最近 2 轮" });
  assert.deepEqual(routeBuiltin(parseBuiltin("/compact")).params, {});
  // 无参的 model/thinking 是「打开下拉」（矩阵原文），交前端
  assert.deepEqual(routeBuiltin(parseBuiltin("/model")), { kind: "ui", action: "open-model-picker", args: {} });
  assert.deepEqual(routeBuiltin(parseBuiltin("/thinking")), { kind: "ui", action: "focus-thinking", args: {} });
});

test("routeBuiltin：C2 的 reload/trust/import 是 local；面板类交前端 ui", () => {
  assert.deepEqual(routeBuiltin(parseBuiltin("/reload")), { kind: "local", action: "restart", args: {} });
  assert.deepEqual(routeBuiltin(parseBuiltin("/trust")), { kind: "local", action: "trust", args: {} });
  assert.deepEqual(routeBuiltin(parseBuiltin("/import C:/tmp/a.jsonl")), {
    kind: "local",
    action: "import",
    args: { path: "C:/tmp/a.jsonl" },
  });
  const uiActions = {
    "/new": "new",
    "/resume": "resume",
    "/tree": "tree",
    "/bug": "bug",
    "/mcp": "mcp",
    "/hotkeys": "hotkeys",
    "/changelog": "changelog",
    "/settings": "settings",
    "/scoped-models": "scoped-models",
    "/quit": "quit-confirm",
    "/share": "share-confirm", // 二次确认在前端（#77b）
  };
  for (const [message, action] of Object.entries(uiActions)) {
    const route = routeBuiltin(parseBuiltin(message));
    assert.equal(route?.kind, "ui", `${message} 应是 ui`);
    assert.equal(route.action, action);
  }
});

test("routeBuiltin：C3 两条走外部进程（pi auth login/logout）", () => {
  assert.deepEqual(routeBuiltin(parseBuiltin("/login")), { kind: "external", cmd: "pi", args: ["auth", "login"] });
  assert.deepEqual(routeBuiltin(parseBuiltin("/login anthropic")), {
    kind: "external",
    cmd: "pi",
    args: ["auth", "login", "anthropic"],
  });
  assert.deepEqual(routeBuiltin(parseBuiltin("/logout")), { kind: "external", cmd: "pi", args: ["auth", "logout"] });
  const c3 = BUILTIN_COMMANDS.filter((cmd) => cmd.cls === "C3").map((cmd) => routeBuiltin({ name: cmd.name, args: "" }));
  assert.equal(c3.filter((route) => route.kind === "external").length, 2);
});

test("routeBuiltin：C4 /llama 是 unsupported，带 reason 与终端入口", () => {
  const route = routeBuiltin(parseBuiltin("/llama"));
  assert.equal(route?.kind, "unsupported");
  assert.ok(route.reason.includes("llama.cpp"));
  assert.ok(typeof route.terminalHint === "string" && route.terminalHint.includes("/llama"));
});

test("routeBuiltin：26 条都能路由（没有漏网的 default）；未知 → null；纯函数（不返回 Promise）", () => {
  for (const cmd of BUILTIN_COMMANDS) {
    const route = routeBuiltin({ name: cmd.name, args: "" });
    assert.ok(route, `${cmd.name} 没有路由结果`);
    assert.ok(["rpc", "local", "ui", "external", "unsupported"].includes(route.kind), `${cmd.name} 的 kind 非法`);
    assert.equal(typeof route?.then, "undefined", `${cmd.name} 的路由返回了 Promise（必须纯函数）`);
  }
  assert.equal(routeBuiltin({ name: "no-such-command", args: "" }), null);
});

test("builtinCommandList：形状与 /api/commands 合并口径（source=builtin，C4 带 reason）", () => {
  const list = builtinCommandList();
  assert.equal(list.length, 26);
  for (const item of list) {
    assert.equal(item.source, "builtin");
    assert.equal(typeof item.name, "string");
    assert.equal(typeof item.description, "string");
    assert.ok(["C1", "C2", "C3", "C4"].includes(item.cls));
    assert.equal(typeof item.acceptsArgs, "boolean");
    assert.equal(typeof item.needsRestart, "boolean");
    assert.ok(["allow", "deny"].includes(item.busy));
  }
  const llama = list.find((item) => item.name === "llama");
  assert.equal(llama.cls, "C4");
  assert.ok(llama.reason?.length > 0);
  // 其余条目不带 reason（面板不会误显示「不可用」原因）
  assert.equal(list.filter((item) => item.reason).length, 1);
});

// ---------------------------------------------------------------------------
// 4)+5) 接线层：真桥 + 假 pi
// ---------------------------------------------------------------------------

// 假 pi：get_commands 从夹具文件读（便于验证合并去重）；prompt 落盘记录（验证拦截有没有真的跳过模型）。
const FAKE_PI = `"use strict";
const fs = require("node:fs");
const readline = require("node:readline");

const PROMPT_LOG = process.env.FAKE_PROMPT_LOG || "";
const COMMANDS_FILE = process.env.FAKE_COMMANDS_FILE || "";
let streaming = false;

const reply = (msg, data) => process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: msg.type, success: true, data }) + "\\n");

const readCommands = () => {
  try {
    const parsed = JSON.parse(fs.readFileSync(COMMANDS_FILE, "utf8"));
    return Array.isArray(parsed.commands) ? parsed.commands : [];
  } catch {
    return [];
  }
};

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
        isStreaming: streaming,
        thinkingLevel: "off",
        sessionName: "fake-session",
        model: { provider: "fake", id: "fake-default", name: "Fake Default" },
      });
    case "get_commands":
      return reply(msg, { commands: readCommands() });
    case "get_session_stats":
      return reply(msg, { tokens: { input: 1, output: 2, total: 3 }, cost: 0.01, cwd: process.cwd() });
    case "prompt": {
      if (PROMPT_LOG) {
        try {
          fs.appendFileSync(PROMPT_LOG, JSON.stringify({ message: msg.message ?? null, streamingBehavior: msg.streamingBehavior ?? null }) + "\\n");
        } catch {}
      }
      streaming = true;
      return reply(msg, { disposition: "started" });
    }
    case "abort":
      streaming = false;
      return reply(msg, { cancelled: true, aborted: true });
    default:
      return reply(msg, {});
  }
});
`;

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

async function freePort() {
  for (let i = 0; i < 50; i += 1) {
    const port = 8080 + i; // 避开 7788 / 7940 / 7980 / 8030 各段
    if (await portFree(port)) return port;
  }
  throw new Error("找不到空闲端口（8080-8129）");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { ms = 30000, step = 100 } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < ms) {
    last = await fn();
    if (last?.ok) return last;
    await sleep(step);
  }
  return last ?? { ok: false };
}

let child = null;
let fixture = null;
let PORT = 0;

function buildFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-builtin-")));
  const agentDir = path.join(root, "agent");
  const pkgDir = path.join(agentDir, "install", "releases", "1.9.1", "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "install", "current-version"), "1.9.1\n", "utf8");
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "pi-coding-agent", version: "1.9.1", bin: { pi: "cli.js" } }, null, 2),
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
    promptLog: path.join(root, "fake-prompts.log"),
    commandsFile: path.join(root, "fake-commands.json"),
    trustFile: path.join(agentDir, "trust.json"),
  };
}

// pi 侧既有清单：一条 plan（不应被重复追加）+ 一条与内置同名的 session（应以内置为准）
function writePiCommands(fixture, commands) {
  fs.writeFileSync(fixture.commandsFile, JSON.stringify({ commands }), "utf8");
}

async function api(pathname, { method = "GET", body } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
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

function readPromptLog(fixture) {
  try {
    return fs
      .readFileSync(fixture.promptLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test("接线层（真桥 + 假 pi）：/api/commands 合并 / /api/prompt 拦截 / 忙碌 409 / /plan 不回归", { timeout: 120000 }, async (t) => {
  fixture = buildFixture();
  PORT = await freePort();
  writePiCommands(fixture, [
    { name: "plan", description: "pi 自己的 plan", source: "builtin" },
    { name: "session", description: "扩展同名的 session", source: "extension" },
    { name: "my-ext", description: "扩展命令", source: "extension" },
  ]);

  child = spawn(process.execPath, [BRIDGE_ENTRY], {
    cwd: fixture.root,
    env: {
      ...process.env,
      PI_SHELL_PORT: String(PORT),
      PI_SHELL_AGENT_DIR: fixture.agentDir,
      PI_SHELL_SESSIONS_DIR: fixture.sessionsDir,
      PI_SHELL_AGENT_SESSIONS_DIR: "",
      PI_SHELL_MCP_CONFIG: fixture.mcpShellConfig,
      PI_SHELL_ORIGINS_FILE: path.join(fixture.root, "sessions-origins.json"),
      PI_SHELL_TITLES_FILE: path.join(fixture.root, "sessions-titles.json"),
      PI_SHELL_LOG_DIR: path.join(fixture.root, "logs"),
      PI_SHELL_LOG_FILE: path.join(fixture.root, "logs", "bridge.log"),
      PI_SHELL_CWD: fixture.home,
      PI_SHELL_MAX_ENGINES: "2",
      PI_SHELL_IDLE_MS: "600000",
      PI_SHELL_PI_BIN: "",
      FAKE_PROMPT_LOG: fixture.promptLog,
      FAKE_COMMANDS_FILE: fixture.commandsFile,
      HOME: fixture.home,
      USERPROFILE: fixture.home,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderrText = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    if (stderrText.length < 4000) stderrText += chunk;
  });

  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (fixture?.root) await fsp.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
  });

  const ready = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      const json = await res.json();
      return { ok: json?.pi?.state === "idle", state: json?.pi?.state };
    } catch {
      return { ok: false, state: "unreachable" };
    }
  });
  assert.ok(ready.ok, `桥未就绪（state=${ready.state}；stderr=${stderrText.slice(0, 400)}）`);

  // ---------- 4) /api/commands 合并 ----------
  const commands = await api("/api/commands");
  assert.equal(commands.status, 200, commands.text);
  const list = commands.json?.commands ?? [];
  const builtin = list.filter((cmd) => cmd.source === "builtin" && getBuiltinCommand(cmd.name));
  assert.equal(builtin.length, 26, `内置命令应 26 条，实际 ${builtin.length}`);
  const byName = new Map(list.map((cmd) => [cmd.name, cmd]));
  assert.equal(byName.get("reload")?.cls, "C2");
  assert.equal(byName.get("llama")?.cls, "C4");
  assert.ok(byName.get("llama")?.reason, "C4 应带 reason（面板灰显 + 原因行）");
  // plan 保持现状：pi 侧已有 → 只有一条，且仍是 pi 的那条（不重复追加）
  assert.equal(list.filter((cmd) => cmd.name === "plan").length, 1, "plan 不应重复");
  assert.equal(byName.get("plan")?.description, "pi 自己的 plan");
  // 同名（session）以内置为准：只留一条，source=builtin 且带 cls
  const sessions = list.filter((cmd) => cmd.name === "session");
  assert.equal(sessions.length, 1, "同名命令应去重");
  assert.equal(sessions[0].source, "builtin");
  assert.equal(sessions[0].cls, "C1");
  // 其余 pi 条目原样保留
  assert.equal(byName.get("my-ext")?.source, "extension");

  // ---------- 5a) /session 被桥接管（假 pi 没收到 prompt 帧）----------
  const before = readPromptLog(fixture).length;
  const session = await api("/api/prompt", { method: "POST", body: { message: "/session" } });
  assert.equal(session.status, 200, session.text);
  assert.equal(session.json?.handled, true);
  assert.equal(session.json?.kind, "rpc");
  assert.equal(session.json?.command, "get_session_stats");
  assert.equal(session.json?.result?.cost, 0.01, "应把 RPC 结果原样带出");
  assert.equal(readPromptLog(fixture).length, before, "内置命令不应发给模型");

  // ---------- 5b) /unknown 放行（仍走 prompt）----------
  const unknown = await api("/api/prompt", { method: "POST", body: { message: "/unknown" } });
  assert.equal(unknown.status, 200, unknown.text);
  const afterUnknown = readPromptLog(fixture);
  assert.equal(afterUnknown.length, before + 1, "未知命令应原样发给 pi");
  assert.equal(afterUnknown.at(-1).message, "/unknown");
  assert.equal(unknown.json?.handled, undefined, "未知命令不返回 handled");

  // ---------- 5c) /plan 改写不受影响 ----------
  const plan = await api("/api/prompt", { method: "POST", body: { message: "/plan 做个 X" } });
  assert.equal(plan.status, 200, plan.text);
  const planFrame = readPromptLog(fixture).at(-1);
  assert.ok(String(planFrame.message).startsWith("[pi-shell 计划阶段]"), "plan 改写必须仍然生效");
  assert.ok(String(planFrame.message).includes("用户请求：做个 X"));

  // ---------- 5d) streaming 时 busy:"deny" → 409 COMMAND_BUSY ----------
  const busy = await api("/api/prompt", { method: "POST", body: { message: "/reload" } });
  assert.equal(busy.status, 409, busy.text);
  assert.equal(busy.json?.code, "COMMAND_BUSY");
  assert.equal(busy.json?.handled, false);
  assert.equal(busy.json?.error?.code, "CONFLICT");
  assert.ok(String(busy.json?.message).includes("/reload"));
  assert.equal(readPromptLog(fixture).length, before + 2, "忙碌被拒的命令不应发给模型");

  // ---------- 5e) 收尾：abort 后 /trust 走本地动作（原子写 trust.json）----------
  await api("/api/abort", { method: "POST", body: {} });
  const trust = await api("/api/prompt", { method: "POST", body: { message: "/trust" } });
  assert.equal(trust.status, 200, trust.text);
  assert.equal(trust.json?.kind, "local");
  assert.equal(trust.json?.action, "trust");
  const trustFile = JSON.parse(fs.readFileSync(fixture.trustFile, "utf8"));
  const keys = Object.keys(trustFile);
  assert.equal(keys.length, 1, `trust.json 应只有一条（实际 ${keys.join(",")}）`);
  assert.equal(trustFile[keys[0]], true);
  assert.equal(path.resolve(keys[0]), fs.realpathSync.native(fixture.home));
  assert.equal(trust.json?.result?.needsRestart, true, "重启后生效要如实告知（不静默假装立即生效）");

  // ---------- 5f) ui / external / unsupported 只回意图，不执行 ----------
  // 注意：此刻引擎仍在 streaming（假 pi 的 abort 不发 agent_settled），所以 busy:"deny" 的 ui 命令
  // （/new）按同一口径被 409 拦住 —— 忙碌判据对 ui 类同样生效，不是只对 local/rpc。
  const newBusy = await api("/api/prompt", { method: "POST", body: { message: "/new" } });
  assert.equal(newBusy.status, 409, newBusy.text);
  assert.equal(newBusy.json?.code, "COMMAND_BUSY");
  const ui = await api("/api/prompt", { method: "POST", body: { message: "/resume" } });
  assert.equal(ui.json?.kind, "ui");
  assert.equal(ui.json?.action, "resume");
  const ext = await api("/api/prompt", { method: "POST", body: { message: "/logout" } });
  assert.equal(ext.json?.kind, "external");
  assert.deepEqual(ext.json?.args, ["auth", "logout"]);
  const unsupported = await api("/api/prompt", { method: "POST", body: { message: "/llama" } });
  assert.equal(unsupported.json?.kind, "unsupported");
  assert.ok(unsupported.json?.reason?.length > 0);
  assert.ok(unsupported.json?.terminalHint?.length > 0);
  assert.equal(readPromptLog(fixture).length, before + 2, "ui/external/unsupported 都不发模型");
});
