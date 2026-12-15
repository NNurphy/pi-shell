// pi-shell bridge · read-only session index & head/tail JSONL scanner
import fsp from "node:fs/promises";
import path from "node:path";

export const HEAD_SCAN_BYTES = 64 * 1024;
export const HEAD_SCAN_LINES = 64;
export const TAIL_SCAN_BYTES = 256 * 1024;
export const TAIL_SCAN_MAX_BYTES = 1024 * 1024;
export const TITLE_MAX_CHARS = 30;
export const SNIPPET_MAX_CHARS = 120;

const isWin = process.platform === "win32";
const cwdKey = (v) => (isWin ? String(v || "").toLowerCase() : String(v || ""));
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();

export function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const b of content) if (b?.type === "text" && typeof b.text === "string") out += b.text;
  return out;
}

function parseLine(line) {
  if (!line) return null;
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

function splitLines(text, { dropFirst = false, dropLast = false } = {}) {
  const lines = text.split("\n");
  if (dropLast) lines.pop();
  if (dropFirst) lines.shift();
  return lines;
}

async function readSlice(fh, pos, len) {
  const buf = Buffer.alloc(len);
  let read = 0;
  while (read < len) {
    const { bytesRead } = await fh.read(buf, read, len - read, pos + read);
    if (bytesRead <= 0) break;
    read += bytesRead;
  }
  return buf.subarray(0, read).toString("utf8");
}

export async function readSessionEntries(filePath, { maxBytes = 64 * 1024 * 1024 } = {}) {
  const st = await fsp.stat(filePath);
  if (!st.isFile()) throw Object.assign(new Error("不是文件"), { code: "BAD_REQUEST" });
  if (st.size > maxBytes) throw Object.assign(new Error(`会话文件过大（${st.size} 字节）`), { code: "BAD_REQUEST" });
  const lines = (await fsp.readFile(filePath, "utf8")).split("\n");
  let header = null;
  const entries = [];
  for (const line of lines) {
    const rec = parseLine(line);
    if (!rec) continue;
    if (rec.type === "session") { header = rec; continue; }
    if (rec.type === "message" && !rec.id) continue;
    entries.push(rec);
  }
  return {
    entries,
    leafId: entries.length ? entries[entries.length - 1].id ?? null : null,
    sessionId: header?.id ?? null,
    cwd: header?.cwd ?? null,
  };
}

export class SessionIndex {
  constructor({ sessionsDir, agentSessionsDir, originFor, titleFor, log } = {}) {
    this.sessionsDir = sessionsDir || "";
    this.agentSessionsDir = agentSessionsDir || "";
    this.originFor = typeof originFor === "function" ? originFor : null;
    this.titleFor = typeof titleFor === "function" ? titleFor : null;
    this.log = log || (() => {});
    this.cache = new Map();
  }

  invalidate() { this.cache.clear(); }

  async summaryOf(filePath, { currentSessionId = null, dirName = "", relKey = "" } = {}) {
    const abs = path.resolve(filePath);
    const { value } = await this._summarizeSafe(abs, { dirName, currentSessionId, relPath: relKey || path.basename(abs) });
    return value;
  }

  async list({ q = "", currentSessionId = null } = {}) {
    const startedAt = Date.now(), warnings = [], groups = [], seen = new Set();
    let files = 0, cacheHits = 0;
    const empty = (warn) => ({ groups: [], warnings: [warn], stats: { dirs: 0, files: 0, cacheHits: 0, scanMs: Date.now() - startedAt } });
    if (!this.sessionsDir) return empty({ path: null, reason: "PI_SHELL_SESSIONS_DIR 未设置：无法扫描会话（03 §3）" });
    let dirents;
    try { dirents = await fsp.readdir(this.sessionsDir, { withFileTypes: true }); } catch (err) {
      return empty({ path: this.sessionsDir, reason: err?.code === "ENOENT" ? "会话目录不存在" : `会话目录不可读：${err?.code || err?.message}` });
    }
    const counters = { files: () => { files += 1; }, cacheHits: () => { cacheHits += 1; } };
    const primary = await this._scanRoot({ root: this.sessionsDir, dirents, currentSessionId, warnings, seen, counters, keyPrefix: path.basename(this.sessionsDir) });
    groups.push(...primary.groups);

    if (this.agentSessionsDir && path.resolve(this.agentSessionsDir) !== path.resolve(this.sessionsDir)) {
      let agentDirents = null;
      try { agentDirents = await fsp.readdir(this.agentSessionsDir, { withFileTypes: true }); } catch (err) {
        if (err?.code !== "ENOENT") warnings.push({ path: this.agentSessionsDir, reason: `agent 会话目录不可读：${err?.code || err?.message}` });
      }
      if (agentDirents) {
        const prefix = path.basename(this.agentSessionsDir);
        const agentScan = await this._scanRoot({ root: this.agentSessionsDir, dirents: agentDirents, currentSessionId, warnings, seen, prefix, keyPrefix: prefix, counters });
        const byCwd = new Map();
        for (const g of groups) { const k = cwdKey(g.cwd); if (!byCwd.has(k)) byCwd.set(k, g); }
        for (const ag of agentScan.groups) {
          const hit = byCwd.get(cwdKey(ag.cwd));
          if (hit) {
            hit.sessions.push(...ag.sessions);
            hit.sessions.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
          } else { groups.push(ag); byCwd.set(cwdKey(ag.cwd), ag); }
        }
      }
    }

    for (const key of this.cache.keys()) if (!seen.has(key)) this.cache.delete(key);
    const marked = await this._markCwdMissing(groups);
    const filtered = q
      ? marked.reduce((acc, g) => {
          const matched = g.sessions.filter((s) => matches(s, q));
          if (matched.length) acc.push({ ...g, ...groupOrigin(matched), sessions: matched });
          return acc;
        }, [])
      : marked;
    const stats = { dirs: groups.length, files, cacheHits, scanMs: Date.now() - startedAt };
    this.log("info", "sessions_listed", { dirs: stats.dirs, files, cacheHits, scanMs: stats.scanMs, q: q || null });
    return { groups: filtered, warnings, stats };
  }

  async _markCwdMissing(groups) {
    const pending = new Map();
    const add = (v) => {
      if (typeof v !== "string" || !v || !path.isAbsolute(v)) return;
      const k = cwdKey(v);
      if (!pending.has(k)) pending.set(k, v);
    };
    for (const g of groups) { add(g.cwd); for (const s of g.sessions ?? []) add(s.cwd); }
    const missing = new Map();
    if (pending.size > 0) {
      await Promise.all([...pending.entries()].map(async ([k, v]) => {
        try { missing.set(k, !(await fsp.stat(v)).isDirectory()); } catch { missing.set(k, true); }
      }));
    }
    return groups.map((g) => ({
      ...g,
      cwdMissing: missing.get(cwdKey(g.cwd)) === true,
      sessions: (g.sessions ?? []).map((s) => ({ ...s, cwdMissing: missing.get(cwdKey(s.cwd)) === true })),
    }));
  }

  async _scanRoot({ root, dirents, currentSessionId, warnings, seen, prefix = "", keyPrefix = prefix, counters }) {
    const groups = [];
    const dirs = dirents.filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const dirName of dirs) {
      const dirPath = path.join(root, dirName);
      let names;
      try { names = (await fsp.readdir(dirPath)).filter((n) => n.endsWith(".jsonl")).sort(); } catch (err) {
        warnings.push({ path: dirPath, reason: `目录不可读：${err?.code || err?.message}` });
        continue;
      }
      if (!names.length) continue;
      const sessions = [];
      for (const name of names) {
        const filePath = path.join(dirPath, name);
        seen.add(filePath); counters.files();
        const summary = await this._summarizeSafe(filePath, { dirName, currentSessionId, relPath: joinKey(keyPrefix, dirName, name) });
        if (summary.fromCache) counters.cacheHits();
        sessions.push(summary.value);
        warnings.push(...summary.warnings);
      }
      sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      groups.push({ cwd: sessions[0]?.cwd || dirName, dir: prefix ? `${prefix}/${dirName}` : dirName, ...groupOrigin(sessions), sessions });
    }

    const flatNames = dirents.filter((d) => d.isFile() && d.name.endsWith(".jsonl")).map((d) => d.name).sort();
    if (flatNames.length) {
      const byCwd = new Map();
      for (const name of flatNames) {
        const filePath = path.join(root, name);
        seen.add(filePath); counters.files();
        const summary = await this._summarizeSafe(filePath, { dirName: "", currentSessionId, relPath: joinKey(keyPrefix, name) });
        if (summary.fromCache) counters.cacheHits();
        warnings.push(...summary.warnings);
        const key = summary.value.cwd || "(flat)";
        if (!byCwd.has(key)) byCwd.set(key, []);
        byCwd.get(key).push(summary.value);
      }
      const flatKey = prefix ? `${prefix}:flat` : root;
      for (const [cwd, sessions] of byCwd) {
        sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        groups.push({ cwd, dir: cwd && cwd !== "(flat)" ? `${flatKey}:${cwd}` : flatKey, flat: true, ...groupOrigin(sessions), sessions });
      }
    }
    return { groups };
  }

  async _summarizeSafe(filePath, { dirName, currentSessionId, relPath = "" }) {
    try {
      const s = await this._summarize(filePath, { dirName, currentSessionId });
      return { value: this._withTitle(await this._withOrigin(s.value, { filePath, relPath }), { filePath, relPath }), fromCache: s.fromCache, warnings: s.warning ? [s.warning] : [] };
    } catch (err) {
      const name = path.basename(filePath);
      const fallback = { id: name.replace(/\.jsonl$/, ""), path: filePath, title: name.slice(0, 8), updatedAt: "", cwd: dirName || this.sessionsDir, lastSnippet: "(读取失败)", status: "unknown" };
      return { value: this._withTitle(await this._withOrigin(fallback, { filePath, relPath }).catch(() => fallback), { filePath, relPath }), fromCache: false, warnings: [{ path: filePath, reason: `读取失败：${err?.code || err?.message}` }] };
    }
  }

  _withTitle(value, { filePath, relPath }) {
    const defaultTitle = typeof value?.title === "string" ? value.title : "";
    let customTitle = null;
    if (this.titleFor) {
      try {
        const resolved = this.titleFor({ fileRelPath: relPath || path.basename(filePath), filePath, defaultTitle });
        if (typeof resolved === "string" && resolved) customTitle = resolved;
      } catch (err) {
        this.log("warn", "title_lookup_failed", { path: filePath, reason: err?.code || err?.message });
      }
    }
    return { ...value, defaultTitle, customTitle, title: customTitle || defaultTitle };
  }

  async _withOrigin(value, { filePath, relPath }) {
    if (!this.originFor) return value;
    let origin = "user";
    try {
      const resolved = await this.originFor({ fileRelPath: relPath || path.basename(filePath), filePath, cwd: value.cwd, createdAt: value.createdAt ?? null });
      if (resolved?.origin) origin = resolved.origin;
    } catch (err) {
      this.log("warn", "origin_classify_failed", { path: filePath, reason: err?.code || err?.message });
    }
    return { ...value, origin };
  }

  async _summarize(filePath, { dirName, currentSessionId }) {
    const st = await fsp.stat(filePath);
    const cached = this.cache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return { value: withStatus(cached.summary, currentSessionId), fromCache: true };
    }
    const fh = await fsp.open(filePath, "r");
    try {
      const size = st.size, wholeFile = size <= HEAD_SCAN_BYTES;
      const headLines = splitLines(await readSlice(fh, 0, Math.min(size, HEAD_SCAN_BYTES)), { dropLast: !wholeFile });
      const first = headLines.length ? parseLine(headLines[0]) : null;
      const header = first?.type === "session" ? first : null;
      const headerId = typeof header?.id === "string" ? header.id : null;
      const cwd = typeof header?.cwd === "string" && header.cwd ? header.cwd : dirName;
      const sessionId = headerId || path.basename(filePath, ".jsonl");

      let title = "";
      for (let i = header ? 1 : 0, end = Math.min(headLines.length, HEAD_SCAN_LINES); i < end; i++) {
        const line = headLines[i];
        if (!line || !line.includes("user")) continue;
        const entry = parseLine(line);
        if (entry?.type === "message" && entry.message?.role === "user") {
          title = oneLine(messageText(entry.message)).slice(0, TITLE_MAX_CHARS);
          if (title) break;
        }
      }
      if (!title) title = String(sessionId).slice(0, 8);

      let last = null;
      if (wholeFile) {
        for (let i = headLines.length - 1; i >= 0; i--) {
          const line = headLines[i];
          if (!line || !line.includes("message")) continue;
          const entry = parseLine(line);
          if (entry?.type === "message") { last = entry; break; }
        }
      } else {
        last = await findLastMessage(fh, size);
      }

      const summary = {
        id: String(sessionId), path: filePath, title,
        updatedAt: last?.timestamp ? new Date(last.timestamp).toISOString() : new Date(st.mtimeMs).toISOString(),
        cwd, lastSnippet: last ? snippetOf(last) : "(无消息)",
        createdAt: typeof header?.timestamp === "number" ? header.timestamp : null,
      };
      const warning = headerId ? null : { path: filePath, reason: "缺少 session header：标题与 cwd 已回退（03 §7）" };
      this.cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, summary });
      return { value: withStatus(summary, currentSessionId), fromCache: false, warning };
    } finally { await fh.close(); }
  }
}

const withStatus = (summary, currentSessionId) => ({
  ...summary, status: currentSessionId && summary.id === currentSessionId ? "attached" : "unknown",
});

const joinKey = (prefix, ...parts) => [prefix, ...parts].filter((p) => p != null && p !== "").join("/").replace(/\\/g, "/");

function groupOrigin(sessions) {
  if (!Array.isArray(sessions) || !sessions.length || !sessions[0]?.origin) return {};
  const first = sessions[0].origin;
  return sessions.every((s) => s?.origin === first) ? { origin: first } : { origin: "mixed" };
}

function matches(s, q) {
  const needle = q.toLowerCase();
  return [s.title, s.customTitle, s.defaultTitle, s.lastSnippet, s.cwd, s.path].some((v) => String(v || "").toLowerCase().includes(needle));
}

function snippetOf(entry) {
  const text = oneLine(messageText(entry.message));
  return text ? text.slice(0, SNIPPET_MAX_CHARS) : `[${entry.message?.role ?? "message"}]`.slice(0, SNIPPET_MAX_CHARS);
}

async function findLastMessage(fh, size) {
  for (let window = TAIL_SCAN_BYTES; ;) {
    const len = Math.min(size, window), start = size - len;
    const lines = splitLines(await readSlice(fh, start, len), { dropFirst: start > 0, dropLast: false });
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i] || !lines[i].includes("message")) continue;
      const entry = parseLine(lines[i]);
      if (entry?.type === "message") return entry;
    }
    if (len >= size || window >= TAIL_SCAN_MAX_BYTES) return null;
    window = Math.min(window * 2, TAIL_SCAN_MAX_BYTES);
  }
}
