// pi-shell bridge · session origin classification (user / agent / test) + sidecar store
import os from "node:os";
import path from "node:path";
import { DebouncedJsonStore, isWin, normalizeKey } from "./json-store.mjs";

export { normalizeKey };
export const ORIGINS = ["user", "agent", "test"];
export const TOOL_WINDOW_BEFORE_MS = 2000;
export const TOOL_WINDOW_AFTER_MS = 5000;
export const TOOL_WINDOWS_MAX = 200;
export const ORIGINS_MAX_RECORDS = 5000;
export const ORIGINS_FILE_NAME = "sessions-origins.json";
export const TEST_PATH_MARKERS = ["pi-shell-probe", "pi-shell-e2e", "pi-shell-audit"];
export const REASONS = { manual: "manual", agentDir: "agent-dir", toolWindow: "tool-window", testPath: "test-path", testCwd: "test-cwd", user: "default" };

const norm = (p) => { const r = path.resolve(String(p)); return isWin ? r.toLowerCase() : r; };
const normalizeOrigin = (origin) => (ORIGINS.includes(origin) ? origin : null);

function isUnder(parent, child) {
  if (!parent || !child) return false;
  const rel = path.relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toMs(value) {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveAbs({ filePath, fileRelPath, sessionsRoot }) {
  if (filePath) return path.resolve(String(filePath));
  if (!fileRelPath) return null;
  const rel = String(fileRelPath);
  if (path.isAbsolute(rel)) return path.resolve(rel);
  return sessionsRoot ? path.resolve(String(sessionsRoot), rel) : path.resolve(rel);
}

const isTempCwd = (cwd) => Boolean(cwd) && [os.tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR, "/tmp", "/private/tmp"].filter(Boolean).some((r) => isUnder(r, cwd));
const isTestPath = (absPath) => Boolean(absPath) && TEST_PATH_MARKERS.some((m) => String(absPath).replace(/\\/g, "/").toLowerCase().includes(m));

export function inToolWindow(createdAt, toolWindows) {
  const at = toMs(createdAt);
  if (at == null || !Array.isArray(toolWindows)) return false;
  for (const w of toolWindows) {
    const start = toMs(w?.start);
    if (start == null) continue;
    const end = toMs(w?.end) ?? start;
    if (at >= start - TOOL_WINDOW_BEFORE_MS && at <= end + TOOL_WINDOW_AFTER_MS) return true;
  }
  return false;
}

export function classifyOrigin({ fileRelPath, filePath, sessionsRoot, agentRoot, cwd, createdAt, toolWindows, manual } = {}) {
  const manualOrigin = normalizeOrigin(manual?.origin);
  if (manualOrigin) return { origin: manualOrigin, reason: manual?.reason || REASONS.manual };
  const absPath = resolveAbs({ filePath, fileRelPath, sessionsRoot });
  const keyPrefix = agentRoot ? `${path.basename(agentRoot)}/` : "";
  if ((agentRoot && absPath && isUnder(agentRoot, absPath)) || (keyPrefix.length > 1 && normalizeKey(fileRelPath).startsWith(keyPrefix))) {
    return { origin: "agent", reason: REASONS.agentDir };
  }
  if (inToolWindow(createdAt, toolWindows)) return { origin: "agent", reason: REASONS.toolWindow };
  if (isTestPath(absPath)) return { origin: "test", reason: REASONS.testPath };
  if (isTempCwd(cwd)) return { origin: "test", reason: REASONS.testCwd };
  return { origin: "user", reason: REASONS.user };
}

export class ToolWindowTracker {
  constructor({ max = TOOL_WINDOWS_MAX, log } = {}) {
    this.max = max;
    this.log = log || (() => {});
    this.windows = [];
    this.open = new Map();
    this.seq = 0;
  }

  note(record, now = Date.now()) {
    const type = record?.type;
    if (type === "tool_execution_start") {
      const key = record.toolCallId ? String(record.toolCallId) : `anon:${++this.seq}`;
      this.open.set(key, { start: now, tool: record.toolName ?? null });
    } else if (type === "tool_execution_end") {
      const key = record.toolCallId ? String(record.toolCallId) : null;
      const started = key ? this.open.get(key) : null;
      if (key) this.open.delete(key);
      this._push({ start: started?.start ?? now, end: now, tool: record.toolName ?? started?.tool ?? null });
    }
    return this.windows.length;
  }

  _push(window) {
    this.windows.push(window);
    if (this.windows.length > this.max) this.windows.splice(0, this.windows.length - this.max);
  }

  seed(windows) {
    for (const item of windows ?? []) {
      const start = toMs(item?.start), end = toMs(item?.end);
      if (start != null && end != null) this._push({ start, end, tool: item?.tool ?? null });
    }
    return this.windows.length;
  }

  snapshot(now = Date.now()) {
    const closed = this.windows.map((w) => ({ ...w }));
    for (const s of this.open.values()) closed.push({ start: s.start, end: now, tool: s.tool, open: true });
    return closed;
  }

  clear() { this.windows.length = 0; this.open.clear(); }
}

const cmpClassifiedAt = (a, b) => String(a[1].classifiedAt).localeCompare(String(b[1].classifiedAt));

export class OriginStore extends DebouncedJsonStore {
  constructor({ filePath, maxRecords = ORIGINS_MAX_RECORDS, log } = {}) {
    super({ filePath, max: maxRecords, delay: 200, log, writeFailedEvent: "origins_write_failed" });
    this.maxRecords = maxRecords;
  }

  loadSync() {
    return super.loadSync((doc) => {
      const entries = doc && typeof doc === "object" && !Array.isArray(doc) ? Object.entries(doc) : [];
      for (const [key, value] of entries) {
        if (!value || typeof value !== "object") continue;
        const origin = normalizeOrigin(value.origin);
        if (!origin) continue;
        this.records.set(normalizeKey(key), {
          origin,
          reason: typeof value.reason === "string" && value.reason ? value.reason : REASONS.manual,
          classifiedAt: typeof value.classifiedAt === "string" && value.classifiedAt ? value.classifiedAt : new Date(0).toISOString(),
        });
      }
      this.pruneByField(cmpClassifiedAt, this.maxRecords);
    }, { onError: (err) => this.log("warn", "origins_load_failed", { reason: err?.code || err?.message }) });
  }

  get(relPath) { const r = this.records.get(normalizeKey(relPath)); return r ? { ...r } : null; }
  has(relPath) { return this.records.has(normalizeKey(relPath)); }

  delete(relPath) {
    const hit = this.records.delete(normalizeKey(relPath));
    if (hit) this.dirty = true;
    return hit;
  }

  set(relPath, { origin, reason }, at = new Date()) {
    const key = normalizeKey(relPath), normalized = normalizeOrigin(origin);
    if (!key || !normalized) return false;
    const record = { origin: normalized, reason: reason || REASONS.manual, classifiedAt: at instanceof Date ? at.toISOString() : String(at) };
    const prev = this.records.get(key);
    if (prev && prev.origin === record.origin && prev.reason === record.reason) return false;
    this.records.set(key, record);
    this.dirty = true;
    this.pruneByField(cmpClassifiedAt, this.maxRecords);
    return true;
  }

  toObject() {
    const out = {};
    for (const key of [...this.records.keys()].sort()) out[key] = { ...this.records.get(key) };
    return out;
  }
}
