// #89 单测 + 真桥联动 + 真 Windows SetThreadExecutionState 实测
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  ES_CONTINUOUS,
  ES_DISPLAY_REQUIRED,
  ES_SYSTEM_REQUIRED,
  WAKE_LOCK_FLAGS,
  buildWakeLockPsScript,
  countActiveEngines,
  createWakeLockManager,
  isWakeLockDisabled,
} from "../src/wake-lock.mjs";
import {
  BRIDGE_ENTRY,
  createFixture,
  freePort,
  sleep,
  waitFor,
} from "./support/bridge-harness.mjs";

function makeFakeChild(pid = 42424) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.stdinEnded = false;

  const origEnd = child.stdin.end.bind(child.stdin);
  child.stdin.end = (...args) => {
    child.stdinEnded = true;
    const ret = origEnd(...args);
    queueMicrotask(() => {
      if (child.exitCode === null) {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      }
    });
    return ret;
  };
  child.kill = () => {
    child.killed = true;
    if (child.exitCode === null) {
      child.exitCode = 0;
      child.emit("exit", 0, "SIGTERM");
    }
    return true;
  };
  return child;
}

test("#89-1：常量与 PowerShell 脚本严禁传 ES_DISPLAY_REQUIRED(0x00000002)", () => {
  assert.equal(WAKE_LOCK_FLAGS, (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0);
  assert.equal(WAKE_LOCK_FLAGS, 0x80000001);
  assert.equal((WAKE_LOCK_FLAGS & ES_DISPLAY_REQUIRED) === 0, true);

  const ps = buildWakeLockPsScript();
  assert.match(ps, /SetThreadExecutionState/);
  assert.match(ps, /2147483649/); // 0x80000001
  assert.match(ps, /2147483648/); // 0x80000000 in finally
  assert.match(ps, /\[Console\]::In\.ReadLine\(\)/);
  assert.doesNotMatch(ps, /ES_DISPLAY_REQUIRED|0x00000002|2147483651/);
});

test("#89-2：countActiveEngines 仅统计 streaming / starting / busy，忽略 idle（含 idlePolicy=never）", () => {
  assert.equal(countActiveEngines([]), 0);
  assert.equal(
    countActiveEngines([
      { state: "idle", busy: false, idlePolicy: "never" },
      { state: "not_started", busy: false },
      { state: "stopped", busy: false },
      { state: "crashed", busy: false },
    ]),
    0,
  );
  assert.equal(
    countActiveEngines([
      { state: "idle", busy: false },
      { state: "streaming", busy: false },
      { state: "starting", busy: false },
      { state: "idle", busy: true },
    ]),
    3,
  );
  assert.equal(
    countActiveEngines([{ state: "idle", busy: false, rpc: { snapshot: () => ({ starting: true }) } }]),
    1,
  );
});

test("#89-3：PI_SHELL_WAKE_LOCK=0 与非 Windows 平台禁用防休眠", () => {
  assert.equal(isWakeLockDisabled({ PI_SHELL_WAKE_LOCK: "0" }), true);
  assert.equal(isWakeLockDisabled({ PI_SHELL_WAKE_LOCK: "false" }), true);
  assert.equal(isWakeLockDisabled({ PI_SHELL_WAKE_LOCK: "1" }), false);
  assert.equal(isWakeLockDisabled({}), false);

  let spawned = 0;
  const nonWin = createWakeLockManager({
    platform: "linux",
    spawnImpl: () => {
      spawned += 1;
      return makeFakeChild();
    },
  });
  nonWin.sync([{ state: "streaming" }]);
  assert.equal(spawned, 0);
  assert.equal(nonWin.status().supported, false);
  assert.equal(nonWin.status().enabled, false);
  assert.equal(nonWin.status().active, false);

  const disabled = createWakeLockManager({
    platform: "win32",
    env: { PI_SHELL_WAKE_LOCK: "0" },
    spawnImpl: () => {
      spawned += 1;
      return makeFakeChild();
    },
  });
  disabled.sync([{ state: "streaming" }]);
  assert.equal(spawned, 0);
  assert.equal(disabled.status().supported, true);
  assert.equal(disabled.status().enabled, false);
  assert.equal(disabled.status().active, false);
});

test("#89-4：按需单实例拉起、多引擎复用、releaseDelayMs 去抖与取消释放、dispose 立即释放", async () => {
  const children = [];
  const mgr = createWakeLockManager({
    platform: "win32",
    releaseDelayMs: 80,
    spawnImpl: (cmd, args, opts) => {
      assert.equal(cmd, "powershell.exe");
      assert.equal(opts.windowsHide, true);
      assert.ok(args.includes("-EncodedCommand"));
      const c = makeFakeChild(5000 + children.length);
      children.push(c);
      return c;
    },
  });

  // 空闲不拉起
  mgr.sync([{ state: "idle", busy: false }]);
  assert.equal(children.length, 0);
  assert.equal(mgr.status().active, false);

  // 第一个引擎 streaming → 拉起唯一辅助进程
  mgr.sync([{ state: "streaming" }]);
  assert.equal(children.length, 1);
  assert.equal(mgr.status().active, true);
  assert.equal(mgr.status().displayRequired, false);
  assert.equal(mgr.status().flags, "0x80000001");

  // 辅助进程输出 WAKE_LOCK_ACQUIRED → acquired=true
  children[0].stdout.write("WAKE_LOCK_ACQUIRED prev=2147483648\n");
  await sleep(10);
  assert.equal(mgr.status().acquired, true);

  // 第二个引擎也 streaming → 不重复拉起
  mgr.sync([{ state: "streaming" }, { state: "starting" }]);
  assert.equal(children.length, 1);

  // 全部变 idle → 去抖窗口内仍保持，若再次变忙则取消释放
  mgr.sync([{ state: "idle" }, { state: "idle" }]);
  assert.equal(mgr.status().active, true);
  assert.equal(mgr.status().pendingRelease, true);
  await sleep(25);
  mgr.sync([{ state: "idle", busy: true }]);
  assert.equal(mgr.status().pendingRelease, false);
  await sleep(90);
  assert.equal(children[0].stdinEnded, false);
  assert.equal(mgr.status().active, true);

  // 再次全部 idle → 超过 releaseDelayMs 后自动关闭 stdin 释放
  mgr.sync([{ state: "idle" }]);
  await sleep(120);
  assert.equal(children[0].stdinEnded, true);
  assert.equal(mgr.status().active, false);
  assert.equal(mgr.status().pid, null);

  // 再次 streaming → 重新拉起，dispose() 立即释放
  mgr.sync([{ state: "streaming" }]);
  assert.equal(children.length, 2);
  assert.equal(mgr.status().active, true);
  await mgr.dispose();
  assert.equal(children[1].stdinEnded, true);
  assert.equal(mgr.status().active, false);
});

test(
  "#89-5：真实 Windows SetThreadExecutionState(0x80000001) 调用与 stdin EOF 零残留退出",
  { skip: process.platform !== "win32" },
  async () => {
    const script = buildWakeLockPsScript();
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const proc = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );

    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => {
      out += String(d);
    });
    proc.stderr.on("data", (d) => {
      err += String(d);
    });

    const acquired = await waitFor(
      async () => ({ ok: out.includes("WAKE_LOCK_ACQUIRED"), out, err }),
      { ms: 15000, step: 50 },
    );
    assert.equal(acquired.ok, true, `PowerShell wake-lock failed: out=${out} err=${err}`);
    assert.match(out, /WAKE_LOCK_ACQUIRED prev=\d+/);

    // 关闭 stdin → PowerShell 退出 ReadLine 并执行 finally 释放 SetThreadExecutionState(0x80000000)
    const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal })));
    proc.stdin.end();
    const res = await Promise.race([
      exited,
      sleep(5000).then(() => ({ code: "TIMEOUT", signal: null })),
    ]);
    if (res.code === "TIMEOUT") {
      try { proc.kill(); } catch {}
    }
    assert.equal(res.code, 0, `expected clean exit code 0, got ${JSON.stringify(res)} err=${err}`);
  },
);

test(
  "#89-6：真实桥 + 假引擎联动：idle 时不持锁，streaming 时持锁，agent_end 后去抖释放且零残留",
  { skip: process.platform !== "win32" },
  async () => {
    const fx = createFixture("pi-shell-wakelock");
    // 覆盖 fake pi：prompt 后进入 streaming，收到 abort 后发 agent_end 回到 idle
    const pkgDir = path.join(
      fx.agentDir,
      "install",
      "releases",
      "1.5.0",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    const fakePi = `"use strict";
const readline = require("node:readline");
const out = (r) => process.stdout.write(JSON.stringify(r) + "\\n");
const reply = (msg, data) => out({ type: "response", id: msg.id, command: msg.type, success: true, data });
let streaming = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg.id === "undefined") return;
  switch (msg.type) {
    case "get_state":
      return reply(msg, {
        sessionId: "fake-wake-0",
        sessionFile: null,
        cwd: process.cwd(),
        isStreaming: streaming,
        thinkingLevel: "off",
        model: { provider: "fake", id: "fake-1", name: "Fake" },
      });
    case "get_available_models":
      return reply(msg, { models: [{ provider: "fake", id: "fake-1", name: "Fake" }] });
    case "prompt":
      streaming = true;
      reply(msg, { disposition: "started" });
      out({ type: "agent_start" });
      return;
    case "abort":
      streaming = false;
      reply(msg, { aborted: true });
      out({ type: "agent_end" });
      out({ type: "agent_settled" });
      return;
    default:
      return reply(msg, {});
  }
});
`;
    fs.writeFileSync(path.join(pkgDir, "cli.js"), fakePi, "utf8");

    const port = await freePort(8210, 80);
    const bridge = spawn(process.execPath, [BRIDGE_ENTRY], {
      env: {
        ...process.env,
        HOME: fx.home,
        USERPROFILE: fx.home,
        PI_SHELL_PORT: String(port),
        PI_SHELL_AGENT_DIR: fx.agentDir,
        PI_SHELL_SESSIONS_DIR: fx.sessionsDir,
        PI_SHELL_TITLES_FILE: fx.titlesFile,
        PI_SHELL_ORIGINS_FILE: fx.originsFile,
        PI_SHELL_LOG_FILE: fx.logFile,
        PI_SHELL_MCP_CONFIG: fx.mcpShellConfig,
        PI_SHELL_WAKE_LOCK: "1",
        PI_SHELL_WAKE_LOCK_DELAY_MS: "200",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      // 1. 等桥启动且 bootstrap 引擎达到 idle，且启动期防休眠在去抖后释放
      const ready = await waitFor(async () => {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
          if (!r.ok) return { ok: false };
          const j = await r.json();
          return { ok: j.pi?.state === "idle" && j.wakeLock?.active === false, j };
        } catch {
          return { ok: false };
        }
      }, { ms: 20000, step: 150 });
      assert.equal(ready.ok, true, `bridge did not reach idle+unlocked: ${JSON.stringify(ready.j?.wakeLock)}`);
      assert.equal(ready.j.wakeLock.active, false);
      assert.equal(ready.j.wakeLock.displayRequired, false);

      // 2. 触发 prompt → streaming → wakeLock.active === true
      const promptRes = await fetch(`${baseUrl}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "keep awake" }),
      });
      assert.equal(promptRes.status, 200);

      const locked = await waitFor(async () => {
        const r = await fetch(`${baseUrl}/api/health`);
        const j = await r.json();
        return { ok: j.wakeLock?.active === true && j.wakeLock?.acquired === true, j };
      }, { ms: 15000, step: 100 });
      assert.equal(locked.ok, true, `wakeLock did not acquire: ${JSON.stringify(locked.j?.wakeLock)}`);
      const helperPid = locked.j.wakeLock.pid;
      assert.ok(Number.isInteger(helperPid) && helperPid > 0);
      assert.equal(locked.j.wakeLock.displayRequired, false);

      const statsRes = await fetch(`${baseUrl}/api/engines/stats`);
      const stats = await statsRes.json();
      assert.equal(stats.wakeLock.active, true);
      assert.equal(stats.wakeLock.pid, helperPid);

      // 3. abort → agent_end → idle → 去抖 200ms 后释放
      const abortRes = await fetch(`${baseUrl}/api/abort`, { method: "POST" });
      assert.equal(abortRes.status, 200);

      const released = await waitFor(async () => {
        const r = await fetch(`${baseUrl}/api/health`);
        const j = await r.json();
        return { ok: j.pi?.state === "idle" && j.wakeLock?.active === false && j.wakeLock?.pid === null, j };
      }, { ms: 10000, step: 100 });
      assert.equal(released.ok, true, `wakeLock did not release: ${JSON.stringify(released.j?.wakeLock)}`);

      // 确认辅助进程在 stdin 关闭后尽快退出（零残留）
      const exited = await waitFor(async () => {
        try {
          process.kill(helperPid, 0);
          return { ok: false };
        } catch {
          return { ok: true };
        }
      }, { ms: 3000, step: 50 });
      assert.equal(exited.ok, true, `helper pid ${helperPid} should have exited`);
    } finally {
      bridge.kill();
      await waitFor(async () => ({ ok: bridge.exitCode !== null }), { ms: 5000, step: 100 });
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  },
);
