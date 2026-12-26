// bridge/src/log.mjs · 日志按大小轮转 + 异步批量缓冲写入（零第三方依赖）

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const MB = 1024 * 1024;
export const DEFAULT_MAX_MB = 5;
export const DEFAULT_KEEP = 5;
export const DEFAULT_ROTATE_FILES = ["launcher.log", "notify.log", "mcp.log"];
export const ROTATE_EVENT = "log_rotated";

const positiveNumber = (raw, fallback) => {
  const value = raw == null ? NaN : Number(String(raw).trim() || NaN);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const positiveInt = (raw, fallback) => {
  const n = Math.floor(positiveNumber(raw, NaN));
  return n >= 1 ? n : fallback;
};
const errorMessage = (err) => (err?.code ? `${err.code}: ${err.message}` : String(err?.message ?? err));

export const resolveLogLimits = (env = process.env) => ({
  maxMB: positiveNumber(env.PI_SHELL_LOG_MAX_MB, DEFAULT_MAX_MB),
  keep: positiveInt(env.PI_SHELL_LOG_KEEP, DEFAULT_KEEP),
});

export const maxBytesFor = (maxMB) => {
  const n = Number(maxMB);
  return Math.floor((Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_MB) * MB);
};

export function rotationPlan(file, keep = DEFAULT_KEEP) {
  const k = positiveInt(keep, DEFAULT_KEEP);
  const moves = [];
  for (let i = k - 1; i >= 1; i--) moves.push({ from: `${file}.${i}`, to: `${file}.${i + 1}` });
  moves.push({ from: file, to: `${file}.1` });
  return { keep: k, deleteTarget: `${file}.${k}`, moves };
}

export const formatRotationLine = (from, to, bytes, date = new Date()) =>
  `${date.toISOString()}|info|${ROTATE_EVENT}|from=${from} to=${to} bytes=${bytes}`;

export function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "-";
  if (v >= MB) return `${(v / MB).toFixed(2)}MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)}KB`;
  return `${v}B`;
}

function statSyncOrNull(file) {
  try { const st = fs.statSync(file); return st.isFile() ? st.size : null; }
  catch (err) { if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null; throw err; }
}
async function statAsyncOrNull(file) {
  try { const st = await fsp.stat(file); return st.isFile() ? st.size : null; }
  catch (err) { if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null; throw err; }
}

function extraRotatedFiles(file, keep) {
  const dir = path.dirname(file), base = path.basename(file);
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(\\d+)$`);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const extras = [];
  for (const name of names) {
    const hit = re.exec(name);
    if (hit && Number(hit[1]) > keep) extras.push({ file: path.join(dir, name), index: Number(hit[1]) });
  }
  return extras.sort((a, b) => a.index - b.index).map((item) => item.file);
}

const newResult = (file, maxMB, keep, dryRun) => ({
  file, size: 0, maxMB, maxBytes: maxBytesFor(maxMB), keep,
  rotated: false, dryRun, action: "none", to: null, moves: [], deleted: [], error: null,
});

export function rotateIfNeeded(file, maxMB = DEFAULT_MAX_MB, keep = DEFAULT_KEEP, options = {}) {
  const { dryRun = false, announce = true, now = () => new Date() } = options;
  const k = positiveInt(keep, DEFAULT_KEEP);
  const result = newResult(file, maxMB, k, dryRun);
  let size;
  try { size = statSyncOrNull(file); } catch (err) { return Object.assign(result, { action: "error", error: errorMessage(err) }); }
  if (size === null) return Object.assign(result, { action: "missing" });
  result.size = size;
  if (size <= result.maxBytes) return result;

  const plan = rotationPlan(file, k);
  result.to = plan.moves[plan.moves.length - 1].to;
  const targets = [plan.deleteTarget, ...extraRotatedFiles(file, k)];
  if (dryRun) {
    result.action = "would-rotate";
    result.moves = plan.moves.filter(({ from }) => statSyncOrNull(from) !== null);
    result.deleted = targets.filter((t) => statSyncOrNull(t) !== null);
    return result;
  }
  try {
    for (const t of targets) if (statSyncOrNull(t) !== null) { fs.unlinkSync(t); result.deleted.push(t); }
    for (const { from, to } of plan.moves) if (statSyncOrNull(from) !== null) { fs.renameSync(from, to); result.moves.push({ from, to }); }
    result.rotated = result.moves.length > 0;
    result.action = result.rotated ? "rotated" : "none";
    if (result.rotated && announce) try { fs.appendFileSync(file, `${formatRotationLine(file, result.to, size, now())}\n`, "utf8"); } catch {}
  } catch (err) { Object.assign(result, { action: "error", error: errorMessage(err) }); }
  return result;
}

const asyncQueues = new Map();
const existsAsync = (file) => fsp.access(file).then(() => true, () => false);

export function rotateIfNeededAsync(file, maxMB = DEFAULT_MAX_MB, keep = DEFAULT_KEEP, options = {}) {
  const key = path.resolve(file);
  const prev = asyncQueues.get(key) ?? Promise.resolve();
  const run = prev.then(() => rotateAsync(file, maxMB, keep, options), () => rotateAsync(file, maxMB, keep, options));
  const guard = run.catch(() => {});
  asyncQueues.set(key, guard);
  guard.then(() => { if (asyncQueues.get(key) === guard) asyncQueues.delete(key); });
  return run;
}

async function rotateAsync(file, maxMB, keep, options) {
  const { dryRun = false, announce = true, now = () => new Date() } = options;
  const k = positiveInt(keep, DEFAULT_KEEP);
  const result = newResult(file, maxMB, k, dryRun);
  let size;
  try { size = await statAsyncOrNull(file); } catch (err) { return Object.assign(result, { action: "error", error: errorMessage(err) }); }
  if (size === null) return Object.assign(result, { action: "missing" });
  result.size = size;
  if (size <= result.maxBytes) return result;

  const plan = rotationPlan(file, k);
  result.to = plan.moves[plan.moves.length - 1].to;
  try {
    for (const t of [plan.deleteTarget, ...extraRotatedFiles(file, k)]) if (await existsAsync(t)) { await fsp.unlink(t); result.deleted.push(t); }
    for (const { from, to } of plan.moves) if (await existsAsync(from)) { await fsp.rename(from, to); result.moves.push({ from, to }); }
    result.rotated = result.moves.length > 0;
    result.action = result.rotated ? "rotated" : "none";
    if (result.rotated && announce) try { await fsp.appendFile(file, `${formatRotationLine(file, result.to, size, now())}\n`, "utf8"); } catch {}
  } catch (err) { Object.assign(result, { action: "error", error: errorMessage(err) }); }
  return result;
}

export function appendWithRotation(file, line, options = {}) {
  const { maxMB = DEFAULT_MAX_MB, keep = DEFAULT_KEEP, now } = options;
  let rotated = null;
  try {
    const size = statSyncOrNull(file);
    if (size !== null && size > maxBytesFor(maxMB)) rotated = rotateIfNeeded(file, maxMB, keep, { now });
    fs.appendFileSync(file, line.endsWith("\n") ? line : `${line}\n`, "utf8");
    return { ok: true, rotated, error: null };
  } catch (err) { return { ok: false, rotated, error: errorMessage(err) }; }
}

/** 异步批量缓冲日志器：内存追踪字节数（免逐行 statSync），常规日志异步合并落盘，关键/退出时 flushSync。 */
export function createBufferedLogger(file, { maxMB = DEFAULT_MAX_MB, keep = DEFAULT_KEEP, flushMs = 200 } = {}) {
  const maxBytes = maxBytesFor(maxMB);
  let trackedBytes = 0, buf = [], timer = null, flushing = false, flushCount = 0, syncGen = 0;
  try { trackedBytes = statSyncOrNull(file) ?? 0; } catch {}

  const schedule = () => {
    if (timer || flushing || !buf.length) return;
    timer = setTimeout(() => { timer = null; void flush(); }, flushMs);
    timer.unref?.();
  };

  // 同步落盘原语：取批、轮转、追加之间没有任何 await，杜绝乱序/丢批/并发轮转。
  function drainSync() {
    while (buf.length) {
      const chunk = buf.splice(0).join("");
      syncGen++;
      try {
        if (trackedBytes > maxBytes) {
          rotateIfNeeded(file, maxMB, keep);
          trackedBytes = statSyncOrNull(file) ?? 0;
        }
        fs.appendFileSync(file, chunk, "utf8");
        trackedBytes += Buffer.byteLength(chunk, "utf8");
      } catch (err) {
        if (err?.code === "EBUSY" || err?.code === "EPERM") {
          // Windows 短暂文件占用：放回队首，交由下一轮定时 flushMs 退避重试。
          buf.unshift(chunk);
          return false;
        }
      }
    }
    return true;
  }

  async function flush() {
    if (flushing || !buf.length) return;
    if (timer) { clearTimeout(timer); timer = null; }
    flushing = true;
    try {
      while (buf.length) {
        if (++flushCount >= 64) {
          flushCount = 0;
          const genBefore = syncGen;
          let size = null;
          try { size = await statAsyncOrNull(file); } catch {}
          if (genBefore === syncGen) trackedBytes = size ?? 0;
        }
        if (!drainSync()) break;
      }
    } finally { flushing = false; schedule(); }
  }

  function flushSync() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!buf.length) return;
    drainSync();
    if (buf.length) schedule();
  }

  return {
    write(line, { sync = false } = {}) {
      buf.push(line.endsWith("\n") ? line : `${line}\n`);
      if (sync) flushSync(); else schedule();
    },
    flush,
    flushSync,
  };
}
