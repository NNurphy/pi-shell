// pi-shell · per-turn file change snapshots & on-demand git diff
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

export const TURN_LIMITS = {
  maxFiles: 50, maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 50 * 1024 * 1024,
  maxRecords: 500, keepTurns: 20, diffMaxBytes: 512 * 1024, baseScanMaxBytes: 32 * 1024 * 1024,
};

export const EMPTY_NAME = ".empty";
const META_NAME = "meta.json";
const isWin = process.platform === "win32";
const WRITE_TOOL_RE = /^(write|edit|multiedit|multi_edit|apply_patch|applypatch|patch|str_replace|str_replace_editor|create|notebookedit)$/i;

export function isWriteTool(toolName, args) {
  const name = String(toolName ?? "");
  if (!name || !args || typeof args !== "object") return false;
  if (typeof args.path !== "string" && typeof args.file_path !== "string") return false;
  return WRITE_TOOL_RE.test(name) || /(write|edit|patch)/i.test(name);
}

export function toolPathFromArgs(args) {
  if (!args || typeof args !== "object") return null;
  for (const key of ["path", "file_path", "filePath"]) {
    if (typeof args[key] === "string" && args[key].trim()) return args[key].trim();
  }
  return null;
}

const safeSegment = (v) => {
  const raw = String(v ?? "").trim();
  if (!raw) return "unknown";
  return /^[A-Za-z0-9._-]{1,120}$/.test(raw) ? raw : crypto.createHash("sha1").update(raw).digest("hex").slice(0, 16);
};
const hashPath = (abs) => crypto.createHash("sha1").update(isWin ? String(abs).toLowerCase() : String(abs)).digest("hex").slice(0, 12);
const statSafe = (t) => { try { const st = fs.statSync(t); return st.isFile() ? st : null; } catch { return null; } };
const isUnder = (parent, child) => {
  if (!parent || !child) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export function countUserMessagesSync(filePath, { beforeTs = null, maxBytes = TURN_LIMITS.baseScanMaxBytes } = {}) {
  if (!filePath) return 0;
  try {
    const st = statSafe(filePath);
    if (!st || st.size > maxBytes) return 0;
    let n = 0;
    for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
      if (!line || line.indexOf('"role":"user"') < 0) continue;
      try {
        const rec = JSON.parse(line);
        if (rec?.type !== "message" || rec.message?.role !== "user") continue;
        if (Number.isFinite(beforeTs) && typeof rec.message.timestamp === "number" && rec.message.timestamp >= beforeTs) continue;
        n += 1;
      } catch {}
    }
    return n;
  } catch { return 0; }
}

function runGitDiff(execFileImpl, beforeFile, afterFile, { cwd, timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    execFileImpl(
      "git", ["diff", "--no-index", "--unified=3", "--", beforeFile, afterFile],
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (err, stdout) => {
        if (err && err.code !== 1 && err.code !== "1") resolve({ ok: false, diff: "", reason: err?.message || "git diff 失败" });
        else resolve({ ok: true, diff: String(stdout ?? "") });
      },
    );
  });
}

export function countDiffLines(diff) {
  let additions = 0, deletions = 0;
  for (const line of String(diff ?? "").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

async function ensureEmptyFile(dir) {
  const emptyFile = path.join(dir, EMPTY_NAME);
  try { await fsp.mkdir(dir, { recursive: true }); if (!fs.existsSync(emptyFile)) await fsp.writeFile(emptyFile, "", "utf8"); } catch {}
  return (await fsp.stat(emptyFile).catch(() => null)) ? emptyFile : null;
}

export class TurnChanges {
  constructor({ root, getCwd, broadcast, log, execFileImpl = execFile, limits = TURN_LIMITS } = {}) {
    this.root = path.resolve(root || path.join(process.cwd(), "backups", "turn-snapshots"));
    this.getCwd = getCwd || (() => process.cwd());
    this.broadcast = broadcast || (() => {});
    this.log = log || (() => {});
    this.execFileImpl = execFileImpl;
    this.limits = { ...TURN_LIMITS, ...limits };
    this.states = new Map();
    this.pending = new Set();
    this.diffCache = new Map();
  }

  _createState(engine, sessionId) {
    const base = countUserMessagesSync(engine?.sessionFile, { maxBytes: this.limits.baseScanMaxBytes });
    return {
      engineId: engine?.id ?? "default", sessionId: sessionId ?? null,
      sessionDir: path.join(this.root, sessionId ? safeSegment(sessionId) : `engine-${safeSegment(engine?.id ?? "default")}`),
      baseUsers: base, userCount: base, turn: base, anyTurn: false,
      files: new Map(), toolPaths: new Map(), storedBytes: 0, contentFiles: 0,
      truncated: false, startedAt: null, sealedTurn: null, metaTimer: null,
    };
  }

  _stateFor(engine) {
    const id = engine?.id ?? "default", sid = engine?.sessionId ?? null;
    let st = this.states.get(id);
    if (st && sid && st.sessionId && sid !== st.sessionId) { this._enqueueSeal(st); this.states.delete(id); st = null; }
    if (!st) { st = this._createState(engine, sid); this.states.set(id, st); return st; }
    if (!st.sessionId && sid) { st.sessionId = sid; if (!st.startedAt) st.sessionDir = path.join(this.root, safeSegment(sid)); }
    return st;
  }

  clearEngine(engine) {
    const id = engine?.id ?? "default";
    const st = this.states.get(id);
    if (!st) return false;
    if (st.metaTimer) { clearTimeout(st.metaTimer); st.metaTimer = null; }
    this._enqueueSeal(st);
    this.states.delete(id);
    return true;
  }

  _beginTurn(engine, st, record) {
    if (st.startedAt) {
      const hadFiles = st.files.size;
      this._enqueueSeal(st);
      if (hadFiles) this.log("info", "turn_changes_sealed", { session: st.sessionId, turn: st.turn, files: hadFiles });
    }
    if (!st.anyTurn) {
      const beforeTs = typeof record?.message?.timestamp === "number" ? record.message.timestamp : null;
      st.userCount = countUserMessagesSync(engine?.sessionFile, { beforeTs, maxBytes: this.limits.baseScanMaxBytes });
      st.anyTurn = true;
    }
    Object.assign(st, {
      userCount: st.userCount + 1, turn: st.userCount + 1, files: new Map(), toolPaths: new Map(),
      storedBytes: 0, contentFiles: 0, truncated: false, startedAt: Date.now(), sealedTurn: null,
    });
    this.broadcastTurn(engine, st, "start");
  }

  broadcastTurn(engine, st, phase) {
    try { this.broadcast(engine, { type: "turn_changes", phase, sessionId: st.sessionId, turn: st.turn, files: st.files.size }); } catch {}
  }

  _capture(st, absPath, side) {
    let entry = st.files.get(absPath);
    if (!entry) {
      if (st.files.size >= this.limits.maxRecords) { st.truncated = true; return null; }
      const cwd = st.cwd ? path.resolve(st.cwd) : "";
      const rel = cwd && isUnder(cwd, absPath) ? path.relative(cwd, absPath).replace(/\\/g, "/") : absPath.replace(/\\/g, "/");
      entry = {
        path: rel, abs: absPath, hash: hashPath(absPath),
        before: { stored: false, exists: false, size: null }, after: { stored: false, exists: false, size: null },
        beforeDone: false, done: false, touches: 0,
      };
      st.files.set(absPath, entry);
    }
    if (side === "before" && entry.beforeDone) return entry;
    const slot = entry[side];
    if (slot.stored && Number.isFinite(slot.size)) st.storedBytes = Math.max(0, st.storedBytes - slot.size);
    const info = statSafe(absPath);
    if (side === "before") entry.beforeDone = true;
    if (!info) { slot.exists = false; slot.stored = false; slot.size = null; delete slot.reason; return entry; }
    slot.exists = true; slot.size = info.size;
    if (info.size > this.limits.maxFileBytes) { slot.stored = false; slot.reason = "too-large"; return entry; }
    if (!entry.contentStored && st.contentFiles >= this.limits.maxFiles) { slot.stored = false; slot.reason = "file-limit"; st.truncated = true; return entry; }
    if (st.storedBytes + info.size > this.limits.maxTotalBytes) { slot.stored = false; slot.reason = "over-budget"; st.truncated = true; return entry; }
    try {
      const target = path.join(this._turnDir(st), `${entry.hash}-${side}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(absPath, target);
      slot.stored = true; delete slot.reason; st.storedBytes += info.size;
      if (!entry.contentStored) { entry.contentStored = true; st.contentFiles += 1; }
    } catch (err) {
      slot.stored = false; slot.reason = "copy-failed";
      this.log("warn", "turn_snapshot_copy_failed", { path: absPath, reason: err?.message });
    }
    return entry;
  }

  _turnDir(st) { return path.join(st.sessionDir, String(st.turn || 1)); }

  /** Hot path: fast-return on non-tool/non-lifecycle events before inspecting payload. */
  note(engine, record) {
    const type = record?.type;
    if (
      type !== "tool_execution_start" && type !== "tool_execution_end" &&
      type !== "agent_settled" && type !== "agent_end" &&
      !(type === "message_start" && record.message?.role === "user") &&
      !(type === "message_update" && record.assistantMessageEvent?.type === "toolcall_end")
    ) return;
    try {
      if (type === "message_start") return this._beginTurn(engine, this._stateFor(engine), record);
      if (type === "message_update") {
        const tc = record.assistantMessageEvent.toolCall;
        if (tc && isWriteTool(tc.name, tc.arguments)) this._onToolStart(engine, { toolCallId: tc.id, toolName: tc.name, args: tc.arguments }, "preflight");
        return;
      }
      if (type === "tool_execution_start") return this._onToolStart(engine, record, "start");
      if (type === "tool_execution_end") return this._onToolEnd(engine, record);
      const st = this.states.get(engine?.id ?? "default");
      if (st) type === "agent_end" ? void this._writeMeta(st) : this._enqueueSeal(st);
    } catch (err) { this.log("warn", "turn_changes_note_failed", { reason: err?.message }); }
  }

  _onToolStart(engine, record, via) {
    if (!isWriteTool(record.toolName, record.args)) return;
    const raw = toolPathFromArgs(record.args);
    if (!raw) return;
    const st = this._stateFor(engine);
    if (!st.startedAt) { st.turn = Math.max(st.userCount, 1); st.anyTurn = true; st.startedAt = Date.now(); }
    st.cwd = this.getCwd(engine) || st.cwd || "";
    const abs = path.resolve(st.cwd || process.cwd(), raw);
    if (isUnder(this.root, abs)) return;
    if (record.toolCallId) st.toolPaths.set(String(record.toolCallId), abs);
    const entry = this._capture(st, abs, "before");
    if (entry) { entry.touches += 1; entry.done = false; this._scheduleMeta(st); }
    this.log("info", "turn_snapshot_before", { session: st.sessionId, turn: st.turn, path: abs, via });
  }

  _onToolEnd(engine, record) {
    const st = this.states.get(engine?.id ?? "default");
    if (!st) return;
    let abs = record.toolCallId ? st.toolPaths.get(String(record.toolCallId)) : null;
    if (!abs && isWriteTool(record.toolName, record.args)) {
      const raw = toolPathFromArgs(record.args);
      if (raw) abs = path.resolve(st.cwd || process.cwd(), raw);
    }
    if (!abs || (!isWriteTool(record.toolName, record.args) && !st.files.has(abs))) return;
    const entry = this._capture(st, abs, "after");
    if (entry) { entry.done = true; entry.isError = record.isError === true; this._scheduleMeta(st); }
    this.broadcastTurn(engine, st, "update");
  }

  _scheduleMeta(st) {
    if (st.metaTimer) return;
    st.metaTimer = setTimeout(() => { st.metaTimer = null; void this._writeMeta(st); }, 250);
    st.metaTimer.unref?.();
  }

  _metaPayload(st) {
    const { maxFiles, maxFileBytes, maxTotalBytes, maxRecords } = this.limits;
    return {
      sessionId: st.sessionId, turn: st.turn, cwd: st.cwd ?? null,
      startedAt: st.startedAt, endedAt: st.sealedTurn === st.turn ? Date.now() : null,
      truncated: Boolean(st.truncated), limits: { maxFiles, maxFileBytes, maxTotalBytes, maxRecords },
      files: [...st.files.values()].map((e) => ({
        path: e.path, hash: e.hash, before: { ...e.before }, after: { ...e.after }, done: Boolean(e.done), touches: e.touches,
      })),
    };
  }

  _writeMeta(st) { return !st.startedAt || st.turn <= 0 ? Promise.resolve() : this._writeMetaAt(this._turnDir(st), this._metaPayload(st)); }
  _enqueueSeal(st) { const p = this._seal(st).finally(() => this.pending.delete(p)); this.pending.add(p); return p; }

  async _seal(st) {
    if (!st.startedAt) return;
    if (st.metaTimer) { clearTimeout(st.metaTimer); st.metaTimer = null; }
    const dir = this._turnDir(st), payload = this._metaPayload(st), sessionDir = st.sessionDir;
    st.sealedTurn = st.turn;
    await this._writeMetaAt(dir, payload);
    await this._cleanupSession(sessionDir);
    if (st.turn === payload.turn) st.startedAt = null;
  }

  async _writeMetaAt(dir, payload) {
    try {
      await fsp.mkdir(dir, { recursive: true });
      const tmp = path.join(dir, `${META_NAME}.tmp`);
      await fsp.writeFile(tmp, JSON.stringify(payload), "utf8");
      await fsp.rename(tmp, path.join(dir, META_NAME));
    } catch (err) { this.log("warn", "turn_meta_write_failed", { dir, reason: err?.message }); }
  }

  async _cleanupSession(sessionDir) {
    try {
      const turns = await this._turnNumbers(sessionDir);
      const drop = turns.slice(0, Math.max(0, turns.length - this.limits.keepTurns));
      for (const turn of drop) await fsp.rm(path.join(sessionDir, String(turn)), { recursive: true, force: true });
      if (drop.length) this.log("info", "turn_snapshot_cleanup", { dir: sessionDir, removed: drop });
    } catch {}
  }

  async cleanupAll() {
    try {
      for (const d of await fsp.readdir(this.root, { withFileTypes: true })) {
        if (d.isDirectory()) await this._cleanupSession(path.join(this.root, d.name));
      }
    } catch {}
  }

  async _readMeta(dir) { try { return JSON.parse(await fsp.readFile(path.join(dir, META_NAME), "utf8")); } catch { return null; } }

  async _turnNumbers(sessionDir) {
    try {
      return (await fsp.readdir(sessionDir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && /^\d+$/.test(e.name)).map((e) => Number(e.name)).sort((a, b) => a - b);
    } catch { return []; }
  }

  async _resolveSessionDir(engine, sessionId) {
    const st = this.states.get(engine?.id ?? "default");
    if (st && (!sessionId || !st.sessionId || st.sessionId === sessionId)) return st.sessionDir;
    const direct = path.join(this.root, safeSegment(sessionId));
    if (fs.existsSync(direct)) return direct;
    try {
      for (const d of await fsp.readdir(this.root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const candidate = path.join(this.root, d.name);
        for (const turn of await this._turnNumbers(candidate)) {
          const meta = await this._readMeta(path.join(candidate, String(turn)));
          if (meta && (!sessionId || meta.sessionId === sessionId)) return candidate;
        }
      }
    } catch {}
    return null;
  }

  async read({ engine, sessionId = null, turn = null } = {}) {
    const wantedTurn = Number.isInteger(turn) && turn > 0 ? turn : null;
    const st = this.states.get(engine?.id ?? "default") ?? null;
    const sessionDir = await this._resolveSessionDir(engine, sessionId);
    const numbers = sessionDir ? await this._turnNumbers(sessionDir) : [];
    const latestTurn = numbers.length ? numbers[numbers.length - 1] : null;
    const effectiveTurn = wantedTurn ?? (st?.startedAt ? st.turn : latestTurn);
    let meta = null, memory = null;
    if (sessionDir && effectiveTurn) {
      if (st && effectiveTurn === st.turn && st.files.size) memory = st;
      meta = await this._readMeta(path.join(sessionDir, String(effectiveTurn)));
    }
    const source = memory ? memory.files : null;
    const list = source ? [...source.values()] : (meta?.files ?? []).map((f) => ({ ...f, abs: null }));
    const files = [];
    for (const f of list) files.push(await this._describe(sessionDir, effectiveTurn, f, source ? "memory" : "disk"));
    files.sort((a, b) => String(a.path).localeCompare(String(b.path)));
    const { maxFiles, maxFileBytes, maxTotalBytes } = this.limits;
    return {
      sessionId: sessionId ?? st?.sessionId ?? meta?.sessionId ?? null,
      turn: effectiveTurn, latestTurn, availableTurns: numbers, files,
      truncated: Boolean(memory ? memory.truncated : meta?.truncated),
      limits: { maxFiles, maxFileBytes, maxTotalBytes },
    };
  }

  async _describe(sessionDir, turn, entry, origin) {
    const before = entry.before ?? { stored: false, exists: false, size: null };
    const after = entry.after ?? { stored: false, exists: false, size: null };
    const done = entry.done !== false;
    const kind = !before.exists && after.exists ? "A" : before.exists && !after.exists && done ? "D" : "M";
    const out = {
      path: entry.path, kind,
      before: { exists: Boolean(before.exists), size: before.size ?? null, stored: Boolean(before.stored) },
      after: { exists: Boolean(after.exists), size: after.size ?? null, stored: Boolean(after.stored) },
      additions: null, deletions: null, diff: "", diffTruncated: false, note: null, done,
    };
    const isAdd = !before.exists && after.stored, isDel = before.stored && !after.exists && done;
    if (!(before.stored && after.stored) && !isAdd && !isDel) { out.note = before.reason || after.reason || "content-not-stored"; return out; }
    const dir = path.join(sessionDir, String(turn));
    let beforeFile = path.join(dir, `${entry.hash}-before`), afterFile = path.join(dir, `${entry.hash}-after`);
    if (isAdd || isDel) {
      const emptyFile = await ensureEmptyFile(dir);
      if (!emptyFile) { out.note = "diff-failed"; return out; }
      if (isAdd) beforeFile = emptyFile; else afterFile = emptyFile;
    }
    const cacheKey = `${beforeFile}|${afterFile}`;
    const statKey = `${statSafe(beforeFile)?.mtimeMs ?? 0}:${statSafe(afterFile)?.mtimeMs ?? 0}:${origin}`;
    const cached = this.diffCache.get(cacheKey);
    if (cached && cached.key === statKey) return { ...out, ...cached.value };
    const result = await runGitDiff(this.execFileImpl, path.basename(beforeFile), path.basename(afterFile), { cwd: dir });
    if (!result.ok) {
      out.note = "diff-failed";
      this.diffCache.set(cacheKey, { key: statKey, value: { additions: 0, deletions: 0, diff: "", note: "diff-failed" } });
      return out;
    }
    let diff = result.diff, diffTruncated = false;
    if (Buffer.byteLength(diff, "utf8") > this.limits.diffMaxBytes) {
      diff = Buffer.from(diff, "utf8").subarray(0, this.limits.diffMaxBytes).toString("utf8");
      diffTruncated = true;
    }
    const value = { ...countDiffLines(diff), diff, diffTruncated };
    this.diffCache.set(cacheKey, { key: statKey, value });
    return { ...out, ...value };
  }

  async flush() {
    await Promise.all([...this.pending]);
    for (const st of this.states.values()) {
      if (st.metaTimer) { clearTimeout(st.metaTimer); st.metaTimer = null; }
      await this._writeMeta(st);
    }
  }
}
