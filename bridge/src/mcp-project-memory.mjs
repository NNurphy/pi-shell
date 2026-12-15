// pi-shell bridge · per-project (cwd) MCP server allowlist sidecar
import path from "node:path";
import { DebouncedJsonStore, isWin, normalizeAt, resolveSidecarFile } from "./json-store.mjs";

export const MCP_PROJECTS_FILE_NAME = "pi-shell-mcp-projects.json";
export const MCP_PROJECTS_VERSION = 1;
export const MCP_PROJECTS_MAX = 128;
export const MCP_PROJECTS_DEBOUNCE_MS = 200;

const SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

export function resolveMcpProjectsFile({ env = process.env, agentDir, sessionsDir } = {}) {
  return resolveSidecarFile({ env, envKey: "PI_SHELL_MCP_PROJECTS_FILE", fileName: MCP_PROJECTS_FILE_NAME, agentDir, sessionsDir });
}

export function normalizeCwdKey(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return "";
  const resolved = path.resolve(cwd);
  return isWin ? resolved.toLowerCase() : resolved;
}

/** Deduplicated valid server names; empty array is valid (explicit all-off). */
export function normalizeServers(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const name of value) {
    if (typeof name === "string" && SERVER_NAME_RE.test(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

export function normalizeProjectRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.cwd !== "string" || !value.cwd.trim()) return null;
  const servers = normalizeServers(value.servers);
  return servers ? { cwd: path.resolve(value.cwd), servers, at: normalizeAt(value.at) } : null;
}

const cloneRecord = (r) => (r ? { cwd: r.cwd, servers: [...r.servers], at: r.at } : null);

export class McpProjectStore extends DebouncedJsonStore {
  constructor({ filePath, max = MCP_PROJECTS_MAX, log } = {}) {
    super({ filePath, max, delay: MCP_PROJECTS_DEBOUNCE_MS, log, writeFailedEvent: "mcp_project_memory_write_failed", logFile: true });
  }

  loadSync() {
    return super.loadSync((doc) => {
      const projects = doc && typeof doc === "object" && !Array.isArray(doc) && doc.projects && typeof doc.projects === "object" && !Array.isArray(doc.projects) ? doc.projects : null;
      if (!projects) throw new Error("缺少 projects 对象");
      for (const [rawKey, value] of Object.entries(projects)) {
        const record = normalizeProjectRecord(value);
        if (!record) continue;
        const key = normalizeCwdKey(rawKey) || normalizeCwdKey(record.cwd);
        if (key) this.records.set(key, record);
      }
      this.pruneByField("at");
      if (this.records.size > 0) this.log("info", "mcp_project_memory_loaded", { file: this.filePath, count: this.records.size });
    }, {
      onError: (err, stage) => {
        if (stage !== "read") this.records.clear();
        this.log("warn", "mcp_project_memory_load_failed", { file: this.filePath, reason: stage === "read" ? (err?.code || err?.message) : (err?.message || String(err)) });
      },
    });
  }

  get(cwd) { const key = normalizeCwdKey(cwd); return key ? cloneRecord(this.records.get(key)) : null; }
  has(cwd) { const key = normalizeCwdKey(cwd); return Boolean(key) && this.records.has(key); }

  set(cwd, servers, { delay = MCP_PROJECTS_DEBOUNCE_MS } = {}) {
    if (typeof cwd !== "string" || !cwd.trim()) return null;
    const list = normalizeServers(servers);
    if (!list) return null;
    const normalized = { cwd: path.resolve(cwd), servers: list, at: Date.now() };
    this.records.set(normalizeCwdKey(cwd), normalized);
    this.pruneByField("at");
    this.dirty = true;
    this.scheduleFlush(delay);
    return cloneRecord(normalized);
  }

  delete(cwd, { delay = MCP_PROJECTS_DEBOUNCE_MS } = {}) {
    const key = normalizeCwdKey(cwd);
    if (!key || !this.records.delete(key)) return false;
    this.dirty = true;
    this.scheduleFlush(delay);
    return true;
  }

  relocate(oldCwd, newCwd) {
    const fromKey = normalizeCwdKey(oldCwd), toKey = normalizeCwdKey(newCwd);
    if (!fromKey || !toKey || fromKey === toKey) return 0;
    const record = this.records.get(fromKey);
    if (!record) return 0;
    this.records.delete(fromKey);
    const moved = { ...record, cwd: path.resolve(newCwd) };
    const existing = this.records.get(toKey);
    if (!existing) this.records.set(toKey, moved);
    else if (existing.at <= moved.at) this.records.set(toKey, { ...moved, at: Math.max(moved.at, existing.at) });
    else this.records.set(toKey, existing);
    this.pruneByField("at");
    this.dirty = true;
    this.scheduleFlush();
    return 1;
  }

  toObject(now = new Date()) {
    const projects = {};
    for (const key of [...this.records.keys()].sort()) projects[key] = cloneRecord(this.records.get(key));
    return { version: MCP_PROJECTS_VERSION, updatedAt: now instanceof Date ? now.toISOString() : String(now), projects };
  }
}
