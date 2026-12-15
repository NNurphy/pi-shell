// pi-shell bridge · shared JSON sidecar persistence (atomic tmp+rename, debounce, LRU prune)
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const isWin = process.platform === "win32";
export const normalizeKey = (relPath) => String(relPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");

export function normalizeAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function resolveSidecarFile({ env = process.env, envKey, fileName, agentDir, sessionsDir } = {}) {
  const override = envKey && typeof env[envKey] === "string" ? env[envKey].trim() : "";
  if (override) return path.resolve(override);
  return sessionsDir
    ? path.join(path.dirname(path.resolve(sessionsDir)), fileName)
    : path.join(path.resolve(agentDir ?? "."), fileName);
}

export function readJsonSafe(filePath) {
  let text;
  try { text = fs.readFileSync(filePath, "utf8"); } catch (error) {
    return { ok: false, data: null, enoent: error?.code === "ENOENT", stage: "read", error };
  }
  try { return { ok: true, data: JSON.parse(text), enoent: false, stage: null, error: null }; } catch (error) {
    return { ok: false, data: null, enoent: false, stage: "parse", error };
  }
}

export async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await fsp.rename(tmp, filePath);
  } catch (err) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw err; }
}

export function atomicWriteJsonSync(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) { try { fs.rmSync(tmp, { force: true }); } catch {} throw err; }
}

export function pruneByField(map, max, fieldOrCompare) {
  if (!max || map.size <= max) return 0;
  const cmp = typeof fieldOrCompare === "function" ? fieldOrCompare : (a, b) => (a[1]?.[fieldOrCompare] ?? 0) - (b[1]?.[fieldOrCompare] ?? 0);
  const sorted = [...map.entries()].sort(cmp);
  for (let i = 0, n = map.size - max; i < n; i++) map.delete(sorted[i][0]);
  return sorted.length - map.size;
}

export class DebouncedJsonStore {
  constructor({ filePath, max = 0, delay = 200, log, writeFailedEvent = "store_write_failed", logFile = false } = {}) {
    Object.assign(this, {
      filePath: filePath ? path.resolve(filePath) : "", max, defaultDelay: delay, log: log || (() => {}),
      _writeFailedEvent: writeFailedEvent, _logFile: logFile, records: new Map(), dirty: false, _timer: null, _chain: Promise.resolve(),
    });
  }

  get size() { return this.records.size; }

  loadSync(applyDoc, { onError, clearFirst = false } = {}) {
    if (clearFirst) { this.records.clear(); this.dirty = false; }
    if (!this.filePath) return this;
    const res = readJsonSafe(this.filePath);
    if (!res.ok) { if (!res.enoent) onError?.(res.error, res.stage); return this; }
    try { applyDoc?.(res.data); } catch (err) { onError?.(err, "apply"); }
    return this;
  }

  pruneByField(fieldOrCompare, max = this.max) {
    const removed = pruneByField(this.records, max, fieldOrCompare);
    if (removed > 0) this.dirty = true;
    return removed;
  }

  scheduleFlush(delay = this.defaultDelay) {
    if (!this.filePath || this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; void this.flush(); }, Math.max(0, delay));
    this._timer.unref?.();
  }

  flush() {
    if (!this.filePath || !this.dirty) return this._chain;
    this._chain = this._chain.then(() => this._writeAtomic(), () => this._writeAtomic());
    return this._chain;
  }

  async _writeAtomic() {
    if (!this.filePath || !this.dirty) return;
    const data = this.toObject(); this.dirty = false;
    try { await atomicWriteJson(this.filePath, data); } catch (err) { this._onWriteErr(err); }
  }

  flushSync() {
    if (!this.filePath || !this.dirty) return false;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    const data = this.toObject(); this.dirty = false;
    try { atomicWriteJsonSync(this.filePath, data); return true; } catch (err) { this._onWriteErr(err); return false; }
  }

  _onWriteErr(err) {
    this.dirty = true;
    const meta = this._logFile ? { file: this.filePath, reason: err?.code || err?.message } : { reason: err?.code || err?.message };
    this.log("warn", this._writeFailedEvent, meta);
  }
}
