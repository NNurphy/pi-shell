// pi-shell bridge · generic session model expectation & fallback guard
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

export const MODEL_GUARD_TAIL_BYTES = 512 * 1024;
export const MODEL_RECOVERY_RETRY_DELAY_MS = 300;
const MODEL_FALLBACK_STDERR_RE = /Warning:\s*Could not restore model\s+(.+?)\.\s*Using\s+(.+?)(?:\r?\n|$)/i;

export function defaultSamePath(a, b) {
  if (!a || !b) return false;
  if (process.platform !== "win32") return path.resolve(a) === path.resolve(b);
  return path.resolve(a).replace(/\//g, "\\").toLowerCase() === path.resolve(b).replace(/\//g, "\\").toLowerCase();
}

export function normalizeModelRef(model) {
  if (!model || typeof model !== "object" || Array.isArray(model)) return null;
  const provider = typeof model.provider === "string" && model.provider.trim() ? model.provider.trim() : null;
  const idRaw = typeof model.id === "string" ? model.id : (typeof model.modelId === "string" ? model.modelId : null);
  const id = idRaw && idRaw.trim() ? idRaw.trim() : null;
  const name = typeof model.name === "string" && model.name.trim() ? model.name.trim() : null;
  return provider && id ? { provider, id, name } : null;
}

export function modelsMatch(a, b) {
  const ma = normalizeModelRef(a);
  const mb = normalizeModelRef(b);
  if (!ma || !mb) return false;
  return ma.provider === mb.provider && ma.id === mb.id;
}

export function formatModelLabel(model) {
  const m = normalizeModelRef(model);
  if (!m) return "未知模型";
  return `${m.provider}/${m.id}`;
}

export function parseModelFallbackStderr(text) {
  const raw = String(text ?? "");
  const match = MODEL_FALLBACK_STDERR_RE.exec(raw);
  if (!match) return null;
  const from = match[1].trim().replace(/[.\s]+$/, "");
  const to = match[2].trim().replace(/[.\s]+$/, "");
  if (!from || !to) return null;
  return { from, to, raw: match[0].trim() };
}

function parseJsonLine(line) {
  if (!line || typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

function extractRecordSelection(rec) {
  if (!rec || typeof rec !== "object") return { model: null, thinkingLevel: null };
  if (rec.type === "model_change") {
    const model = normalizeModelRef({
      provider: rec.provider ?? rec.model?.provider,
      id: rec.modelId ?? rec.id ?? rec.model?.id,
      name: rec.model?.name,
    });
    return { model, thinkingLevel: null };
  }
  if (rec.type === "thinking_level_change") {
    const thinkingLevel = typeof rec.thinkingLevel === "string" && rec.thinkingLevel.trim() ? rec.thinkingLevel.trim() : null;
    return { model: null, thinkingLevel };
  }
  if (rec.type === "message") {
    if (rec.virtual === true || rec.message?.virtual === true) return { model: null, thinkingLevel: null };
    const msg = rec.message;
    if (msg?.role === "assistant") {
      const model = normalizeModelRef({
        provider: msg.provider,
        id: typeof msg.model === "string" ? msg.model : msg.model?.id,
        name: msg.model?.name,
      });
      return { model, thinkingLevel: null };
    }
  }
  return { model: null, thinkingLevel: null };
}

function scanLinesBackward(lines) {
  let model = null;
  let thinkingLevel = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const rec = parseJsonLine(lines[i]);
    if (!rec) continue;
    const sel = extractRecordSelection(rec);
    if (!model && sel.model) model = sel.model;
    if (!thinkingLevel && sel.thinkingLevel) thinkingLevel = sel.thinkingLevel;
    if (model && thinkingLevel) break;
  }
  return { model, thinkingLevel };
}

async function readTailSlice(filePath, maxBytes) {
  const fh = await fsp.open(filePath, "r");
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0) return { text: "", truncatedHead: false };
    const len = Math.min(st.size, maxBytes);
    const start = st.size - len;
    const buf = Buffer.alloc(len);
    let read = 0;
    while (read < len) {
      const { bytesRead } = await fh.read(buf, read, len - read, start + read);
      if (bytesRead <= 0) break;
      read += bytesRead;
    }
    return { text: buf.subarray(0, read).toString("utf8"), truncatedHead: start > 0 };
  } finally {
    await fh.close();
  }
}

async function streamScanSessionFile(filePath) {
  let model = null;
  let thinkingLevel = null;
  const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: 64 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const rec = parseJsonLine(line);
      if (!rec) continue;
      const sel = extractRecordSelection(rec);
      if (sel.model) model = sel.model;
      if (sel.thinkingLevel) thinkingLevel = sel.thinkingLevel;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { model, thinkingLevel };
}

/**
 * Resolve expected { model, thinkingLevel, source } for a session file.
 * Priority:
 *  1) session-memory record whose path matches sessionFile and has model.{provider,id}
 *  2) JSONL branch tail (model_change or latest non-virtual assistant message)
 */
export async function readExpectedSessionModel(sessionFile, memory = null, { samePath = defaultSamePath, tailBytes = MODEL_GUARD_TAIL_BYTES } = {}) {
  const memMatches = Boolean(sessionFile && memory?.path && samePath(memory.path, sessionFile));
  const memModel = memMatches ? normalizeModelRef(memory.model) : null;
  const memThinking = memMatches && typeof memory.thinkingLevel === "string" && memory.thinkingLevel.trim()
    ? memory.thinkingLevel.trim()
    : null;

  if (memModel) {
    return { model: memModel, thinkingLevel: memThinking, source: "memory" };
  }

  if (!sessionFile) return { model: null, thinkingLevel: memThinking, source: "none" };

  try {
    const { text, truncatedHead } = await readTailSlice(sessionFile, tailBytes);
    const lines = text.split(/\r?\n/);
    if (truncatedHead && lines.length > 0) lines.shift();
    let found = scanLinesBackward(lines);
    if (!found.model && truncatedHead) {
      found = await streamScanSessionFile(sessionFile);
    }
    const thinkingLevel = found.thinkingLevel ?? memThinking;
    if (found.model) return { model: found.model, thinkingLevel, source: "jsonl" };
    return { model: null, thinkingLevel, source: thinkingLevel ? "memory-thinking" : "none" };
  } catch {
    return { model: null, thinkingLevel: memThinking, source: "none" };
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Shared switch_session + get_state + expected model verification & recovery.
 */
export async function switchAndVerifySession({
  engine,
  clientId = null,
  sessionFile,
  memory = null,
  reason = "attach",
  restored = false,
  timeoutMs = 60000,
  retryDelayMs = MODEL_RECOVERY_RETRY_DELAY_MS,
  readExpectedModel = readExpectedSessionModel,
  readSessionCwd = async () => null,
  applySessionCwd = (_engine, cwd) => cwd ?? null,
  readAttachLeafId = async () => ({ leafId: null, entries: 0 }),
  noteSessionForEngine = () => {},
  resetSseTail = () => {},
  broadcast = () => {},
  log = () => {},
  samePath = defaultSamePath,
  isSuperseded = () => false,
} = {}) {
  const rpc = engine?.rpc;
  if (!rpc) return { ok: false, landed: null, code: "PI_NOT_READY", reason: "pi 未就绪" };

  const startedAt = Date.now();
  const expected = await readExpectedModel(sessionFile, memory, { samePath });
  const expectedModel = expected.model;
  const expectedThinking = expected.thinkingLevel;

  if (engine.extra) engine.extra.lastModelFallbackStderr = null;
  resetSseTail(engine, reason);

  const switched = await rpc.request("switch_session", { sessionPath: sessionFile }, { timeoutMs });
  if (isSuperseded()) return { ok: false, superseded: true, landed: null };
  if (switched?.cancelled === true) {
    return { ok: false, cancelled: true, landed: null, code: "CANCELLED", reason: "扩展取消了切换" };
  }

  let state = await rpc.request("get_state");
  rpc.noteGetState?.(state);
  if (isSuperseded()) return { ok: false, superseded: true, landed: null };

  const attached = state?.sessionFile ? path.resolve(state.sessionFile) : path.resolve(sessionFile);
  if (!samePath(attached, sessionFile)) {
    return { ok: false, mismatchFile: attached, landed: null, code: "RESTORE_MISMATCH", reason: `pi 实际附着到 ${attached}` };
  }

  if (engine.extra) engine.extra.claim = attached;
  const sessionCwd = await readSessionCwd(attached).catch(() => null);
  if (isSuperseded()) return { ok: false, superseded: true, landed: null };
  const cwd = applySessionCwd(engine, sessionCwd, attached) ?? engine.extra?.cwd ?? null;

  let modelFallback = false;
  if (expectedModel && !modelsMatch(state?.model, expectedModel)) {
    const stderrFallback = engine.extra?.lastModelFallbackStderr ?? null;
    log("warn", "session_model_mismatch", {
      engine: engine.id,
      client: clientId,
      sessionFile: attached,
      reason,
      expected: expectedModel,
      actual: state?.model ?? null,
      source: expected.source,
      stderrFallback,
    });

    const trySetModel = async (attempt) => {
      try {
        await rpc.request("set_model", { provider: expectedModel.provider, modelId: expectedModel.id });
        const refreshed = await rpc.request("get_state").catch(() => null);
        if (refreshed) {
          rpc.noteGetState?.(refreshed);
          state = refreshed;
        }
        return modelsMatch(state?.model, expectedModel);
      } catch (err) {
        log("warn", "session_model_recover_failed", {
          engine: engine.id,
          client: clientId,
          attempt,
          provider: expectedModel.provider,
          modelId: expectedModel.id,
          reason: err?.code || err?.message,
        });
        return false;
      }
    };

    let recovered = await trySetModel(1);
    if (!recovered && !isSuperseded() && retryDelayMs > 0) {
      await sleep(retryDelayMs);
      if (!isSuperseded()) recovered = await trySetModel(2);
    }
    if (isSuperseded()) return { ok: false, superseded: true, landed: null };

    if (!recovered) {
      modelFallback = true;
      const actualModel = normalizeModelRef(state?.model) ?? state?.model ?? null;
      const message = `原模型 ${formatModelLabel(expectedModel)} 未恢复，已回退到 ${formatModelLabel(actualModel)}`;
      const fallbackInfo = {
        sessionFile: attached,
        sessionId: state?.sessionId ?? null,
        expected: expectedModel,
        actual: actualModel,
        reason,
        message,
      };
      if (engine.extra) engine.extra.modelFallback = fallbackInfo;
      log("warn", "session_model_fallback", {
        engine: engine.id,
        client: clientId,
        sessionFile: attached,
        sessionId: state?.sessionId ?? null,
        reason,
        expected: expectedModel,
        actual: actualModel,
        stderrFallback: engine.extra?.lastModelFallbackStderr ?? stderrFallback,
      });
      broadcast(engine, {
        type: "session_model_fallback",
        ...fallbackInfo,
      });
    } else {
      if (engine.extra) engine.extra.modelFallback = null;
      log("info", "session_model_recovered", {
        engine: engine.id,
        client: clientId,
        sessionFile: attached,
        model: expectedModel,
      });
    }
  } else if (engine.extra) {
    engine.extra.modelFallback = null;
  }

  if (expectedThinking && state?.thinkingLevel && state.thinkingLevel !== expectedThinking && !isSuperseded()) {
    try {
      await rpc.request("set_thinking_level", { level: expectedThinking });
      const refreshed = await rpc.request("get_state").catch(() => null);
      if (refreshed) {
        rpc.noteGetState?.(refreshed);
        state = refreshed;
      }
    } catch (err) {
      log("warn", "session_thinking_recover_failed", {
        engine: engine.id,
        client: clientId,
        level: expectedThinking,
        reason: err?.code || err?.message,
      });
    }
  }

  if (isSuperseded()) return { ok: false, superseded: true, landed: null };

  noteSessionForEngine(engine, state, cwd, {
    preserveModel: modelFallback,
    expectedModel: modelFallback ? expectedModel : null,
    expectedThinking: modelFallback ? expectedThinking : null,
  });

  const leaf = await readAttachLeafId(engine, attached, reason);
  if (isSuperseded()) return { ok: false, superseded: true, landed: null };

  const ms = Date.now() - startedAt;
  broadcast(engine, {
    type: "session_attached",
    sessionFile: attached,
    sessionId: state?.sessionId ?? null,
    leafId: leaf.leafId,
    ms,
    ...(restored ? { restored: true } : {}),
    ...(state?.model ? { model: state.model } : {}),
    ...(modelFallback ? { modelFallback: true } : {}),
  });

  return {
    ok: true,
    landed: attached,
    state,
    leaf,
    ms,
    modelFallback,
    expectedModel,
  };
}
