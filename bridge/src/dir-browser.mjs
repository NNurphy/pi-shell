// pi-shell bridge · 目录选择（#50）双轨实现
//
// 为什么需要两条轨：
// 1) `GET /api/fs/dirs`：内置目录浏览器（纯 HTTP，手机/Tailscale 也能用）；
// 2) `POST /api/fs/pick-dir`：调本机 Windows 原生文件夹弹窗（**只有本机回环请求才允许**，
//    否则远程客户端能把弹窗弹到用户桌面上——既是骚扰也是钓鱼面）。
//
// 安全 / 稳定性口径（与 files.mjs 同级）：
// - 只列举**子目录**（普通文件一律不出现在响应里；符号链接指向目录仍算目录）
// - 不可进入的目录不抛 500：当前目录本身无权限 → 403；子项读不到 → `accessible:false`
// - 弹窗：非 Windows → 501；非 loopback → 403；同一时刻只允许一个 → 第二个 409
// - 弹窗进程异步 spawn（不阻塞事件循环）+ 120s 硬超时；支持 `pickNativeDirImpl` 依赖注入（单测绝不弹真窗口）

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export const NATIVE_PICK_TIMEOUT_MS = 120000;
/**
 * #74：PowerShell 脚本落盘时**必须带 BOM**。
 * Windows PowerShell 5.1 读 `.ps1` 时，无 BOM 会按 ANSI（中文机器 = CP936）解码 →
 * 中文字面量乱码 → 引号/括号错位 → 解析失败（朋友机器上就是「窗口异常退出 + 乱码」）。
 * 有 BOM 一律按 UTF-8 读，跨机器一致。
 */
export const PICKER_SCRIPT_BOM = "\uFEFF";
/**
 * #74：`-EncodedCommand` 走命令行参数，Windows 命令行总长上限 32767；
 * 留出余量后取 30000 字符为界，超了就回落 `.ps1` 文件路径（带 BOM）。
 */
export const PICKER_ENCODED_MAX_CHARS = 30000;
/** 默认过滤的系统垃圾目录（用户常用目录如 `.pi` / `.git` 一律保留） */
export const HIDDEN_DIR_NAMES = new Set([
  "$recycle.bin",
  "system volume information",
  "recycler",
  "config.msi",
  "recovery",
]);

const WIN_DRIVE_LETTERS = "CDEFGHIJKLMNOPQRSTUVWXYZ".split("");

function dirErr(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

/** 是否本机回环（不信 X-Forwarded-For：只认 TCP 对端地址） */
export function isLoopbackAddr(addr) {
  if (typeof addr !== "string") return false;
  let value = addr.trim().toLowerCase();
  if (!value) return false;
  if (value.startsWith("::ffff:")) value = value.slice("::ffff:".length);
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

/** 原生弹窗是否可用：Windows + 本机回环（Tailscale/局域网手机一律 false） */
export function nativePickerAvailable({ platform = process.platform, remoteAddress } = {}) {
  return platform === "win32" && isLoopbackAddr(remoteAddress);
}

/**
 * 路径归一（纯函数）：
 * - 去首尾空白；空字节 → 400
 * - Windows `C:` → `C:\`（否则 path.resolve 会把它当相对路径，落到进程 cwd 上）
 * - 末尾多余分隔符去掉（根目录保留）
 */
export function normalizeDirPath(raw, { platform = process.platform } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  if (text.includes("\0")) throw dirErr("BAD_REQUEST", 400, "路径含非法字符");
  let value = text;
  if (platform === "win32") {
    value = value.replace(/\//g, "\\");
    if (/^[A-Za-z]:$/.test(value)) value = `${value}\\`;
  }
  const resolved = path.resolve(value);
  const root = path.parse(resolved).root;
  if (resolved.length > root.length) return resolved.replace(/[\\/]+$/, "") || root;
  return resolved;
}

/** 盘符列表（Windows）：并发生成/探测，只保留真实存在的；探测失败静默跳过，不阻塞 */
export async function listDriveLocations({ platform = process.platform } = {}) {
  if (platform !== "win32") return [{ id: "root", label: "根目录", path: "/", kind: "drive" }];
  const probed = await Promise.all(
    WIN_DRIVE_LETTERS.map(async (letter) => {
      const drivePath = `${letter}:\\`;
      try {
        await fsp.access(drivePath);
        return { id: `drive-${letter}`, label: `本地磁盘 (${letter}:)`, path: drivePath, kind: "drive" };
      } catch {
        return null;
      }
    }),
  );
  return probed.filter(Boolean);
}

/** 快捷位置：主目录 + 盘符/根 */
export async function listLocations({ platform = process.platform, homedir = os.homedir() } = {}) {
  const locations = [{ id: "home", label: "主目录", path: homedir, kind: "home" }];
  locations.push(...(await listDriveLocations({ platform })));
  return locations;
}

/** 面包屑：从根到当前目录逐级；根目录只有一级 */
export function crumbsFor(dir) {
  const resolved = path.resolve(dir);
  const root = path.parse(resolved).root;
  const crumbs = [{ label: root, path: root }];
  const rest = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of rest) {
    current = path.join(current, part);
    crumbs.push({ label: part, path: current });
  }
  return crumbs;
}

/** 上层目录（根目录 → null） */
export function parentOf(dir) {
  const resolved = path.resolve(dir);
  const parent = path.dirname(resolved);
  if (parent === resolved) return null;
  if (path.parse(resolved).root === resolved) return null;
  return parent;
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

/**
 * 列一个目录的子目录。
 * @param {object} opts
 * @param {string} opts.dir            目标目录（空 → homedir）
 * @param {string} [opts.platform]
 * @param {string} [opts.homedir]
 * @param {Array} [opts.locations]     快捷位置（不给则现算）
 * @param {boolean} [opts.nativePickerAvailable] 由调用方按请求来源判定
 * @returns {Promise<{path,parent,crumbs,dirs,locations,nativePickerAvailable}>}
 */
export async function listDirs({
  dir,
  platform = process.platform,
  homedir = os.homedir(),
  locations,
  pickerAvailable = false,
} = {}) {
  const requested = normalizeDirPath(dir, { platform }) || path.resolve(homedir);
  const target = path.resolve(requested);

  let st;
  try {
    st = await fsp.stat(target);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw dirErr("NOT_FOUND", 404, "目录不存在");
    if (err?.code === "EACCES" || err?.code === "EPERM") throw dirErr("FORBIDDEN", 403, "无权限访问该目录");
    throw dirErr("BAD_REQUEST", 400, `路径不可访问：${err?.code || err?.message}`);
  }
  if (!st.isDirectory()) throw dirErr("BAD_REQUEST", 400, "路径不是目录");

  let dirents;
  try {
    dirents = await fsp.readdir(target, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "EACCES" || err?.code === "EPERM") throw dirErr("FORBIDDEN", 403, "无权限访问该目录");
    throw dirErr("PI_ERROR", 502, `目录读取失败：${err?.code || err?.message}`);
  }

  const dirs = [];
  for (const entry of dirents) {
    if (HIDDEN_DIR_NAMES.has(entry.name.toLowerCase())) continue;
    const abs = path.join(target, entry.name);
    let accessible = true;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      // 符号链接/junction：解析后仍是目录才算目录；解析失败但看起来是指向目录 → 保留并标 accessible:false
      try {
        isDir = (await fsp.stat(abs)).isDirectory();
      } catch {
        isDir = true;
        accessible = false;
      }
    }
    if (!isDir) continue; // 普通文件一律过滤
    dirs.push({ name: entry.name, path: abs, accessible });
  }
  dirs.sort(byName);

  return {
    path: target,
    parent: parentOf(target),
    crumbs: crumbsFor(target),
    dirs,
    locations: locations ?? (await listLocations({ platform, homedir })),
    nativePickerAvailable: !!pickerAvailable,
  };
}

/** 默认实现：Windows 原生文件夹弹窗（顶层透明宿主窗体，避免弹窗藏在浏览器后面） */
export function buildPickerScript() {
  return `param([string]$InitialDir = "")
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = "选择项目文件夹"
$dialog.ShowNewFolderButton = $true
try { if ($InitialDir -and (Test-Path -LiteralPath $InitialDir)) { $dialog.SelectedPath = $InitialDir } } catch {}
$owner = New-Object System.Windows.Forms.Form
$owner.Text = "pi-shell"
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Opacity = 0
$owner.Show()
$owner.Activate()
try {
  $result = $dialog.ShowDialog($owner)
} finally {
  $owner.Close()
  $owner.Dispose()
}
if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
  [Console]::Out.WriteLine("PICKED:" + $dialog.SelectedPath)
} else {
  [Console]::Out.WriteLine("CANCELLED")
}
`;
}

/** 落盘内容：BOM + 脚本（PowerShell 5.1 有 BOM 一律按 UTF-8 读） */
export function pickerScriptFileText(script) {
  return PICKER_SCRIPT_BOM + String(script ?? "");
}

/** `-EncodedCommand` 载荷：UTF-16LE → base64（PowerShell 只认这个编码，UTF-8 会乱码） */
export function encodePickerScriptCommand(script) {
  return Buffer.from(String(script ?? ""), "utf16le").toString("base64");
}

/** `PI_SHELL_PICK_PS_FILE=1` → 强制走 `.ps1` 文件路径（排查/回退用） */
export function pickerScriptFileForced(env = process.env) {
  return ["1", "true", "yes"].includes(String(env?.PI_SHELL_PICK_PS_FILE ?? "").trim().toLowerCase());
}

/**
 * 生成启动计划（纯函数，可单测）：默认 `-EncodedCommand`，超长/被强制时回落文件路径。
 * @returns {{mode:"encoded"|"file", encodedCommand:string, args:string[]|null, reason:string|null}}
 */
export function planPickerSpawn(script, { forceFile = pickerScriptFileForced() } = {}) {
  const encodedCommand = encodePickerScriptCommand(script);
  if (!forceFile && encodedCommand.length <= PICKER_ENCODED_MAX_CHARS) {
    return {
      mode: "encoded",
      encodedCommand,
      reason: null,
      args: ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedCommand],
    };
  }
  return { mode: "file", encodedCommand, args: null, reason: forceFile ? "forced" : "too_long" };
}

/** stderr 只取首行（桥侧错误信息不许塞乱码进 UI，完整内容进 bridge.log） */
export function firstStderrLine(stderr) {
  return String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
}

/** 真正拉起系统弹窗（异步、不阻塞事件循环、120s 硬超时） */
export function pickNativeDir({ initialDir = "", timeoutMs = NATIVE_PICK_TIMEOUT_MS, log = () => {}, script } = {}) {
  return new Promise((resolve, reject) => {
    let scriptPath = "";
    const run = async () => {
      const source = typeof script === "string" ? script : buildPickerScript();
      const plan = planPickerSpawn(source);
      let args;
      if (plan.mode === "encoded") {
        args = plan.args;
      } else {
        if (plan.reason === "too_long") {
          log("warn", "dir_pick_script_too_long", { chars: plan.encodedCommand.length });
        }
        scriptPath = path.join(os.tmpdir(), `pi-shell-pick-${process.pid}-${Date.now()}.ps1`);
        await fsp.writeFile(scriptPath, pickerScriptFileText(source), "utf8");
        args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptPath, initialDir || ""];
      }
      log("info", "dir_pick_spawn", { mode: plan.mode, encodedChars: plan.encodedCommand.length });
      const child = spawn("powershell.exe", args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = async (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        await fsp.rm(scriptPath, { force: true }).catch(() => {});
        fn(value);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        void finish(reject, dirErr("TIMEOUT", 504, "系统文件夹窗口超时未响应"));
      }, timeoutMs);
      timer.unref?.();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (stdout.length < 64 * 1024) stdout += chunk;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        if (stderr.length < 8 * 1024) stderr += chunk;
      });
      child.on("error", (err) => void finish(reject, dirErr("PI_ERROR", 502, `无法启动文件夹窗口：${err?.message}`)));
      child.on("close", (exitCode) => {
        const picked = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .reverse()
          .find((line) => line.startsWith("PICKED:"));
        if (picked) return void finish(resolve, { cancelled: false, path: picked.slice("PICKED:".length).trim() });
        if (/CANCELLED/.test(stdout)) return void finish(resolve, { cancelled: true, path: null });
        // #74：完整 stderr 只进日志；UI 只给一句可操作的话 + exitCode（≤200 字符）
        const first = firstStderrLine(stderr);
        if (stderr.trim()) {
          log("warn", "dir_pick_ps_stderr", { exit: exitCode ?? null, mode: plan.mode, stderr: stderr.trim().slice(0, 4000) });
        }
        const message = `文件夹窗口启动失败（exit=${exitCode ?? "?"}）。可改用「浏览其他目录…」在页面内选择。`.slice(0, 200);
        const err = dirErr("PI_ERROR", 502, message);
        err.exitCode = exitCode ?? null;
        err.stderrFirst = first.slice(0, 200);
        err.stderrLength = stderr.length;
        return void finish(reject, err);
      });
    };
    run().catch((err) => reject(dirErr("PI_ERROR", 502, `文件夹窗口启动失败：${err?.message}`)));
  });
}

/**
 * 原生弹窗调度器：防重入互斥 + 依赖注入（单测注入 stub，永不弹真窗口）。
 */
export class DirPicker {
  constructor({ impl = null, timeoutMs = NATIVE_PICK_TIMEOUT_MS, log } = {}) {
    this.log = log || (() => {});
    // 默认实现走 pickNativeDir，并把本调度器的 log 传下去（脚本超长告警 / stderr 落日志）
    this.impl = impl || ((opts = {}) => pickNativeDir({ ...opts, log: this.log }));
    this.timeoutMs = timeoutMs;
    this._busy = false;
  }

  get busy() {
    return this._busy;
  }

  /**
   * @param {{initialDir?:string}} [opts]
   * @returns {Promise<{cancelled:boolean, path:string|null}>}
   */
  async pick({ initialDir = "" } = {}) {
    if (this._busy) throw dirErr("CONFLICT", 409, "系统文件夹窗口已打开");
    this._busy = true;
    const startedAt = Date.now();
    try {
      const result = await this.impl({ initialDir: initialDir || "", timeoutMs: this.timeoutMs });
      const picked = typeof result?.path === "string" && result.path.trim() ? result.path.trim() : null;
      if (!picked) {
        this.log("info", "dir_pick_cancelled", { ms: Date.now() - startedAt });
        return { cancelled: true, path: null };
      }
      const resolved = normalizeDirPath(picked);
      let isDir = false;
      try {
        isDir = (await fsp.stat(resolved)).isDirectory();
      } catch {}
      if (!isDir) {
        this.log("warn", "dir_pick_invalid", { path: resolved });
        return { cancelled: true, path: null };
      }
      this.log("info", "dir_pick_done", { path: resolved, ms: Date.now() - startedAt });
      return { cancelled: false, path: resolved };
    } finally {
      this._busy = false;
    }
  }
}