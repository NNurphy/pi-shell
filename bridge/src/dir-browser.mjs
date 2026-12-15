// pi-shell bridge · directory browser (HTTP) & Windows native folder picker
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export const NATIVE_PICK_TIMEOUT_MS = 120000;
export const PICKER_SCRIPT_BOM = "\uFEFF";
export const PICKER_ENCODED_MAX_CHARS = 30000;
export const HIDDEN_DIR_NAMES = new Set(["$recycle.bin", "system volume information", "recycler", "config.msi", "recovery"]);

const WIN_DRIVE_LETTERS = "CDEFGHIJKLMNOPQRSTUVWXYZ".split("");
const dirErr = (code, status, message) => Object.assign(new Error(message), { code, status });
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

export function isLoopbackAddr(addr) {
  if (typeof addr !== "string") return false;
  let value = addr.trim().toLowerCase();
  if (!value) return false;
  if (value.startsWith("::ffff:")) value = value.slice(7);
  return value === "::1" || value === "0:0:0:0:0:0:0:1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

export function nativePickerAvailable({ platform = process.platform, remoteAddress } = {}) {
  return platform === "win32" && isLoopbackAddr(remoteAddress);
}

export function normalizeDirPath(raw, { platform = process.platform } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  if (text.includes("\0")) throw dirErr("BAD_REQUEST", 400, "路径含非法字符");
  let value = text;
  if (platform === "win32") {
    value = value.replace(/\//g, "\\");
    if (/^[A-Za-z]:$/.test(value)) value = `${value}\\`;
  }
  const resolved = path.resolve(value), root = path.parse(resolved).root;
  return resolved.length > root.length ? (resolved.replace(/[\\/]+$/, "") || root) : resolved;
}

export async function listDriveLocations({ platform = process.platform } = {}) {
  if (platform !== "win32") return [{ id: "root", label: "根目录", path: "/", kind: "drive" }];
  const probed = await Promise.all(WIN_DRIVE_LETTERS.map(async (letter) => {
    const drivePath = `${letter}:\\`;
    try { await fsp.access(drivePath); return { id: `drive-${letter}`, label: `本地磁盘 (${letter}:)`, path: drivePath, kind: "drive" }; } catch { return null; }
  }));
  return probed.filter(Boolean);
}

export async function listLocations({ platform = process.platform, homedir = os.homedir() } = {}) {
  return [{ id: "home", label: "主目录", path: homedir, kind: "home" }, ...(await listDriveLocations({ platform }))];
}

export function crumbsFor(dir) {
  const resolved = path.resolve(dir), root = path.parse(resolved).root;
  const crumbs = [{ label: root, path: root }];
  let current = root;
  for (const part of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    crumbs.push({ label: part, path: current });
  }
  return crumbs;
}

export function parentOf(dir) {
  const resolved = path.resolve(dir), parent = path.dirname(resolved);
  return parent === resolved || path.parse(resolved).root === resolved ? null : parent;
}

export async function listDirs({ dir, platform = process.platform, homedir = os.homedir(), locations, pickerAvailable = false } = {}) {
  const target = path.resolve(normalizeDirPath(dir, { platform }) || path.resolve(homedir));
  let st;
  try { st = await fsp.stat(target); } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw dirErr("NOT_FOUND", 404, "目录不存在");
    if (err?.code === "EACCES" || err?.code === "EPERM") throw dirErr("FORBIDDEN", 403, "无权限访问该目录");
    throw dirErr("BAD_REQUEST", 400, `路径不可访问：${err?.code || err?.message}`);
  }
  if (!st.isDirectory()) throw dirErr("BAD_REQUEST", 400, "路径不是目录");
  let dirents;
  try { dirents = await fsp.readdir(target, { withFileTypes: true }); } catch (err) {
    if (err?.code === "EACCES" || err?.code === "EPERM") throw dirErr("FORBIDDEN", 403, "无权限访问该目录");
    throw dirErr("PI_ERROR", 502, `目录读取失败：${err?.code || err?.message}`);
  }
  const dirs = [];
  for (const entry of dirents) {
    if (HIDDEN_DIR_NAMES.has(entry.name.toLowerCase())) continue;
    const abs = path.join(target, entry.name);
    let accessible = true, isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try { isDir = (await fsp.stat(abs)).isDirectory(); } catch { isDir = true; accessible = false; }
    }
    if (isDir) dirs.push({ name: entry.name, path: abs, accessible });
  }
  dirs.sort(byName);
  return {
    path: target, parent: parentOf(target), crumbs: crumbsFor(target), dirs,
    locations: locations ?? (await listLocations({ platform, homedir })),
    nativePickerAvailable: Boolean(pickerAvailable),
  };
}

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

export const pickerScriptFileText = (script) => PICKER_SCRIPT_BOM + String(script ?? "");
export const encodePickerScriptCommand = (script) => Buffer.from(String(script ?? ""), "utf16le").toString("base64");
export const pickerScriptFileForced = (env = process.env) => ["1", "true", "yes"].includes(String(env?.PI_SHELL_PICK_PS_FILE ?? "").trim().toLowerCase());
export const firstStderrLine = (stderr) => String(stderr ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";

export function planPickerSpawn(script, { forceFile = pickerScriptFileForced() } = {}) {
  const encodedCommand = encodePickerScriptCommand(script);
  if (!forceFile && encodedCommand.length <= PICKER_ENCODED_MAX_CHARS) {
    return { mode: "encoded", encodedCommand, reason: null, args: ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedCommand] };
  }
  return { mode: "file", encodedCommand, args: null, reason: forceFile ? "forced" : "too_long" };
}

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
        if (plan.reason === "too_long") log("warn", "dir_pick_script_too_long", { chars: plan.encodedCommand.length });
        scriptPath = path.join(os.tmpdir(), `pi-shell-pick-${process.pid}-${Date.now()}.ps1`);
        await fsp.writeFile(scriptPath, pickerScriptFileText(source), "utf8");
        args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptPath, initialDir || ""];
      }
      log("info", "dir_pick_spawn", { mode: plan.mode, encodedChars: plan.encodedCommand.length });
      const child = spawn("powershell.exe", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "", settled = false;
      const finish = async (fn, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        await fsp.rm(scriptPath, { force: true }).catch(() => {});
        fn(value);
      };
      const timer = setTimeout(() => { try { child.kill(); } catch {} void finish(reject, dirErr("TIMEOUT", 504, "系统文件夹窗口超时未响应")); }, timeoutMs);
      timer.unref?.();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => { if (stdout.length < 65536) stdout += c; });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c) => { if (stderr.length < 8192) stderr += c; });
      child.on("error", (err) => void finish(reject, dirErr("PI_ERROR", 502, `无法启动文件夹窗口：${err?.message}`)));
      child.on("close", (exitCode) => {
        const picked = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse().find((l) => l.startsWith("PICKED:"));
        if (picked) return void finish(resolve, { cancelled: false, path: picked.slice(7).trim() });
        if (/CANCELLED/.test(stdout)) return void finish(resolve, { cancelled: true, path: null });
        const first = firstStderrLine(stderr);
        if (stderr.trim()) log("warn", "dir_pick_ps_stderr", { exit: exitCode ?? null, mode: plan.mode, stderr: stderr.trim().slice(0, 4000) });
        const err = dirErr("PI_ERROR", 502, `文件夹窗口启动失败（exit=${exitCode ?? "?"}）。可改用「浏览其他目录…」在页面内选择。`.slice(0, 200));
        err.exitCode = exitCode ?? null; err.stderrFirst = first.slice(0, 200); err.stderrLength = stderr.length;
        return void finish(reject, err);
      });
    };
    run().catch((err) => reject(dirErr("PI_ERROR", 502, `文件夹窗口启动失败：${err?.message}`)));
  });
}

export class DirPicker {
  constructor({ impl = null, timeoutMs = NATIVE_PICK_TIMEOUT_MS, log } = {}) {
    this.log = log || (() => {});
    this.impl = impl || ((opts = {}) => pickNativeDir({ ...opts, log: this.log }));
    this.timeoutMs = timeoutMs;
    this._busy = false;
  }

  get busy() { return this._busy; }

  async pick({ initialDir = "" } = {}) {
    if (this._busy) throw dirErr("CONFLICT", 409, "系统文件夹窗口已打开");
    this._busy = true;
    const startedAt = Date.now();
    try {
      const result = await this.impl({ initialDir: initialDir || "", timeoutMs: this.timeoutMs });
      const picked = typeof result?.path === "string" && result.path.trim() ? result.path.trim() : null;
      if (!picked) { this.log("info", "dir_pick_cancelled", { ms: Date.now() - startedAt }); return { cancelled: true, path: null }; }
      const resolved = normalizeDirPath(picked);
      let isDir = false;
      try { isDir = (await fsp.stat(resolved)).isDirectory(); } catch {}
      if (!isDir) { this.log("warn", "dir_pick_invalid", { path: resolved }); return { cancelled: true, path: null }; }
      this.log("info", "dir_pick_done", { path: resolved, ms: Date.now() - startedAt });
      return { cancelled: false, path: resolved };
    } finally { this._busy = false; }
  }
}
