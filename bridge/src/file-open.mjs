// pi-shell bridge · loopback-only local file opener (shell: false, executable suffixes downgrade to reveal)
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { isLoopbackAddr } from "./dir-browser.mjs";

export const DANGEROUS_OPEN_EXTS = new Set([
  ".exe", ".bat", ".cmd", ".ps1", ".psm1", ".psd1", ".vbs", ".vbe",
  ".msi", ".msp", ".msu", ".lnk", ".scr", ".com", ".pif", ".hta",
  ".wsf", ".wsh", ".jse", ".reg", ".msc", ".cpl", ".inf",
]);

const openErr = (code, status, message) => Object.assign(new Error(message), { code, status });

export function fileOpenAvailable({ remoteAddress } = {}) {
  return isLoopbackAddr(remoteAddress);
}

export function isDangerousExt(targetPath) {
  return DANGEROUS_OPEN_EXTS.has(path.extname(String(targetPath ?? "")).toLowerCase());
}

export function normalizeOpenTarget(rawPath, { baseDir = "", platform = process.platform } = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw openErr("BAD_REQUEST", 400, "path 必填");
  }
  const text = rawPath.trim();
  if (text.includes("\0")) throw openErr("BAD_REQUEST", 400, "路径含非法字符");
  if (platform === "win32" && text.includes('"')) throw openErr("BAD_REQUEST", 400, "路径含非法字符");
  const winStyle = platform === "win32" ? text.replace(/\//g, "\\") : text;
  const resolved = path.isAbsolute(winStyle)
    ? path.resolve(winStyle)
    : baseDir
      ? path.resolve(baseDir, winStyle)
      : path.resolve(winStyle);
  return resolved;
}

export function buildFileOpenCommand({ targetPath, mode = "open", isDirectory = false, platform = process.platform }) {
  const reqMode = mode === "reveal" ? "reveal" : "open";
  const downgraded = reqMode === "open" && !isDirectory && platform === "win32" && isDangerousExt(targetPath);
  const effectiveMode = downgraded ? "reveal" : reqMode;
  const reason = downgraded ? "executable_ext" : null;

  if (platform === "win32") {
    return {
      cmd: "explorer.exe",
      args: [effectiveMode === "reveal" ? `/select,"${targetPath}"` : `"${targetPath}"`],
      env: process.env,
      windowsVerbatimArguments: true,
      windowsHide: false,
      effectiveMode,
      downgraded,
      reason,
    };
  }
  if (platform === "darwin") {
    return {
      cmd: "open",
      args: effectiveMode === "reveal" ? ["-R", targetPath] : [targetPath],
      env: process.env,
      windowsVerbatimArguments: false,
      windowsHide: true,
      effectiveMode,
      downgraded,
      reason,
    };
  }
  return {
    cmd: "xdg-open",
    args: [effectiveMode === "reveal" && !isDirectory ? path.dirname(targetPath) : targetPath],
    env: process.env,
    windowsVerbatimArguments: false,
    windowsHide: true,
    effectiveMode,
    downgraded,
    reason,
  };
}

export async function openLocalPath({
  rawPath,
  mode = "open",
  baseDir = "",
  platform = process.platform,
  spawnFn = spawn,
  statFn = fsp.stat,
  realpathFn = fsp.realpath,
} = {}) {
  const reqMode = mode === "reveal" ? "reveal" : mode === "open" || mode === undefined || mode === "" ? "open" : null;
  if (!reqMode) throw openErr("BAD_REQUEST", 400, "mode 只能是 open 或 reveal");

  const resolved = normalizeOpenTarget(rawPath, { baseDir, platform });
  let stat;
  try {
    stat = await statFn(resolved);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      throw openErr("NOT_FOUND", 404, "路径不存在");
    }
    if (err?.code === "EACCES" || err?.code === "EPERM") {
      throw openErr("FORBIDDEN", 403, "无权限访问该路径");
    }
    throw openErr("BAD_REQUEST", 400, `路径不可访问：${err?.code || err?.message}`);
  }

  let targetPath = resolved;
  try {
    targetPath = await realpathFn(resolved);
  } catch {
    targetPath = resolved;
  }

  const isDirectory = stat.isDirectory();
  const spec = buildFileOpenCommand({ targetPath, mode: reqMode, isDirectory, platform });

  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    let child;
    try {
      child = spawnFn(spec.cmd, spec.args, {
        env: spec.env,
        shell: false,
        detached: true,
        stdio: "ignore",
        windowsHide: spec.windowsHide ?? true,
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      return finish(reject, openErr("PI_ERROR", 502, `无法调用系统打开程序：${err?.message || err}`));
    }
    if (!child || typeof child.once !== "function") {
      return finish(resolve);
    }
    child.once("error", (err) => {
      finish(reject, openErr("PI_ERROR", 502, `无法调用系统打开程序：${err?.message || err}`));
    });
    child.once("spawn", () => {
      try { child.unref?.(); } catch {}
      finish(resolve);
    });
  });

  return {
    ok: true,
    path: targetPath,
    mode: reqMode,
    effectiveMode: spec.effectiveMode,
    downgraded: spec.downgraded,
    reason: spec.reason,
    isDirectory,
  };
}
