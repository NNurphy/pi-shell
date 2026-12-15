// bridge/src/engine-stats.mjs · 引擎资源统计（进程树 RSS + 会话标题，零第三方依赖）

import { execFile } from "node:child_process";
import fsp from "node:fs/promises";

export const DEFAULT_RSS_CACHE_MS = 5000;
export const DEFAULT_TITLE_CACHE_MS = 30000;
export const TITLE_SCAN_BYTES = 64 * 1024;

const PS_SCRIPT =
  "$ErrorActionPreference='Stop'; " +
  "$rows = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize; " +
  "ConvertTo-Json -InputObject @($rows) -Compress";

const defaultRun = () => new Promise((resolve, reject) => execFile(
  "powershell", ["-NoProfile", "-NonInteractive", "-Command", PS_SCRIPT],
  { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true, timeout: 15000 },
  (err, stdout) => (err ? reject(err) : resolve(stdout)),
));

const toInt = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);

export function parseProcessRows(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return [];
  let parsed;
  try { parsed = JSON.parse(text); } catch { return []; }
  return (Array.isArray(parsed) ? parsed : [parsed])
    .map((r) => ({ pid: toInt(r?.ProcessId), ppid: toInt(r?.ParentProcessId), workingSetBytes: toInt(r?.WorkingSetSize) }))
    .filter((r) => r.pid > 0);
}

function buildProcessGraph(rows) {
  const byPid = new Map(), children = new Map();
  for (const row of rows) {
    byPid.set(row.pid, row);
    let kids = children.get(row.ppid);
    if (!kids) children.set(row.ppid, (kids = []));
    kids.push(row.pid);
  }
  return { byPid, children };
}

function sumSubtreeBytes(byPid, children, root) {
  if (root <= 0 || !byPid.has(root)) return null;
  const seen = new Set(), stack = [root];
  let total = 0;
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += byPid.get(pid)?.workingSetBytes ?? 0;
    const kids = children.get(pid);
    if (kids) for (const c of kids) stack.push(c);
  }
  return total;
}

export function treeRssBytes(rows, rootPid) {
  const root = toInt(rootPid);
  if (root <= 0) return 0;
  const g = buildProcessGraph(rows);
  return sumSubtreeBytes(g.byPid, g.children, root) ?? 0;
}

export function createProcessSnapshotProvider({ cacheMs = DEFAULT_RSS_CACHE_MS, now = Date.now, run = defaultRun, log = () => {} } = {}) {
  let cache = null, inflight = null, warned = false;
  async function loadEntry() {
    if (cache && now() - cache.at < cacheMs) return cache;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const rows = parseProcessRows(await run());
        return (cache = { at: now(), rows, graph: buildProcessGraph(rows) });
      } catch (err) {
        if (!warned) { warned = true; log("warn", "rss_snapshot_failed", { reason: err?.code || err?.message }); }
        return (cache = { at: now(), rows: [], graph: { byPid: new Map(), children: new Map() } });
      } finally { inflight = null; }
    })();
    return inflight;
  }
  return {
    snapshot: async () => (await loadEntry()).rows,
    async rssByRoot(roots) {
      const unique = [...new Set((roots ?? []).map(toInt).filter((pid) => pid > 0))];
      const out = new Map();
      if (!unique.length) return out;
      const { graph } = await loadEntry();
      for (const pid of unique) {
        const bytes = sumSubtreeBytes(graph.byPid, graph.children, pid);
        if (bytes !== null) out.set(pid, Math.round((bytes / (1024 * 1024)) * 10) / 10);
      }
      return out;
    },
  };
}

export function titleFromSessionText(text, sessionId = null) {
  for (const line of String(text ?? "").split("\n")) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.type !== "message" || rec.message?.role !== "user") continue;
    const content = rec.message?.content;
    let raw = typeof content === "string" ? content : "";
    if (Array.isArray(content)) for (const b of content) if (b?.type === "text" && typeof b.text === "string") raw += b.text;
    const title = raw.replace(/\s+/g, " ").trim().slice(0, 30);
    if (title) return title;
  }
  return sessionId ? String(sessionId).slice(0, 8) : "";
}

export function createSessionTitleReader({ cacheMs = DEFAULT_TITLE_CACHE_MS, now = Date.now, log = () => {} } = {}) {
  const cache = new Map();
  const fallback = (id) => (id ? String(id).slice(0, 8) : "");
  return {
    async title(filePath, sessionId = null) {
      if (!filePath) return fallback(sessionId);
      let stat;
      try { stat = await fsp.stat(filePath); } catch { return fallback(sessionId); }
      const hit = cache.get(filePath);
      if (hit && now() - hit.at < cacheMs && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.title;
      try {
        const handle = await fsp.open(filePath, "r");
        let buf;
        try {
          buf = Buffer.alloc(Math.min(stat.size, TITLE_SCAN_BYTES));
          await handle.read(buf, 0, buf.length, 0);
        } finally { await handle.close(); }
        const parsed = titleFromSessionText(buf.toString("utf8"), sessionId);
        cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, title: parsed, at: now() });
        return parsed;
      } catch (err) {
        log("warn", "session_title_read_failed", { reason: err?.code || err?.message });
        return fallback(sessionId);
      }
    },
  };
}
