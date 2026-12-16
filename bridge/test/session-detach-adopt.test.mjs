// v2.1 集成单测：POST /api/engine/detach + 关页后即时接管 + 4/4 满池仍可接管不 503
import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ENTRY = path.resolve(HERE, "..", "src", "index.mjs");

const FAKE_PI = `"use strict";
const path = require("node:path");
const readline = require("node:readline");
const reply = (msg, data) =>
  process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: msg.type, success: true, data }) + "\\n");
let sessionFile = null;
let sessionId = "boot";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg.id === "undefined") return;
  if (msg.type === "get_state") {
    return reply(msg, { sessionId, sessionFile, cwd: process.cwd(), isStreaming: false, thinkingLevel: "off", model: { provider: "fake", id: "fake-1", name: "Fake" } });
  }
  if (msg.type === "switch_session") {
    sessionFile = msg.sessionPath;
    sessionId = path.basename(String(msg.sessionPath)).replace(/[.]jsonl$/i, "");
    return reply(msg, { cancelled: false });
  }
  if (msg.type === "get_entries") {
    return process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: msg.type, success: false, error: "no" }) + "\\n");
  }
  return reply(msg, {});
});
`;

async function pickFreePort() {
  for (let i = 0; i < 40; i++) {
    const port = 22000 + Math.floor(Math.random() * 15000);
    if (port === 7788) continue;
    const free = await new Promise((resolve) => {
      const s = net.createServer();
      s.once("error", () => resolve(false));
      s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error("no free port");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("v2.1：关页 detach 后立即接管（无 30s 阻塞）且 4/4 满池不报 503", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-shell-v21-detach-"));
  const projDir = path.join(root, "proj");
  const sessionsDir = path.join(root, "sessions");
  const agentDir = path.join(root, "agent");
  const pkgDir = path.join(agentDir, "install", "releases", "1.5.0", "node_modules", "@earendil-works", "pi-coding-agent");
  await Promise.all([
    fsp.mkdir(projDir, { recursive: true }),
    fsp.mkdir(path.join(sessionsDir, "proj"), { recursive: true }),
    fsp.mkdir(pkgDir, { recursive: true }),
  ]);

  await fsp.writeFile(path.join(agentDir, "install", "current-version"), "1.5.0\n", "utf8");
  await fsp.writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ name: "pi-coding-agent", version: "1.5.0", bin: { pi: "cli.js" } }), "utf8");
  await fsp.writeFile(path.join(pkgDir, "cli.js"), FAKE_PI, "utf8");
  await fsp.writeFile(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }), "utf8");
  const mcpShellConfig = path.join(root, "pi-shell-mcp.json");
  await fsp.writeFile(mcpShellConfig, JSON.stringify({ default: [], rules: [] }), "utf8");

  const files = {};
  for (const name of ["s1", "s2", "s3", "s4"]) {
    const p = path.join(sessionsDir, "proj", `${name}.jsonl`);
    await fsp.writeFile(p, [
      JSON.stringify({ type: "session", version: 3, id: name, timestamp: new Date().toISOString(), cwd: projDir.replace(/\\/g, "/") }),
      JSON.stringify({ type: "message", id: `${name}-u`, parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: name }] } }),
    ].join("\n") + "\n", "utf8");
    files[name] = p;
  }

  const port = await pickFreePort();
  const base = `http://127.0.0.1:${port}`;
  let child = null;

  try {
    child = spawn(process.execPath, [BRIDGE_ENTRY], {
      cwd: projDir,
      env: {
        ...process.env,
        PI_SHELL_PORT: String(port),
        PI_SHELL_BIND: "127.0.0.1",
        PI_SHELL_AGENT_DIR: agentDir,
        PI_SHELL_LOG_DIR: path.join(root, "logs"),
        PI_SHELL_MCP_CONFIG: mcpShellConfig,
        PI_SHELL_CWD: projDir,
        PI_SHELL_SESSIONS_DIR: sessionsDir,
        PI_SHELL_IDLE_MS: "off",
        PI_SHELL_DETACH_IDLE_MS: "60000",
        PI_SHELL_ADOPT_GRACE_MS: "30000", // 保持默认 30s，验证关页 detach 绕过它
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    for (let t = 0; t < 40; t++) {
      try {
        const r = await fetch(`${base}/api/health`);
        if (r.ok) break;
      } catch {}
      await sleep(150);
    }

    const req = async (p, client, body) => {
      const r = await fetch(`${base}${p}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pi-shell-client": client },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json().catch(() => null) };
    };

    // 占满 4/4：tab-1..4 各开 s1..s4
    for (const [c, s] of [["tab-1", "s1"], ["tab-2", "s2"], ["tab-3", "s3"], ["tab-4", "s4"]]) {
      const res = await req("/api/session/open", c, { path: files[s] });
      assert.equal(res.status, 200, `${c} open failed: ${JSON.stringify(res)}`);
    }

    // 确认池子 4/4，且开新会话在未关页/未满 grace 时被拦截（503 容量满）
    const fullErr = await req("/api/session/open", "tab-5", { path: files.s1 });
    assert.ok(fullErr.status === 409 || fullErr.status === 503, `expected 409/503 got ${fullErr.status}: ${JSON.stringify(fullErr)}`);

    // 模拟 tab-1 触发 pagehide detach beacon
    const det = await req("/api/engine/detach", "tab-1", {});
    assert.equal(det.status, 200);
    assert.equal(det.json?.ok, true);

    // 等一下 attach settle（刚开完 session）让 fake pi rpc 完成 switch_session
    await sleep(300);

    // 新标签页 tab-new 在 4/4 满池情况下，直接打开 s1 → 立刻接管成功！不报 503 也不等 30s！
    const adopted = await req("/api/session/open", "tab-new", { path: files.s1 });
    assert.equal(adopted.status, 200, `adopt failed: ${JSON.stringify(adopted)}`);
    assert.equal(adopted.json?.adopted, true);

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.engineCount, 4, "4/4 池内直接换主人，引擎总数仍为 4");
    assert.ok(health.engines.some((e) => e.client === "tab-new"), "tab-new 接管成功");
    assert.ok(!health.engines.some((e) => e.client === "tab-1"), "tab-1 已移交");
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await sleep(300);
      if (child.exitCode === null) {
        try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }); } catch {}
      }
    }
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
