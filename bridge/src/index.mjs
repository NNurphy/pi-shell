// bridge/src/index.mjs · pi-shell HTTP/SSE 桥核（多引擎池、会话索引、MCP 按需、长等待保活）

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PiRpc, resolvePiInstall, REQUEST_TIMEOUT_MS, parseStopGraceMs } from "./rpc.mjs";
import { DEFAULT_MAX_LINE_BYTES, parseMaxLineBytes } from "./framing.mjs";
import { SessionIndex, readSessionEntries } from "./sessions.mjs";
import { deleteSessionFile, isInside } from "./session-delete.mjs";
import { relocateSessions, encodeSessionDirName } from "./session-relocate.mjs";
import { builtinCommandList, getBuiltinCommand, parseBuiltin, routeBuiltin } from "./commands.mjs";
import { execBuiltin } from "./builtin-exec.mjs";
import { writeTrust } from "./pi-config.mjs";
import { OriginStore, ToolWindowTracker, classifyOrigin, ORIGINS_FILE_NAME } from "./origins.mjs";
import { TitleStore, TITLES_FILE_NAME, TITLE_MAX_CHARS, sessionKeyFor } from "./titles.mjs";
import { DirPicker, listDirs, nativePickerAvailable, NATIVE_PICK_TIMEOUT_MS } from "./dir-browser.mjs";
import { fileOpenAvailable, openLocalPath } from "./file-open.mjs";
import { SessionMemoryStore, SESSION_MEMORY_MAX, resolveLastSessionsFile } from "./session-memory.mjs";
import { McpProjectStore, MCP_PROJECTS_MAX, resolveMcpProjectsFile } from "./mcp-project-memory.mjs";
import { WorkspaceFiles } from "./files.mjs";
import { GitReadOnly } from "./git.mjs";
import { TurnChanges } from "./turn-changes.mjs";
import { Engine, EnginePool, DEFAULT_CLIENT, DEFAULT_ADOPT_GRACE_MS, resolveMaxEngines, resolveIdlePolicy, resolveDetachIdleMs, DEFAULT_IDLE_MS } from "./engines.mjs";
import { SseTail, DEFAULT_MAX_BYTES } from "./sse-tail.mjs";
import { SessionOpenCoordinator, resolveSettleMs } from "./session-open-coordinator.mjs";
import { parseModelFallbackStderr, switchAndVerifySession } from "./session-model-guard.mjs";
import { createMcpShim, listAvailableServers, loadShellMcpConfig, resolveMcpServers, shellMcpConfigPath, validateShellMcpConfig, writeShellMcpConfig } from "./mcp-config.mjs";
import { diskModelFiles, getModelsConfig, invalidateModelsConfig, listDiskModels } from "./models-config.mjs";
import { snapshotFrames, updateExtStatus } from "./ext-status.mjs";
import { reloadModels, respondModels } from "./models-api.mjs";
import { resolveBind, bindBannerLines, bindHosts } from "./bind.mjs";
import { createBufferedLogger, resolveLogLimits, rotateIfNeededAsync, DEFAULT_ROTATE_FILES } from "./log.mjs";
import { resolveProjectDir, sameProjectDir } from "./project-dir.mjs";
import { buildSessionView, pickReadEngine, pickSessionEngine } from "./session-view.mjs";
import { createProcessSnapshotProvider, createSessionTitleReader } from "./engine-stats.mjs";
import { createWakeLockManager } from "./wake-lock.mjs";
import { WebhookNotifier, resolveNotifyConfigFile, resolveProvider, validateNotifyConfig } from "./webhook-notify.mjs";
import { HTTP_STATUS, baseHeaders, sendJson, sendError, sendRpcError, readJsonBody, methodGuard, serveStaticFile } from "./http-utils.mjs";

// ---------- 路径与环境配置 ----------

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, "..", "..");
const WEB_ROOT = path.resolve(PROJECT_ROOT, "web");
const LOG_DIR = path.resolve(process.env.PI_SHELL_LOG_DIR || path.join(PROJECT_ROOT, "logs"));
const DELETED_BACKUP_ROOT = path.resolve(PROJECT_ROOT, "backups", "deleted-sessions");
const RELOCATED_BACKUP_ROOT = path.resolve(PROJECT_ROOT, "backups", "relocated-sessions");
const LOG_FILE = process.env.PI_SHELL_LOG_FILE ? path.resolve(process.env.PI_SHELL_LOG_FILE) : path.join(LOG_DIR, "bridge.log");
const LOG_LIMITS = resolveLogLimits(process.env);
const AGENT_DIR = path.resolve(process.env.PI_SHELL_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"));
const SESSIONS_DIR = process.env.PI_SHELL_SESSIONS_DIR ? path.resolve(process.env.PI_SHELL_SESSIONS_DIR) : "";
const SCAN_DIR = SESSIONS_DIR || path.join(AGENT_DIR, "sessions");
const AGENT_SESSIONS_DIR = process.env.PI_SHELL_AGENT_SESSIONS_DIR
  ? path.resolve(process.env.PI_SHELL_AGENT_SESSIONS_DIR)
  : SESSIONS_DIR ? "" : path.join(AGENT_DIR, "sessions-agents");
const ORIGINS_FILE = path.resolve(
  process.env.PI_SHELL_ORIGINS_FILE || (SESSIONS_DIR ? path.join(path.dirname(SESSIONS_DIR), ORIGINS_FILE_NAME) : path.join(AGENT_DIR, ORIGINS_FILE_NAME)),
);
const TITLES_FILE = path.resolve(
  process.env.PI_SHELL_TITLES_FILE || (SESSIONS_DIR ? path.join(path.dirname(SESSIONS_DIR), TITLES_FILE_NAME) : path.join(AGENT_DIR, TITLES_FILE_NAME)),
);

const BIND = resolveBind({ value: process.env.PI_SHELL_BIND, allowLan: process.env.PI_SHELL_ALLOW_LAN });
const HOST = BIND.host;
const HOSTS = bindHosts(BIND);
const PORT_RAW = process.env.PI_SHELL_PORT ?? "7788";
const PORT = Number.parseInt(PORT_RAW, 10);
const INITIAL_CWD = path.resolve(process.env.PI_SHELL_CWD || os.homedir());
const MAX_ENGINES = resolveMaxEngines(process.env.PI_SHELL_MAX_ENGINES);
const { idlePolicy: IDLE_POLICY, idleMs: IDLE_MS_OPT_IN } = resolveIdlePolicy(process.env.PI_SHELL_IDLE_MS);
const DETACH_IDLE_MS = resolveDetachIdleMs(process.env.PI_SHELL_DETACH_IDLE_MS);
const ADOPT_GRACE_MS = (() => {
  const n = Number.parseInt(String(process.env.PI_SHELL_ADOPT_GRACE_MS ?? "").trim(), 10);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_ADOPT_GRACE_MS;
})();
const ENGINE_PROVIDER = (process.env.PI_SHELL_PROVIDER || "").trim();
const ENGINE_MODEL = (process.env.PI_SHELL_MODEL || "").trim();
const MCP_CONFIG_PATH = shellMcpConfigPath(AGENT_DIR);
let mcpShell = loadShellMcpConfig(MCP_CONFIG_PATH);

if (/\.[Cc][Mm][Dd]$|\.[Bb][Aa][Tt]$/.test(process.env.PI_SHELL_PI_BIN || "")) {
  process.stderr.write("PI_SHELL_PI_BIN 不支持 .cmd/.bat：请指向 cli.js 的绝对路径，或留空自动解析（见 03 §3 / 04 R-02）\n");
  process.exit(1);
}

// ---------- 日志（异步批量缓冲 + 关键/异常事件立刷） ----------

try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (err) { process.stderr.write(`无法创建日志目录 ${LOG_DIR}: ${err?.message}\n`); }

const SECRET_PATTERNS = [/\bsk-[A-Za-z0-9_-]{8,}/g, /\btvly-[A-Za-z0-9_-]{8,}/g, /\bBearer\s+[A-Za-z0-9._-]{8,}/gi];
const redact = (text) => {
  let out = String(text);
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out;
};

const SYNC_LOG_EVENTS = new Set([
  "bridge_start", "shutdown", "restart_exit", "engine_created", "engine_restored", "engine_adopted",
  "engine_swept", "engine_recycled", "engine_released",
  "engine_probe_ok", "engine_probe_skipped_active", "engine_probe_busy_skip", "engine_recovered_after_restart",
  "session_created", "session_attached", "sse_tail_reset", "prompt_rewritten", "session_deleted",
  "sessions_relocated", "session_title_set", "models_reloaded", "mcp_config_written", "engine_release_user", "engine_restart_done",
]);

const bufferedLogger = createBufferedLogger(LOG_FILE, { maxMB: LOG_LIMITS.maxMB, keep: LOG_LIMITS.keep, flushMs: 200 });

function log(level, event, fields) {
  const kv = fields
    ? Object.entries(fields)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${redact(typeof v === "string" ? v : JSON.stringify(v))}`)
        .join(" ")
    : "";
  const line = `${new Date().toISOString()}|${level}|${event}${kv ? "|" + kv : ""}`;
  bufferedLogger.write(line, { sync: level === "error" || level === "warn" || SYNC_LOG_EVENTS.has(event) });
  if (process.stderr.isTTY) {
    try { process.stderr.write(line + "\n"); } catch {}
  }
}

setImmediate(() => {
  void (async () => {
    const files = DEFAULT_ROTATE_FILES.map((name) => path.join(LOG_DIR, name)).filter((f) => path.resolve(f) !== path.resolve(LOG_FILE));
    let rotated = 0;
    for (const file of files) {
      const result = await rotateIfNeededAsync(file, LOG_LIMITS.maxMB, LOG_LIMITS.keep);
      if (result.action === "error") log("warn", "log_rotate_failed", { file: path.basename(file), reason: result.error });
      else if (result.rotated) {
        rotated += 1;
        log("info", "log_rotated", { file: path.basename(file), to: path.basename(result.to), bytes: result.size, keep: result.keep });
      }
    }
    if (rotated) log("info", "log_rotate_scan", { dir: LOG_DIR, files: files.length, rotated, maxMB: LOG_LIMITS.maxMB, keep: LOG_LIMITS.keep });
  })().catch((err) => log("warn", "log_rotate_scan_failed", { reason: err?.message || String(err) }));
});

// ---------- 通用小工具 ----------

const samePath = (a, b) => !!a && !!b && (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const pathKey = (p) => (process.platform === "win32" ? String(p).toLowerCase() : String(p));
const pathInside = (child, root) => !!child && !!root && (pathKey(child) === pathKey(root) || pathKey(child).startsWith(pathKey(root) + path.sep));
const requireRpc = (engine, res) => (engine?.rpc ? true : (sendError(res, 503, "PI_NOT_READY", "pi 未就绪"), false));

function queryParam(req, name) {
  try { return new URL(req.url || "/", `http://${HOST}:${PORT}`).searchParams.get(name) ?? ""; } catch { return ""; }
}

async function readJsonOrFail(req, res) {
  try { return await readJsonBody(req); } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
    return null;
  }
}

function waitForState(instance, pred, ms) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (pred(instance)) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error("timeout waiting pi state"));
      setTimeout(tick, 100);
    };
    tick();
  });
}

// ---------- Pi 安装解析 & RPC 工厂 ----------

const toolWindows = new ToolWindowTracker({ log });
if (process.env.PI_SHELL_ORIGIN_TEST_WINDOWS) {
  try {
    const seeded = JSON.parse(process.env.PI_SHELL_ORIGIN_TEST_WINDOWS);
    if (Array.isArray(seeded)) toolWindows.seed(seeded);
  } catch (err) { log("warn", "origin_test_windows_bad_json", { reason: err?.message }); }
}

let PI = null;
try {
  PI = resolvePiInstall({ agentDir: AGENT_DIR });
  log("info", "pi_version_resolved", { version: PI.version, agentDir: AGENT_DIR, cli: PI.cliPath });
  if (mcpShell.error) log("warn", "mcp_config_invalid", { path: MCP_CONFIG_PATH, reason: mcpShell.error });
  log("info", "mcp_config_loaded", { path: MCP_CONFIG_PATH, exists: mcpShell.exists, default: mcpShell.config.default, rules: mcpShell.config.rules.length });
} catch (err) {
  log("error", "pi_version_unresolved", { agentDir: AGENT_DIR, reason: err?.code || err?.message });
}

const MAX_LINE_BYTES = (() => {
  const parsed = parseMaxLineBytes(process.env.PI_SHELL_MAX_LINE_BYTES);
  if (!parsed.ok) log("warn", "pi_max_line_bytes_invalid", { raw: parsed.raw, fallback: DEFAULT_MAX_LINE_BYTES });
  return parsed.bytes;
})();
const STOP_GRACE_MS = parseStopGraceMs(process.env.PI_SHELL_STOP_GRACE_MS, log);
const REQUEST_TIMEOUT_OVERRIDE = (() => {
  const raw = String(process.env.PI_SHELL_REQUEST_TIMEOUT_MS ?? "").trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw) && Number(raw) > 0) return Number(raw);
  log("warn", "pi_request_timeout_invalid", { raw, fallback: REQUEST_TIMEOUT_MS });
  return null;
})();

const LATE_STATE_REFRESH = new Set(["prompt", "switch_session", "new_session", "fork", "clone", "set_model", "set_thinking_level"]);

function onLateResponse(engine, instance, ev) {
  if (!ev) return null;
  log("info", "pi_late_response", { engine: engine.id, id: ev.id, type: ev.type, command: ev.command, success: ev.success === true, lateMs: ev.lateMs });
  if (ev.success === true && LATE_STATE_REFRESH.has(ev.type) && engine.rpc === instance) {
    instance.request("get_state").then((d) => instance.noteGetState(d)).catch((err) => {
      log("warn", "pi_reconcile_state_failed", { engine: engine.id, id: ev.id, reason: err?.code || err?.message });
    });
  }
  return broadcast(engine, { type: "rpc_reconciled", id: ev.id, command: ev.command, ok: ev.success === true, error: ev.error ?? null });
}

function createRpc(engine, cwd) {
  if (!PI) return null;
  const instance = new PiRpc({
    cliPath: PI.cliPath,
    agentDir: PI.agentDir,
    installDir: PI.installDir,
    workspaceCwd: cwd,
    sessionsDir: SESSIONS_DIR,
    maxLineBytes: MAX_LINE_BYTES,
    stopGraceMs: STOP_GRACE_MS,
    ...(REQUEST_TIMEOUT_OVERRIDE ? { requestTimeoutMs: REQUEST_TIMEOUT_OVERRIDE } : {}),
    extraArgs: process.env.PI_SHELL_EXTRA_ARGS || "",
    noMcp: (engine.mcp ?? []).length === 0,
    agentDirOverride: engine.extra?.mcpDir || undefined,
    provider: ENGINE_PROVIDER,
    model: ENGINE_MODEL,
    log,
  });
  engine.extra?.extStatuses?.clear();
  instance.on("state", ({ from, to, pid }) => {
    if (to === "streaming" || to === "compacting") {
      engine.noteStreaming();
      if (to === "streaming" && !engine.extra.turnStartedAt) {
        engine.extra.turnStartedAt = Date.now();
        engine.extra.turnNotified = false;
        engine.extra.lastAssistantText = "";
      }
    } else if (to === "idle") {
      engine.noteSettled();
      if (from === "streaming") maybeNotifyTurnComplete(engine, "idle");
      engine.extra.turnStartedAt = 0;
    } else if (to === "failed") {
      engine.extra.turnStartedAt = 0;
      notifyEngineEvent(engine, "error", {
        title: "pi-shell 会话异常",
        summary: `引擎状态变为 failed（${from || "unknown"} → failed）`,
      });
    }
    syncWakeLock();
    log("info", "health_state_changed", { engine: engine.id, from, to, pid: pid ?? null });
    broadcastState(engine, from, to);
  });
  instance.on("record", (record) => {
    // 跳过高频流式 delta 日志，避免每秒数百次磁盘写
    if (record?.type !== "message_update") {
      const extErr = record?.type === "extension_error"
        ? {
            extensionPath: typeof record.extensionPath === "string" ? record.extensionPath.slice(0, 240) : undefined,
            event: typeof record.event === "string" ? record.event.slice(0, 240) : undefined,
            error: typeof record.error === "string" ? record.error.slice(0, 240) : undefined,
          }
        : undefined;
      log("info", "pi_record", { engine: engine.id, type: record?.type, ...extErr });
    }
    instance.noteEvent(record);
    toolWindows.note(record);
    turnChanges.note(engine, record);
    updateExtStatus(engine.extra?.extStatuses, record);
    if (record?.type === "message_end" || record?.type === "agent_end") {
      const preview = extractAssistantPreview(record);
      if (preview) engine.extra.lastAssistantText = preview;
    }
    if (record?.type === "agent_end") {
      maybeNotifyTurnComplete(engine, "agent_end");
    }
    if (record?.type === "extension_ui_request" && EXT_DIALOG_METHODS.has(record.method)) {
      engine.extra.pendingExtDialogs?.set(record.id, { at: Date.now(), method: record.method });
      notifyEngineEvent(engine, "needsInput", {
        title: typeof record.title === "string" && record.title.trim() ? record.title.trim() : "pi-shell 等待你的确认",
        summary: typeof record.message === "string" && record.message.trim() ? record.message.trim().slice(0, 160) : `需要处理 ${record.method} 对话框`,
      });
    }
    const frame = broadcast(engine, record);
    if (record?.type === "message_end" && frame) sseTailOf(engine).reset(frame.seq);
  });
  instance.on("late_response", (ev) => onLateResponse(engine, instance, ev));
  instance.on("stderr", (text) => {
    const parsed = parseModelFallbackStderr(text);
    if (parsed) {
      log("warn", "pi_model_fallback_stderr", { engine: engine.id, from: parsed.from, to: parsed.to });
      if (engine.extra) engine.extra.lastModelFallbackStderr = { ...parsed, at: Date.now() };
    }
  });
  return instance;
}

// ---------- 引擎池、MCP Shim、会话/项目记忆 ----------

const LAST_SESSIONS_FILE = resolveLastSessionsFile({ agentDir: AGENT_DIR, sessionsDir: SESSIONS_DIR });
const lastSessionByClient = new SessionMemoryStore({ filePath: LAST_SESSIONS_FILE, max: SESSION_MEMORY_MAX, log }).loadSync();
const MCP_PROJECTS_PATH = resolveMcpProjectsFile({ agentDir: AGENT_DIR, sessionsDir: SESSIONS_DIR });
const mcpProjects = new McpProjectStore({ filePath: MCP_PROJECTS_PATH, max: MCP_PROJECTS_MAX, log }).loadSync();
const rssProvider = createProcessSnapshotProvider({ log });
const sessionTitles = createSessionTitleReader({ log });

function disposeMcpShim(engine) {
  const dir = engine?.extra?.mcpDir ?? null;
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    log("info", "mcp_shim_removed", { engine: engine.id, dir });
  } catch (err) {
    log("warn", "mcp_shim_cleanup_failed", { engine: engine.id, dir, reason: err?.code || err?.message });
  }
  engine.extra.mcpDir = null;
}

function applyMcpShim(engine) {
  const prev = engine.extra?.mcpDir ?? null;
  if (prev) {
    try { fs.rmSync(prev, { recursive: true, force: true }); } catch (err) {
      log("warn", "mcp_shim_cleanup_failed", { engine: engine.id, dir: prev, reason: err?.code || err?.message });
    }
    engine.extra.mcpDir = null;
  }
  if (!PI || (engine.mcp ?? []).length === 0) return;
  try {
    const shim = createMcpShim({ agentDir: PI.agentDir, servers: engine.mcp, client: engine.id, log });
    engine.extra.mcpDir = shim.dir;
    engine.mcp = shim.servers;
    log("info", "mcp_shim_ready", { engine: engine.id, mcp: engine.mcp, dir: shim.dir });
  } catch (err) {
    log("error", "mcp_shim_failed", { engine: engine.id, mcp: engine.mcp, reason: err?.code || err?.message });
    engine.extra.mcpDir = null;
    engine.mcp = [];
  }
}

function createEngine(clientId, { owner = clientId, pinned = false, start = true, mcp = null, cwd = INITIAL_CWD } = {}) {
  const projectMcp = mcpProjects.get(cwd)?.servers ?? null;
  const resolved = Array.isArray(mcp)
    ? { servers: [...new Set(mcp)], source: "override" }
    : resolveMcpServers({ cwd, config: mcpShell.config, project: projectMcp });
  if (resolved.source === "project") log("info", "mcp_project_memory_hit", { client: clientId, cwd, servers: resolved.servers });
  const engine = new Engine({ id: clientId, owner, pinned, mcp: resolved.servers });
  engine.extra = {
    cwd, restarting: false, attachToken: 0, pendingExtDialogs: new Map(), sseClients: new Set(),
    noClientSince: 0, claim: null, mcpDir: null, modelsCache: null, extStatuses: new Map(),
    recoveryProbing: false, lastProbeAt: 0, lastModelFallbackStderr: null, modelFallback: null,
    turnStartedAt: 0, turnNotified: false, lastAbortedAt: 0, lastAssistantText: "",
  };
  applyMcpShim(engine);
  engine.rpc = createRpc(engine, engine.extra.cwd);
  if (start) engine.rpc?.start();
  return engine;
}

const pool = new EnginePool({
  create: (clientId) => createEngine(clientId),
  max: MAX_ENGINES,
  idlePolicy: IDLE_POLICY,
  idleMs: IDLE_MS_OPT_IN ?? DEFAULT_IDLE_MS,
  detachIdleMs: DETACH_IDLE_MS,
  log,
  rssOf: async (engine) => (await rssProvider.rssByRoot([engine.pid])).get(engine.pid) ?? null,
  onRemove: (engine) => {
    attachCoordinator.forget(engine);
    engine.extra?.extStatuses?.clear();
    disposeMcpShim(engine);
    syncWakeLock();
  },
});

const wakeLock = createWakeLockManager({ log });
const syncWakeLock = () => wakeLock.sync(pool.list());

const NOTIFY_CONFIG_PATH = resolveNotifyConfigFile({ agentDir: AGENT_DIR });
const webhookNotifier = new WebhookNotifier({ filePath: NOTIFY_CONFIG_PATH, log }).loadSync();

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join(" ");
}

function extractAssistantPreview(record) {
  let raw = "";
  if (record?.type === "message_end" && record.message?.role === "assistant") {
    raw = extractTextContent(record.message.content);
  } else if (record?.type === "agent_end" && Array.isArray(record.messages)) {
    for (let i = record.messages.length - 1; i >= 0; i -= 1) {
      const m = record.messages[i];
      if (m?.role === "assistant") {
        raw = extractTextContent(m.content);
        if (raw.trim()) break;
      }
    }
  }
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean ? (clean.length > 160 ? `${clean.slice(0, 159)}…` : clean) : "";
}

function notifyEngineEvent(engine, event, extra = {}) {
  void (async () => {
    const sessionFile = engine?.sessionFile ?? engine?.claimedSessionFile ?? null;
    const sessionId = engine?.sessionId ?? engine?.rpc?.lastGetState?.sessionId ?? null;
    const project = path.basename(engine?.extra?.cwd || INITIAL_CWD);
    const customTitle = sessionFile ? titleStore.get(titleKeyOf(sessionFile)) : null;
    const sessionTitle = customTitle ?? (await sessionTitles.title(sessionFile, sessionId).catch(() => null)) ?? "";
    await webhookNotifier.notify({
      event,
      engineId: engine?.id ?? "default",
      project,
      sessionId,
      sessionPath: sessionFile,
      sessionTitle,
      ...extra,
    });
  })().catch((err) => log("warn", "notify_hook_failed", { event, reason: err?.message }));
}

function maybeNotifyTurnComplete(engine, _source) {
  const extra = engine?.extra;
  if (!extra?.turnStartedAt || extra.turnNotified) return;
  const startedAt = extra.turnStartedAt;
  extra.turnNotified = true;
  if (extra.lastAbortedAt && extra.lastAbortedAt >= startedAt) return;
  const durationMs = Math.max(0, Date.now() - startedAt);
  notifyEngineEvent(engine, "turnComplete", {
    title: "pi-shell 任务已完成",
    summary: extra.lastAssistantText || "",
    durationMs,
  });
}

log("info", "engine_idle_policy", {
  policy: IDLE_POLICY, idleMs: IDLE_POLICY === "never" ? null : pool.idleMs,
  detachIdleMs: DETACH_IDLE_MS, raw: process.env.PI_SHELL_IDLE_MS ?? null, max: MAX_ENGINES,
});

const ATTACH_SETTLE_MS = resolveSettleMs(process.env.PI_SHELL_ATTACH_SETTLE_MS, { log });
const attachCoordinator = new SessionOpenCoordinator({
  settleMs: ATTACH_SETTLE_MS,
  log,
  runAttach: (engine, sessionPath) => attachSession(engine, sessionPath),
  onDrop: (engine, sessionPath, reason) => {
    broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code: "CANCELLED", reason: `已取消这次接管（${reason}）`, ms: 0 });
  },
});

const bootstrapEngine = createEngine(DEFAULT_CLIENT, { owner: null, pinned: true, start: false });
pool.add(bootstrapEngine);

const primaryCwd = () => (pool.get(DEFAULT_CLIENT) ?? pool.list()[0] ?? null)?.extra?.cwd ?? INITIAL_CWD;
const primaryEngine = () => pool.get(DEFAULT_CLIENT) ?? pool.list()[0] ?? bootstrapEngine;

process.on("exit", () => {
  wakeLock.disposeSync();
  for (const engine of pool.list()) disposeMcpShim(engine);
  lastSessionByClient.flushSync();
  mcpProjects.flushSync();
  bufferedLogger.flushSync();
});

// ---------- 会话记忆 & Header 读取 ----------

function rememberSession(clientId, sessionFile, state = null, cwd = null, { preserveModel = false, expectedModel = null, expectedThinking = null } = {}) {
  if (!clientId || typeof sessionFile !== "string" || !sessionFile) return null;
  const prev = lastSessionByClient.get(clientId) ?? null;
  const samePrev = prev?.path && samePath(prev.path, sessionFile);
  const keptModel = expectedModel ?? (samePrev ? prev?.model : null) ?? null;
  const keptThinking = expectedThinking ?? (samePrev ? prev?.thinkingLevel : null) ?? null;
  const record = {
    path: path.resolve(sessionFile),
    cwd: typeof cwd === "string" && cwd ? path.resolve(cwd) : (prev?.cwd ?? null),
    model: !preserveModel && state?.model && typeof state.model === "object"
      ? { provider: state.model.provider ?? null, id: state.model.id ?? null, name: state.model.name ?? null }
      : keptModel,
    thinkingLevel: !preserveModel && typeof state?.thinkingLevel === "string" ? state.thinkingLevel : keptThinking,
    at: Date.now(),
  };
  lastSessionByClient.set(clientId, record);
  return record;
}

function forgetRememberedSession(clientId, reason = "") {
  if (!clientId) return false;
  const had = lastSessionByClient.delete(clientId);
  if (had) log("info", "session_memory_cleared", { client: clientId, reason });
  return had;
}

function noteSessionForEngine(engine, state = null, cwd = null, opts = {}) {
  const clientId = engine?.owner ?? engine?.id ?? null;
  if (!clientId) return null;
  const file = typeof state?.sessionFile === "string" && state.sessionFile ? state.sessionFile : null;
  if (!file) { forgetRememberedSession(clientId, "no-session-file"); return null; }
  try {
    fs.statSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") {
      forgetRememberedSession(clientId, "session-not-persisted");
      return null;
    }
  }
  return rememberSession(clientId, file, state, cwd ?? engine.extra?.cwd ?? null, opts);
}

function readSessionCwdSync(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const header = JSON.parse(buf.subarray(0, n).toString("utf8").split("\n")[0]);
    return typeof header?.cwd === "string" ? header.cwd : null;
  } catch { return null; } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}

async function readSessionCwd(filePath) {
  const fh = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const header = JSON.parse(buf.subarray(0, bytesRead).toString("utf8").split("\n")[0]);
    return typeof header?.cwd === "string" ? header.cwd : null;
  } catch { return null; } finally { await fh.close(); }
}

function restoreCwdFor(memory) {
  if (!memory) return null;
  const raw = memory.cwd || (memory.path ? readSessionCwdSync(memory.path) : null);
  if (typeof raw !== "string" || !raw) return null;
  try { return fs.statSync(raw).isDirectory() ? path.resolve(raw) : null; } catch { return null; }
}

// ---------- 会话索引、面板上下文、只读工具 ----------

const originStore = new OriginStore({ filePath: ORIGINS_FILE, log }).loadSync();
const titleStore = new TitleStore({ filePath: TITLES_FILE, log }).loadSync();
const SESSION_KEY_ROOTS = [
  SCAN_DIR ? { root: SCAN_DIR, prefix: path.basename(SCAN_DIR) } : null,
  AGENT_SESSIONS_DIR ? { root: AGENT_SESSIONS_DIR, prefix: path.basename(AGENT_SESSIONS_DIR) } : null,
].filter(Boolean);
const titleKeyOf = (absPath) => sessionKeyFor(absPath, SESSION_KEY_ROOTS);

const sessionIndex = new SessionIndex({
  sessionsDir: SCAN_DIR,
  agentSessionsDir: AGENT_SESSIONS_DIR,
  originFor: ({ fileRelPath, filePath, cwd, createdAt }) => {
    const manual = originStore.get(fileRelPath);
    const decided = classifyOrigin({
      fileRelPath, filePath, cwd, createdAt, sessionsRoot: SCAN_DIR, agentRoot: AGENT_SESSIONS_DIR,
      toolWindows: toolWindows.snapshot(), manual,
    });
    if (!manual && originStore.set(fileRelPath, decided)) originStore.scheduleFlush();
    return { origin: decided.origin, reason: manual ? manual.reason : decided.reason };
  },
  titleFor: ({ fileRelPath }) => titleStore.get(fileRelPath),
  log,
});

const workspaceFilesByCwd = new Map();
function workspaceFilesFor(cwd) {
  const key = pathKey(cwd);
  let inst = workspaceFilesByCwd.get(key);
  if (!inst) workspaceFilesByCwd.set(key, (inst = new WorkspaceFiles({ getRoot: () => cwd })));
  return inst;
}
const gitReadOnly = new GitReadOnly({ getCwd: () => primaryCwd() });

const PICK_DIR_FAKE = (process.env.PI_SHELL_PICK_DIR_FAKE || "").trim();
const dirPicker = new DirPicker({
  ...(PICK_DIR_FAKE ? { impl: async () => ({ cancelled: PICK_DIR_FAKE === "cancel", path: PICK_DIR_FAKE === "cancel" ? null : PICK_DIR_FAKE }) } : {}),
  timeoutMs: NATIVE_PICK_TIMEOUT_MS,
  log,
});

function resolvePanelContext(req) {
  const clientId = explicitClientIdOf(req);
  if (clientId) {
    const engine = pool.find(clientId);
    if (!engine) throw Object.assign(new Error("当前列未绑定活动引擎"), { code: "ENGINE_NOT_BOUND", status: 409 });
    const cwd = path.resolve(engine.extra?.cwd || INITIAL_CWD);
    return { clientId, engine, cwd, projectName: path.basename(cwd), explicit: true };
  }
  const engine = primaryEngine();
  const cwd = path.resolve(primaryCwd());
  return { clientId: null, engine, cwd, projectName: path.basename(cwd), explicit: false };
}

function sendPanelError(res, err, fallback = "面板上下文解析失败") {
  sendError(res, err?.status || HTTP_STATUS[err?.code] || 502, err?.code || "PI_ERROR", err?.message || fallback);
}

// ---------- SSE、尾巴回放、心跳与后台巡检 ----------

const EXT_DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const EXT_CANCEL_AFTER_MS = 10000;
const ENGINE_SWEEP_MS = 5000;
const STREAMING_LIVENESS_SILENT_MS = 90000;
const STREAMING_LIVENESS_COOLDOWN_MS = 60000;
const SSE_HEARTBEAT_MS = 15000;
const sseClients = new Set();
const TAIL_MAX_BYTES = (() => {
  const raw = Number(process.env.PI_SHELL_TAIL_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_BYTES;
})();

const CONTROL_FRAME_TYPES = new Set([
  "extension_ui_request", "bridge_state", "resync", "session_attached", "session_attach_failed", "rpc_reconciled", "engine_health",
]);

function sseTailOf(engine) {
  const extra = engine.extra ?? (engine.extra = {});
  if (!extra.sseTail) extra.sseTail = new SseTail({ maxBytes: TAIL_MAX_BYTES });
  return extra.sseTail;
}

function resetSseTail(engine, reason) {
  if (!engine) return;
  const baseSeq = Number(engine.extra?.sseSeq ?? 0);
  sseTailOf(engine).reset(baseSeq);
  log("info", "sse_tail_reset", { engine: engine.id, reason, baseSeq });
}

function nextSseSeq(engine) {
  const extra = engine.extra ?? (engine.extra = {});
  extra.sseSeq = Number(extra.sseSeq ?? 0) + 1;
  return extra.sseSeq;
}

function sseWrite(res, payload) {
  try {
    const seq = Number(payload?.seq);
    res.write(`${Number.isFinite(seq) ? `id: ${seq}\n` : ""}data: ${JSON.stringify(payload)}\n\n`);
  } catch (err) {
    log("warn", "sse_write_failed", { reason: err?.code || err?.message });
  }
}

function broadcast(engine, payload) {
  if (!engine) return null;
  const seq = nextSseSeq(engine);
  const frame = { seq, engine: engine.owner ?? engine.id, ...payload };
  if ((engine.state === "streaming" || engine.state === "compacting") && !CONTROL_FRAME_TYPES.has(frame?.type)) sseTailOf(engine).push({ seq, payload: frame });
  const clients = engine?.extra?.sseClients;
  if (clients) for (const res of clients) sseWrite(res, frame);
  return frame;
}

const broadcastState = (engine, from = null, to = engine?.rpc?.state ?? "not_started") =>
  broadcast(engine, {
    type: "bridge_state",
    pi: piHealth(engine),
    from,
    to,
    session: sessionInfo(engine),
    restarting: Boolean(engine?.extra?.restarting),
  });

const TURN_SNAPSHOT_ROOT = path.resolve(process.env.PI_SHELL_TURN_SNAPSHOTS || path.join(PROJECT_ROOT, "backups", "turn-snapshots"));
const turnChanges = new TurnChanges({
  root: TURN_SNAPSHOT_ROOT,
  getCwd: (engine) => engine?.extra?.cwd ?? primaryCwd(),
  broadcast: (engine, payload) => broadcast(engine, payload),
  log,
});
turnChanges.cleanupAll().catch(() => {});

const extSweep = setInterval(() => {
  const now = Date.now();
  for (const engine of pool.list()) {
    const pending = engine.extra.pendingExtDialogs;
    if (engine.sseCount() > 0) { engine.extra.noClientSince = now; continue; }
    if (!engine.extra.noClientSince) engine.extra.noClientSince = now;
    if (now - engine.extra.noClientSince < EXT_CANCEL_AFTER_MS) continue;
    for (const [id, info] of pending) {
      pending.delete(id);
      engine.rpc?.sendUiResponse(id, { cancelled: true });
      log("warn", "ext_ui_auto_cancelled", { engine: engine.id, id, method: info.method, waitedMs: now - info.at });
    }
  }
}, 2000);
extSweep.unref?.();

const engineSweep = setInterval(() => {
  try {
    const removed = pool.sweep();
    if (removed.length) log("info", "engine_swept", { ids: removed, remaining: pool.size });
    syncWakeLock();
    // 通用长等待静默探活：仅对 streaming/compacting 且静默 ≥90s 的引擎轻探 get_state（不碰 idle 引擎、不碰弹窗等待）
    const now = Date.now();
    for (const engine of pool.list()) {
      if (engine.state !== "streaming" && engine.state !== "compacting") continue;
      if (engine.extra?.restarting || engine.extra?.recoveryProbing) continue;
      const rpc = engine.rpc;
      if (!rpc || (rpc._openUiRequests?.size ?? 0) > 0) continue;
      const last = rpc.lastActivityAt ?? rpc.handshakeStartedAt ?? 0;
      if (!last || now - last < STREAMING_LIVENESS_SILENT_MS) continue;
      if (now - (engine.extra.lastProbeAt ?? 0) < STREAMING_LIVENESS_COOLDOWN_MS) continue;
      void probeEngineResponsive(engine);
    }
  } catch (err) {
    log("warn", "engine_sweep_failed", { reason: err?.message });
  }
}, ENGINE_SWEEP_MS);
engineSweep.unref?.();

// 具名 ping 事件：浏览器可用 addEventListener("ping") 感知传输保活，不触发 onmessage、不污染 seq/SseTail
const heartbeat = setInterval(() => {
  const chunk = `event: ping\ndata: {"type":"ping","ts":${Date.now()}}\n\n`;
  for (const res of sseClients) {
    try { res.write(chunk); } catch { sseClients.delete(res); }
  }
}, SSE_HEARTBEAT_MS);
heartbeat.unref?.();

// ---------- 健康快照与活动事实 ----------

function sessionInfo(engine) {
  const st = engine?.rpc?.lastGetState ?? null;
  return {
    sessionId: st?.sessionId ?? null,
    model: st?.model ? { provider: st.model.provider, id: st.model.id, name: st.model.name ?? null } : null,
    thinkingLevel: st?.thinkingLevel ?? null,
  };
}

function engineActivity(engine, now = Date.now()) {
  const rpc = engine?.rpc ?? null;
  const last = Number(rpc?.lastActivityAt ?? rpc?.handshakeStartedAt ?? 0) || 0;
  return {
    lastActivityAt: last || null,
    silentMs: last ? Math.max(0, now - last) : null,
    pending: rpc?._pending?.size ?? 0,
    extStatusCount: engine?.extra?.extStatuses?.size ?? 0,
    openUiCount: rpc?._openUiRequests?.size ?? 0,
  };
}

const withEngineActivity = (rows, now = Date.now()) =>
  (Array.isArray(rows) ? rows : []).map((row) => ({ ...row, ...engineActivity(pool.get(row?.id), now) }));

function piHealth(engine) {
  const snap = engine?.rpc?.snapshot?.() ?? { pid: null, state: "failed" };
  return {
    version: PI?.version ?? null, pid: snap.pid, state: snap.state,
    starting: snap.starting === true, startingMs: snap.startingMs ?? 0,
    compacting: snap.compacting === true,
    cwd: engine?.extra?.cwd ?? INITIAL_CWD, mcp: [...(engine?.mcp ?? [])],
  };
}

function healthBody(clientId, remoteAddress) {
  const primary = (clientId ? pool.find(clientId) : null) ?? pool.get(DEFAULT_CLIENT) ?? pool.list()[0] ?? bootstrapEngine;
  return {
    ok: true, bind: HOSTS.join(","), hosts: HOSTS, bindKind: BIND.kind,
    fileOpenAvailable: fileOpenAvailable({ platform: process.platform, remoteAddress }),
    pi: piHealth(primary), engines: withEngineActivity(pool.snapshot()),
    engineCount: pool.size, maxEngines: MAX_ENGINES, wakeLock: wakeLock.status(),
    mcp: { default: [...mcpShell.config.default], rules: mcpShell.config.rules.length, configPath: MCP_CONFIG_PATH },
  };
}

async function buildEngineStats() {
  const now = Date.now();
  const engines = pool.list();
  const rss = await rssProvider.rssByRoot(engines.map((e) => e.pid));
  const rows = await Promise.all(engines.map(async (engine) => {
    const sessionId = engine.sessionId;
    const snap = engine.rpc?.snapshot?.() ?? null;
    const sessionFile = engine.sessionFile ?? engine.claimedSessionFile ?? null;
    const customTitle = sessionFile ? titleStore.get(titleKeyOf(sessionFile)) : null;
    return {
      client: engine.owner ?? engine.id, id: engine.id, tab: engine.tab, state: engine.state,
      starting: snap?.starting === true, startingMs: snap?.startingMs ?? 0,
      sessionId: sessionId ?? null, sessionTitle: customTitle ?? (await sessionTitles.title(sessionFile, sessionId)),
      isCustomTitle: !!customTitle, sseCount: engine.sseCount(), cwd: engine.extra?.cwd ?? null,
      mcp: [...engine.mcp], piPid: engine.pid, rssMB: rss.get(engine.pid) ?? null,
      idleSec: Math.max(0, Math.round((now - engine.lastSeenAt) / 1000)),
      ageSec: Math.max(0, Math.round((now - engine.createdAt) / 1000)),
      idlePolicy: pool.idlePolicy, idleMs: pool.idlePolicy === "never" ? null : pool.idleMs,
      ...pool.recycleInfo(engine), ...engineActivity(engine, now),
      pinned: !!engine.pinned, live: pool.isAlive(engine, now),
    };
  }));
  const totalRssMB = Math.round(rows.reduce((sum, r) => sum + (r.rssMB ?? 0), 0) * 10) / 10;
  return { ok: true, at: now, engines: rows, count: rows.length, max: MAX_ENGINES, totalRssMB, wakeLock: wakeLock.status() };
}

// ---------- SSE 连接与引擎探活恢复 ----------

function readSinceSeq(req) {
  for (const raw of [queryParam(req, "since") || null, req.headers?.["last-event-id"]]) {
    if (raw == null || raw === "") continue;
    const seq = Number(raw);
    if (Number.isFinite(seq) && seq >= 0) return seq;
  }
  return undefined;
}

function openEventStream(req, res, engine) {
  if (!engine) return sendError(res, 503, "PI_NOT_READY", "pi 引擎不可用");
  res.writeHead(200, baseHeaders({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" }));
  res.flushHeaders?.();
  res.write("retry: 1000\n\n: connected\n\n");
  engine.extra.sseClients.add(res);
  sseClients.add(res);
  engine.noteConnected();
  engine.extra.noClientSince = 0;

  const since = readSinceSeq(req);
  const win = sseTailOf(engine).since(since);
  sseWrite(res, { type: "resume", engine: engine.owner ?? engine.id, from: win.from, to: win.to, truncated: win.truncated });
  for (const buffered of win.frames) sseWrite(res, buffered.payload);
  if (win.frames.length > 0) {
    log("info", "sse_replay", { engine: engine.id, since: since ?? null, from: win.from, to: win.to, frames: win.frames.length, truncated: win.truncated });
  }

  sseWrite(res, {
    seq: nextSseSeq(engine), engine: engine.owner ?? engine.id, type: "bridge_state",
    pi: piHealth(engine), from: null, to: engine.rpc?.state ?? "not_started", session: sessionInfo(engine),
    restarting: Boolean(engine?.extra?.restarting),
  });
  for (const frame of snapshotFrames(engine.extra?.extStatuses)) {
    sseWrite(res, { seq: nextSseSeq(engine), engine: engine.owner ?? engine.id, ...frame });
  }
  log("info", "sse_open", { engine: engine.id, clients: sseClients.size });

  void probeEngineResponsive(engine);

  const cleanup = () => {
    const dropped = engine.extra.sseClients.delete(res) || sseClients.delete(res);
    sseClients.delete(res);
    if (dropped) {
      engine.extra.noClientSince = Date.now();
      engine.noteDisconnected(engine.extra.noClientSince);
      log("info", "sse_close", { engine: engine.id, clients: sseClients.size, sseRemaining: engine.sseCount() });
    }
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
}

const RECOVERY_PROBE_TIMEOUT_MS = (() => {
  const raw = String(process.env.PI_SHELL_RECOVERY_PROBE_TIMEOUT_MS ?? "").trim();
  return /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : 5000;
})();
const RECOVERY_ACTIVITY_WINDOW_MS = (() => {
  const raw = String(process.env.PI_SHELL_RECOVERY_ACTIVITY_MS ?? "").trim();
  return /^\d+$/.test(raw) ? Number(raw) : 60000;
})();

const engineRecentlyActive = (engine) => {
  const rpc = engine?.rpc;
  if (!rpc) return false;
  return Date.now() - (rpc.lastActivityAt ?? rpc.handshakeStartedAt ?? 0) <= RECOVERY_ACTIVITY_WINDOW_MS;
};
const engineLooksBusy = (engine) => (engine?.rpc?._pending?.size ?? 0) > 0 && engineRecentlyActive(engine);

function broadcastEngineHealth(engine, verdict, { pid = null, state = null, reason = null } = {}) {
  broadcast(engine, {
    type: "engine_health", verdict, pid, silentMs: engineActivity(engine).silentMs, state, reason, at: Date.now(),
  });
}

async function probeEngineResponsive(engine) {
  const rpc = engine?.rpc;
  if (!rpc || !engine?.extra) return;
  const state = rpc.state ?? "not_started";
  if (state === "starting" || state === "not_started" || state === "stopping" || state === "failed" || state === "crashed") return;
  if (engine.extra.restarting === true || engine.extra.recoveryProbing === true) return;
  const pid = rpc.snapshot?.().pid ?? null;
  if (engineRecentlyActive(engine)) {
    log("info", "engine_probe_skipped_active", { engine: engine.id, state, lastActivitySource: rpc.lastActivitySource ?? null });
    broadcastEngineHealth(engine, "ok", { pid, state, reason: "active" });
    return;
  }
  engine.extra.recoveryProbing = true;
  engine.extra.lastProbeAt = Date.now();
  try {
    const data = await rpc.request("get_state", {}, { timeoutMs: RECOVERY_PROBE_TIMEOUT_MS, fixedTimeout: true });
    if (engine.rpc !== rpc) return;
    rpc.noteGetState(data);
    log("info", "engine_probe_ok", { engine: engine.id, pid, state });
    broadcastEngineHealth(engine, "ok", { pid, state: engine.rpc?.state ?? state, reason: "probe_ok" });
  } catch (err) {
    if (engineLooksBusy(engine) || (rpc._openUiRequests?.size ?? 0) > 0) {
      log("info", "engine_probe_busy_skip", {
        engine: engine.id, pid, pending: engine.rpc?._pending?.size ?? 0, openUi: rpc._openUiRequests?.size ?? 0, reason: err?.code || err?.message,
      });
      return;
    }
    log("warn", "engine_unresponsive_restart", { engine: engine.id, client: engine.owner ?? engine.id, pid, state, reason: err?.code || err?.message });
    broadcastEngineHealth(engine, "stalled", { pid, state, reason: err?.code || err?.message });
    try {
      await restartEngineForModels(engine);
      const newPid = engine.rpc?.snapshot?.().pid ?? null;
      const nextState = engine.rpc?.state ?? null;
      log("info", "engine_recovered_after_restart", { engine: engine.id, oldPid: pid, newPid, state: nextState });
      broadcastEngineHealth(engine, "recovered", { pid: newPid, state: nextState });
    } catch (restartErr) {
      log("warn", "engine_recovery_restart_failed", { engine: engine.id, oldPid: pid, reason: restartErr?.code || restartErr?.message });
      broadcastEngineHealth(engine, "recover_failed", { pid, state, reason: restartErr?.code || restartErr?.message });
    } finally {
      broadcastState(engine);
    }
  } finally {
    engine.extra.recoveryProbing = false;
  }
}

// ---------- 会话列表、标题、分叉、删除、迁移 ----------

async function handleSessionTitle(req, res) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const rawFile = typeof body.file === "string" ? body.file.trim() : "";
  if (!rawFile) return sendError(res, 400, "BAD_REQUEST", "file 必填");
  if (typeof body.title !== "string") return sendError(res, 400, "BAD_REQUEST", "title 必填（空串表示清空恢复默认）");
  const trimmed = body.title.trim();
  if (trimmed.length > TITLE_MAX_CHARS) return sendError(res, 400, "BAD_REQUEST", `标题超过 ${TITLE_MAX_CHARS} 字（${trimmed.length}）`);

  const roots = [SCAN_DIR, AGENT_SESSIONS_DIR].filter(Boolean).map((r) => path.resolve(r));
  const abs = path.isAbsolute(rawFile) ? path.resolve(rawFile) : path.resolve(SCAN_DIR || roots[0] || process.cwd(), rawFile);
  const owner = roots.find((r) => isInside(abs, r));
  if (!owner) return sendError(res, 403, "FORBIDDEN", "只能重命名会话目录内的文件");

  let real;
  try { real = await fsp.realpath(abs); } catch { return sendError(res, 404, "NOT_FOUND", "会话文件不存在"); }
  const ownerReal = await fsp.realpath(owner).catch(() => owner);
  if (!isInside(real, ownerReal)) return sendError(res, 403, "FORBIDDEN", "会话文件不在会话根内（符号链接逃逸）");
  let st;
  try { st = await fsp.stat(real); } catch { return sendError(res, 404, "NOT_FOUND", "会话文件不存在"); }
  if (!st.isFile()) return sendError(res, 400, "BAD_REQUEST", "file 必须指向会话文件");

  const key = titleKeyOf(real);
  try {
    if (trimmed) titleStore.set(key, trimmed);
    else titleStore.delete(key);
  } catch (err) { return sendError(res, 400, "BAD_REQUEST", err?.message || "标题不合法"); }
  await titleStore.flush();

  let summary = null;
  try { summary = await sessionIndex.summaryOf(real, { dirName: path.basename(path.dirname(real)), relKey: key }); } catch (err) {
    log("warn", "title_summary_failed", { file: real, reason: err?.code || err?.message });
  }
  const defaultTitle = typeof summary?.defaultTitle === "string" ? summary.defaultTitle : (summary?.title ?? "");
  const customTitle = titleStore.get(key);
  log("info", "session_title_set", { file: real, key, custom: customTitle, cleared: !trimmed });
  sendJson(res, 200, { ok: true, file: real, customTitle, defaultTitle, title: customTitle || defaultTitle });
}

async function handleSessions(req, res, clientId) {
  const q = queryParam(req, "q");
  const include = new Set(queryParam(req, "include").split(",").map((s) => s.trim()).filter(Boolean));
  try {
    const caller = clientId ? pool.find(clientId) : null;
    const single = pool.list().length === 1 ? pool.list()[0] : null;
    const result = await sessionIndex.list({ q, currentSessionId: (caller ?? single)?.sessionId ?? null });
    if (!include.has("test")) {
      result.groups = result.groups
        .map((g) => {
          const sessions = g.sessions.filter((s) => s.origin !== "test");
          const origins = [...new Set(sessions.map((s) => s.origin))];
          return { ...g, origin: origins.length === 1 ? origins[0] : "mixed", sessions };
        })
        .filter((g) => g.sessions.length > 0);
      result.stats.dirs = result.groups.length;
    }
    await originStore.flush();
    sendJson(res, 200, result);
  } catch (err) {
    log("error", "sessions_list_failed", { reason: err?.code || err?.message });
    sendError(res, 502, "PI_ERROR", "会话索引读取失败");
  }
}

function afterBranchChange(engine, sessionId, sessionFile) {
  sessionIndex.invalidate();
  engine.extra.claim = sessionFile ?? null;
  noteSessionForEngine(engine, engine.rpc?.lastGetState ?? { sessionFile }, engine.extra.cwd);
  broadcastState(engine, null, engine.rpc?.state ?? "idle");
  log("info", "session_branched", { engine: engine.id, sessionId: sessionId ?? null, file: sessionFile ?? null });
}

async function handleFork(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  if (typeof body.entryId !== "string" || !body.entryId) return sendError(res, 400, "BAD_REQUEST", "entryId 必填");
  try {
    const data = await engine.rpc.request("fork", { entryId: body.entryId });
    if (data?.cancelled === true) return sendJson(res, 200, { cancelled: true });
    const state = await engine.rpc.request("get_state");
    engine.rpc.noteGetState(state);
    afterBranchChange(engine, state?.sessionId, state?.sessionFile);
    sendJson(res, 200, { cancelled: false, text: data?.text ?? "", sessionId: state?.sessionId ?? null, sessionFile: state?.sessionFile ?? null });
  } catch (err) { sendRpcError(res, err, log); }
}

async function handleClone(engine, res) {
  if (!requireRpc(engine, res)) return;
  try {
    const data = await engine.rpc.request("clone");
    if (data?.cancelled === true) return sendJson(res, 200, { cancelled: true });
    const state = await engine.rpc.request("get_state");
    engine.rpc.noteGetState(state);
    afterBranchChange(engine, state?.sessionId, state?.sessionFile);
    sendJson(res, 200, { cancelled: false, sessionId: state?.sessionId ?? null, sessionFile: state?.sessionFile ?? null });
  } catch (err) { sendRpcError(res, err, log); }
}

async function handleTree(ctx, res) {
  if (!requireRpc(ctx.engine, res)) return;
  try {
    const data = await ctx.engine.rpc.request("get_tree");
    sendJson(res, 200, { tree: data?.tree ?? [], leafId: data?.leafId ?? null, cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) { sendRpcError(res, err, log); }
}

// ---------- 面板只读端点（turn-changes / git diff / stats / fs / files / plan） ----------

async function handleTurnChanges(req, res, ctx) {
  const sessionId = queryParam(req, "session") || null;
  const turnRaw = queryParam(req, "turn");
  const turn = /^\d+$/.test(turnRaw) ? Number.parseInt(turnRaw, 10) : null;
  try {
    sendJson(res, 200, { ...(await turnChanges.read({ engine: ctx.engine, sessionId, turn })), cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) {
    log("warn", "turn_changes_read_failed", { reason: err?.message });
    sendError(res, 502, "PI_ERROR", err?.message || "读取本轮改动失败");
  }
}

async function resolveDiffCwd(raw, ctx) {
  const fallback = ctx?.cwd || primaryCwd();
  const requested = String(raw ?? "").trim();
  if (!requested) return fallback;
  const target = path.resolve(requested);
  const attached = [];
  for (const engine of pool.list()) {
    if (!engine.sessionFile) continue;
    try {
      const cwd = await readSessionCwd(path.resolve(engine.sessionFile));
      if (typeof cwd === "string" && cwd) attached.push(path.resolve(cwd));
    } catch {}
  }
  const engineCwds = pool.list().map((e) => e?.extra?.cwd).filter(Boolean);
  const allowed = [fallback, primaryCwd(), ...engineCwds, ...attached].map((c) => path.resolve(c));
  if (allowed.some((c) => samePath(target, c))) return target;
  throw Object.assign(new Error(`不允许读取该目录的 git 差异：${target}`), { code: "FORBIDDEN" });
}

async function handleGitDiff(req, res, ctx) {
  let cwd;
  try { cwd = await resolveDiffCwd(queryParam(req, "cwd"), ctx); } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "BAD_REQUEST";
    log("warn", "git_diff_denied", { code, reason: err?.message });
    return sendError(res, HTTP_STATUS[code], code, err?.message || "cwd 不合法");
  }
  try {
    sendJson(res, 200, { ...(await gitReadOnly.diff(cwd)), cwd, projectName: path.basename(cwd) });
  } catch (err) {
    const code = err?.code === "TIMEOUT" ? "TIMEOUT" : err?.code && HTTP_STATUS[err.code] ? err.code : "PI_ERROR";
    sendError(res, HTTP_STATUS[code], code, err?.message || "git 读取失败");
  }
}

async function handleStats(ctx, res) {
  if (!requireRpc(ctx.engine, res)) return;
  try {
    const data = await ctx.engine.rpc.request("get_session_stats");
    sendJson(res, 200, { ...(data ?? {}), cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) { sendRpcError(res, err, log); }
}

async function handleFsDirs(req, res) {
  try {
    sendJson(res, 200, await listDirs({
      dir: queryParam(req, "path"), homedir: os.homedir(),
      pickerAvailable: nativePickerAvailable({ platform: process.platform, remoteAddress: req.socket?.remoteAddress }),
    }));
  } catch (err) { sendPanelError(res, err, "目录读取失败"); }
}

async function handleFsPickDir(req, res) {
  const remoteAddress = req.socket?.remoteAddress;
  if (process.platform !== "win32") return sendError(res, 501, "NOT_SUPPORTED", "当前系统不支持原生文件夹选择");
  if (!nativePickerAvailable({ platform: process.platform, remoteAddress })) {
    log("warn", "dir_pick_remote_denied", { remote: remoteAddress ?? null });
    return sendError(res, 403, "FORBIDDEN", "只允许本机操作：远程请求不能打开本机文件夹窗口");
  }
  let body = {};
  try { body = await readJsonBody(req); } catch { body = {}; }
  try {
    const result = await dirPicker.pick({ initialDir: typeof body?.initialDir === "string" ? body.initialDir : "" });
    sendJson(res, 200, { ok: true, cancelled: !!result.cancelled, path: result.path ?? null });
  } catch (err) { sendPanelError(res, err, "文件夹窗口失败"); }
}

async function handleWorkspaceFileOp(req, res, ctx, op) {
  try {
    const result = await workspaceFilesFor(ctx.cwd)[op](queryParam(req, "path"));
    sendJson(res, 200, { ...result, cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    sendError(res, HTTP_STATUS[code], code, err.message);
  }
}

const encodeRFC5987 = (value) => encodeURIComponent(value).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

async function handleWorkspaceFileRaw(req, res, ctx) {
  let info;
  try {
    info = await workspaceFilesFor(ctx.cwd).resolveFileForRaw(queryParam(req, "path"));
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    return sendError(res, HTTP_STATUS[code], code, err.message);
  }
  const { real, stat, mime, filename } = info;
  const dlParam = queryParam(req, "download").trim().toLowerCase();
  const isDownload = dlParam === "1" || dlParam === "true";
  const ext = path.extname(real).toLowerCase();
  const isHtml = ext === ".html" || ext === ".htm";
  const headers = {
    "Content-Type": isHtml && !isDownload ? "text/html; charset=utf-8" : mime,
    "Content-Length": stat.size,
  };
  if (isDownload) {
    const asciiFallback = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
    headers["Content-Disposition"] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRFC5987(filename)}`;
    headers["X-Content-Type-Options"] = "nosniff";
    headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'";
  } else if (isHtml) {
    headers["Content-Security-Policy"] = "frame-ancestors 'none'";
  } else {
    headers["X-Content-Type-Options"] = "nosniff";
    headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'";
  }
  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  const stream = fs.createReadStream(real);
  let settled = false;
  res.on("close", () => { if (!settled && !res.writableEnded) stream.destroy(); });
  stream.on("error", (err) => {
    settled = true;
    log("warn", "file_raw_stream_failed", { reason: err?.code || err?.message });
    if (!res.headersSent) sendError(res, 500, "PI_ERROR", "文件读取失败");
    else res.destroy(err);
  });
  stream.on("open", () => {
    res.writeHead(200, headers);
    stream.pipe(res);
  });
  stream.on("end", () => { settled = true; });
}

function handleNotificationsConfigGet(res) {
  sendJson(res, 200, {
    config: webhookNotifier.getConfig(),
    lastDelivery: webhookNotifier.getLastDelivery(),
  });
}

async function handleNotificationsConfigPost(req, res) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  try {
    const config = await webhookNotifier.setConfig(body);
    sendJson(res, 200, { ok: true, config, lastDelivery: webhookNotifier.getLastDelivery() });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "BAD_REQUEST";
    sendError(res, HTTP_STATUS[code], code, err?.message || "通知配置保存失败");
  }
}

async function handleNotificationsTest(req, res) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const base = webhookNotifier.getConfig();
  const mergedInput = Object.keys(body).length > 0 ? { ...body, enabled: true } : { ...base, enabled: true };
  const checked = validateNotifyConfig(mergedInput, base);
  if (!checked.ok) {
    const provider = resolveProvider(body.provider ?? base.provider, body.webhookUrl ?? base.webhookUrl);
    return sendJson(res, 400, { ok: false, provider, status: null, error: checked.error, durationMs: 0 });
  }
  const result = await webhookNotifier.notify({
    event: "test",
    engineId: "test",
    project: path.basename(primaryCwd()),
    sessionId: primaryEngine()?.sessionId ?? "test",
    sessionTitle: "通知连接测试",
    title: "pi-shell 通知测试",
    summary: "如果你收到这条消息，说明 Webhook 推送已配置成功。",
    durationMs: 0,
  }, { overrideConfig: checked.config, bypassFilters: true });
  sendJson(res, 200, result);
}

async function handleFileOpen(req, res) {
  const remoteAddress = req.socket?.remoteAddress;
  if (!fileOpenAvailable({ platform: process.platform, remoteAddress })) {
    log("warn", "file_open_remote_denied", { remote: remoteAddress ?? null });
    return sendError(res, 403, "FORBIDDEN", "仅限本机访问时支持用系统程序打开");
  }
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  let baseDir = "";
  if (typeof body.path === "string" && body.path.trim() && !path.isAbsolute(body.path.trim())) {
    try {
      const ctx = resolvePanelContext(req);
      if (ctx?.cwd) baseDir = ctx.cwd;
    } catch {
      baseDir = primaryCwd();
    }
  }
  try {
    const result = await openLocalPath({
      rawPath: body.path,
      mode: typeof body.mode === "string" ? body.mode : "open",
      baseDir,
    });
    log("info", "file_open", { mode: result.mode, effectiveMode: result.effectiveMode, downgraded: result.downgraded, path: result.path });
    sendJson(res, 200, result);
  } catch (err) {
    sendPanelError(res, err, "系统打开失败");
  }
}

const PLAN_MAX_BYTES = 2 * 1024 * 1024;
const PLAN_EXTS = new Set([".md", ".markdown", ".txt"]);
const planErr = (code, message) => Object.assign(new Error(message), { code });
const planTitle = (content, real) => (/^#[ \t]+(.+?)[ \t]*$/m.exec(content)?.[1] ?? path.basename(real).replace(/\.[^.]+$/, ""));

async function readPlanFile({ cwd, rawPath }) {
  if (typeof rawPath !== "string" || !rawPath.trim()) throw planErr("BAD_REQUEST", "path 必填");
  if (rawPath.includes("\0")) throw planErr("BAD_REQUEST", "路径含非法字符");
  const cwdAbs = path.resolve(cwd);
  const abs = path.resolve(cwdAbs, rawPath);
  const ext = path.extname(abs).toLowerCase();
  if (!PLAN_EXTS.has(ext)) throw planErr("PLAN_PATH_FORBIDDEN", `计划文件只允许 .md/.markdown/.txt（${ext || "无扩展名"}）`);

  let real = await fsp.realpath(abs).catch(() => null);
  if (!real) {
    const parentReal = await fsp.realpath(path.dirname(abs)).catch(() => null);
    real = parentReal ? path.join(parentReal, path.basename(abs)) : abs;
  }
  const literalRoots = [cwdAbs, path.join(AGENT_DIR, "plans"), path.join(os.homedir(), ".claude", "plans")];
  const roots = await Promise.all(literalRoots.map(async (r) => (await fsp.realpath(r).catch(() => null)) || path.resolve(r)));
  if (!roots.some((r) => pathInside(real, r))) throw planErr("PLAN_PATH_FORBIDDEN", "路径越出计划白名单（cwd / <agentDir>/plans / ~/.claude/plans）");

  const cwdReal = (await fsp.realpath(cwdAbs).catch(() => null)) || cwdAbs;
  const rel = path.relative(cwdReal, real);
  const relPath = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : null;
  const stat = await fsp.stat(real).catch(() => null);
  if (!stat) return { path: real, relPath, title: planTitle("", real), exists: false };
  if (!stat.isFile()) throw planErr("PLAN_PATH_FORBIDDEN", "不是文件");
  if (stat.size > PLAN_MAX_BYTES) throw planErr("PLAN_TOO_LARGE", `计划文件超过 2 MiB（${stat.size} 字节）`);
  const content = await fsp.readFile(real, "utf8");
  return { path: real, relPath, title: planTitle(content, real), content, bytes: stat.size, mtimeMs: stat.mtimeMs, exists: true };
}

async function handlePlan(req, res, ctx) {
  try {
    sendJson(res, 200, { ...(await readPlanFile({ cwd: ctx.cwd, rawPath: queryParam(req, "path") })), cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) {
    const code = err?.code;
    const status = code === "PLAN_TOO_LARGE" ? 413 : code === "PLAN_PATH_FORBIDDEN" ? 403 : HTTP_STATUS[code] || 400;
    if (status === 403) log("warn", "plan_denied", { code, reason: err?.message });
    sendError(res, status, code || "BAD_REQUEST", err?.message || "读取计划失败");
  }
}

// ---------- 工作区、MCP 配置与引擎重启/释放/认领 ----------

async function handleWorkspace(engine, req, res) {
  const rpc0 = engine.rpc;
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  let nextCwd;
  try { nextCwd = await resolveProjectDir(body.cwd); } catch (err) {
    return sendError(res, 400, err?.code || "BAD_REQUEST", err?.message || "cwd 不合法");
  }
  if (!rpc0) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  if (engine.extra.restarting) return sendError(res, 503, "PI_NOT_READY", "工作区正在切换中");
  if (rpc0.state === "streaming") return sendError(res, 503, "PI_NOT_READY", "正在运行中：请先中止再切换工作区");

  engine.extra.restarting = true;
  const oldPid = rpc0.snapshot().pid;
  const fromCwd = engine.extra.cwd;
  log("info", "workspace_switch_start", { engine: engine.id, from: fromCwd, to: nextCwd, oldPid });
  try {
    await rpc0.stop("workspace-switch");
    engine.extra.cwd = nextCwd;
    engine.extra.claim = null;
    forgetRememberedSession(engine.owner ?? engine.id, "workspace-switch");
    engine.rpc = createRpc(engine, nextCwd);
    engine.rpc.start();
    await waitForState(engine.rpc, (r) => r.state === "idle" || r.state === "failed", 45000);
    if (engine.rpc.state !== "idle") throw new Error(`pi 未进入 idle（state=${engine.rpc.state}）`);
    const sessionId = engine.rpc.lastGetState?.sessionId ?? null;
    log("info", "workspace_switch_done", { engine: engine.id, cwd: nextCwd, oldPid, newPid: engine.rpc.snapshot().pid, sessionId });
    sendJson(res, 200, { cwd: nextCwd, sessionId, state: { isStreaming: false } });
  } catch (err) {
    log("error", "workspace_switch_failed", { engine: engine.id, to: nextCwd, reason: err?.code || err?.message });
    sendError(res, 502, "PI_ERROR", `切换工作区失败：${err.message}`);
  } finally {
    engine.extra.restarting = false;
  }
}

function mcpStateBody(clientId) {
  const engine = clientId ? pool.find(clientId) : null;
  const available = listAvailableServers(PI?.agentDir ?? AGENT_DIR);
  const projectCwd = engine?.extra?.cwd ?? null;
  const remembered = projectCwd ? mcpProjects.get(projectCwd) : null;
  return {
    ok: true, available: available.servers, default: [...mcpShell.config.default],
    rules: mcpShell.config.rules.map((r) => ({ cwd: r.cwd, servers: [...r.servers] })),
    current: engine ? [...engine.mcp] : null,
    project: { cwd: projectCwd, servers: remembered ? [...remembered.servers] : [], remembered: Boolean(remembered) },
    configPath: MCP_CONFIG_PATH, configExists: mcpShell.exists, error: mcpShell.error || available.error || null,
  };
}

async function handleMcpConfigWrite(req, res) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const merged = {
    default: body.default !== undefined ? body.default : mcpShell.config.default,
    rules: body.rules !== undefined ? body.rules : mcpShell.config.rules,
    ...(mcpShell.config.servers ? { servers: mcpShell.config.servers } : {}),
  };
  const checked = validateShellMcpConfig(merged);
  if (!checked.ok) return sendError(res, 400, "BAD_REQUEST", checked.error);
  try { writeShellMcpConfig(MCP_CONFIG_PATH, checked.config); } catch (err) { return sendError(res, 500, "PI_ERROR", `写入失败：${err.message}`); }
  mcpShell = loadShellMcpConfig(MCP_CONFIG_PATH);
  log("info", "mcp_config_written", { path: MCP_CONFIG_PATH, default: checked.config.default, rules: checked.config.rules.length });
  sendJson(res, 200, mcpStateBody(null));
}

async function handleEngineRelease(req, res, headerClient) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const target = typeof body.client === "string" && body.client.trim() ? body.client.trim() : headerClient;
  const engine = pool.find(target);
  if (!engine) return sendJson(res, 200, { ok: true, released: false, client: target, reason: "not_found" });
  const sessionFile = engine.sessionFile ?? engine.claimedSessionFile ?? null;
  const pid = engine.pid;
  const released = await pool.release(engine, "manual");
  log("info", "engine_release_user", { client: target, engine: engine.id, pid, sessionFile, released });
  sendJson(res, 200, { ok: true, released, client: target, pid, sessionFile, engineCount: pool.size });
}

async function handleEngineDetach(req, res, headerClient) {
  const body = await readJsonBody(req).catch(() => ({}));
  const list = Array.isArray(body?.clients)
    ? body.clients.filter((c) => typeof c === "string" && c.trim())
    : [typeof body?.client === "string" && body.client.trim() ? body.client.trim() : headerClient].filter(Boolean);
  const now = Date.now();
  const detached = [];
  for (const target of list) {
    const engine = pool.find(target);
    if (!engine) continue;
    engine.noteDisconnected(now, { explicit: true });
    detached.push(engine.id);
  }
  if (detached.length) log("info", "engine_detached", { clients: detached, count: detached.length });
  sendJson(res, 200, { ok: true, detached });
}

async function handleEngineClaim(req, res, clientId) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const targetClient = typeof body.client === "string" && body.client.trim() ? body.client.trim() : clientId;
  const desiredMcp = Array.isArray(body.mcp) ? body.mcp : null;
  const engine = opEngine(targetClient, res, { mcp: desiredMcp, tab: tabIdOf(req) });
  if (!engine) return;
  const base = { mcp: engine.mcp, engine: engine.health(), engines: pool.snapshot(), engineCount: pool.size, maxEngines: MAX_ENGINES };
  if (desiredMcp && !sameSet(engine.mcp, desiredMcp)) {
    log("info", "engine_mcp_mismatch", { client: targetClient, engine: engine.id, mcp: engine.mcp, requested: desiredMcp });
    return sendJson(res, 200, { needsRestart: true, requestedMcp: desiredMcp, ...base });
  }
  log("info", "engine_claim", { client: targetClient, engine: engine.id, count: pool.size, max: MAX_ENGINES, mcp: engine.mcp });
  sendJson(res, 200, { needsRestart: false, ...base });
}

async function handleEngineRestart(req, res, headerClient) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const targetClient = typeof body.client === "string" && body.client.trim() ? body.client.trim() : headerClient;
  const persist = body.persist !== false;
  const force = body.force === true;
  const availableServers = listAvailableServers(PI?.agentDir ?? AGENT_DIR).servers;
  let desired;
  if (Array.isArray(body.mcp)) {
    if (!body.mcp.every((n) => typeof n === "string" && n.trim())) return sendError(res, 400, "BAD_REQUEST", "mcp 必须是 server 名数组");
    desired = [...new Set(body.mcp.map((n) => n.trim()))];
  } else if (typeof body.mcp === "boolean") {
    desired = body.mcp ? availableServers.map((s) => s.name) : [];
  } else {
    return sendError(res, 400, "BAD_REQUEST", "mcp 必填（server 名数组）");
  }
  const unknown = desired.filter((name) => !availableServers.some((s) => s.name === name));
  if (unknown.length) return sendError(res, 400, "BAD_REQUEST", `mcp.json 里没有这些 server：${unknown.join(", ")}`);

  const engine = opEngine(targetClient, res, { mcp: desired, tab: tabIdOf(req) });
  if (!engine) return;
  if (!engine.rpc) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  if (engine.extra.restarting) return sendError(res, 409, "CONFLICT", "引擎正在重启中");
  if (engine.rpc.state === "streaming") return sendError(res, 409, "CONFLICT", "正在运行中：请先中止再切换 MCP");

  const snapshotBody = () => ({
    ok: true, mcp: engine.mcp, engine: engine.health(), engines: pool.snapshot(), engineCount: pool.size, maxEngines: MAX_ENGINES,
  });
  const rememberProject = (restarted) => {
    if (!persist) return false;
    const cwd = engine.extra.cwd ?? INITIAL_CWD;
    const servers = [...engine.mcp];
    const written = mcpProjects.set(cwd, servers);
    if (written) log("info", "mcp_project_memory_write", { client: targetClient, cwd, servers, restarted });
    return Boolean(written);
  };

  if (!force && sameSet(engine.mcp, desired)) {
    log("info", "engine_restart_noop", { client: targetClient, engine: engine.id, mcp: desired });
    return sendJson(res, 200, { ...snapshotBody(), restarted: false, sessionKept: null, sessionFile: engine.sessionFile, persisted: rememberProject(false) });
  }

  const startedAt = Date.now();
  const oldPid = engine.rpc.snapshot().pid;
  const fromMcp = engine.mcp;
  const sessionFile = engine.sessionFile ? path.resolve(engine.sessionFile) : engine.extra.claim ? path.resolve(engine.extra.claim) : null;
  engine.extra.restarting = true;
  engine.extra.attachToken += 1;
  attachCoordinator.reset(engine, "mcp-switch");
  engine.extra.pendingExtDialogs?.clear();
  log("info", "engine_restart_start", { client: targetClient, engine: engine.id, from: fromMcp, to: desired, oldPid, sessionFile });

  try {
    await engine.rpc.stop("mcp-switch");
    engine.mcp = desired;
    resetSseTail(engine, "engine-restart");
    applyMcpShim(engine);
    if (sessionFile) engine.extra.claim = sessionFile;
    engine.rpc = createRpc(engine, engine.extra.cwd);
    engine.rpc.start();
    await waitForState(engine.rpc, (r) => r.state === "idle" || r.state === "failed", 45000);
    if (engine.rpc.state !== "idle") throw new Error(`pi 未进入 idle（state=${engine.rpc.state}）`);

    let sessionKept = false, restoredFile = null, sessionId = null;
    if (sessionFile && fs.existsSync(sessionFile)) {
      try {
        const res = await attachCoordinator.runSwitch(
          engine,
          sessionFile,
          () => runSwitchAndVerify(engine, sessionFile, {
            clientId: targetClient,
            memory: lastSessionByClient.get(targetClient) ?? null,
            reason: "mcp-switch",
            timeoutMs: 60000,
          }),
          { reuseSame: false },
        );
        if (res?.ok && res?.landed) {
          sessionKept = true;
          restoredFile = res.landed;
          sessionId = res.state?.sessionId ?? null;
          engine.extra.claim = restoredFile;
        }
      } catch (err) {
        log("warn", "engine_restart_session_restore_failed", { engine: engine.id, file: sessionFile, reason: err?.code || err?.message });
      }
    }
    if (!sessionKept) {
      engine.extra.claim = null;
      forgetRememberedSession(engine.owner ?? engine.id, "engine-restart-new-session");
    }

    const ms = Date.now() - startedAt;
    const newPid = engine.rpc.snapshot().pid;
    if (!sessionKept && sessionFile) {
      broadcast(engine, { type: "session_attach_failed", sessionFile, code: "RESTART_RESTORE_FAILED", reason: "未能恢复原会话，已落新会话", ms });
    }
    log("info", "engine_restart_done", { client: targetClient, engine: engine.id, mcp: desired, oldPid, newPid, sessionKept, ms });
    sendJson(res, 200, {
      ...snapshotBody(), restarted: true, previousMcp: fromMcp, oldPid, pid: newPid,
      sessionKept, sessionFile: sessionKept ? restoredFile : null, persisted: rememberProject(true), ms,
    });
  } catch (err) {
    log("error", "engine_restart_failed", { client: targetClient, engine: engine.id, to: desired, reason: err?.code || err?.message });
    sendError(res, 502, "PI_ERROR", `切换 MCP 失败：${err.message}`);
  } finally {
    engine.extra.restarting = false;
    broadcastState(engine, null, engine.rpc?.state ?? "not_started");
  }
}

async function restartEngineForModels(engine) {
  if (engine.extra.restarting) throw Object.assign(new Error("引擎正在重启中"), { code: "CONFLICT" });
  const sessionFile = engine.sessionFile ? path.resolve(engine.sessionFile) : engine.extra.claim ? path.resolve(engine.extra.claim) : null;
  const oldPid = engine.rpc?.snapshot?.().pid ?? null;
  engine.extra.restarting = true;
  engine.extra.attachToken += 1;
  attachCoordinator.reset(engine, "models-reload");
  engine.extra.pendingExtDialogs?.clear();
  try {
    await engine.rpc.stop("models-reload");
    resetSseTail(engine, "models-reload");
    if (sessionFile) engine.extra.claim = sessionFile;
    engine.rpc = createRpc(engine, engine.extra.cwd);
    engine.rpc.start();
    await waitForState(engine.rpc, (r) => r.state === "idle" || r.state === "failed", 90000);
    if (engine.rpc.state !== "idle") throw new Error(`pi 未进入 idle（state=${engine.rpc.state}）`);
    log("info", "models_reload_engine_restarted", { engine: engine.id, client: engine.owner ?? engine.id, oldPid, newPid: engine.rpc.snapshot().pid, sessionFile });
    if (sessionFile && fs.existsSync(sessionFile)) {
      const landed = await attachCoordinator.runSwitch(
        engine,
        sessionFile,
        () => attachSession(engine, sessionFile, { reason: "models-reload" }),
        { reuseSame: true },
      );
      if (!landed?.landed) engine.extra.claim = null;
    } else if (sessionFile) engine.extra.claim = null;
  } finally {
    engine.extra.restarting = false;
    broadcastState(engine, null, engine.rpc?.state ?? "not_started");
  }
}

// ---------- 扩展 UI、Entries、Models、Thinking、Commands、Builtin ----------

async function handleExtUiResponse(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const id = body.id;
  if (typeof id !== "string" || !id) return sendError(res, 400, "BAD_REQUEST", "id 必填");
  if (!engine.extra.pendingExtDialogs.has(id)) {
    log("warn", "ext_ui_response_unknown_id", { id });
    return sendError(res, 409, "CONFLICT", "对话框已失效（可能已超时/自动取消），请刷新后重试");
  }
  engine.extra.pendingExtDialogs.delete(id);
  const fields = {};
  if (body.cancelled === true) fields.cancelled = true;
  else if (typeof body.confirmed === "boolean") fields.confirmed = body.confirmed;
  else if (typeof body.value === "string") fields.value = body.value;
  else return sendError(res, 400, "BAD_REQUEST", "需要 value(string) / confirmed(bool) / cancelled(true)");
  if (!engine.rpc.sendUiResponse(id, fields)) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  sendJson(res, 200, { ok: true });
}

async function handleSessionEntries(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const since = queryParam(req, "since") || null;
  try {
    const data = await engine.rpc.request("get_entries", since ? { since } : {});
    sendJson(res, 200, { entries: data?.entries ?? [], leafId: data?.leafId ?? null, resync: false });
  } catch (err) {
    if (!since) return sendRpcError(res, err, log);
    log("warn", "entries_since_invalid_resync", { since });
    try {
      const full = await engine.rpc.request("get_entries");
      broadcast(engine, { type: "resync", reason: "entries-since-invalid", leafId: full?.leafId ?? null });
      sendJson(res, 200, { entries: full?.entries ?? [], leafId: full?.leafId ?? null, resync: true });
    } catch (err2) { sendRpcError(res, err2, log); }
  }
}

const diskModelCatalog = () => ({
  models: listDiskModels({ agentDir: AGENT_DIR, includeUnconfigured: true, log }),
  files: diskModelFiles({ agentDir: AGENT_DIR }),
});

async function handleModels(req, res, engine) {
  try {
    await respondModels(engine, {
      all: queryParam(req, "all") === "1", listDisk: diskModelCatalog,
      fetchModels: (target) => target.rpc.request("get_available_models"),
      send: (status, body) => sendJson(res, status, body), log,
    });
  } catch (err) { sendRpcError(res, err, log); }
}

async function handleModelsReload(req, res, engine) {
  try {
    invalidateModelsConfig();
    const out = await reloadModels(engine, {
      listDisk: diskModelCatalog, fetchModels: (target) => target.rpc.request("get_available_models"),
      readConfig: () => getModelsConfig({ agentDir: AGENT_DIR, force: true }), log,
    });
    const usable = out.models.filter((m) => m.configured !== false);
    const pending = usable.filter((m) => !m.loaded);
    log("info", "models_reloaded", {
      client: engine?.owner ?? engine?.id ?? null, providers: [...new Set(usable.map((m) => m.provider))],
      models: usable.length, pending: pending.length, added: out.added, removed: out.removed,
      engine: out.engine, needsEngineRestart: out.needsEngineRestart,
    });
    sendJson(res, 200, {
      reloaded: true, restarted: false, added: out.added, removed: out.removed, engine: out.engine,
      providers: [...new Set(usable.map((m) => m.provider))].sort(), models: usable.length, pending: pending.length,
      total: out.models.length, needsEngineRestart: out.needsEngineRestart, stale: out.stale,
      engineState: engine?.state ?? "not_started", sources: out.sources,
    });
  } catch (err) { sendRpcError(res, err, log); }
}

async function handleSetModel(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const { provider, modelId } = body;
  if (typeof provider !== "string" || typeof modelId !== "string" || !provider || !modelId) {
    return sendError(res, 400, "BAD_REQUEST", "provider 与 modelId 必填");
  }
  try {
    const model = await engine.rpc.request("set_model", { provider, modelId });
    const state = await engine.rpc.request("get_state");
    engine.rpc.noteGetState(state);
    if (engine.extra) engine.extra.modelFallback = null;
    noteSessionForEngine(engine, state, engine.extra?.cwd ?? null);
    log("info", "model_set", { provider, modelId: model?.id ?? modelId });
    sendJson(res, 200, { ok: true, model: model ?? null, state: { model: state?.model ?? null, thinkingLevel: state?.thinkingLevel ?? null } });
  } catch (err) { sendRpcError(res, err, log); }
}

async function handleThinkingLevels(engine, res) {
  if (!requireRpc(engine, res)) return;
  try { sendJson(res, 200, { levels: (await engine.rpc.request("get_available_thinking_levels"))?.levels ?? [] }); }
  catch (err) { sendRpcError(res, err, log); }
}

async function handleSetThinking(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  if (typeof body.level !== "string" || !body.level) return sendError(res, 400, "BAD_REQUEST", "level 必填");
  try {
    const available = await engine.rpc.request("get_available_thinking_levels");
    const levelsNow = available?.levels ?? [];
    if (levelsNow.length && !levelsNow.includes(body.level)) {
      return sendError(res, 400, "BAD_REQUEST", `不支持的思考级别：${body.level}（可用：${levelsNow.join("/")}）`);
    }
    await engine.rpc.request("set_thinking_level", { level: body.level });
    const state = await engine.rpc.request("get_state");
    engine.rpc.noteGetState(state);
    const fb = engine.extra?.modelFallback ?? null;
    const preserveFallbackModel = Boolean(fb && state?.sessionFile && samePath(fb.sessionFile, state.sessionFile));
    noteSessionForEngine(engine, state, engine.extra?.cwd ?? null, preserveFallbackModel ? { preserveModel: true, expectedModel: fb.expected } : {});
    const levels = await engine.rpc.request("get_available_thinking_levels").catch(() => null);
    log("info", "thinking_set", { level: body.level });
    sendJson(res, 200, { ok: true, state: { thinkingLevel: state?.thinkingLevel ?? null }, levels: levels?.levels ?? null });
  } catch (err) { sendRpcError(res, err, log); }
}

const BUILTIN_PLAN_COMMAND = { name: "plan", description: "只做计划，不改文件（pi-shell 内置）", source: "builtin" };
function mergeBuiltinCommands(commands) {
  const list = Array.isArray(commands) ? commands : [];
  const withPlan = list.some((c) => String(c?.name ?? "").trim().toLowerCase() === "plan") ? [...list] : [...list, { ...BUILTIN_PLAN_COMMAND }];
  const builtinNames = new Set(builtinCommandList().map((c) => c.name));
  return [...withPlan.filter((c) => !builtinNames.has(String(c?.name ?? "").trim().toLowerCase())), ...builtinCommandList()];
}

async function handleCommands(res, engine) {
  if (!requireRpc(engine, res)) return;
  try { sendJson(res, 200, { commands: mergeBuiltinCommands((await engine.rpc.request("get_commands"))?.commands) }); }
  catch (err) { sendRpcError(res, err, log); }
}

async function handleBuiltinExec(req, res, headerClient) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  const target = typeof body.client === "string" && body.client.trim() ? body.client.trim() : headerClient;
  const engine = pool.find(target);
  const state = engine?.rpc?.lastGetState ?? null;
  const snap = engine?.rpc?.snapshot?.() ?? null;
  const { status, body: out } = await execBuiltin({
    name: body.name, args: Array.isArray(body.args) ? body.args : undefined, confirm: body.confirm === true,
    agentDir: AGENT_DIR, cwd: engine?.extra?.cwd || primaryCwd(), client: target ?? null,
    sessionFile: state?.sessionFile || engine?.sessionFile || engine?.claimedSessionFile || null,
    sessionId: state?.sessionId ?? null, logDir: LOG_DIR, logFile: LOG_FILE, piVersion: PI?.version ?? null,
    health: {
      pid: snap?.pid ?? null, state: snap?.state ?? "unknown", starting: snap?.starting === true,
      startingMs: snap?.startingMs ?? 0, model: state?.model ? `${state.model.provider}/${state.model.id}` : null,
    },
    log,
  });
  sendJson(res, status, out);
}

function handleSessionView(engine, res) {
  if (!requireRpc(engine, res)) return;
  const state = engine.rpc.lastGetState;
  if (!state || engine.rpc.failed) return sendError(res, 503, "PI_NOT_READY", "pi 尚未完成握手");
  sendJson(res, 200, buildSessionView(engine, state));
}

async function handleClearQueue(engine, res) {
  if (!requireRpc(engine, res)) return;
  try {
    const data = await engine.rpc.request("clear_queue");
    log("info", "queue_cleared", { engine: engine.id, steering: data?.steering?.length ?? 0, followUp: data?.followUp?.length ?? 0 });
    sendJson(res, 200, { steering: data?.steering ?? [], followUp: data?.followUp ?? [] });
  } catch (err) { sendRpcError(res, err, log); }
}

// ---------- 会话打开、接管、孤儿接管、删除、迁移、新建 ----------

async function resolveSessionPath(inputPath) {
  if (typeof inputPath !== "string" || !inputPath.trim()) throw Object.assign(new Error("path 必填"), { code: "BAD_REQUEST" });
  const resolved = path.resolve(inputPath);
  if (!resolved.toLowerCase().endsWith(".jsonl")) throw Object.assign(new Error("path 必须是 .jsonl 会话文件"), { code: "BAD_REQUEST" });
  const rootReal = await fsp.realpath(SCAN_DIR);
  let real;
  try { real = await fsp.realpath(resolved); } catch { throw Object.assign(new Error("会话文件不存在"), { code: "NOT_FOUND" }); }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) throw Object.assign(new Error("会话文件不在扫描根内"), { code: "FORBIDDEN" });
  return real;
}

function applySessionCwd(engine, cwd, sessionFile) {
  if (typeof cwd !== "string" || !cwd) return null;
  const from = engine.extra.cwd;
  engine.extra.cwd = cwd;
  if (from !== cwd) log("info", "session_cwd_synced", { engine: engine.id, from, to: cwd, sessionFile: sessionFile ?? null });
  return cwd;
}

async function readAttachLeafId(engine, sessionFile, source) {
  try {
    const view = await readSessionEntries(sessionFile);
    return { leafId: view.leafId, entries: view.entries.length };
  } catch (err) {
    log("warn", "attach_leafid_read_failed", { engine: engine.id, file: sessionFile, source, code: err?.code ?? null, reason: err?.message });
    return { leafId: null, entries: 0 };
  }
}

function runSwitchAndVerify(engine, sessionFile, { clientId = null, memory = null, reason = "attach", restored = false, timeoutMs = 60000, isSuperseded = () => false } = {}) {
  return switchAndVerifySession({
    engine,
    clientId,
    sessionFile,
    memory,
    reason,
    restored,
    timeoutMs,
    readSessionCwd,
    applySessionCwd,
    readAttachLeafId,
    noteSessionForEngine,
    resetSseTail,
    broadcast,
    log,
    samePath,
    isSuperseded,
  });
}

async function attachSession(engine, sessionPath, { cancelledByPrecheck = false, reason = "" } = {}) {
  const rpc = engine.rpc;
  const startedAt = Date.now();
  if (cancelledByPrecheck) {
    broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code: "CONFLICT", reason, ms: 0 });
    log("warn", "session_attach_failed", { engine: engine.id, file: sessionPath, reason, ms: 0 });
    return { landed: null };
  }
  const token = ++engine.extra.attachToken;
  const clientId = engine.owner ?? engine.id;
  engine.beginBusy();
  syncWakeLock();
  try {
    const res = await runSwitchAndVerify(engine, sessionPath, {
      clientId,
      memory: lastSessionByClient.get(clientId) ?? null,
      reason: reason || "switch_session",
      isSuperseded: () => token !== engine.extra.attachToken || engine.rpc !== rpc,
    });
    if (res.superseded) return { landed: null, superseded: true };
    if (!res.ok) {
      broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code: res.code || "PI_ERROR", reason: res.reason || "接管失败", ms: Date.now() - startedAt });
      log("info", "session_attach_failed", { engine: engine.id, file: sessionPath, code: res.code || null, reason: res.reason || "failed", ms: Date.now() - startedAt });
      return { landed: null };
    }
    log("info", "session_attached", { engine: engine.id, sessionId: res.state?.sessionId ?? null, ms: res.ms, entries: res.leaf?.entries ?? 0, entriesVia: "file", modelFallback: res.modelFallback });
    return { landed: res.landed };
  } catch (err) {
    if (token !== engine.extra.attachToken || engine.rpc !== rpc) return { landed: null, superseded: true };
    const code = /working directory does not exist/i.test(err?.message || "") ? "CONFLICT" : err?.code || "PI_ERROR";
    broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code, reason: err?.message || "接管失败", ms: Date.now() - startedAt });
    log("warn", "session_attach_failed", { engine: engine.id, file: sessionPath, code, reason: err?.message, ms: Date.now() - startedAt });
    return { landed: null };
  } finally {
    engine.endBusy();
    syncWakeLock();
  }
}

function adoptSwapBlocker(engine) {
  if (!engine) return null;
  return engine.state === "streaming" ? "streaming" : null;
}

async function adoptOrphanEngine(res, clientId, orphan, sessionPath) {
  const adopted = await pool.adopt(orphan, clientId);
  if (!adopted) return false;
  broadcastState(adopted, null, adopted.rpc?.state ?? "idle");
  try {
    const state = await adopted.rpc.request("get_state");
    adopted.rpc.noteGetState(state);
    noteSessionForEngine(adopted, state, adopted.extra?.cwd ?? null);
    const view = await readSessionEntries(sessionPath);
    log("info", "session_open_adopted", { client: clientId, sessionId: state?.sessionId ?? null, entries: view.entries.length, entriesVia: "file", state: adopted.rpc?.state ?? null });
    sendJson(res, 200, {
      mode: "live", cancelled: false, attach: "attached", adopted: true,
      sessionId: state?.sessionId ?? null, sessionFile: sessionPath, state, entries: view.entries, leafId: view.leafId,
    });
    return true;
  } catch (err) {
    log("warn", "session_open_adopt_failed", { client: clientId, reason: err?.code || err?.message });
    sendError(res, 503, "PI_NOT_READY", "接管后台引擎失败，请重试");
    return false;
  }
}

async function openSessionRoute({ req, res, clientId }) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  let sessionPath;
  try { sessionPath = await resolveSessionPath(body.path); } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message);
  }
  const existing = pool.find(clientId);
  if (!existing && pool.full()) {
    const orphan = pool.adoptable(sessionPath, { graceMs: ADOPT_GRACE_MS, except: clientId });
    if (orphan && orphan.rpc && !orphan.rpc.failed) {
      if (await adoptOrphanEngine(res, clientId, orphan, sessionPath)) return;
      if (res.headersSent || res.writableEnded) return;
    }
  }
  const engine = opEngine(clientId, res, { tab: tabIdOf(req) });
  if (!engine) return;
  await handleSessionOpen(engine, body, sessionPath, res);
}

async function handleSessionOpen(engine, body, sessionPath, res) {
  if (engine.extra.restarting) {
    log("warn", "session_open_blocked_restarting", { engine: engine.id, file: sessionPath, phase: "entry" });
    return sendError(res, 503, "PI_NOT_READY", "引擎正在切换目录或重建会话，请稍候重试");
  }
  const rpc = engine.rpc;

  const owner = pool.sessionOwner(sessionPath, { except: engine.id });
  if (owner) {
    const orphan = owner.rpc && !owner.rpc.failed ? pool.adoptable(sessionPath, { graceMs: ADOPT_GRACE_MS, except: engine.id }) : null;
    const blocked = adoptSwapBlocker(engine);
    if (orphan && !blocked) {
      if (await adoptOrphanEngine(res, engine.id, orphan, sessionPath)) return;
      if (res.headersSent || res.writableEnded) return;
    }
    log("warn", "session_open_conflict", { engine: engine.id, owner: owner.id, file: sessionPath, adoptable: !!orphan, blocked: blocked ?? (orphan ? null : "not-adoptable") });
    return sendError(res, 409, "CONFLICT", "该会话已在另一个标签页打开");
  }

  const attachedFile = rpc?.lastGetState?.sessionFile ? path.resolve(rpc.lastGetState.sessionFile) : null;
  if (attachCoordinator.idle(engine) && rpc && !rpc.failed && attachedFile && samePath(attachedFile, sessionPath) && rpc.state !== "starting") {
    try {
      const state = await rpc.request("get_state");
      if (engine.extra.restarting || engine.rpc !== rpc) {
        log("warn", "session_open_blocked_restarting", { engine: engine.id, file: sessionPath, phase: "reuse" });
        return sendError(res, 503, "PI_NOT_READY", "引擎正在切换目录或重建会话，请稍候重试");
      }
      rpc.noteGetState(state);
      const view = await readSessionEntries(sessionPath);
      if (engine.extra.restarting || engine.rpc !== rpc) {
        log("warn", "session_open_blocked_restarting", { engine: engine.id, file: sessionPath, phase: "reuse-after-read" });
        return sendError(res, 503, "PI_NOT_READY", "引擎正在切换目录或重建会话，请稍候重试");
      }
      engine.extra.claim = sessionPath;
      applySessionCwd(engine, await readSessionCwd(sessionPath), sessionPath);
      const fb = engine.extra?.modelFallback && samePath(engine.extra.modelFallback.sessionFile, sessionPath)
        ? engine.extra.modelFallback
        : null;
      noteSessionForEngine(engine, state, engine.extra.cwd, fb ? { preserveModel: true, expectedModel: fb.expected } : {});
      log("info", "session_open_reused", { engine: engine.id, sessionId: state?.sessionId ?? null, entries: view.entries.length, entriesVia: "file", modelFallback: Boolean(fb) });
      return sendJson(res, 200, {
        mode: "live", cancelled: false, attach: "attached",
        sessionId: state?.sessionId ?? null, sessionFile: sessionPath, state, entries: view.entries, leafId: view.leafId,
        ...(fb ? { modelFallback: fb } : {}),
      });
    } catch {}
  }

  let view;
  try { view = await readSessionEntries(sessionPath); } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message);
  }
  const sessionCwd = await readSessionCwd(sessionPath);
  let cwdMissing = false;
  if (sessionCwd) {
    try { cwdMissing = !(await fsp.stat(sessionCwd)).isDirectory(); } catch { cwdMissing = true; }
  }
  if (engine.extra.restarting || engine.rpc !== rpc) {
    log("warn", "session_open_blocked_restarting", { engine: engine.id, file: sessionPath, phase: "before-enqueue" });
    return sendError(res, 503, "PI_NOT_READY", "引擎正在切换目录或重建会话，请稍候重试");
  }
  engine.extra.claim = sessionPath;

  const decision = rpc && !cwdMissing ? attachCoordinator.open(engine, sessionPath) : null;
  const superseded = decision?.action === "superseded";
  sendJson(res, 200, {
    mode: "view", cancelled: false, attach: superseded ? "superseded" : "pending",
    sessionId: view.sessionId, sessionFile: sessionPath, cwd: view.cwd, entries: view.entries, leafId: view.leafId,
  });
  log("info", superseded ? "session_open_superseded" : "session_view_opened", {
    engine: engine.id, sessionId: view.sessionId, entries: view.entries.length, cwdMissing,
    ...(decision ? { reason: decision.reason, target: decision.target } : {}),
  });

  if (!rpc) return void broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code: "PI_NOT_READY", reason: "pi 未就绪", ms: 0 });
  if (cwdMissing) {
    setImmediate(() => {
      attachSession(engine, sessionPath, { cancelledByPrecheck: true, reason: `项目目录已移动或删除：${sessionCwd}` })
        .catch((err) => log("error", "session_attach_crashed", { engine: engine.id, reason: err?.message }));
    });
  }
}

async function handleSessionDelete(req, res) {
  const raw = queryParam(req, "path");
  const all = [];
  for (const e of pool.list()) {
    if (e.sessionFile) all.push(e.sessionFile);
    if (e.claimedSessionFile) all.push(e.claimedSessionFile);
  }
  const target = typeof raw === "string" && raw.trim() ? path.resolve(raw.trim()) : null;
  const attachedFile = target ? (all.find((f) => samePath(path.resolve(f), target)) ?? null) : null;
  try {
    const titleKey = target ? titleKeyOf(target) : null;
    const result = await deleteSessionFile({
      rawPath: raw, roots: [SCAN_DIR, AGENT_SESSIONS_DIR].filter(Boolean), backupRoot: DELETED_BACKUP_ROOT, attachedFile,
      onDeleted: async ({ deleted }) => {
        const key = titleKey ?? titleKeyOf(deleted);
        if (titleStore.delete(key)) { await titleStore.flush(); log("info", "session_title_pruned", { key, file: deleted }); }
      },
    });
    sessionIndex.invalidate();
    log("info", "session_deleted", { path: result.deleted, backup: result.backup, bytes: result.bytes });
    sendJson(res, 200, { ok: true, deleted: result.deleted, backup: result.backup });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    log("warn", "session_delete_failed", { path: typeof raw === "string" ? raw : null, code, reason: err?.message });
    sendError(res, HTTP_STATUS[code], code, err?.message || "删除失败");
  }
}

function activeSessionFiles() {
  const out = [];
  for (const engine of pool.list()) {
    const sf = engine.rpc?.lastGetState?.sessionFile;
    if (typeof sf === "string" && sf) out.push(sf);
    if (engine.state === "streaming") {
      if (typeof engine.sessionFile === "string" && engine.sessionFile) out.push(engine.sessionFile);
      if (typeof engine.extra?.claim === "string" && engine.extra.claim) out.push(engine.extra.claim);
    }
  }
  return [...new Set(out.map((f) => path.resolve(f)))];
}

async function handleSessionsRelocate(req, res) {
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  try {
    const result = await relocateSessions({
      oldCwd: typeof body.oldCwd === "string" ? body.oldCwd : null,
      files: Array.isArray(body.files) ? body.files : [],
      newCwd: typeof body.newCwd === "string" ? body.newCwd : "",
      roots: [SCAN_DIR, AGENT_SESSIONS_DIR].filter(Boolean),
      backupRoot: RELOCATED_BACKUP_ROOT,
      activeFiles: activeSessionFiles(),
    });
    let claims = 0;
    for (const moved of result.relocated) {
      const fromKey = titleKeyOf(moved.from), toKey = titleKeyOf(moved.to);
      if (fromKey !== toKey) {
        const title = titleStore.get(fromKey);
        if (title != null) {
          titleStore.delete(fromKey);
          try { titleStore.set(toKey, title); } catch (err) { log("warn", "session_title_relocate_failed", { from: fromKey, to: toKey, reason: err?.message }); }
        }
        const orig = originStore.get(fromKey);
        if (orig) {
          originStore.delete(fromKey);
          originStore.set(toKey, { origin: orig.origin, reason: orig.reason }, new Date(orig.classifiedAt));
        }
      }
      for (const engine of pool.list()) {
        if (typeof engine.extra?.claim === "string" && samePath(engine.extra.claim, moved.from)) { engine.extra.claim = moved.to; claims += 1; }
      }
    }
    const movedMemory = lastSessionByClient.relocatePaths(result.relocated, result.newCwd, result.oldCwd);
    const movedProjects = mcpProjects.relocate(result.oldCwd, result.newCwd);
    await Promise.all([titleStore.flush(), originStore.flush(), lastSessionByClient.flush(), mcpProjects.flush()]);
    sessionIndex.invalidate();
    log("info", "sessions_relocated", { oldCwd: result.oldCwd, newCwd: result.newCwd, count: result.count, claims, memory: movedMemory, projects: movedProjects, backup: RELOCATED_BACKUP_ROOT });
    sendJson(res, 200, { ok: true, ...result });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    log("warn", "sessions_relocate_failed", { oldCwd: typeof body.oldCwd === "string" ? body.oldCwd : null, newCwd: typeof body.newCwd === "string" ? body.newCwd : null, code, reason: err?.message });
    sendError(res, HTTP_STATUS[code], code, err?.message || "迁移失败");
  }
}

async function restartEngineForCwd(engine, nextCwd, { manageRestartFlag = true } = {}) {
  const oldPid = engine.rpc?.snapshot?.().pid ?? null;
  if (manageRestartFlag) engine.extra.restarting = true;
  engine.extra.attachToken += 1;
  attachCoordinator.reset(engine, "session-new-cwd");
  engine.extra.pendingExtDialogs?.clear();
  log("info", "session_new_cwd_restart_start", { engine: engine.id, from: engine.extra.cwd, to: nextCwd, oldPid });
  try {
    await engine.rpc.stop("session-new-cwd");
    engine.extra.cwd = nextCwd;
    engine.extra.claim = null;
    engine.extra.modelFallback = null;
    forgetRememberedSession(engine.owner ?? engine.id, "session-new-cwd");
    resetSseTail(engine, "engine-restart");
    const projectMcp = mcpProjects.get(nextCwd)?.servers ?? null;
    const resolvedMcp = resolveMcpServers({ cwd: nextCwd, config: mcpShell.config, project: projectMcp });
    if (resolvedMcp.source === "project") log("info", "mcp_project_memory_hit", { client: engine.owner ?? engine.id, cwd: nextCwd, servers: resolvedMcp.servers });
    engine.mcp = resolvedMcp.servers;
    applyMcpShim(engine);
    engine.rpc = createRpc(engine, nextCwd);
    engine.rpc.start();
    await waitForState(engine.rpc, (r) => r.state === "idle" || r.state === "failed", 45000);
    if (engine.rpc.state !== "idle") throw new Error(`pi 未进入 idle（state=${engine.rpc.state}）`);
    log("info", "session_new_cwd_restart_done", { engine: engine.id, cwd: nextCwd, oldPid, newPid: engine.rpc.snapshot().pid, mcp: engine.mcp });
  } finally {
    if (manageRestartFlag) engine.extra.restarting = false;
  }
}

async function handleNewSession(engine, req, res) {
  const startedAt = Date.now();
  const client = engine.owner ?? engine.id;
  let nextCwd = null;
  const fail = (status, code, message) => {
    log("warn", "session_new_failed", { client, cwd: nextCwd ?? engine.extra.cwd ?? null, code, status, ms: Date.now() - startedAt });
    sendError(res, status, code, message);
  };
  let body;
  try { body = await readJsonBody(req); } catch (err) {
    return fail(HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  if (body?.cwd !== undefined && body?.cwd !== null) {
    try { nextCwd = await resolveProjectDir(body.cwd); } catch (err) {
      return fail(HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "cwd 不合法");
    }
  }
  const rpc0 = engine.rpc;
  if (!rpc0) return fail(503, "PI_NOT_READY", "pi 未就绪");
  if (rpc0.state === "compacting" || rpc0.lastGetState?.isCompacting === true) return fail(409, "CONFLICT", "正在压缩上下文：请先中止再新建会话");
  if (rpc0.state === "streaming" || rpc0.lastGetState?.isStreaming === true) return fail(409, "CONFLICT", "正在运行中：请先中止再新建会话");
  if (engine.extra.restarting) return fail(503, "PI_NOT_READY", "引擎正在重启中");

  // 整个跨目录重启 + new_session 期间保持 restarting 锁、递增 attachToken 并串行化于 attachCoordinator，
  // 杜绝旧会话的自动恢复或并发 /api/session/open 插队把新会话劫持回旧会话。
  engine.extra.restarting = true;
  engine.extra.attachToken += 1;
  attachCoordinator.reset(engine, "new-session");
  try {
    if (nextCwd && !sameProjectDir(nextCwd, engine.extra.cwd)) {
      try { await restartEngineForCwd(engine, nextCwd, { manageRestartFlag: false }); } catch (err) {
        log("error", "session_new_cwd_restart_failed", { engine: engine.id, to: nextCwd, reason: err?.code || err?.message });
        return fail(502, "PI_ERROR", `切换目录失败：${err.message}`);
      }
    }
    const created = await attachCoordinator.runSwitch(
      engine,
      null,
      async () => {
        resetSseTail(engine, "new_session");
        attachCoordinator.reset(engine, "new-session");
        turnChanges.clearEngine(engine);
        const data = await engine.rpc.request("new_session");
        if (data?.cancelled === true) return { cancelled: true, state: null, landed: null };
        const state = await engine.rpc.request("get_state");
        engine.rpc.noteGetState(state);
        engine.extra.claim = state?.sessionFile ? path.resolve(state.sessionFile) : null;
        if (engine.extra) engine.extra.modelFallback = null;
        noteSessionForEngine(engine, state, engine.extra.cwd);
        return { cancelled: false, state, landed: engine.extra.claim };
      },
      { reuseSame: false },
    );
    if (created?.cancelled === true) {
      log("warn", "session_new_cancelled", { engine: engine.id, reason: "extension" });
      return fail(409, "CONFLICT", "扩展取消了新建会话");
    }
    const state = created?.state ?? null;
    log("info", "session_created", { engine: engine.id, sessionId: state?.sessionId ?? null, cwd: engine.extra.cwd });
    engine.extra.restarting = false;
    broadcastState(engine, null, engine.rpc?.state ?? "idle");
    sendJson(res, 200, { sessionId: state?.sessionId ?? null, cwd: engine.extra.cwd, state });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    fail(HTTP_STATUS[code], code, err?.message || "pi 请求失败");
  } finally {
    if (engine.extra.restarting) {
      engine.extra.restarting = false;
      broadcastState(engine, null, engine.rpc?.state ?? "not_started");
    }
  }
}

// ---------- Prompt、内置命令、Abort ----------

const STREAMING_BEHAVIORS = new Set(["steer", "followUp"]);
const BUILTIN_STATE_REFRESH = new Set(["set_model", "set_thinking_level", "set_session_name", "compact", "fork", "clone"]);

function validateImages(images) {
  if (!Array.isArray(images)) throw Object.assign(new Error("images 必须是数组"), { code: "BAD_REQUEST" });
  return images.map((img, i) => {
    if (!img || typeof img !== "object" || img.type !== "image" || typeof img.data !== "string" || !img.data.length || typeof img.mimeType !== "string") {
      throw Object.assign(new Error(`images[${i}] 需为 {type:"image",data,mimeType}`), { code: "BAD_REQUEST" });
    }
    return { type: "image", data: img.data, mimeType: img.mimeType };
  });
}

function rewritePlanPrompt(rawMessage, cwd) {
  if (typeof rawMessage !== "string") return null;
  const trimmed = rawMessage.trim();
  if (trimmed !== "/plan" && !trimmed.startsWith("/plan ")) return null;
  const request = trimmed.slice("/plan".length).trim() || "（用户未指定，先问我想要什么）";
  const planDir = path.join(path.resolve(cwd), ".pi", "plans");
  return [
    "[pi-shell 计划阶段]",
    "本阶段只做计划，不修改任何代码/配置文件（可用只读操作调研）。请按以下协议产出计划：",
    "",
    `1. 把计划写成 Markdown，保存到：${path.join(planDir, "<slug>.md")}（目录不存在就创建；同一任务反复修改请覆盖同一文件，slug 保持不变）。`,
    "2. 计划正文要求：目标 / 现状与约束 / 步骤（每步含验收）/ 风险与回退 / 不做的事。",
    "3. 回复正文的最后单独一行输出标记（不要加反引号、不要加别的内容）：",
    "   PLAN_READY: .pi/plans/<slug>.md",
    "4. 写完计划就停止，不要开始实施，等用户批准。",
    "",
    `用户请求：${request}`,
  ].join("\n");
}

async function runLocalImport(engine, args) {
  const raw = String(args?.path ?? "").trim();
  if (!raw) throw Object.assign(new Error("用法：/import <会话.jsonl 路径>"), { code: "BAD_REQUEST" });
  const src = path.resolve(raw);
  let text;
  try { text = await fsp.readFile(src, "utf8"); } catch { throw Object.assign(new Error(`会话文件不存在：${src}`), { code: "NOT_FOUND" }); }
  let header;
  try { header = JSON.parse((text.split("\n")[0] ?? "").replace(/^\uFEFF/, "")); } catch {
    throw Object.assign(new Error("不是合法 JSONL（第 1 行不是 JSON）"), { code: "BAD_REQUEST" });
  }
  if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
    throw Object.assign(new Error('缺少 session header（需要 {type:"session", id}）'), { code: "BAD_REQUEST" });
  }
  if (!/^[A-Za-z0-9._-]+$/.test(header.id)) throw Object.assign(new Error(`会话 id 含非法字符：${header.id}`), { code: "BAD_REQUEST" });
  const cwd = typeof header.cwd === "string" && header.cwd ? header.cwd : engine.extra?.cwd || primaryCwd();
  const destDir = path.join(SCAN_DIR, encodeSessionDirName(cwd));
  await fsp.mkdir(destDir, { recursive: true });
  const dest = path.join(destDir, `${header.id}.jsonl`);
  await fsp.writeFile(dest, text, "utf8");
  const landed = await attachCoordinator.runSwitch(
    engine,
    dest,
    () => attachSession(engine, dest, { reason: "builtin-import" }),
    { reuseSame: true },
  );
  log("info", "builtin_import", { from: src, to: dest, cwd, landed: landed?.landed ?? null });
  return { sessionFile: dest, cwd, landed: landed?.landed ?? null };
}

async function runLocalBuiltin(engine, route) {
  if (route.action === "restart") {
    const t0 = Date.now();
    await restartEngineForModels(engine);
    return { pid: engine.rpc?.snapshot?.().pid ?? null, ms: Date.now() - t0 };
  }
  if (route.action === "trust") {
    const saved = await writeTrust({ agentDir: AGENT_DIR, cwd: engine.extra?.cwd || primaryCwd(), decision: "always", log });
    return { path: saved.file, cwd: saved.cwd, decision: saved.stored, needsRestart: saved.needsRestart };
  }
  if (route.action === "import") return runLocalImport(engine, route.args);
  throw Object.assign(new Error(`未实现的本地动作：${route.action}`), { code: "BAD_REQUEST" });
}

async function handleBuiltinCommand(engine, res, parsed) {
  const startedAt = Date.now();
  const cmd = getBuiltinCommand(parsed.name);
  const route = routeBuiltin({ name: parsed.name, args: parsed.args, engine });
  if (!cmd || !route) return false;
  const { kind } = route;
  const rpc = engine.rpc;

  const compacting = rpc?.state === "compacting" || rpc?.lastGetState?.isCompacting === true;
  const streaming = rpc?.state === "streaming" || rpc?.lastGetState?.isStreaming === true;
  if (cmd.busy === "deny" && (streaming || compacting)) {
    log("warn", "builtin_command_busy", { engine: engine.id, name: cmd.name, cls: cmd.cls, compacting });
    const message = compacting ? `正在压缩上下文：请先中止再执行 /${cmd.name}` : `正在跑，先中止再执行 /${cmd.name}`;
    sendJson(res, 409, { error: { code: "CONFLICT", message }, handled: false, code: "COMMAND_BUSY", message });
    return true;
  }
  const done = (body) => {
    log("info", "builtin_command", { engine: engine.id, name: cmd.name, kind, ms: Date.now() - startedAt });
    sendJson(res, 200, { handled: true, ...body });
    return true;
  };
  try {
    if (kind === "rpc") {
      const result = await rpc.request(route.command, route.params ?? {});
      if (BUILTIN_STATE_REFRESH.has(route.command)) {
        const state = await rpc.request("get_state").catch(() => null);
        if (state) rpc.noteGetState(state);
      }
      return done({ kind: "rpc", command: route.command, echo: route.echo ?? null, result: result ?? null });
    }
    if (kind === "local") return done({ kind: "local", action: route.action, result: await runLocalBuiltin(engine, route) });
    if (kind === "external") return done({ kind: "external", action: cmd.name, cmd: route.cmd, args: route.args });
    if (kind === "unsupported") return done({ kind: "unsupported", action: cmd.name, reason: route.reason, terminalHint: route.terminalHint });
    return done({ kind: "ui", action: route.action, args: route.args });
  } catch (err) {
    log("warn", "builtin_command_failed", { engine: engine.id, name: cmd.name, kind, code: err?.code ?? null, ms: Date.now() - startedAt });
    sendRpcError(res, err, log);
    return true;
  }
}

async function handlePrompt(engine, req, res) {
  const rpc = engine.rpc;
  const body = await readJsonOrFail(req, res);
  if (!body) return;
  if (!rpc) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");

  const params = {};
  const message = typeof body.message === "string" ? body.message : null;
  const hasImages = Array.isArray(body.images) && body.images.length > 0;
  if (!message && !hasImages) return sendError(res, 400, "BAD_REQUEST", "message 不能为空");
  if (message) {
    const parsed = parseBuiltin(message);
    if (parsed && (await handleBuiltinCommand(engine, res, parsed))) return;
  }
  if (rpc.state === "compacting" || rpc.lastGetState?.isCompacting === true) {
    return sendJson(res, 409, { error: { code: "COMPACTING", message: "正在压缩上下文，请等待完成或点击「中止」取消压缩" } });
  }
  const flushed = await attachCoordinator.flush(engine);
  if (flushed.waitedMs > 0) log("info", "prompt_waited_for_attach", { engine: engine.id, waitedMs: flushed.waitedMs, ok: flushed.ok });

  const planMessage = message ? rewritePlanPrompt(message, engine.extra?.cwd || primaryCwd()) : null;
  if (message) params.message = planMessage ?? message;
  if (body.images !== undefined) {
    try { params.images = validateImages(body.images); } catch (err) { return sendError(res, 400, err.code, err.message); }
  }
  if (body.streamingBehavior !== undefined) {
    if (!STREAMING_BEHAVIORS.has(body.streamingBehavior)) return sendError(res, 400, "BAD_REQUEST", 'streamingBehavior 只能是 "steer" 或 "followUp"');
    const curModel = engine.rpc?.lastGetState?.model ?? null;
    const modelText = `${curModel?.provider ?? ""} ${curModel?.id ?? ""} ${curModel?.api ?? ""}`;
    if (body.streamingBehavior === "steer" && /(?:^|[\s/])extProvider(?:-acp)?(?:$|[\s/:-])/i.test(modelText)) {
      return sendError(res, 400, "BAD_REQUEST", "当前模型（extProvider-acp）不支持运行中插话（steer），请改用排队（followUp）");
    }
    params.streamingBehavior = body.streamingBehavior;
  }
  if (planMessage) log("info", "prompt_rewritten", { kind: "plan", engine: engine.id, bytes: planMessage.length });
  try {
    const data = await rpc.request("prompt", params);
    const disposition = data?.disposition ?? null;
    rpc.notePromptDisposition(disposition);
    log("info", "prompt_accepted", { engine: engine.id, disposition });
    sendJson(res, 200, { disposition });
  } catch (err) { sendRpcError(res, err, log); }
}

async function handleAbort(engine, res) {
  if (!requireRpc(engine, res)) return;
  if (engine.extra) engine.extra.lastAbortedAt = Date.now();
  try {
    await engine.rpc.request("abort", {}, { timeoutMs: 15000, fixedTimeout: true });
    log("info", "abort_ok", { engine: engine.id });
    sendJson(res, 200, { ok: true });
  } catch (err) { sendRpcError(res, err, log); }
}

// ---------- 客户端认领、重连恢复、标签页归属 ----------

function headerOrQuery(req, headerName, paramName) {
  const raw = req.headers?.[headerName];
  const val = Array.isArray(raw) ? raw[0] : raw;
  const fromHeader = typeof val === "string" ? val.trim() : "";
  return fromHeader || queryParam(req, paramName).trim() || null;
}
const explicitClientIdOf = (req) => headerOrQuery(req, "x-pi-shell-client", "client");
const clientIdOf = (req) => explicitClientIdOf(req) ?? DEFAULT_CLIENT;
const tabIdOf = (req) => headerOrQuery(req, "x-pi-shell-tab", "tab");

function ensureStarted(engine) {
  if (engine?.rpc && engine.rpc.state === "not_started") engine.rpc.start();
  return engine;
}

function scheduleEngineRestore(engine, clientId, memory) {
  setImmediate(() => {
    restoreEngineSession(engine, clientId, memory).catch((err) => {
      log("error", "engine_restore_crashed", { client: clientId, engine: engine.id, reason: err?.code || err?.message });
    });
  });
}

async function restoreEngineSession(engine, clientId, memory) {
  const sessionFile = memory?.path ?? null;
  if (!engine || !sessionFile) return;
  engine.beginBusy();
  syncWakeLock();
  try { await restoreEngineSessionInner(engine, clientId, memory, sessionFile); }
  finally { engine.endBusy(); syncWakeLock(); }
}

async function restoreEngineSessionInner(engine, clientId, memory, sessionFile) {
  const startedAt = Date.now();
  const rpc = engine.rpc;
  const failed = (code, reason) => {
    broadcast(engine, { type: "session_attach_failed", sessionFile, code, reason, ms: Date.now() - startedAt });
    log("warn", "engine_restore_failed", { client: clientId, engine: engine.id, sessionFile, code, reason });
    if (code === "NOT_FOUND") forgetRememberedSession(clientId, "session-file-missing");
    else if (code !== "PI_NOT_READY" && rpc && !rpc.failed) noteSessionForEngine(engine, rpc.lastGetState ?? null, engine.extra.cwd, { preserveModel: true });
  };

  if (!rpc) return failed("PI_NOT_READY", "pi 未就绪");
  try { await waitForState(rpc, (r) => r.state === "idle" || r.state === "failed", 45000); } catch {
    if (engine.rpc === rpc) failed("PI_NOT_READY", "pi 未在 45s 内就绪");
    return;
  }
  if (engine.rpc !== rpc) return void log("info", "engine_restore_superseded", { client: clientId, engine: engine.id, sessionFile });
  if (rpc.state === "failed") return failed("PI_NOT_READY", "pi 启动失败");
  if (!(await fsp.stat(sessionFile).then((s) => s.isFile(), () => false))) return failed("NOT_FOUND", "原会话文件已删除或移动");

  const owner = pool.sessionOwner(sessionFile, { except: engine.id });
  if (owner) return failed("CONFLICT", `该会话已在另一个标签页打开（${owner.id}）`);
  const claimed = engine.claimedSessionFile;
  if (claimed && !samePath(claimed, sessionFile)) return void log("info", "engine_restore_skipped", { client: clientId, engine: engine.id, sessionFile, claimed });

  try {
    const res = await attachCoordinator.runSwitch(
      engine,
      sessionFile,
      () => {
        const token = ++engine.extra.attachToken;
        if (!engine.extra.claim) engine.extra.claim = sessionFile;
        return runSwitchAndVerify(engine, sessionFile, {
          clientId,
          memory,
          reason: "engine-restore",
          restored: true,
          timeoutMs: 60000,
          isSuperseded: () => token !== engine.extra.attachToken || engine.rpc !== rpc,
        });
      },
      { reuseSame: true, yieldToPending: true },
    );

    if (res?.reused) {
      log("info", "engine_restore_reused", { client: clientId, engine: engine.id, sessionFile, landed: res.landed ?? null });
      return;
    }
    if (res?.superseded) {
      log("info", "engine_restore_superseded", { client: clientId, engine: engine.id, sessionFile });
      return;
    }
    if (!res?.ok) {
      engine.extra.claim = null;
      return failed(res?.code || "PI_ERROR", res?.reason || "恢复原会话失败");
    }
    log("info", "engine_restored", {
      client: clientId,
      engine: engine.id,
      sessionFile: res.landed,
      cwd: engine.extra?.cwd ?? null,
      sessionId: res.state?.sessionId ?? null,
      ms: res.ms,
      modelFallback: res.modelFallback,
    });
  } catch (err) {
    if (engine.rpc !== rpc) return;
    engine.extra.claim = null;
    failed(/working directory does not exist/i.test(err?.message || "") ? "CONFLICT" : err?.code || "PI_ERROR", err?.message || "恢复原会话失败");
  }
}

function claimEngine(clientId, mcp = null, tabId = null) {
  pool.sweep();
  const hit = pool.find(clientId);
  if (hit) { hit.touchTab(tabId); return ensureStarted(hit.touch()); }
  const unowned = pool.list().find((e) => !e.owner);
  if (unowned) {
    const owned = pool.own(unowned, clientId);
    owned.touchTab(tabId);
    ensureStarted(owned);
    const mem = lastSessionByClient.get(clientId) ?? null;
    if (mem?.path) {
      log("info", "session_memory_hit", { client: clientId, engine: owned.id, sessionFile: mem.path, cwd: mem.cwd ?? null, via: "bootstrap-adopt" });
      scheduleEngineRestore(owned, clientId, mem);
    }
    return owned;
  }
  if (pool.full()) throw pool.capacityError();
  const remembered = lastSessionByClient.get(clientId) ?? null;
  const restoreCwd = restoreCwdFor(remembered);
  log("info", "engine_created", { client: clientId, count: pool.liveCount() + 1, max: MAX_ENGINES, mcp, tab: tabId, cwd: restoreCwd ?? INITIAL_CWD, restore: remembered?.path ?? null });
  const engine = pool.add(createEngine(clientId, { mcp, cwd: restoreCwd ?? INITIAL_CWD }));
  engine.touchTab(tabId);
  if (remembered?.path) scheduleEngineRestore(engine, clientId, remembered);
  return engine;
}

function tabConflictError(engine, tabId) {
  log("warn", "engine_tab_rejected", { client: engine.id, tab: tabId, currentTab: engine.tab });
  return Object.assign(new Error("该引擎已被另一个标签页接管，请刷新本页"), { code: "CONFLICT", status: 409 });
}

function resolveOpEngine(clientId, { mcp = null, tab = null } = {}) {
  const hit = pool.find(clientId);
  if (hit) {
    if (hit.isTabRejected(tab)) throw tabConflictError(hit, tab);
    hit.touchTab(tab);
    return ensureStarted(hit.touch());
  }
  if (clientId === DEFAULT_CLIENT) {
    const all = pool.list();
    if (all.length === 1) {
      const shared = all[0];
      if (shared.isTabRejected(tab)) throw tabConflictError(shared, tab);
      shared.touchTab(tab);
      return ensureStarted(shared.touch());
    }
  }
  return claimEngine(clientId, mcp, tab);
}

function opEngine(clientId, res, opts = {}) {
  try { return resolveOpEngine(clientId, opts); } catch (err) {
    if (err?.code === "CONFLICT") { sendError(res, err.status || 409, "CONFLICT", err.message); return null; }
    log("warn", "engine_capacity_reject", { client: clientId, count: pool.size, max: MAX_ENGINES, reason: err?.message });
    sendError(res, 503, "PI_NOT_READY", err.message);
    return null;
  }
}

function handleBridgeRestart(res, clientId) {
  const enginePids = pool.list().map((e) => e.pid).filter((pid) => Number.isInteger(pid));
  log("info", "restart_requested", { pid: process.pid, enginePids, client: clientId });
  sendJson(res, 200, { ok: true, pid: process.pid, enginePids, exitCode: 75 });
  setTimeout(() => {
    for (const pid of enginePids) try { process.kill(pid, "SIGKILL"); } catch {}
    log("info", "restart_exit", { code: 75 });
    bufferedLogger.flushSync();
    process.exit(75);
  }, 200);
}

// ---------- 声明式路由表 ----------

const withOp = (fn) => async ({ req, res, clientId }) => {
  const engine = opEngine(clientId, res, { tab: tabIdOf(req) });
  if (engine) await fn(engine, req, res);
};
const withRead = (fn) => async ({ req, res }) => {
  const engine = pickReadEngine({ client: explicitClientIdOf(req), find: (id) => pool.find(id), primary: primaryEngine() });
  await fn(engine, req, res);
};
const withPanel = (fn) => async ({ req, res }) => {
  let ctx;
  try { ctx = resolvePanelContext(req); } catch (err) { return sendPanelError(res, err); }
  await fn(ctx, req, res);
};

const ROUTES = new Map([
  ["/api/health",           [["GET", "HEAD"], ({ req, res, clientId }) => sendJson(res, 200, healthBody(clientId, req.socket?.remoteAddress))]],
  ["/api/mcp/state",        [["GET", "HEAD"], ({ res, clientId }) => sendJson(res, 200, mcpStateBody(clientId))]],
  ["/api/mcp/config",       ["POST", ({ req, res }) => handleMcpConfigWrite(req, res)]],
  ["/api/engines/stats",    [["GET", "HEAD"], async ({ res }) => sendJson(res, 200, await buildEngineStats())]],
  ["/api/engine/release",   ["POST", ({ req, res, clientId }) => handleEngineRelease(req, res, clientId)]],
  ["/api/engine/detach",    ["POST", ({ req, res, clientId }) => handleEngineDetach(req, res, clientId)]],
  ["/api/engine/claim",     ["POST", ({ req, res, clientId }) => handleEngineClaim(req, res, clientId)]],
  ["/api/engine/restart",   ["POST", ({ req, res, clientId }) => handleEngineRestart(req, res, clientId)]],
  ["/api/events",           ["GET", withOp((engine, req, res) => openEventStream(req, res, engine))]],
  ["/api/sessions/title",   [["POST", "PATCH"], ({ req, res }) => handleSessionTitle(req, res)]],
  ["/api/sessions/relocate",["POST", ({ req, res }) => handleSessionsRelocate(req, res)]],
  ["/api/sessions",         ["GET", ({ req, res, clientId }) => handleSessions(req, res, clientId)]],
  ["/api/workspace",        ["POST", withOp((engine, req, res) => handleWorkspace(engine, req, res))]],
  ["/api/models",           ["GET", withRead((engine, req, res) => handleModels(req, res, engine))]],
  ["/api/models/reload",    ["POST", withRead((engine, req, res) => handleModelsReload(req, res, engine))]],
  ["/api/model",            ["POST", withOp((engine, req, res) => handleSetModel(engine, req, res))]],
  ["/api/thinking-levels",  ["GET", withOp((engine, _req, res) => handleThinkingLevels(engine, res))]],
  ["/api/thinking",         ["POST", withOp((engine, req, res) => handleSetThinking(engine, req, res))]],
  ["/api/commands",         ["GET", withRead((engine, _req, res) => handleCommands(res, engine))]],
  ["/api/clear-queue",      ["POST", withOp((engine, _req, res) => handleClearQueue(engine, res))]],
  ["/api/ext-ui-response",  ["POST", withOp((engine, req, res) => handleExtUiResponse(engine, req, res))]],
  ["/api/builtin/exec",     ["POST", ({ req, res, clientId }) => handleBuiltinExec(req, res, clientId)]],
  ["/api/session/view",     [["GET", "HEAD"], ({ req, res }) => {
    const engine = pickSessionEngine({ client: explicitClientIdOf(req), find: (id) => pool.find(id), primary: primaryEngine() });
    if (!engine) return sendError(res, 404, "NOT_FOUND", "未知 client：没有对应的会话引擎");
    handleSessionView(engine, res);
  }]],
  ["/api/session/entries",  ["GET", withOp((engine, req, res) => handleSessionEntries(engine, req, res))]],
  ["/api/session/fork",     ["POST", withPanel((ctx, req, res) => handleFork(ctx.engine, req, res))]],
  ["/api/session/clone",    ["POST", withPanel((ctx, _req, res) => handleClone(ctx.engine, res))]],
  ["/api/session/tree",     ["GET", withPanel((ctx, _req, res) => handleTree(ctx, res))]],
  ["/api/turn-changes",     ["GET", withPanel((ctx, req, res) => handleTurnChanges(req, res, ctx))]],
  ["/api/git/diff",         ["GET", withPanel((ctx, req, res) => handleGitDiff(req, res, ctx))]],
  ["/api/stats",            ["GET", withPanel((ctx, _req, res) => handleStats(ctx, res))]],
  ["/api/fs/dirs",          ["GET", ({ req, res }) => handleFsDirs(req, res)]],
  ["/api/fs/pick-dir",      ["POST", ({ req, res }) => handleFsPickDir(req, res)]],
  ["/api/files",            ["GET", withPanel((ctx, req, res) => handleWorkspaceFileOp(req, res, ctx, "list"))]],
  ["/api/file",             ["GET", withPanel((ctx, req, res) => handleWorkspaceFileOp(req, res, ctx, "read"))]],
  ["/api/file/raw",         [["GET", "HEAD"], withPanel((ctx, req, res) => handleWorkspaceFileRaw(req, res, ctx))]],
  ["/api/file/open",        ["POST", ({ req, res }) => handleFileOpen(req, res)]],
  ["/api/notifications/config", [["GET", "HEAD", "POST"], ({ req, res }) => (req.method === "POST" ? handleNotificationsConfigPost(req, res) : handleNotificationsConfigGet(res))]],
  ["/api/notifications/test", ["POST", ({ req, res }) => handleNotificationsTest(req, res)]],
  ["/api/plan",             ["GET", withPanel((ctx, req, res) => handlePlan(req, res, ctx))]],
  ["/api/session/open",     ["POST", openSessionRoute]],
  ["/api/session",          ["DELETE", ({ req, res }) => handleSessionDelete(req, res)]],
  ["/api/session/new",      ["POST", withOp((engine, req, res) => handleNewSession(engine, req, res))]],
  ["/api/prompt",           ["POST", withOp((engine, req, res) => handlePrompt(engine, req, res))]],
  ["/api/abort",            ["POST", withOp((engine, _req, res) => handleAbort(engine, res))]],
  ["/api/restart",          ["POST", ({ res, clientId }) => handleBridgeRestart(res, clientId)]],
]);

const handleRequest = async (req, res) => {
  const started = Date.now();
  let pathname = "/";
  try { pathname = new URL(req.url || "/", `http://${HOST}:${PORT}`).pathname; }
  catch { return sendError(res, 400, "BAD_REQUEST", "malformed url"); }

  const method = req.method || "GET";
  const clientId = clientIdOf(req);
  res.on("finish", () => {
    const ms = Date.now() - started;
    if (pathname === "/api/health" && method === "GET" && res.statusCode < 400 && ms <= 500) return;
    log("info", "request", { method, path: pathname, status: res.statusCode, ms, client: clientId === DEFAULT_CLIENT ? undefined : clientId });
  });

  try {
    const route = ROUTES.get(pathname);
    if (route) {
      if (!methodGuard(res, method, route[0])) return;
      await route[1]({ req, res, clientId });
      return;
    }
    if (pathname === "/api" || pathname.startsWith("/api/")) return sendError(res, 404, "NOT_FOUND", "unknown endpoint");
    if (!methodGuard(res, method, ["GET", "HEAD"])) return;
    await serveStaticFile(req, res, pathname, { webRoot: WEB_ROOT, log });
  } catch (err) {
    log("error", "unhandled_request_error", { reason: err?.code || err?.message });
    if (!res.headersSent) sendError(res, 500, "PI_ERROR", "internal error");
    else res.end();
  }
};

// ---------- 启动监听与优雅关机 ----------

const servers = HOSTS.map(() => http.createServer(handleRequest));
for (const srv of servers) {
  srv.on("clientError", (err, socket) => {
    log("warn", "client_error", { reason: err?.code || err?.message });
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  srv.on("error", (err) => {
    log("error", "listen_failed", { host: HOSTS.join(","), port: PORT_RAW, reason: err?.code || err?.message });
    bufferedLogger.flushSync();
    process.exit(1);
  });
}

if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
  log("error", "bad_port", { port: PORT_RAW });
  bufferedLogger.flushSync();
  process.exit(1);
}
if (!BIND.ok) {
  log("error", "bind_refused", { requested: BIND.requested, reason: BIND.reason });
  bufferedLogger.flushSync();
  process.stderr.write(`[pi-shell] ${BIND.message}\n`);
  process.exit(1);
}
if (BIND.message) log("warn", "bind_adjusted", { requested: BIND.requested, bind: HOSTS.join(","), kind: BIND.kind, reason: BIND.reason });

HOSTS.forEach((host, index) => {
  servers[index].listen(PORT, host, () => {
    log("info", "listen_ok", { host, port: PORT });
    if (index !== 0) return;
    log("info", "bridge_start", {
      url: `http://${HOST}:${PORT}`, bind: HOSTS.join(","), hosts: HOSTS, bindKind: BIND.kind, port: PORT,
      pid: process.pid, node: process.version, webRoot: WEB_ROOT, cwd: primaryCwd(),
      piVersion: PI?.version ?? null, agentDir: AGENT_DIR, sessionsDir: SESSIONS_DIR || null,
      maxEngines: MAX_ENGINES, stderrMode: process.stderr.isTTY ? "tty" : "file-only",
    });
    const lines = bindBannerLines(BIND, PORT);
    if (lines.length) {
      log("info", "bind_banner", { bind: HOSTS.join(","), kind: BIND.kind, url: `http://${HOST}:${PORT}` });
      if (process.stderr.isTTY) process.stderr.write(lines.map((l) => `[pi-shell] ${l}\n`).join(""));
    }
    ensureStarted(bootstrapEngine);
  });
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", "shutdown", { signal, engines: pool.list().map((e) => ({ id: e.id, pid: e.pid })) });
  clearInterval(heartbeat);
  clearInterval(extSweep);
  clearInterval(engineSweep);
  for (const res of sseClients) try { res.end(); } catch {}
  sseClients.clear();
  try { await originStore.flush(); } catch {}
  try { await pool.releaseAll(`bridge-${signal}`); } catch (err) { log("warn", "shutdown_pi_stop_failed", { reason: err?.message }); }
  try { await wakeLock.dispose(); } catch {}
  bufferedLogger.flushSync();
  let pending = servers.length;
  for (const srv of servers) srv.close(() => { if (--pending <= 0) process.exit(0); });
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGBREAK", () => shutdown("SIGBREAK"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
