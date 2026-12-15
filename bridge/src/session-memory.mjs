// pi-shell bridge · per-client last-opened session metadata sidecar (N-07: metadata only)
import path from "node:path";
import { DebouncedJsonStore, isWin, normalizeAt, resolveSidecarFile } from "./json-store.mjs";

export const SESSION_MEMORY_MAX = 64;
export const SESSION_MEMORY_VERSION = 1;
export const SESSION_MEMORY_DEBOUNCE_MS = 200;
export const LAST_SESSIONS_FILE_NAME = "pi-shell-last-sessions.json";

export function resolveLastSessionsFile({ env = process.env, agentDir, sessionsDir } = {}) {
  return resolveSidecarFile({ env, envKey: "PI_SHELL_LAST_SESSIONS_FILE", fileName: LAST_SESSIONS_FILE_NAME, agentDir, sessionsDir });
}

function normalizeModel(model) {
  if (!model || typeof model !== "object" || Array.isArray(model)) return null;
  const provider = typeof model.provider === "string" && model.provider ? model.provider : null;
  const id = typeof model.id === "string" && model.id ? model.id : null;
  const name = typeof model.name === "string" && model.name ? model.name : null;
  return provider || id || name ? { provider, id, name } : null;
}

export function normalizeSessionRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.path !== "string" || !value.path.trim()) return null;
  return {
    path: path.resolve(value.path),
    cwd: typeof value.cwd === "string" && value.cwd ? path.resolve(value.cwd) : null,
    model: normalizeModel(value.model),
    thinkingLevel: typeof value.thinkingLevel === "string" && value.thinkingLevel ? value.thinkingLevel : null,
    at: normalizeAt(value.at),
  };
}

const cloneRecord = (r) => (r ? { ...r, model: r.model ? { ...r.model } : null } : null);
const normPath = (v) => (isWin ? String(v ?? "").toLowerCase() : String(v ?? ""));

export class SessionMemoryStore extends DebouncedJsonStore {
  constructor({ filePath, max = SESSION_MEMORY_MAX, log } = {}) {
    super({ filePath, max, delay: SESSION_MEMORY_DEBOUNCE_MS, log, writeFailedEvent: "session_memory_write_failed", logFile: true });
  }

  loadSync() {
    return super.loadSync((doc) => {
      const sessions = doc && typeof doc === "object" && !Array.isArray(doc) && doc.sessions && typeof doc.sessions === "object" && !Array.isArray(doc.sessions) ? doc.sessions : null;
      if (!sessions) throw new Error("缺少 sessions 对象");
      for (const [rawKey, value] of Object.entries(sessions)) {
        const clientId = String(rawKey ?? "").trim();
        const record = normalizeSessionRecord(value);
        if (clientId && record) this.records.set(clientId, record);
      }
      this.pruneByField("at");
      if (this.records.size > 0) this.log("info", "session_memory_loaded", { file: this.filePath, count: this.records.size });
    }, {
      onError: (err, stage) => {
        if (stage !== "read") this.records.clear();
        this.log("warn", "session_memory_load_failed", { file: this.filePath, reason: stage === "read" ? (err?.code || err?.message) : (err?.message || String(err)) });
      },
    });
  }

  get(clientId) { return clientId ? cloneRecord(this.records.get(clientId)) : null; }
  has(clientId) { return Boolean(clientId) && this.records.has(clientId); }

  set(clientId, record, { delay = SESSION_MEMORY_DEBOUNCE_MS } = {}) {
    const key = typeof clientId === "string" ? clientId.trim() : "";
    const normalized = normalizeSessionRecord(record);
    if (!key || !normalized) return null;
    this.records.set(key, normalized);
    this.pruneByField("at");
    this.dirty = true;
    this.scheduleFlush(delay);
    return cloneRecord(normalized);
  }

  delete(clientId, { delay = SESSION_MEMORY_DEBOUNCE_MS } = {}) {
    const key = typeof clientId === "string" ? clientId.trim() : "";
    if (!key || !this.records.delete(key)) return false;
    this.dirty = true;
    this.scheduleFlush(delay);
    return true;
  }

  relocatePaths(moves = [], newCwd = null, oldCwd = null) {
    const map = new Map();
    for (const move of Array.isArray(moves) ? moves : []) {
      const from = typeof move?.from === "string" && move.from ? path.resolve(move.from) : "";
      const to = typeof move?.to === "string" && move.to ? path.resolve(move.to) : "";
      if (from && to) map.set(normPath(from), to);
    }
    const nextCwd = typeof newCwd === "string" && newCwd ? path.resolve(newCwd) : null;
    const prevCwdKey = typeof oldCwd === "string" && oldCwd ? normPath(path.resolve(oldCwd)) : null;
    if (!map.size && !nextCwd) return 0;
    let changed = 0;
    for (const [clientId, record] of this.records) {
      const hit = map.get(normPath(record.path));
      const cwdHit = Boolean(nextCwd && record.cwd && prevCwdKey && normPath(record.cwd) === prevCwdKey);
      if (!hit && !cwdHit) continue;
      this.records.set(clientId, { ...record, path: hit ?? record.path, cwd: nextCwd ?? record.cwd });
      changed += 1;
    }
    if (changed) { this.dirty = true; this.scheduleFlush(); }
    return changed;
  }

  toObject(now = new Date()) {
    const sessions = {};
    for (const key of [...this.records.keys()].sort()) sessions[key] = cloneRecord(this.records.get(key));
    return { version: SESSION_MEMORY_VERSION, updatedAt: now instanceof Date ? now.toISOString() : String(now), sessions };
  }
}
