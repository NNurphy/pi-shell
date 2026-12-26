// pi-shell bridge · #89：任务运行防休眠（允许熄屏锁屏）
// 职责：
//   1. 在 Windows 上仅当有引擎处于 streaming / starting / busy 时，按需拉起单个隐藏 PowerShell 辅助进程，
//      调用 kernel32.dll!SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED = 0x80000001) 阻止系统休眠；
//   2. 严禁传 ES_DISPLAY_REQUIRED (0x00000002)，保证允许熄屏与锁屏省电；
//   3. 辅助进程阻塞在 [Console]::In.ReadLine()，在 stdin EOF / finally 时调用
//      SetThreadExecutionState(0x80000000) 释放防休眠并退出 —— 即使桥崩溃或被强杀也零残留；
//   4. 全部引擎空闲（含 idlePolicy=never 的闲置引擎）时经 releaseDelayMs 去抖后释放；
//      支持 PI_SHELL_WAKE_LOCK=0 关闭、spawnImpl 注入与 dispose() 立即释放。

import { spawn } from "node:child_process";

export const ES_CONTINUOUS = 0x80000000;
export const ES_SYSTEM_REQUIRED = 0x00000001;
export const ES_DISPLAY_REQUIRED = 0x00000002;
export const WAKE_LOCK_FLAGS = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0; // 0x80000001 (2147483649)
export const DEFAULT_RELEASE_DELAY_MS = 5000;
const KILL_GRACE_MS = 1500;

export function isWakeLockDisabled(env = process.env) {
  const raw = String(env?.PI_SHELL_WAKE_LOCK ?? "").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

export function resolveWakeLockDelayMs(env = process.env) {
  const raw = env?.PI_SHELL_WAKE_LOCK_DELAY_MS;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_RELEASE_DELAY_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_RELEASE_DELAY_MS;
  return Math.min(Math.round(n), 300_000);
}

/**
 * 判定当前需要阻止系统休眠的活跃引擎数量：
 * - streaming / starting / busy(如 attach/restore 中) 需要防休眠；
 * - idle（含 idlePolicy=never 的闲置引擎）、not_started、stopped、crashed、failed、stopping 不需要。
 */
export function countActiveEngines(engines) {
  if (!Array.isArray(engines) || engines.length === 0) return 0;
  let count = 0;
  for (const engine of engines) {
    if (!engine) continue;
    const state = engine.state;
    const starting = state === "starting" || engine.rpc?.snapshot?.()?.starting === true;
    const streaming = state === "streaming" || state === "compacting";
    const busy = engine.busy === true;
    if (streaming || starting || busy) count += 1;
  }
  return count;
}

/**
 * 生成 Windows PowerShell 辅助进程脚本。
 * 仅使用 ES_CONTINUOUS | ES_SYSTEM_REQUIRED (2147483649 = 0x80000001)，
 * 绝不传 ES_DISPLAY_REQUIRED (0x00000002)，保证允许熄屏与锁屏。
 */
export function buildWakeLockPsScript() {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -TypeDefinition @"',
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class PiShellWakeLockNative {",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern uint SetThreadExecutionState(uint esFlags);",
    "}",
    '"@',
    "try {",
    `  $prev = [PiShellWakeLockNative]::SetThreadExecutionState([uint32]${WAKE_LOCK_FLAGS})`,
    "  if ($prev -eq 0) {",
    "    [Console]::Error.WriteLine('SetThreadExecutionState(0x80000001) failed')",
    "    exit 2",
    "  }",
    '  [Console]::Out.WriteLine("WAKE_LOCK_ACQUIRED prev=$prev")',
    "  [Console]::Out.Flush()",
    "  while ($null -ne [Console]::In.ReadLine()) { }",
    "} finally {",
    `  [void][PiShellWakeLockNative]::SetThreadExecutionState([uint32]${ES_CONTINUOUS >>> 0})`,
    "}",
    "",
  ].join("\n");
}

/**
 * 创建防休眠管理器。
 * @param {object} [opts]
 * @param {boolean} [opts.enabled]
 * @param {string} [opts.platform]
 * @param {number} [opts.releaseDelayMs]
 * @param {Function} [opts.spawnImpl]
 * @param {Function} [opts.log]
 * @param {object} [opts.env]
 */
export function createWakeLockManager(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const supported = platform === "win32";
  const enabled = opts.enabled !== undefined ? Boolean(opts.enabled && supported) : supported && !isWakeLockDisabled(env);
  const releaseDelayMs =
    opts.releaseDelayMs !== undefined ? Math.max(0, Number(opts.releaseDelayMs) || 0) : resolveWakeLockDelayMs(env);
  const spawnImpl = opts.spawnImpl ?? spawn;
  const log = typeof opts.log === "function" ? opts.log : () => {};

  let child = null;
  let acquired = false;
  let since = null;
  let activeEngines = 0;
  let releaseTimer = null;
  let disposed = false;
  let stdoutBuf = "";

  function clearReleaseTimer() {
    if (releaseTimer) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
    }
  }

  function spawnHelper() {
    if (child || disposed || !enabled) return;
    const script = buildWakeLockPsScript();
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    let proc;
    try {
      proc = spawnImpl(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
    } catch (err) {
      log("warn", "wake_lock_spawn_failed", { reason: err?.message ?? String(err) });
      return;
    }

    child = proc;
    acquired = false;
    since = Date.now();
    stdoutBuf = "";

    log("info", "wake_lock_starting", {
      pid: proc.pid ?? null,
      activeEngines,
      flags: "0x80000001",
      displayRequired: false,
    });

    proc.stdin?.on?.("error", () => {});

    proc.stdout?.on?.("data", (chunk) => {
      if (child !== proc) return;
      stdoutBuf += String(chunk);
      if (!acquired && stdoutBuf.includes("WAKE_LOCK_ACQUIRED")) {
        acquired = true;
        log("info", "wake_lock_acquired", { pid: proc.pid ?? null, activeEngines });
      }
    });

    proc.stderr?.on?.("data", (chunk) => {
      const msg = String(chunk).trim();
      if (msg) log("warn", "wake_lock_stderr", { pid: proc.pid ?? null, msg: msg.slice(0, 200) });
    });

    proc.on?.("error", (err) => {
      if (child === proc) {
        child = null;
        acquired = false;
        since = null;
      }
      log("warn", "wake_lock_error", { pid: proc.pid ?? null, reason: err?.message ?? String(err) });
    });

    proc.on?.("exit", (code, signal) => {
      if (child === proc) {
        child = null;
        acquired = false;
        since = null;
      }
      log("info", "wake_lock_exited", { pid: proc.pid ?? null, code: code ?? null, signal: signal ?? null });
    });
  }

  function releaseNow(reason = "idle") {
    clearReleaseTimer();
    const proc = child;
    if (!proc) return;
    child = null;
    acquired = false;
    since = null;
    log("info", "wake_lock_releasing", { pid: proc.pid ?? null, reason });

    let exited = false;
    const onExit = () => {
      exited = true;
      clearTimeout(killTimer);
    };
    proc.once?.("exit", onExit);

    try {
      proc.stdin?.end?.();
    } catch {}

    const killTimer = setTimeout(() => {
      if (!exited && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill?.();
        } catch {}
      }
    }, KILL_GRACE_MS);
    killTimer.unref?.();
  }

  function sync(enginesOrCount) {
    activeEngines = Array.isArray(enginesOrCount)
      ? countActiveEngines(enginesOrCount)
      : Math.max(0, Number(enginesOrCount) || 0);

    if (!enabled || disposed) {
      if (child) releaseNow(disposed ? "disposed" : "disabled");
      return status();
    }

    if (activeEngines > 0) {
      clearReleaseTimer();
      if (!child) spawnHelper();
    } else if (child && !releaseTimer) {
      if (releaseDelayMs <= 0) {
        releaseNow("idle");
      } else {
        releaseTimer = setTimeout(() => {
          releaseTimer = null;
          if (activeEngines === 0) releaseNow("idle");
        }, releaseDelayMs);
        releaseTimer.unref?.();
      }
    }

    return status();
  }

  function dispose() {
    disposed = true;
    clearReleaseTimer();
    const proc = child;
    if (!proc) return Promise.resolve();
    child = null;
    acquired = false;
    since = null;

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      if (proc.exitCode !== null && proc.exitCode !== undefined) {
        done();
        return;
      }
      proc.once?.("exit", done);
      try {
        proc.stdin?.end?.();
      } catch {}
      const timer = setTimeout(() => {
        try {
          proc.kill?.();
        } catch {}
        done();
      }, KILL_GRACE_MS);
      timer.unref?.();
    });
  }

  function disposeSync() {
    disposed = true;
    clearReleaseTimer();
    const proc = child;
    if (!proc) return;
    child = null;
    acquired = false;
    since = null;
    try {
      proc.stdin?.end?.();
    } catch {}
    try {
      proc.kill?.();
    } catch {}
  }

  function status() {
    return {
      supported,
      enabled,
      active: Boolean(child),
      acquired,
      activeEngines,
      pendingRelease: releaseTimer !== null,
      pid: child?.pid ?? null,
      flags: child ? "0x80000001" : null,
      displayRequired: false,
      since,
    };
  }

  return {
    sync,
    dispose,
    disposeSync,
    status,
  };
}
