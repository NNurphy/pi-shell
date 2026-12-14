// pi-shell bridge · T-02（HTTP/静态/health/日志）+ T-03（pi 子进程与状态）+ T-05（SSE/prompt/abort）
// 范围：绑 127.0.0.1:7788、静态文件（仅 web/，禁目录列表、路径穿越 403/404）、CSP 响应头（03 §11）、
//       GET /api/health、GET /api/events（SSE）、POST /api/prompt、POST /api/abort、
//       POST /api/restart（第四批：exit(75) 让启动脚本重启）、
//       日志（stderr + logs/bridge.log，N2 起按大小轮转，见 log.mjs）、pi 子进程生命周期与状态归并。
// 不在本任务内：clear_queue、扩展 UI 桥、/api/sessions 系列（M1）。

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
// #77a：内置命令表 + 纯函数路由（桥侧唯一真源，模块加载零 IO）
import { builtinCommandList, getBuiltinCommand, parseBuiltin, routeBuiltin } from "./commands.mjs";
// #77c：POST /api/builtin/exec（唯一新增窄端点：login / logout / settings-set / scoped-models-set / trust）
// #77d：同一端点扩 action 白名单：changelog / bug / share（不新增第二个端点）
import { execBuiltin } from "./builtin-exec.mjs";
// #77c：pi 用户级配置读写（settings.json / trust.json）的唯一实现（写盘口径：备份 → tmp → rename）
import { writeTrust } from "./pi-config.mjs";
import { OriginStore, ToolWindowTracker, classifyOrigin, ORIGINS_FILE_NAME } from "./origins.mjs";
import { TitleStore, TITLES_FILE_NAME, TITLE_MAX_CHARS, sessionKeyFor } from "./titles.mjs";
import {
  DirPicker,
  listDirs,
  listLocations,
  nativePickerAvailable,
  NATIVE_PICK_TIMEOUT_MS,
} from "./dir-browser.mjs";
import { SessionMemoryStore, SESSION_MEMORY_MAX, resolveLastSessionsFile } from "./session-memory.mjs";
import { McpProjectStore, MCP_PROJECTS_MAX, resolveMcpProjectsFile } from "./mcp-project-memory.mjs";
import { WorkspaceFiles } from "./files.mjs";
import { GitReadOnly } from "./git.mjs";
import { TurnChanges } from "./turn-changes.mjs";
import {
  Engine,
  EnginePool,
  DEFAULT_CLIENT,
  DEFAULT_ADOPT_GRACE_MS,
  resolveMaxEngines,
  resolveIdlePolicy,
  DEFAULT_IDLE_MS,
} from "./engines.mjs";
import { SseTail, DEFAULT_MAX_BYTES } from "./sse-tail.mjs";
import { SessionOpenCoordinator, resolveSettleMs } from "./session-open-coordinator.mjs";
import {
  createMcpShim,
  listAvailableServers,
  loadShellMcpConfig,
  resolveMcpServers,
  shellMcpConfigPath,
  validateShellMcpConfig,
  writeShellMcpConfig,
} from "./mcp-config.mjs";
import { diskModelFiles, getModelsConfig, invalidateModelsConfig, listDiskModels } from "./models-config.mjs";
// #70：扩展状态灯快照（setStatus 只在当时有 SSE 连接时广播 → 新连接拿不到既有状态）
import { snapshotFrames, updateExtStatus } from "./ext-status.mjs";
// #81：模型清单只读磁盘（引擎表只打 loaded 标，⟳ 永不重启）——判定与编排的唯一实现在 models-api.mjs
import {
  reloadModels,
  respondModels,
} from "./models-api.mjs";
import { resolveBind, bindBannerLines, bindHosts } from "./bind.mjs";
import { appendWithRotation, resolveLogLimits, rotateIfNeededAsync, DEFAULT_ROTATE_FILES } from "./log.mjs";
import { resolveProjectDir, sameProjectDir } from "./project-dir.mjs";
import { buildSessionView, pickReadEngine, pickSessionEngine } from "./session-view.mjs";
import { createProcessSnapshotProvider, createSessionTitleReader } from "./engine-stats.mjs";
import { createWakeLockManager } from "./wake-lock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.resolve(HERE, "..");
const PROJECT_ROOT = path.resolve(BRIDGE_ROOT, "..");
const WEB_ROOT = path.resolve(PROJECT_ROOT, "web");
// N2：日志目录可用 PI_SHELL_LOG_DIR 覆盖（测试/证据脚本隔离用；默认 <project>/logs）
const LOG_DIR = path.resolve(process.env.PI_SHELL_LOG_DIR || path.join(PROJECT_ROOT, "logs"));
// B-12：删除的会话先移到仓库内 backups/deleted-sessions/（可撤销），不直接 unlink
const DELETED_BACKUP_ROOT = path.resolve(PROJECT_ROOT, "backups", "deleted-sessions");
// #62：目录改名/移动后迁移会话 → 原始字节备份到 backups/relocated-sessions/<stamp>/<相对路径>
const RELOCATED_BACKUP_ROOT = path.resolve(PROJECT_ROOT, "backups", "relocated-sessions");
const LOG_FILE = process.env.PI_SHELL_LOG_FILE ? path.resolve(process.env.PI_SHELL_LOG_FILE) : path.join(LOG_DIR, "bridge.log");
// N2：默认 5MB × 保留 5 份；PI_SHELL_LOG_MAX_MB / PI_SHELL_LOG_KEEP 覆盖（非法值回落默认）
const LOG_LIMITS = resolveLogLimits(process.env);
// 03 §3：PI_SHELL_AGENT_DIR（仅测试用隔离）；同时作为子进程的 PI_CODING_AGENT_DIR
const AGENT_DIR = path.resolve(process.env.PI_SHELL_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"));
// 03 §3：非空时同时作为 --session-dir 与扫描根；为空时子进程用 pi 默认目录，
// 扫描根则取默认位置 <agentDir>/sessions（否则 M1 列表永远是空的）
const SESSIONS_DIR = process.env.PI_SHELL_SESSIONS_DIR ? path.resolve(process.env.PI_SHELL_SESSIONS_DIR) : "";
const SCAN_DIR = SESSIONS_DIR || path.join(AGENT_DIR, "sessions");
// 会话来源分类（user/agent/test）的 agent 会话根与 sidecar（桥自己维护，不写进 pi 的会话文件）。
// 隔离口径（与 03 §3 的「PI_SHELL_SESSIONS_DIR 仅测试用隔离」一致）：
// - PI_SHELL_SESSIONS_DIR 被覆盖时，不默认去扫真实 agent 会话根（否则测试会混进真实数据）；
//   PI_SHELL_AGENT_SESSIONS_DIR 显式给值时仍扫。
// - sidecar 默认落在会话根旁边（测试隔离时不污染真实 ~/.pi/agent/sessions-origins.json）。
const AGENT_SESSIONS_DIR = process.env.PI_SHELL_AGENT_SESSIONS_DIR
  ? path.resolve(process.env.PI_SHELL_AGENT_SESSIONS_DIR)
  : SESSIONS_DIR
    ? ""
    : path.join(AGENT_DIR, "sessions-agents");
const ORIGINS_FILE = path.resolve(
  process.env.PI_SHELL_ORIGINS_FILE ||
    (SESSIONS_DIR ? path.join(path.dirname(SESSIONS_DIR), ORIGINS_FILE_NAME) : path.join(AGENT_DIR, ORIGINS_FILE_NAME)),
);
// #49 会话自定义标题 sidecar（与 origins 同隔离口径：PI_SHELL_SESSIONS_DIR 被覆盖时落在会话根旁边）
const TITLES_FILE = path.resolve(
  process.env.PI_SHELL_TITLES_FILE ||
    (SESSIONS_DIR ? path.join(path.dirname(SESSIONS_DIR), TITLES_FILE_NAME) : path.join(AGENT_DIR, TITLES_FILE_NAME)),
);

// N-01 / C-01：默认仍只绑回环。PI_SHELL_BIND 可选 tailscale / 显式 IP（手机 Tailscale 访问）；
// 0.0.0.0 / :: 默认拒绝启动，除非 PI_SHELL_ALLOW_LAN=1（见 docs/RUNBOOK.md「手机访问（Tailscale）」）。
const BIND = resolveBind({ value: process.env.PI_SHELL_BIND, allowLan: process.env.PI_SHELL_ALLOW_LAN });
const HOST = BIND.host;
// 实际监听的地址：Tailscale 模式是双栈（127.0.0.1 + 100.x），其余单地址。
// 两个 http server 共享同一个 handler，路由/SSE 行为完全一致。
const HOSTS = bindHosts(BIND);
const PORT_RAW = process.env.PI_SHELL_PORT ?? "7788";
const PORT = Number.parseInt(PORT_RAW, 10);

// 03 §3：工作区默认取用户主目录，以 PI_SHELL_CWD 的解析值为准（不是 process.cwd()）
// 第三批：工作区从「桥级全局变量」变成「引擎级状态」——每个标签页可以各自切工作区。
const INITIAL_CWD = path.resolve(process.env.PI_SHELL_CWD || os.homedir());
// 并行上限（PI_SHELL_MAX_ENGINES，默认 4）；超限 → 503 PI_NOT_READY
const MAX_ENGINES = resolveMaxEngines(process.env.PI_SHELL_MAX_ENGINES);
// 空闲回收策略（#80）：默认 never —— 不再自动回收，关哪个引擎由用户
// 在「资源」面板自己决定。显式 PI_SHELL_IDLE_MS=<ms> 才恢复旧的定时回收（timed，仅供测试/低配机器）；
// 既有证据脚本都显式传 PI_SHELL_IDLE_MS，语义不变。
const { idlePolicy: IDLE_POLICY, idleMs: IDLE_MS_OPT_IN } = resolveIdlePolicy(process.env.PI_SHELL_IDLE_MS);
// 孤儿接管的静默门槛（S3：PI_SHELL_ADOPT_GRACE_MS 可调，默认 30000 不变；证据脚本用小窗口跑得快）
const ADOPT_GRACE_MS = resolveAdoptGraceMs(process.env.PI_SHELL_ADOPT_GRACE_MS);
// 引擎模型透传（bg-continue）：桥起 pi 时显式带 --provider/--model，避免沿用 settings.json 的默认模型。
// 两个都未设（空串）→ 参数列表不变（旧行为）。桥起引擎时绝不读 settings.json，也不改用户全局默认模型。
// 唯一例外（#77c）：`POST /api/builtin/exec {name:"settings-set"}` 在用户显式点「保存设置」时写白名单键
// （defaultModel / defaultThinkingLevel / cacheWarming / compaction.enabled / enabledModels），见 builtin-exec.mjs。
const ENGINE_PROVIDER = (process.env.PI_SHELL_PROVIDER || "").trim();
const ENGINE_MODEL = (process.env.PI_SHELL_MODEL || "").trim();
// MCP 按需：默认不带任何 server（引擎 ≈90MB 而不是 ≈500MB）。名单来自
// `<agentDir>/pi-shell-mcp.json`（PI_SHELL_MCP_CONFIG 可覆盖）：default 名单 + 按 cwd 的规则；
// 用户在某列手动勾选后以手动为准。选中集非空时不能直接 `--no-mcp`（那是全禁），
// 改为给该引擎生成临时 agentDir（只含选中的 mcp.json），见 mcp-config.mjs 顶部说明。
const MCP_CONFIG_PATH = shellMcpConfigPath(AGENT_DIR);
let mcpShell = loadShellMcpConfig(MCP_CONFIG_PATH);

/** 读一次配置并记日志（log 定义在下面，所以实际调用放到 PI 解析之后） */
function reportMcpShell() {
  if (mcpShell.error) log("warn", "mcp_config_invalid", { path: MCP_CONFIG_PATH, reason: mcpShell.error });
  log("info", "mcp_config_loaded", {
    path: MCP_CONFIG_PATH,
    exists: mcpShell.exists,
    default: mcpShell.config.default,
    rules: mcpShell.config.rules.length,
  });
}

function reloadMcpShell() {
  mcpShell = loadShellMcpConfig(MCP_CONFIG_PATH);
  return mcpShell;
}

if (/\.[Cc][Mm][Dd]$|\.[Bb][Aa][Tt]$/.test(process.env.PI_SHELL_PI_BIN || "")) {
  process.stderr.write("PI_SHELL_PI_BIN 不支持 .cmd/.bat：请指向 cli.js 的绝对路径，或留空自动解析（见 03 §3 / 04 R-02）\n");
  process.exit(1);
}

// 03 §11.3：CSP 经响应头下发
const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
].join("; ");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

// ---------- 日志（N-07：不含正文与密钥；轮转留到 T-14）----------

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\btvly-[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}/gi,
];

function redact(text) {
  let out = String(text);
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out;
}

// H-15：Windows 上 process.stderr 指向**管道**时写入是同步的；读取端不消费会阻塞事件循环 → 桥假死。
// 约束：仅当 stderr 是 TTY（真实终端）才镜像到 stderr；否则只写文件日志（stdout 始终留给协议数据）。
let stderrMirrored = 0;
let stderrSkipped = 0;

function log(level, event, fields) {
  const kv = fields
    ? Object.entries(fields)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${redact(typeof v === "string" ? v : JSON.stringify(v))}`)
        .join(" ")
    : "";
  const line = `${new Date().toISOString()}|${level}|${event}${kv ? "|" + kv : ""}`;
  // N2：写入前检查大小，超上限先轮转（轮转失败也继续写，不拦桥）
  appendWithRotation(LOG_FILE, line, { maxMB: LOG_LIMITS.maxMB, keep: LOG_LIMITS.keep });
  if (process.stderr.isTTY) {
    try {
      process.stderr.write(line + "\n");
      stderrMirrored += 1;
    } catch {
      stderrSkipped += 1;
    }
  } else {
    stderrSkipped += 1; // 非 TTY（管道/重定向）：不写 stderr，避免同步写阻塞
  }
}

try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
} catch (err) {
  process.stderr.write(`无法创建日志目录 ${LOG_DIR}: ${err?.message}\n`);
}

// N2：启动时把 logs/ 下其它日志（launcher / notify / mcp）按同一套参数整理一次。
// setImmediate + 异步 fs：不挡启动；单文件失败只记 warn。
setImmediate(() => {
  void (async () => {
    const files = DEFAULT_ROTATE_FILES.map((name) => path.join(LOG_DIR, name)).filter(
      (file) => path.resolve(file) !== path.resolve(LOG_FILE), // 正在写的文件由写入路径轮转，避免双写竞态
    );
    let rotated = 0;
    for (const file of files) {
      const result = await rotateIfNeededAsync(file, LOG_LIMITS.maxMB, LOG_LIMITS.keep);
      if (result.action === "error") {
        log("warn", "log_rotate_failed", { file: path.basename(file), reason: result.error });
        continue;
      }
      if (result.rotated) {
        rotated += 1;
        log("info", "log_rotated", {
          file: path.basename(file),
          to: path.basename(result.to),
          bytes: result.size,
          keep: result.keep,
        });
      }
    }
    if (rotated) {
      log("info", "log_rotate_scan", {
        dir: LOG_DIR,
        files: files.length,
        rotated,
        maxMB: LOG_LIMITS.maxMB,
        keep: LOG_LIMITS.keep,
      });
    }
  })().catch((err) => {
    log("warn", "log_rotate_scan_failed", { reason: err?.message || String(err) });
  });
});

// ---------- 工具执行窗口（来源分类的输入）----------
// 必须在 createRpc 之前声明：record 事件的处理器会往这里写窗口。
const toolWindows = new ToolWindowTracker({ log });
// 证据脚本用：启动期注入固定窗口（不经真实工具调用，避免创建任何真实会话）
if (process.env.PI_SHELL_ORIGIN_TEST_WINDOWS) {
  try {
    const seeded = JSON.parse(process.env.PI_SHELL_ORIGIN_TEST_WINDOWS);
    if (Array.isArray(seeded)) toolWindows.seed(seeded);
  } catch (err) {
    log("warn", "origin_test_windows_bad_json", { reason: err?.message });
  }
}

// ---------- pi 安装解析 + 子进程（T-03）----------

let PI = null;
try {
  PI = resolvePiInstall({ agentDir: AGENT_DIR });
  log("info", "pi_version_resolved", { version: PI.version, agentDir: AGENT_DIR, cli: PI.cliPath });
  reportMcpShell();
} catch (err) {
  log("error", "pi_version_unresolved", { agentDir: AGENT_DIR, reason: err?.code || err?.message });
}

/**
 * JSONL 单行上限（framing.mjs）：默认 32MiB，PI_SHELL_MAX_LINE_BYTES（纯数字字节数）可覆盖。
 * 非法/不可解析 → 回退默认并记 warn（不静默）。env 解析单入口：只有这里读，
 * 经 createRpc 显式传给每条 PiRpc（rpc.mjs 自身不读 env）。
 */
const MAX_LINE_BYTES = (() => {
  const parsed = parseMaxLineBytes(process.env.PI_SHELL_MAX_LINE_BYTES);
  if (!parsed.ok) {
    log("warn", "pi_max_line_bytes_invalid", { raw: parsed.raw, fallback: DEFAULT_MAX_LINE_BYTES });
  }
  return parsed.bytes;
})();

/**
 * 关机宽限（rpc.mjs STOP_GRACE_MS）：默认 8s，PI_SHELL_STOP_GRACE_MS（正整数 ms）可覆盖。
 * 与 MAX_LINE_BYTES 一样：env 只在这里读一次，经 createRpc 显式传给每条 PiRpc（rpc.mjs 自身不读 env）。
 */
const STOP_GRACE_MS = parseStopGraceMs(process.env.PI_SHELL_STOP_GRACE_MS, log);

/**
 * 请求静默超时窗口（v1.7.1）：默认 30s，PI_SHELL_REQUEST_TIMEOUT_MS（正整数 ms）可覆盖。
 * 与 MAX_LINE_BYTES 一样：env 只在这里读，经 createRpc 显式传给每条 PiRpc（rpc.mjs 自身不读 env）。
 */
const REQUEST_TIMEOUT_OVERRIDE = (() => {
  const raw = String(process.env.PI_SHELL_REQUEST_TIMEOUT_MS ?? "").trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw) && Number(raw) > 0) return Number(raw);
  log("warn", "pi_request_timeout_invalid", { raw, fallback: REQUEST_TIMEOUT_MS });
  return null;
})();

/**
 * S1（bg-continue）：把 pi 的状态变化同步到引擎池的生命周期上。
 *   - streaming（agent_start / disposition / get_state）→ 记本轮起点，池里不再按空闲回收；
 *   - idle（含 agent_settled）→ 清 pin 起点 + touch：再 linger 一个 idleMs 才回收。
 * 其它状态（starting / stopping / crashed / failed）不动：回收只看 state/sse/心跳。
 */
function noteEngineState(engine, to) {
  if (to === "streaming") return engine.noteStreaming();
  if (to === "idle") return engine.noteSettled();
  return engine;
}

/**
 * 迟到回执对账（v1.7.1）：超时只是「我们这边等烦了」，pi 可能真的完成了。
 * 这类命令成功后异步补一次 get_state 校准引擎状态；随后广播 rpc_reconciled 让前端撤掉假超时提示。
 */
const LATE_STATE_REFRESH = new Set([
  "prompt",
  "switch_session",
  "new_session",
  "fork",
  "clone",
  "set_model",
  "set_thinking_level",
]);

function onLateResponse(engine, instance, ev) {
  if (!ev) return null;
  log("info", "pi_late_response", {
    engine: engine.id,
    id: ev.id,
    type: ev.type,
    command: ev.command,
    success: ev.success === true,
    lateMs: ev.lateMs,
  });
  if (ev.success === true && LATE_STATE_REFRESH.has(ev.type) && engine.rpc === instance) {
    instance
      .request("get_state")
      .then((data) => instance.noteGetState(data))
      .catch((err) => {
        // 刷新失败只记日志（迟到回执已经让前端解锁，不能把桥弄崩）
        log("warn", "pi_reconcile_state_failed", { engine: engine.id, id: ev.id, reason: err?.code || err?.message });
      });
  }
  return broadcast(engine, {
    type: "rpc_reconciled",
    id: ev.id,
    command: ev.command,
    ok: ev.success === true,
    error: ev.error ?? null,
  });
}

/** 建一个 PiRpc 并接好事件（工作区切换会重建，所以必须是函数）；engine = 这条 pi 的归属 */
function createRpc(engine, cwd) {
  if (!PI) return null;
  const instance = new PiRpc({
    cliPath: PI.cliPath,
    agentDir: PI.agentDir,
    installDir: PI.installDir,
    workspaceCwd: cwd,
    sessionsDir: SESSIONS_DIR,
    maxLineBytes: MAX_LINE_BYTES, // JSONL 单行上限（env 单入口解析后的值，见上方 MAX_LINE_BYTES）
    stopGraceMs: STOP_GRACE_MS, // 关机宽限（env 单入口解析后的值，见上方 STOP_GRACE_MS）
    // 静默超时窗口（env 单入口解析后的值；null = 用 rpc.mjs 默认 30s）
    ...(REQUEST_TIMEOUT_OVERRIDE ? { requestTimeoutMs: REQUEST_TIMEOUT_OVERRIDE } : {}),
    extraArgs: process.env.PI_SHELL_EXTRA_ARGS || "",
    // 引擎级 MCP：空名单 → --no-mcp（全禁）；非空 → 用该引擎的临时 agentDir（只装选中的 server）
    noMcp: (engine.mcp ?? []).length === 0,
    agentDirOverride: engine.extra?.mcpDir || undefined,
    // 模型透传：空串 → rpc.args() 不加参数（行为不变）
    provider: ENGINE_PROVIDER,
    model: ENGINE_MODEL,
    log,
  });
  // #70：换进程（spawn / 重启 / 换工作区）= 旧扩展的灯属于旧进程，一次清空；
  // 新进程的 session_start 会重新 setStatus，掉了的灯靠连接快照补回。
  engine.extra?.extStatuses?.clear();
  instance.on("state", ({ from, to, pid }) => {
    noteEngineState(engine, to); // S1：streaming 记起点 / idle 时 touch（pin 与 linger）
    syncWakeLock();
    log("info", "health_state_changed", { engine: engine.id, from, to, pid: pid ?? null });
    broadcast(engine, { type: "bridge_state", pi: piHealth(engine), from, to, session: sessionInfo(engine) });
  });
  instance.on("record", (record) => {
    log("info", "pi_record", { engine: engine.id, type: record?.type }); // 只记类型，不记内容（N-07）
    instance.noteEvent(record); // 状态归并先于广播，页面/health 口径一致
    toolWindows.note(record); // 来源分类：记录工具执行窗口（start/end）
    turnChanges.note(engine, record); // PIX-4：本轮改动的文件快照（write/edit 类工具）
    updateExtStatus(engine.extra?.extStatuses, record); // #70：状态灯快照（新连接时只写给该连接）
    if (record?.type === "extension_ui_request" && EXT_DIALOG_METHODS.has(record.method)) {
      engine.extra.pendingExtDialogs?.set(record.id, { at: Date.now(), method: record.method });
    }
    const frame = broadcast(engine, record);
    // S2b 落盘点：message_end 已进 entries（pi:dist/core/agent-session.js:768-781）→ 尾巴清空，
    // baseSeq = 该帧 seq；之后的回放只覆盖「还没落盘的那部分」，已落盘内容由 entries 渲染。
    if (record?.type === "message_end" && frame) sseTailOf(engine).reset(frame.seq);
  });
  // 迟到回执对账：假超时的请求事后真的完成了（v1.7.1）
  instance.on("late_response", (ev) => onLateResponse(engine, instance, ev));
  return instance;
}

// ---------- 引擎池（第三批：每个浏览器标签页一个 pi 引擎）----------

/**
 * 给一条引擎装上 MCP 临时 agentDir（shim）：
 *   - 名单为空 → 清掉旧 shim，`--no-mcp` 由 createRpc 决定（最省）；
 *   - 名单非空 → 生成只含这些 server 的 mcp.json，子进程以 PI_CODING_AGENT_DIR 指过去。
 * 旧 shim 必须先删（Windows 上目录被占用时删不掉 → 只记 warn，不挡重启）。
 */
function applyMcpShim(engine) {
  const prev = engine.extra?.mcpDir ?? null;
  if (prev) {
    try {
      fs.rmSync(prev, { recursive: true, force: true });
    } catch (err) {
      log("warn", "mcp_shim_cleanup_failed", { engine: engine.id, dir: prev, reason: err?.code || err?.message });
    }
    engine.extra.mcpDir = null;
  }
  if (!PI || (engine.mcp ?? []).length === 0) return;
  try {
    const shim = createMcpShim({
      agentDir: PI.agentDir,
      servers: engine.mcp,
      client: engine.id,
      log,
    });
    engine.extra.mcpDir = shim.dir;
    engine.mcp = shim.servers; // 真实可用的交集（配置里写了不存在的 server 不算数）
    log("info", "mcp_shim_ready", { engine: engine.id, mcp: engine.mcp, dir: shim.dir });
  } catch (err) {
    // shim 建不出来 → 退化为「不带 MCP」（绝不误开全部 server：那才是 500MB 的来源）
    log("error", "mcp_shim_failed", { engine: engine.id, mcp: engine.mcp, reason: err?.code || err?.message });
    engine.extra.mcpDir = null;
    engine.mcp = [];
  }
}

/** 建一条引擎：extra 必须先于 rpc 存在（rpc 的事件回调会读 extra） */
function createEngine(clientId, { owner = clientId, pinned = false, start = true, mcp = null, cwd = INITIAL_CWD } = {}) {
  // mcp：显式数组（手动勾选/重启）> 本项目记忆（#63）> cwd 规则 > 配置 default（全空 = 不带 MCP）
  const projectMcp = mcpProjects.get(cwd)?.servers ?? null;
  const resolved = Array.isArray(mcp)
    ? { servers: [...new Set(mcp)], source: "override" }
    : resolveMcpServers({ cwd, config: mcpShell.config, project: projectMcp });
  if (resolved.source === "project") {
    log("info", "mcp_project_memory_hit", { client: clientId, cwd, servers: resolved.servers });
  }
  const desired = resolved.servers;
  const engine = new Engine({ id: clientId, owner, pinned, mcp: desired });
  engine.extra = {
    cwd,
    restarting: false,
    attachToken: 0,
    pendingExtDialogs: new Map(), // 该引擎的扩展对话框待回执
    sseClients: new Set(), // 绑在该引擎上的 SSE 连接
    noClientSince: 0,
    claim: null, // 已被该引擎打开（含正在接管）的会话文件
    mcpDir: null, // MCP shim 的临时 agentDir（空名单时 null）
    modelsCache: null, // #65：上次成功的模型清单（未就绪时照常给表，内存缓存不落盘）
    extStatuses: new Map(), // #70：本引擎当前扩展状态灯（statusKey → statusText），换进程即清空
  };
  applyMcpShim(engine);
  engine.rpc = createRpc(engine, engine.extra.cwd);
  if (start) engine.rpc?.start();
  return engine;
}

/** 删掉一条引擎的 MCP shim（临时 agentDir）：junction 只删链接，不动真实目录 */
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

const pool = new EnginePool({
  create: (clientId) => createEngine(clientId),
  max: MAX_ENGINES,
  idlePolicy: IDLE_POLICY,
  idleMs: IDLE_MS_OPT_IN ?? DEFAULT_IDLE_MS,
  log,
  rssOf: async (engine) => {
    // engine_recycled 日志要带 rssMB（5s 快照缓存，一次 PowerShell 查全表；失败只记 warn）
    const rss = await rssProvider.rssByRoot([engine.pid]);
    return rss.get(engine.pid) ?? null;
  },
  onRemove: (engine) => {
    attachCoordinator.forget(engine); // 引擎离池：连带丢掉排队目标/沉降计时器（防泄漏）
    engine.extra?.extStatuses?.clear(); // #70：引擎释放 → 旧灯不能再补给下一个连接
    disposeMcpShim(engine);
    syncWakeLock();
  },
});

// #89：任务运行防休眠（仅 streaming/starting/busy 时阻止系统休眠，允许熄屏锁屏）
const wakeLock = createWakeLockManager({ log });
function syncWakeLock() {
  return wakeLock.sync(pool.list());
}

// #80：启动时记一次回收策略（never 默认 / 显式 PI_SHELL_IDLE_MS 才 timed），便于事后审计
log("info", "engine_idle_policy", {
  policy: IDLE_POLICY,
  idleMs: IDLE_POLICY === "never" ? null : pool.idleMs,
  raw: process.env.PI_SHELL_IDLE_MS ?? null,
  max: MAX_ENGINES,
});

// 接管连发合并（attach-coalesce）：同一引擎同一时刻只有一次 switch_session 在飞，连发只切一次。
// 沉降窗口 PI_SHELL_ATTACH_SETTLE_MS（默认 120ms，0 = 严格 leading-edge；>200 截断）。
const ATTACH_SETTLE_MS = resolveSettleMs(process.env.PI_SHELL_ATTACH_SETTLE_MS, { log });
const attachCoordinator = new SessionOpenCoordinator({
  settleMs: ATTACH_SETTLE_MS,
  log,
  runAttach: (engine, sessionPath) => attachSession(engine, sessionPath),
  // 排队中的目标被重启/新建会话作废时，不静默挂住那次 open（前端正在「接管中」）—— 明确告知失败可重试
  onDrop: (engine, sessionPath, reason) => {
    broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code: "CANCELLED", reason: `已取消这次接管（${reason}）`, ms: 0 });
  },
});

// ---------- 重连恢复：桥侧记住「每个客户端最后打开的会话」----------
// 事故：页面离开 → 引擎被空闲回收（idle-sweep）→ 回来重连 → claimEngine 只按 INITIAL_CWD
// 起了个**空引擎 + 空会话**，页面却还显示旧历史 → AI 对之前内容一无所知，模型也退回默认。
//
// 本记录与**引擎生命周期解耦**：release / sweep **不清除**（清掉就等于把「用户的会话」
// 绑定在一条随时会被回收的 pi 进程上）。重连时用同一 clientId 重新认领 → 用原会话的 cwd
// 起引擎并 switch_session 回去（见 restoreEngineSession）。
// 只存元数据（路径 / cwd / 模型 / 思考级别），不读会话正文（N-07）。
//
// v1.5.2：记忆落盘成桥自己维护的 sidecar（不写 pi 的会话文件），**桥重启后第一次认领也能命中**。
// 隔离口径与 sessions-origins.json 一致：PI_SHELL_SESSIONS_DIR 覆盖时默认落在该夹具旁；
// PI_SHELL_LAST_SESSIONS_FILE 可显式指定（测试 / 证据脚本夹具）。
const LAST_SESSIONS_FILE = resolveLastSessionsFile({ agentDir: AGENT_DIR, sessionsDir: SESSIONS_DIR });
const lastSessionByClient = new SessionMemoryStore({ filePath: LAST_SESSIONS_FILE, max: SESSION_MEMORY_MAX, log }).loadSync();

// ---------- #63 项目记忆：某个 cwd 勾过的 MCP 名单跨会话/重启保留 ----------
// 事故：在某个项目里勾好的 MCP 名单只是一次性重启参数 —— 新会话 / 刷新页面（新 clientId）/
// 引擎被空闲回收后重建 / 桥重启后首次认领，名单又回到 default 或 cwd 规则，用户每列重勾一遍。
// 口径与 lastSessionByClient 一致（原子写 / 去抖 / LRU / 启动同步加载）。
// 决策 A（2026-12-08）：资源面板的「关 MCP」只为省内存，**不写记忆**。
// 隔离口径：PI_SHELL_MCP_PROJECTS_FILE 显式指定 > PI_SHELL_SESSIONS_DIR 旁 > <agentDir>/pi-shell-mcp-projects.json。
const MCP_PROJECTS_PATH = resolveMcpProjectsFile({ agentDir: AGENT_DIR, sessionsDir: SESSIONS_DIR });
const mcpProjects = new McpProjectStore({ filePath: MCP_PROJECTS_PATH, max: MCP_PROJECTS_MAX, log }).loadSync();

/**
 * 记住「该客户端当前打开的会话」。只存元数据；`model/thinkingLevel` 缺省时沿用旧记录。
 * @returns {{path:string,cwd:string|null,model:object|null,thinkingLevel:string|null,at:number}|null}
 */
function rememberSession(clientId, sessionFile, state = null, cwd = null) {
  if (!clientId || typeof sessionFile !== "string" || !sessionFile) return null;
  const prev = lastSessionByClient.get(clientId) ?? null;
  const record = {
    path: path.resolve(sessionFile),
    cwd: typeof cwd === "string" && cwd ? path.resolve(cwd) : (prev?.cwd ?? null),
    model:
      state?.model && typeof state.model === "object"
        ? { provider: state.model.provider ?? null, id: state.model.id ?? null, name: state.model.name ?? null }
        : (prev?.model ?? null),
    thinkingLevel: typeof state?.thinkingLevel === "string" ? state.thinkingLevel : (prev?.thinkingLevel ?? null),
    at: Date.now(),
  };
  lastSessionByClient.set(clientId, record); // 上限（LRU）+ 去抖落盘在 store 内
  return record;
}

/** 用户显式进入「无会话文件」的状态（new_session / 切工作区）→ 不再拿旧会话去恢复 */
function forgetRememberedSession(clientId, reason = "") {
  if (!clientId) return false;
  const had = lastSessionByClient.delete(clientId);
  if (had) log("info", "session_memory_cleared", { client: clientId, reason });
  return had;
}

/** 按引擎最近一次 get_state 更新记忆（clientId = 引擎归属；引导引擎未认领时用池内 id） */
function noteSessionForEngine(engine, state = null, cwd = null) {
  const clientId = engine?.owner ?? engine?.id ?? null;
  if (!clientId) return null;
  const file = typeof state?.sessionFile === "string" && state.sessionFile ? state.sessionFile : null;
  if (!file) {
    forgetRememberedSession(clientId, "no-session-file");
    return null;
  }
  return rememberSession(clientId, file, state, cwd ?? engine.extra?.cwd ?? null);
}

/** 同步读会话 header 的 cwd（claimEngine 是同步路径：起引擎前要确定 cwd） */
function readSessionCwdSync(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(64 * 1024);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const firstLine = buf.subarray(0, bytesRead).toString("utf8").split("\n")[0];
    const header = JSON.parse(firstLine);
    return typeof header?.cwd === "string" ? header.cwd : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/** 恢复用的 cwd：记忆值 > 会话 header；目录已不存在 → null（不能拿不存在的 cwd 起子进程） */
function restoreCwdFor(memory) {
  if (!memory) return null;
  const raw = memory.cwd || (memory.path ? readSessionCwdSync(memory.path) : null);
  if (typeof raw !== "string" || !raw) return null;
  try {
    if (!fs.statSync(raw).isDirectory()) return null;
  } catch {
    return null;
  }
  return path.resolve(raw);
}

// N1-b：资源统计（RSS 全表快照 5s 缓存；会话标题按文件 mtime+size 缓存）
const rssProvider = createProcessSnapshotProvider({ log });
const sessionTitles = createSessionTitleReader({ log });

/** GET /api/engines/stats：一次返回所有引擎的资源行（前端「资源」面板） */
async function buildEngineStats() {
  const now = Date.now();
  const engines = pool.list();
  const rss = await rssProvider.rssByRoot(engines.map((engine) => engine.pid));
  const rows = await Promise.all(
    engines.map(async (engine) => {
      const sessionId = engine.sessionId;
      const snap = engine.rpc?.snapshot?.() ?? null;
      // #87：刚 attach / 恢复中的引擎 rpc.lastGetState 可能还没到 → 用 claim 占位文件兜底，
      // 否则资源列表这行既拿不到自定义标题，也匹配不到归属。
      const sessionFile = engine.sessionFile ?? engine.claimedSessionFile ?? null;
      // #49 同源：自定义标题（sessions-titles.json）优先，未命名才回落 .jsonl 首条消息摘要。
      const customTitle = sessionFile ? titleStore.get(titleKeyOf(sessionFile)) : null;
      return {
        client: engine.owner ?? engine.id,
        id: engine.id,
        tab: engine.tab,
        state: engine.state,
        // #64：启动中也能从资源面板/证据脚本看出「在起、已等多久」（state 枚举不变）
        starting: snap?.starting === true,
        startingMs: snap?.startingMs ?? 0,
        sessionId: sessionId ?? null,
        sessionTitle: customTitle ?? (await sessionTitles.title(sessionFile, sessionId)),
        isCustomTitle: !!customTitle,
        // #87：前端据此区分「标签页已关闭 · 后台闲置」(0) 与「打开中」(>0)
        sseCount: engine.sseCount(),
        // #87：项目短名/完整路径（浮层与资源面板共用，不用前端再猜）
        cwd: engine.extra?.cwd ?? null,
        mcp: [...engine.mcp],
        piPid: engine.pid,
        rssMB: rss.get(engine.pid) ?? null,
        idleSec: Math.max(0, Math.round((now - engine.lastSeenAt) / 1000)),
        ageSec: Math.max(0, Math.round((now - engine.createdAt) / 1000)),
        // #80：回收策略/计数（默认 never；lastRecycleReason 只在真的被回收过之后非 null；
        // 计数按「列」累计 —— 引擎被回收、该列重新起引擎后仍显示历史）
        idlePolicy: pool.idlePolicy,
        idleMs: pool.idlePolicy === "never" ? null : pool.idleMs,
        ...pool.recycleInfo(engine),
        // #86：活动事实（与 /api/health 同一口径，见 engineActivity）
        ...engineActivity(engine, now),
        pinned: !!engine.pinned,
        live: pool.isAlive(engine, now),
      };
    }),
  );
  const totalRssMB = Math.round(rows.reduce((sum, row) => sum + (row.rssMB ?? 0), 0) * 10) / 10;
  return { ok: true, at: now, engines: rows, count: rows.length, max: MAX_ENGINES, totalRssMB, wakeLock: wakeLock.status() };
}

/** POST /api/engine/release {client}：用户主动释放一个引擎（资源面板「释放」） */
async function handleEngineRelease(req, res, headerClient) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
    return;
  }
  const target = typeof body.client === "string" && body.client.trim() ? body.client.trim() : headerClient;
  const engine = pool.find(target);
  if (!engine) {
    sendJson(res, 200, { ok: true, released: false, client: target, reason: "not_found" });
    return;
  }
  const sessionFile = engine.sessionFile ?? engine.claimedSessionFile ?? null;
  const pid = engine.pid;
  const released = await pool.release(engine, "manual");
  log("info", "engine_release_user", { client: target, engine: engine.id, pid, sessionFile, released });
  sendJson(res, 200, { ok: true, released, client: target, pid, sessionFile, engineCount: pool.size });
}

// 桥退出时清掉所有 shim（进程被 kill 时 Windows 可能留目录，下次启动兜底）
process.on("exit", () => {
  wakeLock.disposeSync();
  for (const engine of pool.list()) disposeMcpShim(engine);
  // 会话记忆：exit 回调里不能 await，同步原子写一次，别丢最后 200ms 的刷新
  lastSessionByClient.flushSync();
  mcpProjects.flushSync();
});

// 引导引擎：与改造前一致——桥一启动就有 pi 在跑（既有脚本 waitHealth 等它到 idle）。
// 它没有归属、不参与空闲回收；第一个带标识的标签页认领它（见 claimEngine），不额外起进程。
// start:false —— 握手在 listen 之后启动（保留 health 的 not_started → starting → idle 序列）。
const bootstrapEngine = createEngine(DEFAULT_CLIENT, { owner: null, pinned: true, start: false });
pool.add(bootstrapEngine);

/** 全局端点的基准工作区：主引擎（default / 第一个）的 cwd，没有引擎时用初始值 */
function primaryCwd() {
  const primary = pool.get(DEFAULT_CLIENT) ?? pool.list()[0] ?? null;
  return primary?.extra?.cwd ?? INITIAL_CWD;
}

/** 主引擎（全局端点：models / commands / files / git diff 用） */
function primaryEngine() {
  return pool.get(DEFAULT_CLIENT) ?? pool.list()[0] ?? bootstrapEngine;
}

// ---------- #51 面板上下文（右上角面板：树 / 文件 / git diff / plan / turn-changes）----------
// 事故背景：A 列（pi-shell 会话）点开「树 / 文件」却看到 B 列（b-quant）的内容。
// 根因：这些端点写死 primaryCwd() / pool.list()[0] 单例，列与列之间根本没有隔离。
// 铁律：**显式带了 X-Pi-Shell-Client / ?client= 时，只认该列自己的引擎；找不到就报错，
// 绝不静默回落到其他项目的首个引擎**（静默回落 = 用户看到错项目还以为是自己的）。
// 未带 client（curl / 单列脚本）→ 回落主引擎（向后兼容，行为与旧版一致）。

function panelContextError(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

/** @returns {{clientId:string|null, engine:object, cwd:string, projectName:string, explicit:boolean}} */
function resolvePanelContext(req) {
  const clientId = explicitClientIdOf(req);
  if (clientId) {
    const engine = pool.find(clientId);
    if (!engine) throw panelContextError("ENGINE_NOT_BOUND", 409, "当前列未绑定活动引擎");
    const cwd = path.resolve(engine.extra?.cwd || INITIAL_CWD);
    return { clientId, engine, cwd, projectName: path.basename(cwd), explicit: true };
  }
  const engine = primaryEngine();
  const cwd = path.resolve(primaryCwd());
  return { clientId: null, engine, cwd, projectName: path.basename(cwd), explicit: false };
}

function sendPanelError(res, err, fallback = "面板上下文解析失败") {
  const status = err?.status || HTTP_STATUS[err?.code] || 502;
  sendError(res, status, err?.code || "PI_ERROR", err?.message || fallback);
}

// ---------- 会话索引（T-06 / 03 §7）----------

// ---------- 来源分类（user / agent / test）----------
// 机制：新会话自动归类（不是给历史会话贴标签）。
// - sidecar（sessions-origins.json）已有记录 → 原样使用（可手改）
// - 文件在 AGENT_SESSIONS_DIR 下 → agent
// - header.timestamp 落在工具执行窗口 [start-2s, end+5s] → agent（PI AI 派生会话的机制指纹）
// - 探针路径 / 临时 cwd → test；其余 → user
const originStore = new OriginStore({ filePath: ORIGINS_FILE, log }).loadSync();
// #49：自定义标题 sidecar（与 origins 同一套键口径，见 titles.mjs）
const titleStore = new TitleStore({ filePath: TITLES_FILE, log }).loadSync();
/** sidecar 键的根表（与 SessionIndex 的 fileRelPath 同构：<根目录名>/<相对路径>） */
const SESSION_KEY_ROOTS = [
  SCAN_DIR ? { root: SCAN_DIR, prefix: path.basename(SCAN_DIR) } : null,
  AGENT_SESSIONS_DIR ? { root: AGENT_SESSIONS_DIR, prefix: path.basename(AGENT_SESSIONS_DIR) } : null,
].filter(Boolean);

/** 会话文件绝对路径 → 标题 sidecar 键 */
function titleKeyOf(absPath) {
  return sessionKeyFor(absPath, SESSION_KEY_ROOTS);
}

/** SessionIndex 的来源解析器：sidecar 优先 → classifyOrigin → 写回 sidecar */
function originForSession({ fileRelPath, filePath, cwd, createdAt }) {
  const manual = originStore.get(fileRelPath);
  const decided = classifyOrigin({
    fileRelPath,
    filePath,
    cwd,
    createdAt,
    sessionsRoot: SCAN_DIR,
    agentRoot: AGENT_SESSIONS_DIR,
    toolWindows: toolWindows.snapshot(),
    manual,
  });
  if (!manual && originStore.set(fileRelPath, decided)) originStore.scheduleFlush();
  return { origin: decided.origin, reason: manual ? manual.reason : decided.reason };
}

const sessionIndex = new SessionIndex({
  sessionsDir: SCAN_DIR,
  agentSessionsDir: AGENT_SESSIONS_DIR,
  originFor: originForSession,
  titleFor: ({ fileRelPath }) => titleStore.get(fileRelPath),
  log,
});
// #51：面板只读端点（files / git diff …）**按列取 cwd**，不再共用写死 primaryCwd() 的单例。
// 同一 cwd 复用同一实例（WorkspaceFiles 无状态，只是 root 解析器）。
const workspaceFilesByCwd = new Map();
function workspaceFilesFor(cwd) {
  const key = process.platform === "win32" ? String(cwd).toLowerCase() : String(cwd);
  let instance = workspaceFilesByCwd.get(key);
  if (!instance) {
    instance = new WorkspaceFiles({ getRoot: () => cwd });
    workspaceFilesByCwd.set(key, instance);
  }
  return instance;
}
const gitReadOnly = new GitReadOnly({ getCwd: () => primaryCwd() });

// ---------- 扩展 UI 待回执登记（T-12）----------
// 规则（03 §16-7）：无 SSE 客户端持续 10s 时，对仍无回执的对话框 id 发 cancelled:true；
// 短暂刷新（<10s）不应触发。

const EXT_DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const EXT_CANCEL_AFTER_MS = 10000;

const extSweep = setInterval(() => {
  const now = Date.now();
  for (const engine of pool.list()) {
    const pending = engine.extra.pendingExtDialogs;
    if (engine.sseCount() > 0) {
      engine.extra.noClientSince = now;
      continue;
    }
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

// 空闲引擎回收（#80）：默认 idlePolicy="never" → sweep 不做空闲回收（用户自己点「释放」）；
// 只有显式 PI_SHELL_IDLE_MS 的 timed 策略才按「无 SSE + 超过 idleMs」收旧引擎。
// S1：正在 streaming 的引擎不回收（关标签页也让这一轮跑完），只有超过 MAX_PIN_MS 才兜底强收。
const ENGINE_SWEEP_MS = 5000;
const engineSweep = setInterval(() => {
  try {
    const removed = pool.sweep();
    if (removed.length) log("info", "engine_swept", { ids: removed, remaining: pool.size });
    syncWakeLock();
  } catch (err) {
    log("warn", "engine_sweep_failed", { reason: err?.message });
  }
}, ENGINE_SWEEP_MS);
engineSweep.unref?.();

// ---------- SSE（03 §5 / T-05）----------
// 历史（已落盘的 entry）仍由 session/open + entries?since 补齐；这里只补**未落盘的尾巴**（S2b）：
//   - 每个引擎一份 SseTail + 自己的 seq 计数（跨引擎互不干扰 → 单引擎回放无空洞）；
//   - **只缓冲「本轮已在流式中」的内容帧**（没有客户端也要缓冲，否则断线期间的事件回来后断片）：
//     启动期/空闲期的帧、控制类帧一律不回放（v1.5 回归：首屏把启动期的 setStatus 补给了新页面）；
//   - 数据帧带 `id: <seq>`，EventSource 断线自动重连会带 Last-Event-ID；
//   - message_end 是落盘点 → 该帧广播后清空缓冲、baseSeq = 该帧 seq（此后内容走 entries）；
//   - 会话身份变了（switch_session / new_session / 引擎重启）→ resetSseTail：
//     上一会话的未落盘帧绝不能补给新会话（S2b 风险 2）；
//   - adopt（孤儿接管）**不清尾巴**：接管前后是同一个会话文件，尾巴就是「这一轮还在后台跑」的内容，
//     清掉等于把「回到页面还能接着看」抹掉（bgUi A8）；上面三条已经把「尾巴必属于当前会话」这条不变量守住了。
//   - 连接时先发 `resume` 控制帧（{from,to,truncated}），再按 seq 回放，最后发 bridge_state 快照。
// 15s 心跳注释行（: ping）防代理/浏览器空闲超时。

const SSE_HEARTBEAT_MS = 15000;
const sseClients = new Set(); // 全部连接（日志/关闭用）；按引擎分组在 engine.extra.sseClients
// 尾巴缓冲字节上限（设计 §5.2）：PI_SHELL_TAIL_MAX_BYTES 可覆盖，默认 2MB
const TAIL_MAX_BYTES = (() => {
  const raw = Number(process.env.PI_SHELL_TAIL_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_BYTES;
})();

/** 该引擎的尾巴缓冲（懒建，挂在 extra 上；引擎重启/切工作区不换 engine 对象，seq 与缓冲延续） */
function sseTailOf(engine) {
  const extra = engine.extra ?? (engine.extra = {});
  if (!extra.sseTail) extra.sseTail = new SseTail({ maxBytes: TAIL_MAX_BYTES });
  return extra.sseTail;
}

/**
 * 会话身份变了（switch_session / new_session / 引擎重启）→ 清空尾巴、落点 = 当前 seq。
 * 不清就会把上一会话「还没落盘」的帧补给新会话（S2b 风险 2）：内容串台、控制帧乱弹。
 * 注意：adopt 不走这里 —— 接管前后是同一个会话，尾巴就是本轮正在跑的内容（见文件头注释）。
 */
function resetSseTail(engine, reason) {
  if (!engine) return;
  const baseSeq = Number(engine.extra?.sseSeq ?? 0);
  sseTailOf(engine).reset(baseSeq);
  log("info", "sse_tail_reset", { engine: engine.id, reason, baseSeq });
}

/**
 * 控制类帧：不进尾巴缓冲（也就不会被回放）。
 * 理由：首屏/重连时重新回放「启动期的 setStatus/setWidget/notify、旧状态快照、旧接管回执」
 * 会把当时的一次性 UI 状态强加到新页面上（firstLoad B1/B4 回归：首屏冒出 ext-status 浮层）。
 * 这些帧在建立连接时本来就会重新生成（快照/回执），回放旧值只会更错。
 */
const CONTROL_FRAME_TYPES = new Set([
  "extension_ui_request", // setStatus / setWidget / notify 等扩展 UI 指令
  "bridge_state", // 状态快照：每次连接都会现发一帧新的
  "resync", // 「请前端重载」控制帧
  "session_attached", // 接管回执（只对当时那次请求有意义）
  "session_attach_failed",
  "rpc_reconciled", // 迟到回执对账结果：只对当时那次请求有意义，不入回放
]);

/**
 * 这一帧该不该进尾巴缓冲。两条缺一不可：
 *   1) 引擎当前在 streaming —— 本轮已经开始；启动期/回合结束后产生的帧不属于「未落盘的尾巴」；
 *   2) 不是控制类帧 —— 控制帧一旦回放就会污染新页面（见 CONTROL_FRAME_TYPES）。
 */
function shouldBufferFrame(engine, frame) {
  if (!engine || engine.state !== "streaming") return false;
  return !CONTROL_FRAME_TYPES.has(frame?.type);
}

/** 该引擎的下一个 SSE seq（单调递增；连接快照与广播共用同一计数器） */
function nextSseSeq(engine) {
  const extra = engine.extra ?? (engine.extra = {});
  extra.sseSeq = Number(extra.sseSeq ?? 0) + 1;
  return extra.sseSeq;
}

function sseWrite(res, payload) {
  try {
    const seq = Number(payload?.seq);
    const id = Number.isFinite(seq) ? `id: ${seq}\n` : ""; // EventSource 用 id 行填 Last-Event-ID
    res.write(`${id}data: ${JSON.stringify(payload)}\n\n`);
  } catch (err) {
    log("warn", "sse_write_failed", { reason: err?.code || err?.message });
  }
}

/**
 * 只播给「这条引擎自己的」SSE 连接（标签页互不串流）；帧里带 engine = 客户端标识。
 * 只有「本轮流式中的内容帧」进尾巴缓冲（见 shouldBufferFrame）——断线期间产生的内容靠它补齐；
 * 控制帧/启动期帧照样广播（在线客户端看得到），但**不入缓冲、重连不回放**。返回该帧（含 seq）。
 */
function broadcast(engine, payload) {
  if (!engine) return null;
  const seq = nextSseSeq(engine);
  const frame = { seq, engine: engine.owner ?? engine.id, ...payload };
  if (shouldBufferFrame(engine, frame)) sseTailOf(engine).push({ seq, payload: frame });
  const clients = engine?.extra?.sseClients;
  if (clients) for (const res of clients) sseWrite(res, frame);
  return frame;
}

// ---------- 本轮改动快照（PIX-4）----------
// 根目录在仓库内 backups/（.gitignore 已忽略），可用 PI_SHELL_TURN_SNAPSHOTS 覆盖（测试隔离）。
const TURN_SNAPSHOT_ROOT = path.resolve(
  process.env.PI_SHELL_TURN_SNAPSHOTS || path.join(PROJECT_ROOT, "backups", "turn-snapshots"),
);
const turnChanges = new TurnChanges({
  root: TURN_SNAPSHOT_ROOT,
  getCwd: (engine) => engine?.extra?.cwd ?? primaryCwd(),
  broadcast: (engine, payload) => broadcast(engine, payload),
  log,
});
// 启动清理：每个会话只留最近 20 轮（失败不影响启动）
turnChanges.cleanupAll().catch(() => {});

const heartbeat = setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(": ping\n\n");
    } catch {
      sseClients.delete(res);
    }
  }
}, SSE_HEARTBEAT_MS);
heartbeat.unref?.();

function sessionInfo(engine) {
  const st = engine?.rpc?.lastGetState ?? null;
  return {
    sessionId: st?.sessionId ?? null,
    model: st?.model ? { provider: st.model.provider, id: st.model.id, name: st.model.name ?? null } : null,
    thinkingLevel: st?.thinkingLevel ?? null,
  };
}

/**
 * #86：引擎活动事实（`lastActivityAt` / `silentMs` / `pending`）。
 * 前端只翻译、不做因果推断：这三个字段就是「引擎最近有没有动、桥上还有几个请求在飞」的原样事实。
 * 没有活动时用握手时刻（starting 阶段也算「刚动过」）；连 rpc 都没有（未启动）→ null（= 不知道）。
 */
function engineActivity(engine, now = Date.now()) {
  const rpc = engine?.rpc ?? null;
  const last = Number(rpc?.lastActivityAt ?? rpc?.handshakeStartedAt ?? 0) || 0;
  return {
    lastActivityAt: last || null,
    silentMs: last ? Math.max(0, now - last) : null,
    pending: rpc?._pending?.size ?? 0,
  };
}

/** #86：给 /api/health 的每列行补上活动事实（行 shape 不变，只加字段） */
function withEngineActivity(rows, now = Date.now()) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({ ...row, ...engineActivity(pool.get(row?.id), now) }));
}

/** 一条引擎的 health.pi 形状（与改造前字段完全一致，多引擎只是重复了多份） */
function piHealth(engine) {
  const snap = engine?.rpc?.snapshot?.() ?? { pid: null, state: "failed" };
  return {
    version: PI?.version ?? null,
    pid: snap.pid,
    state: snap.state,
    // #64：慢启动对用户可见（state 仍是 starting，不新增枚举值）——「正在启动 / 已等多久」
    starting: snap.starting === true,
    startingMs: snap.startingMs ?? 0,
    cwd: engine?.extra?.cwd ?? INITIAL_CWD,
    mcp: [...(engine?.mcp ?? [])],
  };
}

// ---------- 响应辅助 ----------

function baseHeaders(extra) {
  return { "Content-Security-Policy": CSP, ...extra };
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(
    status,
    baseHeaders({ "Content-Type": "application/json; charset=utf-8", "Content-Length": payload.length }),
  );
  res.end(payload);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } }); // 03 §5：不透出堆栈
}

// 03 §5：错误码 ↔ HTTP 状态（7 项，一一对应）
const HTTP_STATUS = {
  BAD_REQUEST: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PI_ERROR: 502,
  PI_NOT_READY: 503,
  TIMEOUT: 504,
};

function sendRpcError(res, err) {
  const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
  const message = err?.message || "pi 请求失败";
  log("warn", "api_error", { code, status: HTTP_STATUS[code], reason: message });
  sendError(res, HTTP_STATUS[code], code, message);
}

const MAX_BODY_BYTES = 8 * 1024 * 1024; // 与 JSONL 单行上限同量级；文件注入上限 200KB 由前端保证

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("请求体过大"), { code: "BAD_REQUEST" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => reject(Object.assign(err, { code: "BAD_REQUEST" })));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        const value = JSON.parse(text);
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          return reject(Object.assign(new Error("请求体必须是 JSON 对象"), { code: "BAD_REQUEST" }));
        }
        resolve(value);
      } catch {
        reject(Object.assign(new Error("请求体不是合法 JSON"), { code: "BAD_REQUEST" }));
      }
    });
  });
}

function sendText(res, status, text) {
  const payload = Buffer.from(text, "utf8");
  res.writeHead(
    status,
    baseHeaders({ "Content-Type": "text/plain; charset=utf-8", "Content-Length": payload.length }),
  );
  res.end(payload);
}

// ---------- /api/health（03 §5）----------
// 向后兼容：pi.* 仍是「主引擎」的快照（带 client 标识时优先该标签页自己的引擎）；
// 新增 engines/engineCount/maxEngines，供前端/验收脚本看并行现状。

function healthBody(clientId) {
  const self = clientId ? pool.find(clientId) : null;
  const primary = self ?? pool.get(DEFAULT_CLIENT) ?? pool.list()[0] ?? bootstrapEngine;
  return {
    ok: true,
    // 向后兼容：字符串形式（默认 "127.0.0.1"；Tailscale 时 "127.0.0.1,100.x.y.z"）。
    // 新字段：hosts 数组 + bindKind，便于 UI/脚本判定双栈。
    bind: HOSTS.join(","),
    hosts: HOSTS,
    bindKind: BIND.kind,
    pi: piHealth(primary),
    engines: withEngineActivity(pool.snapshot()),
    engineCount: pool.size,
    maxEngines: MAX_ENGINES,
    wakeLock: wakeLock.status(),
    mcp: {
      default: [...mcpShell.config.default],
      rules: mcpShell.config.rules.length,
      configPath: MCP_CONFIG_PATH,
    },
  };
}

// ---------- 静态文件（仅 web/；禁目录列表；穿越 403）----------

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    sendError(res, 400, "BAD_REQUEST", "malformed path");
    return;
  }
  if (rel.includes("\0")) {
    sendError(res, 400, "BAD_REQUEST", "malformed path");
    return;
  }

  const requested = rel.replace(/^\/+/, "");
  const resolved =
    requested === "" ? path.join(WEB_ROOT, "index.html") : path.resolve(WEB_ROOT, requested);

  // 越界（含 ..、绝对路径、盘符）一律不放行
  if (resolved !== WEB_ROOT && !resolved.startsWith(WEB_ROOT + path.sep)) {
    log("warn", "static_forbidden", { path: pathname });
    sendError(res, 403, "FORBIDDEN", "path outside web root");
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(resolved);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      sendError(res, 404, "NOT_FOUND", "no such file");
      return;
    }
    log("error", "static_stat_failed", { reason: err?.code || err?.message });
    sendError(res, 500, "PI_ERROR", "static read failed");
    return;
  }

  // 符号链接 / junction 逃逸：解析后的真实路径必须仍在 web/ 内
  let realPath;
  let realRoot;
  try {
    realPath = await fsp.realpath(resolved);
    realRoot = await fsp.realpath(WEB_ROOT);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      sendError(res, 404, "NOT_FOUND", "no such file");
      return;
    }
    log("error", "static_realpath_failed", { reason: err?.code || err?.message });
    sendError(res, 500, "PI_ERROR", "static read failed");
    return;
  }
  if (realPath !== realRoot && !realPath.startsWith(realRoot + path.sep)) {
    log("warn", "static_forbidden", { path: pathname, reason: "symlink escape" });
    sendError(res, 403, "FORBIDDEN", "path outside web root");
    return;
  }

  if (stat.isDirectory()) {
    // 禁止目录列表：仅根目录回落到 index.html
    if (resolved === WEB_ROOT) {
      await sendFile(res, path.join(WEB_ROOT, "index.html"));
      return;
    }
    sendError(res, 404, "NOT_FOUND", "no such file");
    return;
  }

  await sendFile(res, resolved, stat);
}

async function sendFile(res, filePath, stat) {
  let data;
  try {
    data = await fsp.readFile(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      sendError(res, 404, "NOT_FOUND", "no such file");
      return;
    }
    log("error", "static_read_failed", { reason: err?.code || err?.message });
    sendError(res, 500, "PI_ERROR", "static read failed");
    return;
  }
  const type = MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, baseHeaders({ "Content-Type": type, "Content-Length": data.length }));
  if (res.req?.method === "HEAD") {
    res.end();
    return;
  }
  res.end(data);
}

// ---------- /api/events（SSE）----------

/** 回放起点：?since= 优先，其次 EventSource 自动带的 Last-Event-ID；都没有 → undefined（只回放未落盘尾巴） */
function readSinceSeq(req) {
  const candidates = [];
  try {
    candidates.push(new URL(req.url || "/", `http://${HOST}:${PORT}`).searchParams.get("since"));
  } catch {
    candidates.push(null);
  }
  candidates.push(req.headers?.["last-event-id"]);
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === "") continue;
    const seq = Number(raw);
    if (Number.isFinite(seq) && seq >= 0) return seq;
  }
  return undefined;
}

function openEventStream(req, res, engine) {
  if (!engine) {
    sendError(res, 503, "PI_NOT_READY", "pi 引擎不可用");
    return;
  }
  res.writeHead(
    200,
    baseHeaders({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    }),
  );
  res.flushHeaders?.();
  res.write("retry: 1000\n\n");
  res.write(": connected\n\n");
  engine.extra.sseClients.add(res);
  sseClients.add(res);
  engine.touch();
  engine.extra.noClientSince = 0;

  // S2b：先 resume（控制帧，无 id、不进回放窗口）再回放，二者都同步写完，不与新广播交错
  const since = readSinceSeq(req);
  const tail = sseTailOf(engine);
  const window = tail.since(since);
  sseWrite(res, {
    type: "resume",
    engine: engine.owner ?? engine.id,
    from: window.from,
    to: window.to,
    truncated: window.truncated,
  });
  for (const buffered of window.frames) sseWrite(res, buffered.payload);
  if (window.frames.length > 0) {
    log("info", "sse_replay", {
      engine: engine.id,
      since: since ?? null,
      from: window.from,
      to: window.to,
      frames: window.frames.length,
      truncated: window.truncated,
    });
  }

  // 连接时再发一帧快照：页面初始化即可拿到当前 state/session/model（不改 HTTP 契约，仅 SSE 帧）
  // 放在回放之后：seq 比回放帧新，客户端顺序应用不会回退状态。
  const snapshot = {
    seq: nextSseSeq(engine),
    engine: engine.owner ?? engine.id,
    type: "bridge_state",
    pi: piHealth(engine),
    from: null,
    to: engine.rpc?.state ?? "not_started",
    session: sessionInfo(engine),
  };
  // 快照不入缓冲：它是控制帧（每次连接现发），回放旧快照只会把过时状态补给下一页面
  sseWrite(res, snapshot);

  // #70：既有状态灯一次性补给本连接（控制帧不进广播/不进缓冲，所以上面那条快照里没有）；
  // 顺序必须在 bridge_state 之后 —— 前端收到「引擎 pid 变了」的 bridge_state 会先清灯，
  // 快照帧后到才能立住。只写给该连接：别的标签页不需要其它引擎的灯。
  for (const frame of snapshotFrames(engine.extra?.extStatuses)) {
    sseWrite(res, { seq: nextSseSeq(engine), engine: engine.owner ?? engine.id, ...frame });
  }

  log("info", "sse_open", { engine: engine.id, clients: sseClients.size });

  // #70：连接建立时探一次活（引擎假活：机器睡眠恢复后管道已断，桥里还是 streaming）
  void probeEngineResponsive(engine);

  const cleanup = () => {
    const dropped = engine.extra.sseClients.delete(res) || sseClients.delete(res);
    sseClients.delete(res);
    if (dropped) {
      engine.extra.noClientSince = Date.now();
      log("info", "sse_close", { engine: engine.id, clients: sseClients.size });
    }
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
}

// ---------- /api/sessions（T-06）----------

// ---------- /api/sessions/title（#49 会话自定义标题）----------
// 不改 .jsonl（pi 拥有会话文件）；标题落在桥自己的 sidecar（titles.mjs）。
// 校验口径与 session-delete 一致：file 必须在合法会话根内（403），否则 404；title >120 字 → 400。

async function handleSessionTitle(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  const rawFile = typeof body?.file === "string" ? body.file.trim() : "";
  if (!rawFile) return sendError(res, 400, "BAD_REQUEST", "file 必填");
  if (typeof body?.title !== "string") return sendError(res, 400, "BAD_REQUEST", "title 必填（空串表示清空恢复默认）");
  const trimmed = body.title.trim();
  if (trimmed.length > TITLE_MAX_CHARS) {
    return sendError(res, 400, "BAD_REQUEST", `标题超过 ${TITLE_MAX_CHARS} 字（${trimmed.length}）`);
  }

  const roots = [SCAN_DIR, AGENT_SESSIONS_DIR].filter(Boolean).map((root) => path.resolve(root));
  const abs = path.isAbsolute(rawFile) ? path.resolve(rawFile) : path.resolve(SCAN_DIR || roots[0] || process.cwd(), rawFile);
  const owner = roots.find((root) => isInside(abs, root));
  if (!owner) return sendError(res, 403, "FORBIDDEN", "只能重命名会话目录内的文件");

  let real;
  try {
    real = await fsp.realpath(abs);
  } catch {
    return sendError(res, 404, "NOT_FOUND", "会话文件不存在");
  }
  const ownerReal = await fsp.realpath(owner).catch(() => owner);
  if (!isInside(real, ownerReal)) return sendError(res, 403, "FORBIDDEN", "会话文件不在会话根内（符号链接逃逸）");
  let st = null;
  try {
    st = await fsp.stat(real);
  } catch {
    return sendError(res, 404, "NOT_FOUND", "会话文件不存在");
  }
  if (!st.isFile()) return sendError(res, 400, "BAD_REQUEST", "file 必须指向会话文件");

  const key = titleKeyOf(real);
  try {
    if (trimmed) titleStore.set(key, trimmed);
    else titleStore.delete(key);
  } catch (err) {
    return sendError(res, 400, "BAD_REQUEST", err?.message || "标题不合法");
  }
  await titleStore.flush();

  // defaultTitle：自动摘要（接口返回给前端做「清空后显示什么」的真相，不靠前端猜）
  let summary = null;
  try {
    summary = await sessionIndex.summaryOf(real, { dirName: path.basename(path.dirname(real)), relKey: key });
  } catch (err) {
    log("warn", "title_summary_failed", { file: real, reason: err?.code || err?.message });
  }
  const defaultTitle = typeof summary?.defaultTitle === "string" ? summary.defaultTitle : (summary?.title ?? "");
  const customTitle = titleStore.get(key);
  log("info", "session_title_set", { file: real, key, custom: customTitle, cleared: !trimmed });
  sendJson(res, 200, { ok: true, file: real, customTitle, defaultTitle, title: customTitle || defaultTitle });
}

async function handleSessions(req, res, clientId) {
  let q = "";
  let include = new Set();
  try {
    const params = new URL(req.url || "/", `http://${HOST}:${PORT}`).searchParams;
    q = params.get("q") || "";
    include = new Set(
      String(params.get("include") || "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
    );
  } catch {
    q = "";
  }
  try {
    // attached 只认「调用方自己引擎」的当前会话（get_state.sessionId）；其余 unknown（约定值）
    const caller = clientId ? pool.find(clientId) : null;
    const single = pool.list().length === 1 ? pool.list()[0] : null;
    const currentSessionId = (caller ?? single)?.sessionId ?? null;
    const result = await sessionIndex.list({ q, currentSessionId });
    // 默认不返回 test（测试/探针会话不污染列表）；?include=test 才返回
    if (!include.has("test")) {
      result.groups = result.groups
        .map((group) => {
          const sessions = group.sessions.filter((session) => session.origin !== "test");
          const origins = [...new Set(sessions.map((session) => session.origin))];
          return { ...group, origin: origins.length === 1 ? origins[0] : "mixed", sessions };
        })
        .filter((group) => group.sessions.length > 0);
      result.stats.dirs = result.groups.length;
    }
    await originStore.flush(); // 本轮新判定的记录立刻落盘（证据脚本会读 sidecar）
    sendJson(res, 200, result);
  } catch (err) {
    // 单个文件/目录读失败已在 list() 内降级为 warnings；到这里才是真异常
    log("error", "sessions_list_failed", { reason: err?.code || err?.message });
    sendError(res, 502, "PI_ERROR", "会话索引读取失败");
  }
}

// ---------- /api/session/fork · clone · tree（T-16）----------

/** fork/clone 之后：缓存失效 + 广播状态（列表能立刻看到新会话） */
function afterBranchChange(engine, sessionId, sessionFile) {
  sessionIndex.invalidate();
  engine.extra.claim = sessionFile ?? null;
  // fork/clone 出来的是新会话文件：记忆也跟着换（否着重连会切回分叉前的旧会话）
  noteSessionForEngine(engine, engine.rpc?.lastGetState ?? { sessionFile }, engine.extra.cwd);
  broadcast(engine, { type: "bridge_state", pi: piHealth(engine), from: null, to: engine.rpc?.state ?? "idle", session: sessionInfo(engine) });
  log("info", "session_branched", { engine: engine.id, sessionId: sessionId ?? null, file: sessionFile ?? null });
}

async function handleFork(engine, req, res) {
  const rpc = engine.rpc;
  if (!rpc) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  const entryId = body?.entryId;
  if (typeof entryId !== "string" || !entryId) return sendError(res, 400, "BAD_REQUEST", "entryId 必填");
  try {
    const data = await rpc.request("fork", { entryId });
    if (data?.cancelled === true) return sendJson(res, 200, { cancelled: true });
    const state = await rpc.request("get_state");
    rpc.noteGetState(state);
    afterBranchChange(engine, state?.sessionId, state?.sessionFile);
    sendJson(res, 200, { cancelled: false, text: data?.text ?? "", sessionId: state?.sessionId ?? null, sessionFile: state?.sessionFile ?? null });
  } catch (err) {
    sendRpcError(res, err);
  }
}

async function handleClone(engine, res) {
  const rpc = engine.rpc;
  if (!rpc) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  try {
    const data = await rpc.request("clone");
    if (data?.cancelled === true) return sendJson(res, 200, { cancelled: true });
    const state = await rpc.request("get_state");
    rpc.noteGetState(state);
    afterBranchChange(engine, state?.sessionId, state?.sessionFile);
    sendJson(res, 200, { cancelled: false, sessionId: state?.sessionId ?? null, sessionFile: state?.sessionFile ?? null });
  } catch (err) {
    sendRpcError(res, err);
  }
}

async function handleTree(ctx, res) {
  const engine = ctx.engine;
  const rpc = engine.rpc;
  if (!rpc) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  try {
    const data = await rpc.request("get_tree");
    // #51：带上当前列的 cwd / 项目名（面板头部显式展示「你在看哪个项目」）；树节点字段不变
    sendJson(res, 200, { tree: data?.tree ?? [], leafId: data?.leafId ?? null, cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) {
    sendRpcError(res, err);
  }
}

// ---------- /api/turn-changes（PIX-4）：本轮改动的文件快照 ----------

/** GET /api/turn-changes?session=<id>&turn=<n>；turn 省略 = 当前/最近一轮 */
async function handleTurnChanges(req, res, ctx) {
  const sessionId = queryParam(req, "session") || null;
  const turnRaw = queryParam(req, "turn");
  const turn = /^\d+$/.test(turnRaw) ? Number.parseInt(turnRaw, 10) : null;
  // 只读端点：不新建引擎（没有引擎就没有内存态，磁盘 meta 仍可读）
  try {
    const data = await turnChanges.read({ engine: ctx.engine, sessionId, turn });
    sendJson(res, 200, { ...data, cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) {
    log("warn", "turn_changes_read_failed", { reason: err?.message });
    sendError(res, 502, "PI_ERROR", err?.message || "读取本轮改动失败");
  }
}

// ---------- /api/git/diff（T-18）· /api/stats（T-19）----------

async function handleGitDiff(req, res, ctx) {
  // F-12：只允许对「当前列工作区根」或「当前已附着会话文件的 cwd」取 diff，其余一律 403
  let cwd;
  try {
    cwd = await resolveDiffCwd(queryParam(req, "cwd"), ctx);
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "BAD_REQUEST";
    log("warn", "git_diff_denied", { code, reason: err?.message });
    sendError(res, HTTP_STATUS[code], code, err?.message || "cwd 不合法");
    return;
  }
  try {
    const result = await gitReadOnly.diff(cwd);
    // 非 git 仓库 → {available:false}；cwd 为实际取 diff 的目录（#51：不再写死主引擎）
    sendJson(res, 200, { ...result, cwd, projectName: path.basename(cwd) });
  } catch (err) {
    // 5s 超时 → TIMEOUT（504），其它 → PI_ERROR（502）
    const code = err?.code === "TIMEOUT" ? "TIMEOUT" : err?.code && HTTP_STATUS[err.code] ? err.code : "PI_ERROR";
    sendError(res, HTTP_STATUS[code], code, err?.message || "git 读取失败");
  }
}

// Windows 下路径大小写不敏感（C:\Users 与 c:\users 是同一目录）
function samePath(a, b) {
  if (!a || !b) return false;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** 当前已附着会话文件的 cwd（读不到 / 无会话 → null）；多引擎时把每条都算上 */
async function attachedSessionCwds() {
  const out = [];
  for (const engine of pool.list()) {
    const file = engine.sessionFile;
    if (!file) continue;
    try {
      const cwd = await readSessionCwd(path.resolve(file));
      if (typeof cwd === "string" && cwd) out.push(path.resolve(cwd));
    } catch {}
  }
  return out;
}

/**
 * 白名单：当前列引擎 cwd / 任一引擎 cwd / 任一已附着会话 cwd（path.resolve + 不区分大小写）；
 * 其余 → FORBIDDEN。未传 cwd → 当前列的引擎 cwd（#51：不再写死 primaryCwd）。
 */
async function resolveDiffCwd(raw, ctx) {
  const fallback = ctx?.cwd || primaryCwd();
  const requested = String(raw ?? "").trim();
  if (!requested) return fallback;
  const target = path.resolve(requested); // 相对路径也在这里归一，再参与白名单比较
  // 白名单两侧都要 path.resolve：会话 header 的 cwd 由 pi 原样写入（常见正斜杠 C:/a/b），
  // primaryCwd() 直接返回 engine.extra.cwd → 与 ?cwd= 归一后的 C:\a\b 字符串不等 →
  // 引擎重启窗口（sessionFile 尚未回填）会被误判 403。
  const engineCwds = pool.list().map((engine) => engine?.extra?.cwd).filter(Boolean);
  const allowed = [fallback, primaryCwd(), ...engineCwds, ...(await attachedSessionCwds())].map((candidate) =>
    path.resolve(candidate),
  );
  if (allowed.some((candidate) => samePath(target, candidate))) return target;
  throw Object.assign(new Error(`不允许读取该目录的 git 差异：${target}`), { code: "FORBIDDEN" });
}

async function handleStats(ctx, res) {
  const rpc = ctx.engine?.rpc;
  if (!rpc) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  try {
    const data = await rpc.request("get_session_stats");
    // 原样透传（F-14：不自造复算）；只附加当前列的 cwd / 项目名
    sendJson(res, 200, { ...(data ?? {}), cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) {
    sendRpcError(res, err);
  }
}

// ---------- /api/files · /api/file（T-17）----------

function queryParam(req, name) {
  try {
    return new URL(req.url || "/", `http://${HOST}:${PORT}`).searchParams.get(name) ?? "";
  } catch {
    return "";
  }
}

// ---------- /api/fs/dirs · /api/fs/pick-dir（#50 双轨目录选择）----------
// 轨 1：内置目录浏览器（纯 HTTP，手机/Tailscale 也能用，但 nativePickerAvailable=false）；
// 轨 2：本机 Windows 原生弹窗（**只允许本机回环请求**，远程触发本机桌面弹窗 = 骚扰+钓鱼面）。
// 测试钩子：PI_SHELL_PICK_DIR_FAKE=cancel|<path> 时用 stub 代替系统弹窗（单测绝不弹真窗口）。
const PICK_DIR_FAKE = (process.env.PI_SHELL_PICK_DIR_FAKE || "").trim();
const dirPicker = new DirPicker({
  ...(PICK_DIR_FAKE
    ? { impl: async () => ({ cancelled: PICK_DIR_FAKE === "cancel", path: PICK_DIR_FAKE === "cancel" ? null : PICK_DIR_FAKE }) }
    : {}),
  timeoutMs: NATIVE_PICK_TIMEOUT_MS,
  log,
});

async function handleFsDirs(req, res) {
  try {
    const remoteAddress = req.socket?.remoteAddress;
    const result = await listDirs({
      dir: queryParam(req, "path"),
      homedir: os.homedir(),
      pickerAvailable: nativePickerAvailable({ platform: process.platform, remoteAddress }),
    });
    sendJson(res, 200, result);
  } catch (err) {
    const status = err?.status || HTTP_STATUS[err?.code] || 502;
    sendError(res, status, err?.code || "PI_ERROR", err?.message || "目录读取失败");
  }
}

async function handleFsPickDir(req, res) {
  const remoteAddress = req.socket?.remoteAddress;
  if (process.platform !== "win32") {
    return sendError(res, 501, "NOT_SUPPORTED", "当前系统不支持原生文件夹选择");
  }
  if (!nativePickerAvailable({ platform: process.platform, remoteAddress })) {
    log("warn", "dir_pick_remote_denied", { remote: remoteAddress ?? null });
    return sendError(res, 403, "FORBIDDEN", "只允许本机操作：远程请求不能打开本机文件夹窗口");
  }
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    body = {}; // body 可选（只用 initialDir）；解析失败也走默认值，不当机
  }
  const initialDir = typeof body?.initialDir === "string" ? body.initialDir : "";
  try {
    const result = await dirPicker.pick({ initialDir });
    sendJson(res, 200, { ok: true, cancelled: !!result.cancelled, path: result.path ?? null });
  } catch (err) {
    const status = err?.status || HTTP_STATUS[err?.code] || 502;
    sendError(res, status, err?.code || "PI_ERROR", err?.message || "文件夹窗口失败");
  }
}

async function handleFiles(req, res, ctx) {
  try {
    const result = await workspaceFilesFor(ctx.cwd).list(queryParam(req, "path"));
    // #51：显式告诉前端 / 调用方「这是哪个项目的文件」（零破坏原有字段）
    sendJson(res, 200, { ...result, cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    sendError(res, HTTP_STATUS[code], code, err.message);
  }
}

async function handleFile(req, res, ctx) {
  try {
    const result = await workspaceFilesFor(ctx.cwd).read(queryParam(req, "path"));
    sendJson(res, 200, { ...result, cwd: ctx.cwd, projectName: ctx.projectName });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    sendError(res, HTTP_STATUS[code], code, err.message);
  }
}

// ---------- /api/plan（v1.6 计划协议，见 docs/design/v1.6-plan-protocol.md §2.1）----------
// 只读：沙箱白名单（cwd 子树 / <agentDir>/plans / ~/.claude/plans），realpath 归一后再判，
// 只允许 .md/.markdown/.txt，单文件 ≤2MiB。越界 → 403 PLAN_PATH_FORBIDDEN；超限 → 413 PLAN_TOO_LARGE；
// 不存在 → 200 {exists:false}（前端渲染「文件缺失」态，不是错误弹窗）。

const PLAN_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const PLAN_EXTS = new Set([".md", ".markdown", ".txt"]);

function planErr(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Windows 下大小写不敏感：比较前统一小写 */
function pathKey(p) {
  return process.platform === "win32" ? String(p).toLowerCase() : String(p);
}

function pathInside(child, root) {
  if (!child || !root) return false;
  const a = pathKey(child);
  const b = pathKey(root);
  return a === b || a.startsWith(b + path.sep);
}

/**
 * realpath 归一；目标不存在时用「父目录 realpath + 文件名」兜底——
 * 这样「父目录是符号链接、文件还没写」的逃逸也照样挡得住。
 */
async function realTargetOrNull(abs) {
  try {
    return await fsp.realpath(abs);
  } catch {}
  const parentReal = await fsp.realpath(path.dirname(abs)).catch(() => null);
  return parentReal ? path.join(parentReal, path.basename(abs)) : null;
}

/** 计划文件白名单根（已尽量 realpath 归一；不存在的根用字面量比较） */
async function planRoots(cwdAbs) {
  const literal = [cwdAbs, path.join(AGENT_DIR, "plans"), path.join(os.homedir(), ".claude", "plans")];
  const out = [];
  for (const root of literal) {
    const real = await fsp.realpath(root).catch(() => null);
    out.push(real || path.resolve(root));
  }
  return out;
}

/** 首个 "# " 标题，无则文件名去扩展名 */
function planTitle(content, real) {
  const match = /^#[ \t]+(.+?)[ \t]*$/m.exec(content);
  if (match) return match[1];
  return path.basename(real).replace(/\.[^.]+$/, "");
}

/** 读计划文件：返回协议 §2.1 的响应体；越界/超限抛错（code 即错误码） */
async function readPlanFile({ cwd, rawPath }) {
  if (typeof rawPath !== "string" || !rawPath.trim()) throw planErr("BAD_REQUEST", "path 必填");
  if (rawPath.includes("\0")) throw planErr("BAD_REQUEST", "路径含非法字符");

  const cwdAbs = path.resolve(cwd);
  const abs = path.resolve(cwdAbs, rawPath); // 相对 → 按 engine.cwd 解析；绝对 → 原样
  const ext = path.extname(abs).toLowerCase();
  if (!PLAN_EXTS.has(ext)) throw planErr("PLAN_PATH_FORBIDDEN", `计划文件只允许 .md/.markdown/.txt（${ext || "无扩展名"}）`);

  const real = (await realTargetOrNull(abs)) || abs;
  const roots = await planRoots(cwdAbs);
  if (!roots.some((root) => pathInside(real, root))) {
    throw planErr("PLAN_PATH_FORBIDDEN", "路径越出计划白名单（cwd / <agentDir>/plans / ~/.claude/plans）");
  }

  const cwdReal = (await fsp.realpath(cwdAbs).catch(() => null)) || cwdAbs;
  const rel = path.relative(cwdReal, real);
  const relPath = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : null;

  let stat = null;
  try {
    stat = await fsp.stat(real);
  } catch {}
  if (!stat) return { path: real, relPath, title: planTitle("", real), exists: false };
  if (!stat.isFile()) throw planErr("PLAN_PATH_FORBIDDEN", "不是文件");
  if (stat.size > PLAN_MAX_BYTES) throw planErr("PLAN_TOO_LARGE", `计划文件超过 2 MiB（${stat.size} 字节）`);

  const content = await fsp.readFile(real, "utf8");
  return {
    path: real,
    relPath,
    title: planTitle(content, real),
    content,
    bytes: stat.size,
    mtimeMs: stat.mtimeMs,
    exists: true,
  };
}

/** GET /api/plan?path=：cwd 取调用方那一列的引擎（#51：显式 client 未绑定 → 409，不回落主引擎） */
async function handlePlan(req, res, ctx) {
  const cwd = ctx.cwd;
  try {
    const body = await readPlanFile({ cwd, rawPath: queryParam(req, "path") });
    sendJson(res, 200, { ...body, cwd, projectName: ctx.projectName });
  } catch (err) {
    const code = err?.code;
    const status = code === "PLAN_TOO_LARGE" ? 413 : code === "PLAN_PATH_FORBIDDEN" ? 403 : HTTP_STATUS[code] || 400;
    if (status === 403) log("warn", "plan_denied", { code, reason: err?.message });
    sendError(res, status, code || "BAD_REQUEST", err?.message || "读取计划失败");
  }
}

// ---------- /api/workspace（T-15）----------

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

async function handleWorkspace(engine, req, res) {
  const rpc0 = engine.rpc;
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  let nextCwd;
  try {
    nextCwd = await resolveProjectDir(body?.cwd);
  } catch (err) {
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
    engine.extra.claim = null; // 新工作区 = 新空会话，旧会话不再被本引擎占用
    forgetRememberedSession(engine.owner ?? engine.id, "workspace-switch"); // 新空会话：不再恢复旧会话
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

// ---------- /api/mcp/state + /api/mcp/config（MCP 按需）----------

/** UI 渲染用：有哪些 server 可选 + 默认名单 + cwd 规则 + 当前引擎实际带的名字 + 本项目记忆 */
function mcpStateBody(clientId) {
  const engine = clientId ? pool.find(clientId) : null;
  const available = listAvailableServers(PI?.agentDir ?? AGENT_DIR);
  // #63：该项目记住的名单（没有记录 ≠ 记住空名单，用 remembered 区分）
  const projectCwd = engine?.extra?.cwd ?? null;
  const remembered = projectCwd ? mcpProjects.get(projectCwd) : null;
  return {
    ok: true,
    available: available.servers,
    default: [...mcpShell.config.default],
    rules: mcpShell.config.rules.map((rule) => ({ cwd: rule.cwd, servers: [...rule.servers] })),
    current: engine ? [...engine.mcp] : null,
    project: {
      cwd: projectCwd,
      servers: remembered ? [...remembered.servers] : [],
      remembered: Boolean(remembered),
    },
    configPath: MCP_CONFIG_PATH,
    configExists: mcpShell.exists,
    error: mcpShell.error || available.error || null,
  };
}

/** 写配置：只接受 default / rules（部分更新），schema 校验 + 原子写 + 立刻重载 */
async function handleMcpConfigWrite(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
    return;
  }
  const merged = {
    default: body.default !== undefined ? body.default : mcpShell.config.default,
    rules: body.rules !== undefined ? body.rules : mcpShell.config.rules,
    ...(mcpShell.config.servers ? { servers: mcpShell.config.servers } : {}),
  };
  const checked = validateShellMcpConfig(merged);
  if (!checked.ok) {
    sendError(res, 400, "BAD_REQUEST", checked.error);
    return;
  }
  try {
    writeShellMcpConfig(MCP_CONFIG_PATH, checked.config);
  } catch (err) {
    sendError(res, 500, "PI_ERROR", `写入失败：${err.message}`);
    return;
  }
  reloadMcpShell();
  log("info", "mcp_config_written", {
    path: MCP_CONFIG_PATH,
    default: checked.config.default,
    rules: checked.config.rules.length,
  });
  sendJson(res, 200, mcpStateBody(null));
}

// ---------- /api/engine/restart（MCP 按需启用）----------

/**
 * 重建一个引擎以应用新的 MCP 设置（pi 不支持进程内懒加载 MCP，只能换子进程）。
 *
 * 保持同一会话：先记住原 rpc 的 sessionFile（含 attach 中的 claim 占位），停旧进程 →
 * 用 engine.mcp 重建 rpc（参数 --no-mcp 由 createRpc 决定）→ 等 idle → switch_session 回原文件。
 * 切不回去（文件被删/扩展取消/switch 报错）→ 落新会话，响应里 sessionKept=false 让前端提示。
 */
async function handleEngineRestart(req, res, headerClient) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
    return;
  }
  const targetClient = typeof body.client === "string" && body.client.trim() ? body.client.trim() : headerClient;
  // #63：是否把本次名单记到该项目（前端勾选写死 true；资源面板「关 MCP」写死 false）
  const persist = body.persist !== false;
  // #81：按需重启（模型未加载 → 用户确认后重启本列引擎）。MCP 名单不变时默认是幂等 noop，
  // 而用户确认的意图就是「换个子进程重新加载模型」，所以给一个显式的 force（默认 false，既有调用不变）。
  const force = body.force === true;
  // 名单是 string[]（逐个勾选）；为兼容旧脚本仍接受 boolean（true = 全部可用 server）
  let desired;
  if (Array.isArray(body.mcp)) {
    if (!body.mcp.every((name) => typeof name === "string" && name.trim())) {
      sendError(res, 400, "BAD_REQUEST", "mcp 必须是 server 名数组");
      return;
    }
    desired = [...new Set(body.mcp.map((name) => name.trim()))];
  } else if (typeof body.mcp === "boolean") {
    desired = body.mcp ? listAvailableServers(PI?.agentDir ?? AGENT_DIR).servers.map((s) => s.name) : [];
  } else {
    sendError(res, 400, "BAD_REQUEST", "mcp 必填（server 名数组）");
    return;
  }
  const unknown = desired.filter((name) => !listAvailableServers(PI?.agentDir ?? AGENT_DIR).servers.some((s) => s.name === name));
  if (unknown.length) {
    sendError(res, 400, "BAD_REQUEST", `mcp.json 里没有这些 server：${unknown.join(", ")}`);
    return;
  }

  let engine;
  try {
    engine = resolveOpEngine(targetClient, { mcp: desired, tab: tabIdOf(req) });
  } catch (err) {
    if (err?.code === "CONFLICT") {
      sendError(res, err.status || 409, "CONFLICT", err.message);
      return;
    }
    log("warn", "engine_capacity_reject", { client: targetClient, count: pool.size, max: MAX_ENGINES, reason: err?.message });
    sendError(res, 503, "PI_NOT_READY", err.message);
    return;
  }
  if (!engine?.rpc) {
    sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
    return;
  }
  if (engine.extra.restarting) {
    sendError(res, 409, "CONFLICT", "引擎正在重启中");
    return;
  }
  if (engine.rpc.state === "streaming") {
    sendError(res, 409, "CONFLICT", "正在运行中：请先中止再切换 MCP");
    return;
  }

  const snapshotBody = () => ({
    ok: true,
    mcp: engine.mcp,
    engine: engine.health(),
    engines: pool.snapshot(),
    engineCount: pool.size,
    maxEngines: MAX_ENGINES,
  });

  /**
   * #63：把该引擎的 cwd + 名单写进项目记忆（决策 A：只有显式 persist 才写）。
   * 走通且 persist 为真 → 写（含 restarted:false 的幂等分支：名单已经一致也算用户的本意）。
   * 失败 / 409 / 503 一律不写（不静默降级）。
   */
  const rememberProject = (restarted) => {
    if (!persist) return false;
    const cwd = engine.extra.cwd ?? INITIAL_CWD;
    const servers = [...engine.mcp];
    const written = mcpProjects.set(cwd, servers);
    if (written) log("info", "mcp_project_memory_write", { client: targetClient, cwd, servers, restarted });
    return Boolean(written);
  };

  // 状态已经一致：不白停一次子进程（幂等）。force=true（#81 按需重启）不走这条。
  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  if (!force && sameSet(engine.mcp, desired)) {
    log("info", "engine_restart_noop", { client: targetClient, engine: engine.id, mcp: desired });
    const persisted = rememberProject(false);
    sendJson(res, 200, { ...snapshotBody(), restarted: false, sessionKept: null, sessionFile: engine.sessionFile, persisted });
    return;
  }

  const startedAt = Date.now();
  const oldPid = engine.rpc.snapshot().pid;
  const fromMcp = engine.mcp;
  const sessionFile = engine.sessionFile
    ? path.resolve(engine.sessionFile)
    : engine.extra.claim
      ? path.resolve(engine.extra.claim)
      : null;

  engine.extra.restarting = true;
  engine.extra.attachToken += 1; // 取消还在路上的接管
  attachCoordinator.reset(engine, "mcp-switch"); // 排队中的 open 目标作废（旧进程马上要停）
  engine.extra.pendingExtDialogs?.clear(); // 旧进程的对话框回执已经没有意义
  log("info", "engine_restart_start", {
    client: targetClient,
    engine: engine.id,
    from: fromMcp,
    to: desired,
    oldPid,
    sessionFile,
  });

  try {
    await engine.rpc.stop("mcp-switch");
    engine.mcp = desired;
    resetSseTail(engine, "engine-restart"); // 换进程 = 会话要重新 attach：旧尾巴不能补给新会话
    applyMcpShim(engine); // 新名单 → 新的临时 agentDir（空名单 = 清 shim + --no-mcp）
    if (sessionFile) engine.extra.claim = sessionFile; // 重建期间继续占住这个会话，避免被别的引擎抢
    engine.rpc = createRpc(engine, engine.extra.cwd);
    engine.rpc.start();
    await waitForState(engine.rpc, (r) => r.state === "idle" || r.state === "failed", 45000);
    if (engine.rpc.state !== "idle") throw new Error(`pi 未进入 idle（state=${engine.rpc.state}）`);

    // 保持同一会话：switch_session 回原文件（失败则保留 pi 新建的空会话）
    let sessionKept = false;
    let restoredFile = null;
    let sessionId = null;
    if (sessionFile && fs.existsSync(sessionFile)) {
      try {
        const switched = await engine.rpc.request("switch_session", { sessionPath: sessionFile }, { timeoutMs: 60000 });
        if (switched?.cancelled !== true) {
          const state = await engine.rpc.request("get_state");
          engine.rpc.noteGetState(state);
          const attached = state?.sessionFile ? path.resolve(state.sessionFile) : null;
          sessionKept = !!attached && attached.toLowerCase() === sessionFile.toLowerCase();
          if (sessionKept) {
            restoredFile = attached;
            sessionId = state?.sessionId ?? null;
            engine.extra.claim = attached;
          }
        }
      } catch (err) {
        log("warn", "engine_restart_session_restore_failed", {
          engine: engine.id,
          file: sessionFile,
          reason: err?.code || err?.message,
        });
      }
    }
    if (!sessionKept) engine.extra.claim = null; // 新会话：不再占用旧文件
    // 恢复会话后按会话 header 回写 cwd（T2 / F7 / B3-4）：新子进程的运行时 cwd 由 pi 从 header 决定，
    // 桥侧 extra.cwd 必须跟着走，否则 health / MCP 规则会停在引擎创建时的旧目录。
    if (sessionKept) applySessionCwd(engine, await readSessionCwd(restoredFile), restoredFile);
    // 重连恢复：MCP 重启后会话还在 → 记录保持；没恢复成功（落新空会话）→ 清掉旧会话记录
    if (sessionKept) noteSessionForEngine(engine, { sessionFile: restoredFile, model: engine.rpc.lastGetState?.model ?? null, thinkingLevel: engine.rpc.lastGetState?.thinkingLevel ?? null }, engine.extra.cwd);
    else forgetRememberedSession(engine.owner ?? engine.id, "engine-restart-new-session");

    const ms = Date.now() - startedAt;
    const newPid = engine.rpc.snapshot().pid;
    if (sessionKept) {
      // #45：重连恢复的 leafId 也走文件直读（MCP 重启不该为一条 leafId 等 30s 全量 RPC）
      const leaf = await readAttachLeafId(engine, restoredFile, "engine-restart");
      broadcast(engine, {
        type: "session_attached",
        sessionFile: restoredFile,
        sessionId,
        leafId: leaf.leafId,
        ms,
      });
    } else if (sessionFile) {
      broadcast(engine, {
        type: "session_attach_failed",
        sessionFile,
        code: "RESTART_RESTORE_FAILED",
        reason: "未能恢复原会话，已落新会话",
        ms,
      });
    }

    log("info", "engine_restart_done", {
      client: targetClient,
      engine: engine.id,
      mcp: desired,
      oldPid,
      newPid,
      sessionKept,
      ms,
    });
    const persisted = rememberProject(true);
    sendJson(res, 200, {
      ...snapshotBody(),
      restarted: true,
      previousMcp: fromMcp,
      oldPid,
      pid: newPid,
      sessionKept,
      sessionFile: sessionKept ? restoredFile : null,
      persisted,
      ms,
    });
  } catch (err) {
    log("error", "engine_restart_failed", {
      client: targetClient,
      engine: engine.id,
      to: desired,
      reason: err?.code || err?.message,
    });
    sendError(res, 502, "PI_ERROR", `切换 MCP 失败：${err.message}`);
  } finally {
    engine.extra.restarting = false;
  }
}

// ---------- /api/ext-ui-response（T-12）----------

async function handleExtUiResponse(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const rpc = engine.rpc;
  const pendingExtDialogs = engine.extra.pendingExtDialogs;
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  const id = body?.id;
  if (typeof id !== "string" || !id) return sendError(res, 400, "BAD_REQUEST", "id 必填");
  // 03 §5：只接受当前 pending 集合内的 id（陈旧页面可能给已被自动取消的对话框补发回执）
  if (!pendingExtDialogs.has(id)) {
    log("warn", "ext_ui_response_unknown_id", { id });
    return sendError(res, 409, "CONFLICT", "对话框已失效（可能已超时/自动取消），请刷新后重试");
  }
  pendingExtDialogs.delete(id);

  const fields = {};
  if (body.cancelled === true) fields.cancelled = true;
  else if (typeof body.confirmed === "boolean") fields.confirmed = body.confirmed;
  else if (typeof body.value === "string") fields.value = body.value;
  else return sendError(res, 400, "BAD_REQUEST", "需要 value(string) / confirmed(bool) / cancelled(true)");

  if (!rpc.sendUiResponse(id, fields)) return sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  sendJson(res, 200, { ok: true });
}

// ---------- /api/session/entries（T-13）----------

async function handleSessionEntries(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const rpc = engine.rpc;
  let since = null;
  try {
    since = new URL(req.url || "/", `http://${HOST}:${PORT}`).searchParams.get("since");
  } catch {
    since = null;
  }
  try {
    const data = await rpc.request("get_entries", since ? { since } : {});
    sendJson(res, 200, { entries: data?.entries ?? [], leafId: data?.leafId ?? null, resync: false });
  } catch (err) {
    if (!since) return sendRpcError(res, err);
    // since 失效（03 §10）：按全量重载处理，不报错；前端收到 resync 后重建列表
    log("warn", "entries_since_invalid_resync", { since });
    try {
      const full = await rpc.request("get_entries");
      broadcast(engine, { type: "resync", reason: "entries-since-invalid", leafId: full?.leafId ?? null });
      sendJson(res, 200, { entries: full?.entries ?? [], leafId: full?.leafId ?? null, resync: true });
    } catch (err2) {
      sendRpcError(res, err2);
    }
  }
}

// ---------- /api/models · /api/thinking-levels · /api/commands · /api/clear-queue（T-09/T-10/T-11）----------

function requireRpc(engine, res) {
  if (engine?.rpc) return true;
  sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
  return false;
}

// B7：模型清单默认只返回「有凭据」的模型（provider 命中 auth.json / credentials.env）。
// `?all=1` 保留全量（每项带 configured），便于排障与既有手工核对。
// #81：清单真源是**磁盘**（models-store.json + models.json）；引擎表只用来打 loaded 标，
//      引擎没就绪也照样 200（全部 loaded:false）。详见 models-api.mjs 文件头。

/** 读磁盘清单：models-store.json + models.json（全量 + configured 标；?all=1 才下发给前端） */
function diskModelCatalog() {
  return {
    models: listDiskModels({ agentDir: AGENT_DIR, includeUnconfigured: true, log }),
    files: diskModelFiles({ agentDir: AGENT_DIR }),
  };
}

/**
 * GET /api/models：清单跟**调用方**那一列的引擎走（B1 / T5）——但清单本身来自磁盘，
 * 引擎只贡献 loaded 标（引擎由路由解析：带 client 且存在 → 该引擎；未知/未带 → 主引擎）。
 * #65/#81：引擎没就绪也返回 200，不再走 sendRpcError 门禁。
 */
async function handleModels(req, res, engine) {
  let all = false;
  try {
    all = new URL(req.url || "/", `http://${HOST}:${PORT}`).searchParams.get("all") === "1";
  } catch {
    all = false;
  }
  try {
    await respondModels(engine, {
      all,
      listDisk: diskModelCatalog,
      fetchModels: (target) => target.rpc.request("get_available_models"),
      send: (status, body) => sendJson(res, status, body),
      log,
    });
  } catch (err) {
    sendRpcError(res, err);
  }
}

/**
 * #66：只重启该列引擎一次（为了拿新模型表）——**不重启桥、不影响其它列**。
 * 会话按既有口径带回：新子进程 idle 后 switch_session 回原文件（失败就落新会话并广播失败，
 * 不静默降级）。与 MCP 重启的区别只在于不改名单、不换 shim。
 */
async function restartEngineForModels(engine) {
  if (engine.extra.restarting) throw Object.assign(new Error("引擎正在重启中"), { code: "CONFLICT" });
  const sessionFile = engine.sessionFile
    ? path.resolve(engine.sessionFile)
    : engine.extra.claim
      ? path.resolve(engine.extra.claim)
      : null;
  const oldPid = engine.rpc?.snapshot?.().pid ?? null;
  engine.extra.restarting = true;
  engine.extra.attachToken += 1; // 取消还在路上的接管
  attachCoordinator.reset(engine, "models-reload"); // 排队中的 open 目标作废（旧进程马上要停）
  engine.extra.pendingExtDialogs?.clear(); // 旧进程的对话框回执已经没有意义
  try {
    await engine.rpc.stop("models-reload");
    resetSseTail(engine, "models-reload"); // 换进程 = 会话要重新 attach：旧尾巴不能补给新会话
    if (sessionFile) engine.extra.claim = sessionFile; // 重建期间继续占住这个会话
    engine.rpc = createRpc(engine, engine.extra.cwd);
    engine.rpc.start();
    await waitForState(engine.rpc, (r) => r.state === "idle" || r.state === "failed", 90000);
    if (engine.rpc.state !== "idle") throw new Error(`pi 未进入 idle（state=${engine.rpc.state}）`);
    log("info", "models_reload_engine_restarted", {
      engine: engine.id,
      client: engine.owner ?? engine.id,
      oldPid,
      newPid: engine.rpc.snapshot().pid,
      sessionFile,
    });
    // 会话带回来（同 MCP 重启口径）：成功后 claim 指向新会话文件，失败已由 attachSession 广播
    if (sessionFile && fs.existsSync(sessionFile)) {
      const landed = await attachSession(engine, sessionFile, { reason: "models-reload" });
      if (!landed?.landed) engine.extra.claim = null;
    } else if (sessionFile) {
      engine.extra.claim = null;
    }
  } finally {
    engine.extra.restarting = false;
  }
}

// ---------- #70：引擎假活恢复 ----------
// 事故：机器睡眠恢复（tray.log 19:17→20:18 采样缺口）后 pi 子进程管道已断，但桥里 engine 还是
// streaming 并被 pin 2h，页面永远等不到输出；网页「重试」只重连 SSE，不解决引擎假活。
// 口径：**只在 SSE 连接建立时探一次活**（get_state，5s 超时），不做定时轮询：
//   - 成功 → 什么都不做（顺便对账一次状态）；
//   - 超时/报错 → 真在跑长工具（有在途请求 + 最近 60s 有 stdout）不重启；否则
//     记 engine_unresponsive_restart 并走一次现有重启路径（只换该列子进程），重启后广播 bridge_state。
//   - 刚刚还有 stdout 的引擎（最近一个活动窗口内）**不探**：探活是为了找假活，
//     而 stdout 刚吐过字节就证明管道没断（也避免给真 pi 多发无意义的 get_state）。
// env（测试/证据可压缩时间）：PI_SHELL_RECOVERY_PROBE_TIMEOUT_MS / PI_SHELL_RECOVERY_ACTIVITY_MS
const RECOVERY_PROBE_TIMEOUT_MS = (() => {
  const raw = String(process.env.PI_SHELL_RECOVERY_PROBE_TIMEOUT_MS ?? "").trim();
  return /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : 5000;
})();
const RECOVERY_ACTIVITY_WINDOW_MS = (() => {
  const raw = String(process.env.PI_SHELL_RECOVERY_ACTIVITY_MS ?? "").trim();
  if (/^\d+$/.test(raw)) return Number(raw); // 0 = 每次都探（测试用）
  return 60000;
})();

/** 该列最近有没有 stdout 活动（活动窗口内 = 管道活着，不必探） */
function engineRecentlyActive(engine) {
  const rpc = engine?.rpc;
  if (!rpc) return false;
  const last = rpc.lastActivityAt ?? rpc.handshakeStartedAt ?? 0;
  return Date.now() - last <= RECOVERY_ACTIVITY_WINDOW_MS;
}

/** 该列是不是「真在干活」：有在途请求且最近一个活动窗口内有 stdout（长工具跑着不能判死） */
function engineLooksBusy(engine) {
  const rpc = engine?.rpc;
  if (!rpc) return false;
  if ((rpc._pending?.size ?? 0) === 0) return false;
  return engineRecentlyActive(engine);
}

/**
 * #86：把桥的引擎结论原样告诉页面（事件驱动：只在探活刚好判定的那几次发，一天最多几次，零周期开销）。
 * 前端不做任何因果推断，只把 verdict 翻成人话：stalled / recovered / recover_failed。
 */
function broadcastEngineHealth(engine, verdict, { pid = null, state = null, reason = null } = {}) {
  const activity = engineActivity(engine);
  broadcast(engine, {
    type: "engine_health",
    verdict,
    pid,
    silentMs: activity.silentMs,
    state,
    reason,
    at: Date.now(),
  });
}

/**
 * 连接建立时探一次活（fire-and-forget，不阻塞 SSE）。
 * 握手期（starting/not_started）与崩溃自愈（crashed）另有判据，这里不插手：#64 慢启动绝不能被当成假活。
 */
async function probeEngineResponsive(engine) {
  const rpc = engine?.rpc;
  if (!rpc || !engine?.extra) return;
  const state = rpc.state ?? "not_started";
  if (state === "starting" || state === "not_started" || state === "stopping" || state === "failed" || state === "crashed") return;
  if (engine.extra.restarting === true || engine.extra.recoveryProbing === true) return;
  if (engineRecentlyActive(engine)) {
    // 刚吐过 stdout：管道没断，不必探（不做无意义 RPC，也不假报活死）
    log("info", "engine_probe_skipped_active", { engine: engine.id, state, lastActivitySource: rpc.lastActivitySource ?? null });
    return;
  }
  engine.extra.recoveryProbing = true;
  const pid = rpc.snapshot?.().pid ?? null;
  try {
    const data = await rpc.request("get_state", {}, { timeoutMs: RECOVERY_PROBE_TIMEOUT_MS, fixedTimeout: true });
    if (engine.rpc !== rpc) return; // 探测期间引擎已经换了进程：旧应答不再改写状态
    rpc.noteGetState(data); // 探活也算一次状态对账（页面/health 口径一致）
    log("info", "engine_probe_ok", { engine: engine.id, pid, state });
  } catch (err) {
    if (engineLooksBusy(engine)) {
      log("info", "engine_probe_busy_skip", {
        engine: engine.id,
        pid,
        pending: engine.rpc?._pending?.size ?? 0,
        reason: err?.code || err?.message,
      });
      return;
    }
    log("warn", "engine_unresponsive_restart", {
      engine: engine.id,
      client: engine.owner ?? engine.id,
      pid,
      state,
      reason: err?.code || err?.message,
    });
    // #86：判定已下，先把桥的结论原样播给页面（前端只翻译，不自行推断引擎死活）
    broadcastEngineHealth(engine, "stalled", { pid, state, reason: err?.code || err?.message });
    try {
      // 复用 #66 的重启路径：只换这一列子进程（不重启桥、不影响其它列），会话按 claim 带回
      await restartEngineForModels(engine);
      log("info", "engine_recovered_after_restart", {
        engine: engine.id,
        oldPid: pid,
        newPid: engine.rpc?.snapshot?.().pid ?? null,
        state: engine.rpc?.state ?? null,
      });
      broadcastEngineHealth(engine, "recovered", { pid: engine.rpc?.snapshot?.().pid ?? null, state: engine.rpc?.state ?? null });
    } catch (restartErr) {
      log("warn", "engine_recovery_restart_failed", {
        engine: engine.id,
        oldPid: pid,
        reason: restartErr?.code || restartErr?.message,
      });
      broadcastEngineHealth(engine, "recover_failed", { pid, state, reason: restartErr?.code || restartErr?.message });
    } finally {
      // 重启后补一帧状态快照：页面不用等下一次状态变化
      broadcast(engine, {
        type: "bridge_state",
        pi: piHealth(engine),
        from: null,
        to: engine.rpc?.state ?? "not_started",
        session: sessionInfo(engine),
      });
    }
  } finally {
    engine.extra.recoveryProbing = false;
  }
}

/**
 * POST /api/models/reload（⟳）：清配置缓存 + **重读磁盘清单** + 重取引擎表打标。
 * #81：**永不重启引擎**（连重启依赖都不传）：引擎未就绪就回 engine:"not-ready"，照常 200。
 * #65：按调用方 client 解析引擎（与 handleModels 同口径）。
 * 响应：{reloaded, added, removed, engine:"ok"|"not-ready", models, pending, …}
 */
async function handleModelsReload(req, res, engine) {
  try {
    invalidateModelsConfig(); // 凭据 / 目录文件可能刚变
    const out = await reloadModels(engine, {
      listDisk: diskModelCatalog,
      fetchModels: (target) => target.rpc.request("get_available_models"),
      // S3：重启判据只是「告诉 UI 有个 provider 引擎还没加载」的纯判定，不驱动任何动作
      readConfig: () => getModelsConfig({ agentDir: AGENT_DIR, force: true }),
      log,
    });
    const usable = out.models.filter((model) => model.configured !== false);
    const pending = usable.filter((model) => !model.loaded);
    log("info", "models_reloaded", {
      client: engine?.owner ?? engine?.id ?? null,
      providers: [...new Set(usable.map((model) => model.provider))],
      models: usable.length,
      pending: pending.length,
      added: out.added,
      removed: out.removed,
      engine: out.engine,
      needsEngineRestart: out.needsEngineRestart,
    });
    sendJson(res, 200, {
      reloaded: true,
      restarted: false, // #81：永远 false（结构上不再有重启路径）
      added: out.added,
      removed: out.removed,
      engine: out.engine,
      providers: [...new Set(usable.map((model) => model.provider))].sort(),
      models: usable.length,
      pending: pending.length,
      total: out.models.length,
      needsEngineRestart: out.needsEngineRestart,
      stale: out.stale,
      engineState: engine?.state ?? "not_started",
      sources: out.sources,
    });
  } catch (err) {
    sendRpcError(res, err);
  }
}

async function handleSetModel(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const rpc = engine.rpc;
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  const { provider, modelId } = body ?? {};
  if (typeof provider !== "string" || typeof modelId !== "string" || !provider || !modelId) {
    return sendError(res, 400, "BAD_REQUEST", "provider 与 modelId 必填");
  }
  try {
    const model = await rpc.request("set_model", { provider, modelId });
    const state = await rpc.request("get_state");
    rpc.noteGetState(state);
    noteSessionForEngine(engine, state, engine.extra?.cwd ?? null); // 重连恢复：模型也记住
    log("info", "model_set", { provider, modelId: model?.id ?? modelId });
    sendJson(res, 200, { ok: true, model: model ?? null, state: { model: state?.model ?? null, thinkingLevel: state?.thinkingLevel ?? null } });
  } catch (err) {
    sendRpcError(res, err);
  }
}

async function handleThinkingLevels(engine, res) {
  if (!requireRpc(engine, res)) return;
  const rpc = engine.rpc;
  try {
    const data = await rpc.request("get_available_thinking_levels");
    sendJson(res, 200, { levels: data?.levels ?? [] });
  } catch (err) {
    sendRpcError(res, err);
  }
}

async function handleSetThinking(engine, req, res) {
  if (!requireRpc(engine, res)) return;
  const rpc = engine.rpc;
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  if (typeof body?.level !== "string" || !body.level) return sendError(res, 400, "BAD_REQUEST", "level 必填");
  try {
    // 03 §5：桥侧先按 get_available_thinking_levels 校验；pi 对未知 level 会静默归一为 off
    const available = await rpc.request("get_available_thinking_levels");
    const levelsNow = available?.levels ?? [];
    if (levelsNow.length && !levelsNow.includes(body.level)) {
      return sendError(res, 400, "BAD_REQUEST", `不支持的思考级别：${body.level}（可用：${levelsNow.join("/")}）`);
    }
    await rpc.request("set_thinking_level", { level: body.level });
    const state = await rpc.request("get_state");
    rpc.noteGetState(state);
    noteSessionForEngine(engine, state, engine.extra?.cwd ?? null); // 重连恢复：思考级别也记住
    // 换思考级别可能改变可用级别集合
    const levels = await rpc.request("get_available_thinking_levels").catch(() => null);
    log("info", "thinking_set", { level: body.level });
    sendJson(res, 200, { ok: true, state: { thinkingLevel: state?.thinkingLevel ?? null }, levels: levels?.levels ?? null });
  } catch (err) {
    sendRpcError(res, err);
  }
}

// v1.6 计划协议 §2.3：pi 侧没有同名 plan 命令时追加桥内置命令（有则不追加，避免重复）
const BUILTIN_PLAN_COMMAND = { name: "plan", description: "只做计划，不改文件（pi-shell 内置）", source: "builtin" };

function withBuiltinPlanCommand(commands) {
  const list = Array.isArray(commands) ? commands : [];
  if (list.some((cmd) => String(cmd?.name ?? "").trim().toLowerCase() === "plan")) return [...list];
  return [...list, { ...BUILTIN_PLAN_COMMAND }];
}

/**
 * #77a：`get_commands` 结果 + 26 条内置命令合并（`source:"builtin"`）。
 * 口径：
 *   - `plan` 保持现状（既有 `withBuiltinPlanCommand`：pi 侧已有同名就不重复）；
 *   - pi 侧与内置表同名（如扩展也注册了 `session`）→ **以内置为准**（同名只留一条，内置在后覆盖语义）；
 *   - 其余 pi 条目原样在前，内置组追加在后（前端按 `source` 分组）。
 * 纯内存合并：不读文件、不额外 RPC（§2.1.4 性能预算）。
 */
function mergeBuiltinCommands(commands) {
  const withPlan = withBuiltinPlanCommand(commands);
  const builtinNames = new Set(builtinCommandList().map((cmd) => cmd.name));
  const kept = withPlan.filter((cmd) => !builtinNames.has(String(cmd?.name ?? "").trim().toLowerCase()));
  return [...kept, ...builtinCommandList()];
}

/** GET /api/commands：同 /api/models，命令清单跟调用方那一列的引擎走（B1 / T5） */
async function handleCommands(res, engine) {
  if (!requireRpc(engine, res)) return;
  const rpc = engine.rpc;
  try {
    const data = await rpc.request("get_commands");
    sendJson(res, 200, { commands: mergeBuiltinCommands(data?.commands) }); // 直通 + 内置 plan（A-05）+ 26 条内置（#77a）
  } catch (err) {
    sendRpcError(res, err);
  }
}

/**
 * POST /api/builtin/exec（#77c / #77d）：唯一新增窄端点，白名单 8 个 name。
 * 不建引擎（写配置 / 拉登录 / 生成报告都不需要 pi 在跑）；cwd 取该列已有引擎的，没有就跟随主引擎 / 初始工作区。
 * #77d：额外把「该列会话文件 / 引擎状态快照 / 日志目录 / client」交给执行层（share、bug 要用），
 * 并透传 `confirm`（share 必须显式二次确认）。
 */
async function handleBuiltinExec(req, res, headerClient) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
    return;
  }
  const target = typeof body.client === "string" && body.client.trim() ? body.client.trim() : headerClient;
  const engine = pool.find(target);
  const cwd = engine?.extra?.cwd || primaryCwd();
  const state = engine?.rpc?.lastGetState ?? null;
  const snap = engine?.rpc?.snapshot?.() ?? null;
  const model = state?.model ? `${state.model.provider}/${state.model.id}` : null;
  const { status, body: out } = await execBuiltin({
    name: body.name,
    args: Array.isArray(body.args) ? body.args : undefined,
    confirm: body.confirm === true,
    agentDir: AGENT_DIR,
    cwd,
    client: target ?? null,
    sessionFile: state?.sessionFile || engine?.sessionFile || engine?.claimedSessionFile || null,
    sessionId: state?.sessionId ?? null,
    logDir: LOG_DIR,
    logFile: LOG_FILE,
    piVersion: PI?.version ?? null,
    health: {
      pid: snap?.pid ?? null,
      state: snap?.state ?? "unknown",
      starting: snap?.starting === true,
      startingMs: snap?.startingMs ?? 0,
      model,
    },
    log,
  });
  sendJson(res, status, out);
}

/**
 * GET /api/session/view?client=<id>：该会话的完整状态（B1 / T5）。
 * - cwd 取引擎当前值（T2 已保证 attach/new/restart 后回写真实会话目录）；
 * - sessionFile/model/thinkingLevel 取最近一次 get_state（握手已有，不额外发 RPC）；
 * - 无全局缓存；引擎不存在由路由回 404，未完成握手回 503 PI_NOT_READY。
 */
function handleSessionView(engine, res) {
  if (!requireRpc(engine, res)) return;
  const state = engine.rpc.lastGetState;
  if (!state || engine.rpc.failed) return sendError(res, 503, "PI_NOT_READY", "pi 尚未完成握手");
  sendJson(res, 200, buildSessionView(engine, state));
}

async function handleClearQueue(engine, res) {
  if (!requireRpc(engine, res)) return;
  const rpc = engine.rpc;
  try {
    const data = await rpc.request("clear_queue");
    log("info", "queue_cleared", { engine: engine.id, steering: data?.steering?.length ?? 0, followUp: data?.followUp?.length ?? 0 });
    sendJson(res, 200, { steering: data?.steering ?? [], followUp: data?.followUp ?? [] });
  } catch (err) {
    sendRpcError(res, err);
  }
}

// ---------- /api/session/open（T-08）----------

/** 只允许打开扫描根内的会话文件（越界 403，含符号链接逃逸） */
async function resolveSessionPath(inputPath) {
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw Object.assign(new Error("path 必填"), { code: "BAD_REQUEST" });
  }
  const resolved = path.resolve(inputPath);
  if (!resolved.toLowerCase().endsWith(".jsonl")) {
    throw Object.assign(new Error("path 必须是 .jsonl 会话文件"), { code: "BAD_REQUEST" });
  }
  const rootReal = await fsp.realpath(SCAN_DIR);
  let real;
  try {
    real = await fsp.realpath(resolved);
  } catch {
    throw Object.assign(new Error("会话文件不存在"), { code: "NOT_FOUND" });
  }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    throw Object.assign(new Error("会话文件不在扫描根内"), { code: "FORBIDDEN" });
  }
  return real;
}

/** 只读会话 header 的 cwd（供 CONFLICT 预检，03 §10） */
async function readSessionCwd(filePath) {
  const fh = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const firstLine = buf.subarray(0, bytesRead).toString("utf8").split("\n")[0];
    const header = JSON.parse(firstLine);
    return typeof header?.cwd === "string" ? header.cwd : null;
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/**
 * 把会话 header 的 cwd 写回引擎（T2 / F7 / B3-4）：
 * `switch_session` / `engine restart` 之后 pi 的运行时 cwd 由会话 header 决定，
 * 桥侧 `engine.extra.cwd` 必须跟着走，否则 `/api/health` 的 `pi.cwd`、MCP 按 cwd 规则、
 * turn-changes 的基准目录都会停在引擎创建时的旧值（「打开旧会话后 cwd 脱钩」）。
 * @returns {string|null} 写回后的 cwd（header 没有 cwd 时不改旧值，返回 null）
 */
function applySessionCwd(engine, cwd, sessionFile) {
  if (typeof cwd !== "string" || !cwd) return null;
  const from = engine.extra.cwd;
  engine.extra.cwd = cwd;
  if (from !== cwd) {
    log("info", "session_cwd_synced", { engine: engine.id, from, to: cwd, sessionFile: sessionFile ?? null });
  }
  return cwd;
}

/**
 * 接管/重连的 leafId：直读会话文件（与「只读浏览」同一个解析器 readSessionEntries）。
 *
 * 为什么（PLAN §2 #45）：`get_entries` 的 RPC 响应是「一行装下全部 entries」，受 JSONL 单行上限
 * 约束（framing.mjs：默认 32MiB，PI_SHELL_MAX_LINE_BYTES 可调小到 1MiB）。大会话（demo-app 8.7MiB、
 * 87% 是 base64 图片，且会继续涨）超限就被整行丢弃 → 桥等 30s 后判 TIMEOUT → 接管失败；而
 * 「只读浏览」因为本来就直读文件，始终能看 —— 这正是「内容能看、接管失败」的根因。
 * 把接管落到同一条直读路径上，接管就与会话体积解耦；`get_entries` 只留给增量（?since=）/重放。
 *
 * 只用于「只要 leafId」的场景（attach / 重连恢复 / MCP 重启后恢复）：读失败记 warn + 返回 null，
 * 不让一条 leafId 把已经成功的接管判死（state 来自 get_state，内容渲染走 open 的直读路径）。
 */
async function readAttachLeafId(engine, sessionFile, source) {
  try {
    const view = await readSessionEntries(sessionFile);
    return { leafId: view.leafId, entries: view.entries.length };
  } catch (err) {
    log("warn", "attach_leafid_read_failed", { engine: engine.id, file: sessionFile, source, code: err?.code ?? null, reason: err?.message });
    return { leafId: null, entries: 0 };
  }
}

/**
 * 后台接管：switch_session → get_state → SSE session_attached / session_attach_failed
 *
 * attach-coalesce（2026-11-30）：本函数**只负责「一次」切换**，连发合并由 SessionOpenCoordinator 决定
 * （同一引擎同一时刻只有一次在飞；被顶替的请求根本不会走到这里）。取消令牌改在「派发这一刻」取：
 * 之后只要别的流程 ++extra.attachToken（引擎重启 / 换目录 / 重连恢复），本次结果就作废。
 * @returns {Promise<{landed:string|null, superseded?:boolean}>} landed = 本次切换真正落地的会话文件
 */
async function attachSession(engine, sessionPath, { cancelledByPrecheck = false, reason = "" } = {}) {
  const rpc = engine.rpc;
  const startedAt = Date.now();
  if (cancelledByPrecheck) {
    broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code: "CONFLICT", reason, ms: 0 });
    log("warn", "session_attach_failed", { engine: engine.id, file: sessionPath, reason, ms: 0 });
    return { landed: null };
  }
  const token = ++engine.extra.attachToken;
  // 分段耗时：下次「接管慢」时先看是哪一段（pi 侧 switch / get_state / 我们侧的 cwd 与 leaf 读文件）
  const phases = { switchMs: 0, stateMs: 0, cwdMs: 0, leafMs: 0 };
  // v1.5.5：接管期间引擎看起来 idle 且可能没有 SSE → 标记 busy，防止 idle-sweep 把 switch_session 杀掉
  engine.beginBusy();
  syncWakeLock();
  try {
    // 「离开旧会话」的这一刻就把尾巴清掉：此后产生的帧属于新会话（包括切换过程中已经开跑的那一轮，
    // 它是新会话的画面，不能丢）。放在 switch 之后清会把这份「本轮已开始」的头几帧也抹掉（bgUi A8）。
    resetSseTail(engine, "switch_session");
    const switchAt = Date.now();
    const switched = await rpc.request("switch_session", { sessionPath });
    phases.switchMs = Date.now() - switchAt;
    if (token !== engine.extra.attachToken) return { landed: null, superseded: true }; // 已被新的 open/full restart 覆盖
    if (switched?.cancelled === true) {
      broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code: "CANCELLED", reason: "扩展取消了切换", ms: Date.now() - startedAt });
      log("info", "session_attach_failed", { engine: engine.id, file: sessionPath, reason: "cancelled", ms: Date.now() - startedAt });
      return { landed: null };
    }
    const stateAt = Date.now();
    const state = await rpc.request("get_state");
    phases.stateMs = Date.now() - stateAt;
    rpc.noteGetState(state);
    engine.extra.claim = state?.sessionFile ? path.resolve(state.sessionFile) : sessionPath;
    // cwd 真相回写（T2）：接管成功后 extra.cwd == 会话 header 的 cwd
    const cwdAt = Date.now();
    const sessionCwd = await readSessionCwd(engine.extra.claim);
    phases.cwdMs = Date.now() - cwdAt;
    if (token !== engine.extra.attachToken) return { landed: null, superseded: true }; // 读 header 期间又被新的 open 覆盖
    applySessionCwd(engine, sessionCwd, engine.extra.claim);
    // 重连恢复：接管成功就把「该客户端当前会话」记下来（引擎被回收后还能切回来）
    noteSessionForEngine(engine, state, engine.extra.cwd);
    // #45：leafId 走文件直读 —— 接管主路径不再拉全量 get_entries（大会话会超单行上限 → 30s 超时）
    const leafAt = Date.now();
    const leaf = await readAttachLeafId(engine, engine.extra.claim, "attach");
    phases.leafMs = Date.now() - leafAt;
    const ms = Date.now() - startedAt;
    broadcast(engine, {
      type: "session_attached",
      sessionFile: sessionPath,
      sessionId: state?.sessionId ?? null,
      leafId: leaf.leafId,
      ms,
    });
    log("info", "session_attached", { engine: engine.id, sessionId: state?.sessionId ?? null, ms, entries: leaf.entries, entriesVia: "file" });
    log("info", "attach_phases", { engine: engine.id, file: sessionPath, ...phases, totalMs: ms });
    return { landed: engine.extra.claim };
  } catch (err) {
    if (token !== engine.extra.attachToken) return { landed: null, superseded: true };
    const code = /working directory does not exist/i.test(err?.message || "") ? "CONFLICT" : err?.code || "PI_ERROR";
    broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code, reason: err?.message || "接管失败", ms: Date.now() - startedAt });
    log("warn", "session_attach_failed", { engine: engine.id, file: sessionPath, code, reason: err?.message, ms: Date.now() - startedAt });
    log("warn", "attach_phases", { engine: engine.id, file: sessionPath, ...phases, totalMs: Date.now() - startedAt, failed: true });
    return { landed: null };
  } finally {
    engine.endBusy();
    syncWakeLock();
  }
}

/** 从环境读孤儿接管的静默门槛（非法值/缺省回落到 30000，与 engines.mjs 的 DEFAULT_ADOPT_GRACE_MS 一致） */
function resolveAdoptGraceMs(raw) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_ADOPT_GRACE_MS;
  return n;
}

/**
 * S3：本客户端那条引擎能不能为了接管而丢弃。
 * 返回 null 表示可以丢（空转引擎 / 还没有引擎）；返回原因表示「有活干，不抢」→ 调用方维持 409。
 *   - streaming：自己也正在跑一轮（用户在这边有工作）；
 *   - session-busy：已经占着**别的**会话（同理）。
 */
function adoptSwapBlocker(engine, sessionPath) {
  if (!engine) return null;
  if (engine.state === "streaming") return "streaming";
  const norm = (p) => String(p ?? "").replace(/\//g, "\\").toLowerCase();
  const holding = engine.sessionFile ?? engine.claimedSessionFile ?? null;
  if (holding && norm(holding) !== norm(sessionPath)) return "session-busy";
  return null;
}

/**
 * S3（bg-continue）：把「别的客户端留下的孤儿引擎」接过来（设计 §5.3）。
 * 前提（调用方已用 adoptable + adoptSwapBlocker 判定过）：orphan 无 SSE、静默 ≥ ADOPT_GRACE_MS、同会话，
 * 且本客户端那条引擎空转。这里只负责动作：先 release 本客户端旧引擎（F25：own() 同键覆盖会静默丢进程），
 * 再 own 目标引擎；接管后 claim/sessionFile 不变（不重新 attach、不重建 MCP shim），广播 bridge_state。
 * @returns {Promise<boolean>} true = 已接管并已回 200；false = 没成（调用方按 409 处理）；接管后读不到状态时已回 503
 */
async function adoptOrphanEngine(res, engine, orphan, sessionPath) {
  const clientId = engine.id; // 池内键 = 客户端标识（own() 只改目标引擎的键，不动这个值）
  // 防御：pool.adopt 内部按 clientId 找「旧引擎」并 release，必须就是我们手里这条 —— 否则会错停别人的引擎
  if (pool.find(clientId) !== engine) {
    log("warn", "session_open_adopt_skipped", { client: clientId, reason: "engine-mismatch", found: pool.find(clientId)?.id ?? null });
    return false;
  }
  const adopted = await pool.adopt(orphan, clientId);
  if (!adopted) return false;
  // 不清尾巴：接手的是同一个会话同一轮（尾巴就是这一轮还没落盘的内容，页面回来要继续看）
  // 资源面板/其他页面立刻看到 owner 变更（不重新 attach，claim 保持原值）
  broadcast(adopted, {
    type: "bridge_state",
    pi: piHealth(adopted),
    from: null,
    to: adopted.rpc?.state ?? "idle",
    session: sessionInfo(adopted),
  });
  try {
    const state = await adopted.rpc.request("get_state");
    adopted.rpc.noteGetState(state);
    // 接管后引擎归属变了：重连恢复记录也跟着换个 client（否则新页面断开再回来会丢会话）
    noteSessionForEngine(adopted, state, adopted.extra?.cwd ?? null);
    // #45：entries 走文件直读（与首次 open / 只读浏览同一解析器），不再拉 get_entries 全量 RPC
    const view = await readSessionEntries(sessionPath);
    log("info", "session_open_adopted", {
      client: clientId,
      sessionId: state?.sessionId ?? null,
      entries: view.entries.length,
      entriesVia: "file",
      state: adopted.rpc?.state ?? null,
    });
    sendJson(res, 200, {
      mode: "live",
      cancelled: false,
      attach: "attached",
      adopted: true,
      sessionId: state?.sessionId ?? null,
      sessionFile: sessionPath,
      state,
      entries: view.entries,
      leafId: view.leafId,
    });
    return true;
  } catch (err) {
    // 接管成功但读不到状态/条目（引擎刚崩或文件不可读）：不静默降级 —— 明确回 503，页面重试会走新引擎路径
    log("warn", "session_open_adopt_failed", { client: clientId, reason: err?.code || err?.message });
    sendError(res, 503, "PI_NOT_READY", "接管后台引擎失败，请重试");
    return false;
  }
}

async function handleSessionOpen(engine, req, res) {
  const rpc = engine.rpc;
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
    return;
  }
  let sessionPath;
  try {
    sessionPath = await resolveSessionPath(body.path);
  } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message);
    return;
  }

  // 同会话保护（第三批）：同一会话不能被两个引擎同时打开
  // S3（bg-continue）：唯一例外是「孤儿接管」——别的标签页已经关掉（无 SSE）、静默 ≥ ADOPT_GRACE_MS，
  // 而那条引擎还在后台跑着这一轮（streaming）。把它接过来，页面回来就能直接看到还在跑的那一轮。
  // I1 不放宽：有活跃 SSE 的仍走 409；本客户端自己引擎也忙（streaming / 占着别的会话）也不抢。
  const owner = pool.sessionOwner(sessionPath, { except: engine.id });
  if (owner) {
    const orphan = owner.rpc && !owner.rpc.failed ? pool.adoptable(sessionPath, { graceMs: ADOPT_GRACE_MS, except: engine.id }) : null;
    const blocked = adoptSwapBlocker(engine, sessionPath);
    if (orphan && !blocked) {
      if (await adoptOrphanEngine(res, engine, orphan, sessionPath)) return;
      if (res.headersSent || res.writableEnded) return; // 已回 503
    }
    log("warn", "session_open_conflict", {
      engine: engine.id,
      owner: owner.id,
      file: sessionPath,
      adoptable: !!orphan,
      blocked: blocked ?? (orphan ? null : "not-adoptable"),
    });
    sendError(res, 409, "CONFLICT", "该会话已在另一个标签页打开");
    return;
  }

  // 已附着同一个文件：只取状态 + 直读文件条目（不重复 switch，避免 3s 的 MCP 重启）
  // attach-coalesce：只有协调器空闲时才允许走快路径 —— 有切换在飞时「引擎手里的会话」还没落定，
  // 此时回 attached 会让前端显示错误会话（紧接着那次切换又会把会话换走）。
  const attachedFile = rpc?.lastGetState?.sessionFile ? path.resolve(rpc.lastGetState.sessionFile) : null;
  if (attachCoordinator.idle(engine) && rpc && !rpc.failed && attachedFile === sessionPath && rpc.state !== "starting") {
    try {
      const state = await rpc.request("get_state");
      rpc.noteGetState(state);
      // #45：entries 走文件直读（S4 权威重载也走这条）——不再拉 get_entries 全量 RPC
      const view = await readSessionEntries(sessionPath);
      engine.extra.claim = sessionPath; // 复用：本引擎继续占用这个会话
      applySessionCwd(engine, await readSessionCwd(sessionPath), sessionPath); // cwd 真相回写（T2）
      noteSessionForEngine(engine, state, engine.extra.cwd); // 重连恢复：记住当前会话
      log("info", "session_open_reused", { engine: engine.id, sessionId: state?.sessionId ?? null, entries: view.entries.length, entriesVia: "file" });
      sendJson(res, 200, {
        mode: "live",
        cancelled: false,
        attach: "attached",
        sessionId: state?.sessionId ?? null,
        sessionFile: sessionPath,
        state,
        entries: view.entries,
        leafId: view.leafId,
      });
      return;
    } catch {
      // 复用失败则回落到读文件 + 重新接管
    }
  }

  // 1) 读文件立即返回（目标 ≤2s；与 pi 无关，零副作用）
  let view;
  try {
    view = await readSessionEntries(sessionPath);
  } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message);
    return;
  }

  engine.extra.claim = sessionPath; // 读文件成功：本引擎占用它（同会话保护立即生效，不等 3s 接管）

  // 2) 预检 cwd：目标 cwd 不存在则不浪费 3s 去 switch，直接判接管失败（内容仍可看）
  const sessionCwd = await readSessionCwd(sessionPath);
  let cwdMissing = false;
  if (sessionCwd) {
    try {
      cwdMissing = !(await fsp.stat(sessionCwd)).isDirectory();
    } catch {
      cwdMissing = true;
    }
  }

  // 3) attach-coalesce：登记这次 open。协调器保证「同一引擎同一时刻只有一次 switch_session 在飞」，
  //    在飞/排队期间到达的请求并入「最新者胜」并立即回 attach:"superseded"（不排进 pi 的串行队列等半天）。
  //    预检失败（cwd 丢了）/ pi 未就绪不发切换，因此不占协调器。
  const decision = rpc && !cwdMissing ? attachCoordinator.open(engine, sessionPath) : null;
  const superseded = decision?.action === "superseded";

  sendJson(res, 200, {
    mode: "view",
    cancelled: false,
    attach: superseded ? "superseded" : "pending",
    sessionId: view.sessionId,
    sessionFile: sessionPath,
    cwd: view.cwd,
    entries: view.entries,
    leafId: view.leafId,
  });
  log("info", superseded ? "session_open_superseded" : "session_view_opened", {
    engine: engine.id,
    sessionId: view.sessionId,
    entries: view.entries.length,
    cwdMissing,
    ...(decision ? { reason: decision.reason, target: decision.target } : {}),
  });

  // 4) 后台接管（不阻塞响应）
  if (!rpc) {
    broadcast(engine, { type: "session_attach_failed", sessionFile: sessionPath, code: "PI_NOT_READY", reason: "pi 未就绪", ms: 0 });
    return;
  }
  if (cwdMissing) {
    // 预检失败：只广播失败，不占协调器（没发出切换，下一次 open 该立即派发）
    setImmediate(() => {
      attachSession(engine, sessionPath, { cancelledByPrecheck: true, reason: `项目目录已移动或删除：${sessionCwd}` }).catch((err) => {
        log("error", "session_attach_crashed", { engine: engine.id, reason: err?.message });
      });
    });
  }
  // 其余情况：decision.action === "active" 由协调器在沉降窗口结束后派发 attachSession；
  //           superseded 则等那一次落地（结果走 SSE session_attached / session_attach_failed）。
}

// ---------- DELETE /api/session（B-12：真删除，带可撤销备份）----------

/**
 * 删除一个会话文件：校验（根内 .jsonl / 非当前附着）→ 移到 backups/deleted-sessions/<ts>/<相对路径> → 失效列表缓存。
 * 只用 query.path（DELETE 不带请求体）；日志只记路径与备份位置，不记正文。
 */
/** 所有引擎正在用（已附着或已打开）的会话文件 */
function claimedSessionFiles() {
  const out = [];
  for (const engine of pool.list()) {
    if (engine.sessionFile) out.push(engine.sessionFile);
    if (engine.claimedSessionFile) out.push(engine.claimedSessionFile);
  }
  return out;
}

async function handleSessionDelete(req, res) {
  const raw = queryParam(req, "path");
  // 全局端点：任何引擎正在用的会话都不允许删（不只是主引擎）
  const all = claimedSessionFiles();
  let attachedFile = null;
  if (typeof raw === "string" && raw.trim()) {
    const target = path.resolve(raw.trim());
    attachedFile = all.find((file) => samePath(path.resolve(file), target)) ?? null;
  }
  try {
    // #49：删会话时同步清掉孤立的标题记录（键按删除前的绝对路径算，删后文件已不在了）
    const titleKey = typeof raw === "string" && raw.trim() ? titleKeyOf(path.resolve(raw.trim())) : null;
    const result = await deleteSessionFile({
      rawPath: raw,
      roots: [SCAN_DIR, AGENT_SESSIONS_DIR].filter(Boolean),
      backupRoot: DELETED_BACKUP_ROOT,
      attachedFile,
      onDeleted: async ({ deleted }) => {
        const key = titleKey ?? titleKeyOf(deleted);
        if (titleStore.delete(key)) {
          await titleStore.flush();
          log("info", "session_title_pruned", { key, file: deleted });
        }
      },
    });
    // 与 fork/clone 同一套失效口径：缓存不清，列表会继续显示已删会话（刷新也不消失）
    sessionIndex.invalidate();
    log("info", "session_deleted", { path: result.deleted, backup: result.backup, bytes: result.bytes });
    sendJson(res, 200, { ok: true, deleted: result.deleted, backup: result.backup });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    log("warn", "session_delete_failed", { path: typeof raw === "string" ? raw : null, code, reason: err?.message });
    sendError(res, HTTP_STATUS[code], code, err?.message || "删除失败");
  }
}

// ---------- POST /api/sessions/relocate（#62：项目目录改名/移动 → 迁移会话）----------

/** 引擎正在「真用着」的会话文件（streaming 中 / 已附着）——这类文件不许迁移 */
function activeSessionFiles() {
  const out = [];
  for (const engine of pool.list()) {
    const stateFile = engine.rpc?.lastGetState?.sessionFile;
    if (typeof stateFile === "string" && stateFile) out.push(stateFile);
    if (engine.state === "streaming") {
      if (typeof engine.sessionFile === "string" && engine.sessionFile) out.push(engine.sessionFile);
      if (typeof engine.extra?.claim === "string" && engine.extra.claim) out.push(engine.extra.claim);
    }
  }
  return [...new Set(out.map((file) => path.resolve(file)))];
}

/** 磁盘上的会话文件搬了家 → sidecar 键同步搬家（标题 / 来源各一份） */
function moveSidecarKeys(titleMoves, originMoves) {
  for (const [oldKey, newKey] of titleMoves) {
    const title = titleStore.get(oldKey);
    if (title == null || oldKey === newKey) continue;
    titleStore.delete(oldKey);
    try {
      titleStore.set(newKey, title);
    } catch (err) {
      log("warn", "session_title_relocate_failed", { from: oldKey, to: newKey, reason: err?.message });
    }
  }
  for (const [oldKey, newKey] of originMoves) {
    const record = originStore.get(oldKey);
    if (!record || oldKey === newKey) continue;
    originStore.delete(oldKey);
    originStore.set(newKey, { origin: record.origin, reason: record.reason }, new Date(record.classifiedAt));
  }
}

/**
 * 目录改名/移动后的会话迁移：
 * body `{ oldCwd, newCwd }`（整组：扫 header.cwd 等于 oldCwd 的会话）或 `{ files: [...], newCwd }`。
 * 迁移成功后同步 title / origin / last-session 记忆与只读占用（engine.extra.claim）。
 */
async function handleSessionsRelocate(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  try {
    const result = await relocateSessions({
      oldCwd: typeof body?.oldCwd === "string" ? body.oldCwd : null,
      files: Array.isArray(body?.files) ? body.files : [],
      newCwd: typeof body?.newCwd === "string" ? body.newCwd : "",
      roots: [SCAN_DIR, AGENT_SESSIONS_DIR].filter(Boolean),
      backupRoot: RELOCATED_BACKUP_ROOT,
      activeFiles: activeSessionFiles(),
    });

    // sidecar + 记忆 + 只读占用：全部按 relocated[].from → to 对齐
    const titleMoves = new Map();
    const originMoves = new Map();
    let claims = 0;
    for (const moved of result.relocated) {
      const fromKey = titleKeyOf(moved.from);
      const toKey = titleKeyOf(moved.to);
      titleMoves.set(fromKey, toKey);
      originMoves.set(fromKey, toKey);
      for (const engine of pool.list()) {
        if (typeof engine.extra?.claim === "string" && samePath(engine.extra.claim, moved.from)) {
          engine.extra.claim = moved.to; // 只是打开失败留下的只读占位：跟着搬家，不算占用
          claims += 1;
        }
      }
    }
    moveSidecarKeys(titleMoves, originMoves);
    const movedMemory = lastSessionByClient.relocatePaths(result.relocated, result.newCwd, result.oldCwd);
    // #63：项目记忆的 key 跟着目录改名/移动走（target 已存在时按 at 较新者胜）
    const movedProjects = mcpProjects.relocate(result.oldCwd, result.newCwd);
    await titleStore.flush();
    await originStore.flush();
    await lastSessionByClient.flush();
    await mcpProjects.flush();
    sessionIndex.invalidate();

    log("info", "sessions_relocated", {
      oldCwd: result.oldCwd,
      newCwd: result.newCwd,
      count: result.count,
      claims,
      memory: movedMemory,
      projects: movedProjects,
      backup: RELOCATED_BACKUP_ROOT,
    });
    sendJson(res, 200, { ok: true, ...result });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    log("warn", "sessions_relocate_failed", {
      oldCwd: typeof body?.oldCwd === "string" ? body.oldCwd : null,
      newCwd: typeof body?.newCwd === "string" ? body.newCwd : null,
      code,
      reason: err?.message,
    });
    sendError(res, HTTP_STATUS[code], code, err?.message || "迁移失败");
  }
}

// ---------- /api/session/new（M1 · 03 §5 / A1 · T1）----------

/**
 * 把本列引擎换到 nextCwd（A1 / T1）：停旧子进程 → 按新 cwd 重算 MCP 名单 → 重建 rpc → 等 idle。
 * `createRpc` 是 engine 级，只有本列受影响；调用方必须先校验目录再调这里。
 */
async function restartEngineForCwd(engine, nextCwd) {
  const oldPid = engine.rpc?.snapshot?.().pid ?? null;
  const fromCwd = engine.extra.cwd;
  engine.extra.restarting = true;
  engine.extra.attachToken += 1; // 取消还在路上的接管
  attachCoordinator.reset(engine, "session-new-cwd"); // 换目录：排队中的 open 目标作废
  engine.extra.pendingExtDialogs?.clear();
  log("info", "session_new_cwd_restart_start", { engine: engine.id, from: fromCwd, to: nextCwd, oldPid });
  try {
    await engine.rpc.stop("session-new-cwd");
    engine.extra.cwd = nextCwd;
    engine.extra.claim = null; // 新目录 = 新空会话，旧会话不再被本引擎占用
    forgetRememberedSession(engine.owner ?? engine.id, "session-new-cwd"); // 新空会话：不再恢复旧会话
    resetSseTail(engine, "engine-restart"); // 换进程/换目录 = 换会话：旧尾巴不能补给新会话
    // 不能沿用旧名单：项目级 .pi/mcp.json 规则按 cwd 变（F15 / 设计 §3.A 风险），
    // 本项目的记忆（#63）也按 cwd 算：换到另一个项目就拿那个项目的名单。
    const projectMcp = mcpProjects.get(nextCwd)?.servers ?? null;
    const resolvedMcp = resolveMcpServers({ cwd: nextCwd, config: mcpShell.config, project: projectMcp });
    if (resolvedMcp.source === "project") {
      log("info", "mcp_project_memory_hit", { client: engine.owner ?? engine.id, cwd: nextCwd, servers: resolvedMcp.servers });
    }
    engine.mcp = resolvedMcp.servers;
    applyMcpShim(engine);
    engine.rpc = createRpc(engine, nextCwd);
    engine.rpc.start();
    await waitForState(engine.rpc, (r) => r.state === "idle" || r.state === "failed", 45000);
    if (engine.rpc.state !== "idle") throw new Error(`pi 未进入 idle（state=${engine.rpc.state}）`);
    log("info", "session_new_cwd_restart_done", {
      engine: engine.id,
      cwd: nextCwd,
      oldPid,
      newPid: engine.rpc.snapshot().pid,
      mcp: engine.mcp,
    });
  } finally {
    engine.extra.restarting = false;
  }
}

/**
 * 新建会话：可带 `{cwd}`（A1 / T1）→ 该列引擎切到新目录后 new_session → get_state → noteGetState。
 * - 不传 cwd：行为不变（运行时 cwd），响应仍带 `cwd`；
 * - 传 cwd：先校验（不存在/非目录 → 400 BAD_REQUEST，不动进程），与当前目录相同则不重启；
 *   不同则只重启本列引擎（1–3s，MCP 名单按新 cwd 重算）；
 * - streaming 中拒绝（409）：切换会话会让正在跑的回合被 abort，不能静默丢内容。
 * H-5：此端点**不落盘**——pi 只有在出现 user/assistant 消息后才创建 .jsonl。
 */
async function handleNewSession(engine, req, res) {
  const startedAt = Date.now();
  const client = engine.owner ?? engine.id;
  let nextCwd = null;
  // #74：失败可取证 —— 每次非 2xx 都落一条结构化日志（成功路径保持现状）。
  // 没有这条日志时，用户看到的「点新建会话没反应」在桥侧完全无痕，无法归因 400/409/503。
  const fail = (status, code, message) => {
    log("warn", "session_new_failed", {
      client,
      cwd: nextCwd ?? engine.extra.cwd ?? null,
      code,
      status,
      ms: Date.now() - startedAt,
    });
    sendError(res, status, code, message);
  };
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return fail(HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
  }
  // 先校验目录再碰进程：目录不合法时保持原引擎与原会话
  if (body?.cwd !== undefined && body?.cwd !== null) {
    try {
      nextCwd = await resolveProjectDir(body.cwd);
    } catch (err) {
      return fail(HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "cwd 不合法");
    }
  }
  const rpc0 = engine.rpc;
  if (!rpc0) return fail(503, "PI_NOT_READY", "pi 未就绪");
  if (rpc0.state === "streaming" || rpc0.lastGetState?.isStreaming === true) {
    return fail(409, "CONFLICT", "正在运行中：请先中止再新建会话");
  }
  if (engine.extra.restarting) return fail(503, "PI_NOT_READY", "引擎正在重启中");

  // 目录相同（忽略大小写/尾部分隔符）→ 不重启，直接 new_session
  if (nextCwd && !sameProjectDir(nextCwd, engine.extra.cwd)) {
    try {
      await restartEngineForCwd(engine, nextCwd);
    } catch (err) {
      log("error", "session_new_cwd_restart_failed", { engine: engine.id, to: nextCwd, reason: err?.code || err?.message });
      return fail(502, "PI_ERROR", `切换目录失败：${err.message}`);
    }
  }

  const rpc = engine.rpc;
  try {
    // 与 switch_session 同一口径：「离开旧会话」这一刻就清尾巴（之后产生的帧属于新会话）
    resetSseTail(engine, "new_session");
    attachCoordinator.reset(engine, "new-session"); // 新建空会话：排队中的 open 目标作废（否则会把会话又切回去）
    const data = await rpc.request("new_session");
    if (data?.cancelled === true) {
      log("warn", "session_new_cancelled", { engine: engine.id, reason: "extension" });
      return fail(409, "CONFLICT", "扩展取消了新建会话");
    }
    const state = await rpc.request("get_state");
    rpc.noteGetState(state);
    engine.extra.claim = state?.sessionFile ? path.resolve(state.sessionFile) : null;
    // 新会话还没落盘（H-5）→ 清掉「旧会话」记录，避免重连时把用户丢回上一个会话
    noteSessionForEngine(engine, state, engine.extra.cwd);
    // F3/F5：pi 的 new_session 不接受 cwd，用的是**运行时 cwd**。
    // 换目录已在上面通过重启子进程完成（运行时 cwd = 新目录）；同目录/未传 cwd 时
    // 运行时 cwd 与 extra.cwd 已在 attach/restart 对齐，这里只把真相回给前端。
    const cwd = engine.extra.cwd;
    log("info", "session_created", { engine: engine.id, sessionId: state?.sessionId ?? null, cwd });
    sendJson(res, 200, { sessionId: state?.sessionId ?? null, cwd, state });
  } catch (err) {
    const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
    return fail(HTTP_STATUS[code], code, err?.message || "pi 请求失败");
  }
}

// ---------- /api/prompt、/api/abort ----------

const STREAMING_BEHAVIORS = new Set(["steer", "followUp"]);

function validateImages(images) {
  if (!Array.isArray(images)) throw Object.assign(new Error("images 必须是数组"), { code: "BAD_REQUEST" });
  return images.map((img, i) => {
    const ok =
      img &&
      typeof img === "object" &&
      img.type === "image" &&
      typeof img.data === "string" &&
      img.data.length > 0 &&
      typeof img.mimeType === "string";
    if (!ok) throw Object.assign(new Error(`images[${i}] 需为 {type:"image",data,mimeType}`), { code: "BAD_REQUEST" });
    return { type: "image", data: img.data, mimeType: img.mimeType };
  });
}

/**
 * v1.6 计划协议 §2.2：/plan 桥侧改写。
 * 触发：message.trim() === "/plan" 或以 "/plan "（后跟空格）开头；其余返回 null（原文一字不改）。
 * 改写后的文本以「[pi-shell 计划阶段]」开头，不会被再次识别（幂等）。
 */
function rewritePlanPrompt(rawMessage, cwd) {
  if (typeof rawMessage !== "string") return null;
  const trimmed = rawMessage.trim();
  if (trimmed !== "/plan" && !trimmed.startsWith("/plan ")) return null;
  const arg = trimmed.slice("/plan".length).trim();
  const request = arg || "（用户未指定，先问我想要什么）";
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

/**
 * #77a：内置命令的本地动作（`kind:"local"`）—— 只有这里允许碰文件 / 重启引擎。
 * 副作用集中在这一层；`commands.mjs` 保持纯函数（§2.1.4）。
 */

/** `/reload`：复用 #66 的重启路径（会话 / 模型 / 思考 / MCP 全保留），不另写 spawn */
async function runLocalRestart(engine) {
  const startedAt = Date.now();
  await restartEngineForModels(engine);
  return { pid: engine.rpc?.snapshot?.().pid ?? null, ms: Date.now() - startedAt };
}

/**
 * `/trust`：写 pi 官方位置的 `~/.pi/agent/trust.json`。
 * #77c：实现搬到 `pi-config.mjs`（写盘口径与 `/api/builtin/exec {name:"trust"}` 共用一份），这里只做转接。
 */
async function runLocalTrust(engine) {
  const cwd = engine.extra?.cwd || primaryCwd();
  const saved = await writeTrust({ agentDir: AGENT_DIR, cwd, decision: "always", log });
  return {
    path: saved.file,
    cwd: saved.cwd,
    decision: saved.stored,
    needsRestart: saved.needsRestart,
  };
}

/**
 * `/import <路径>`：校验 JSONL header → 复制进会话目录（按 header.cwd 编码的子目录）→ `switch_session` 接管。
 * 保留 pi 原语义：会话 ID 与工作目录以 header 为准（不是「当前列」的）。
 */
async function runLocalImport(engine, args) {
  const raw = String(args?.path ?? "").trim();
  if (!raw) throw Object.assign(new Error("用法：/import <会话.jsonl 路径>"), { code: "BAD_REQUEST" });
  const src = path.resolve(raw);
  let text;
  try {
    text = await fsp.readFile(src, "utf8");
  } catch {
    throw Object.assign(new Error(`会话文件不存在：${src}`), { code: "NOT_FOUND" });
  }
  const firstLine = text.split("\n")[0] ?? "";
  let header;
  try {
    header = JSON.parse(firstLine.replace(/^\uFEFF/, ""));
  } catch {
    throw Object.assign(new Error("不是合法 JSONL（第 1 行不是 JSON）"), { code: "BAD_REQUEST" });
  }
  if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
    throw Object.assign(new Error("缺少 session header（需要 {type:\"session\", id}）"), { code: "BAD_REQUEST" });
  }
  if (!/^[A-Za-z0-9._-]+$/.test(header.id)) {
    throw Object.assign(new Error(`会话 id 含非法字符：${header.id}`), { code: "BAD_REQUEST" });
  }
  const cwd = typeof header.cwd === "string" && header.cwd ? header.cwd : engine.extra?.cwd || primaryCwd();
  const destDir = path.join(SCAN_DIR, encodeSessionDirName(cwd));
  await fsp.mkdir(destDir, { recursive: true });
  const dest = path.join(destDir, `${header.id}.jsonl`);
  await fsp.writeFile(dest, text, "utf8");
  const landed = await attachSession(engine, dest, { reason: "builtin-import" });
  log("info", "builtin_import", { from: src, to: dest, cwd, landed: landed?.landed ?? null });
  return { sessionFile: dest, cwd, landed: landed?.landed ?? null };
}

/** 本地动作派发（`kind:"local"`） */
async function runLocalBuiltin(engine, route) {
  switch (route.action) {
    case "restart":
      return runLocalRestart(engine);
    case "trust":
      return runLocalTrust(engine);
    case "import":
      return runLocalImport(engine, route.args);
    default:
      throw Object.assign(new Error(`未实现的本地动作：${route.action}`), { code: "BAD_REQUEST" });
  }
}

// 改状态类 RPC → 执行后补一次 get_state 对账（同样只在「执行命令」这条路上，不在请求热路径）
const BUILTIN_STATE_REFRESH = new Set(["set_model", "set_thinking_level", "set_session_name", "compact", "fork", "clone"]);

/**
 * #77a：`/api/prompt` 的内置命令拦截。命中返回 true（响应已发出），未命中返回 false（调用方走今天的路径）。
 * 性能（§2.1.4）：命中判定只做一次 `Map.get`（parseBuiltin/routeBuiltin 都是纯内存）；
 * 请求路径上唯一允许的 IO 是 `local` 动作自身（trust / import / restart）。
 * 忙碌策略不静默：`busy:"deny"` 且引擎在 streaming → 409 `COMMAND_BUSY`。
 */
async function handleBuiltinCommand(engine, res, parsed) {
  const startedAt = Date.now();
  const cmd = getBuiltinCommand(parsed.name);
  const route = routeBuiltin({ name: parsed.name, args: parsed.args, engine });
  if (!cmd || !route) return false;
  const kind = route.kind;
  const rpc = engine.rpc;

  if (cmd.busy === "deny" && (rpc?.state === "streaming" || rpc?.lastGetState?.isStreaming === true)) {
    log("warn", "builtin_command_busy", { engine: engine.id, name: cmd.name, cls: cmd.cls });
    const message = `正在跑，先中止再执行 /${cmd.name}`;
    sendJson(res, 409, {
      error: { code: "CONFLICT", message },
      handled: false,
      code: "COMMAND_BUSY",
      message,
    });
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
      // 改状态类 RPC：补一次 get_state 对账（否则 /api/health 与 session/view 会停在旧模型/旧名）
      if (BUILTIN_STATE_REFRESH.has(route.command)) {
        const state = await rpc.request("get_state").catch(() => null);
        if (state) rpc.noteGetState(state);
      }
      return done({ kind: "rpc", command: route.command, echo: route.echo ?? null, result: result ?? null });
    }
    if (kind === "local") {
      const result = await runLocalBuiltin(engine, route);
      return done({ kind: "local", action: route.action, result });
    }
    if (kind === "external") {
      // 不执行（C3 由用户确认后拉起，#77b 接线）：把意图交前端
      return done({ kind: "external", action: cmd.name, cmd: route.cmd, args: route.args });
    }
    if (kind === "unsupported") {
      return done({ kind: "unsupported", action: cmd.name, reason: route.reason, terminalHint: route.terminalHint });
    }
    // ui：桥不执行，交前端（#77b）
    return done({ kind: "ui", action: route.action, args: route.args });
  } catch (err) {
    log("warn", "builtin_command_failed", {
      engine: engine.id,
      name: cmd.name,
      kind,
      code: err?.code ?? null,
      ms: Date.now() - startedAt,
    });
    sendRpcError(res, err);
    return true;
  }
}

async function handlePrompt(engine, req, res) {
  const rpc = engine.rpc;
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
    return;
  }
  if (!rpc) {
    sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
    return;
  }

  const params = {};
  const message = typeof body.message === "string" ? body.message : null;
  const hasImages = Array.isArray(body.images) && body.images.length > 0;
  if (!message && !hasImages) {
    sendError(res, 400, "BAD_REQUEST", "message 不能为空");
    return;
  }
  // #77a：内置命令拦截（26 条静态表）——命中就不需要再问模型；未命中（含 /plan）走今天的路径
  if (message) {
    const parsed = parseBuiltin(message);
    if (parsed && (await handleBuiltinCommand(engine, res, parsed))) return;
  }
  // attach-coalesce：prompt 会被 pi 串行执行，但「已登记、还没派发」的接管不会排在它前面 ——
  // 必须先把切换推到落定，否则 prompt 落到旧会话上，又被紧接着那次 switch_session 的 resetStream 抹掉。
  // 没有待落定的接管时零成本（同步返回，不加延迟）。
  const flushed = await attachCoordinator.flush(engine);
  if (flushed.waitedMs > 0) log("info", "prompt_waited_for_attach", { engine: engine.id, waitedMs: flushed.waitedMs, ok: flushed.ok });
  // /plan 改写只影响发给 pi 的文本；会话里显示的用户消息由前端保留原文
  const planMessage = message ? rewritePlanPrompt(message, engine.extra?.cwd || primaryCwd()) : null;
  if (message) params.message = planMessage ?? message;
  if (body.images !== undefined) {
    try {
      params.images = validateImages(body.images);
    } catch (err) {
      sendError(res, 400, err.code, err.message);
      return;
    }
  }
  if (body.streamingBehavior !== undefined) {
    if (!STREAMING_BEHAVIORS.has(body.streamingBehavior)) {
      sendError(res, 400, "BAD_REQUEST", 'streamingBehavior 只能是 "steer" 或 "followUp"');
      return;
    }
    params.streamingBehavior = body.streamingBehavior;
  }

  if (planMessage) log("info", "prompt_rewritten", { kind: "plan", engine: engine.id, bytes: planMessage.length });

  try {
    // 504 TIMEOUT 只表示**命令回执**超时：事件流可能仍在继续，前端不得据此重发（03 §10）
    const data = await rpc.request("prompt", params);
    const disposition = data?.disposition ?? null;
    rpc.notePromptDisposition(disposition);
    log("info", "prompt_accepted", { engine: engine.id, disposition });
    sendJson(res, 200, { disposition });
  } catch (err) {
    // 已知：streaming 中不带 streamingBehavior 会被 pi 拒绝（success:false → 502），前端按错误码提示
    sendRpcError(res, err);
  }
}

async function handleAbort(engine, res) {
  const rpc = engine.rpc;
  if (!rpc) {
    sendError(res, 503, "PI_NOT_READY", "pi 未就绪");
    return;
  }
  try {
    // abort 会等 pi 侧回到 idle 才回执；超时同样只代表回执超时（03 §10）
    await rpc.request("abort");
    log("info", "abort_ok", { engine: engine.id });
    sendJson(res, 200, { ok: true });
  } catch (err) {
    sendRpcError(res, err);
  }
}

// ---------- 客户端标识 → 引擎（第三批）----------

/**
 * 客户端标识：优先请求头 X-Pi-Shell-Client（前端统一注入）；EventSource 不能自定义头，
 * 所以同时接受 ?client=（与 SSE 帧里的 engine 字段同一个值）。缺省 = "default"（既有脚本/单引擎语义）
 */
function clientIdOf(req) {
  return explicitClientIdOf(req) ?? DEFAULT_CLIENT;
}

/**
 * 显式客户端标识（未带 → null）。与 clientIdOf 的区别：这里不用 "default" 兜底，
 * 供「按 client 取引擎、未带就回落主引擎」的读端点使用（B1 / T5）。
 */
function explicitClientIdOf(req) {
  const raw = req.headers?.["x-pi-shell-client"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const fromHeader = typeof value === "string" ? value.trim() : "";
  if (fromHeader) return fromHeader;
  const fromQuery = queryParam(req, "client");
  return fromQuery.trim() || null;
}

/** N1-a：标签页标识（每页随机、不持久化）。EventSource 不能自定义头 → 同时接受 ?tab=。 */
function tabIdOf(req) {
  const raw = req.headers?.["x-pi-shell-tab"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const fromHeader = typeof value === "string" ? value.trim() : "";
  if (fromHeader) return fromHeader;
  return queryParam(req, "tab").trim() || null;
}

/** 桥侧发过一个引擎（已被认领但还没 start 的情况：补齐启动） */
function ensureStarted(engine) {
  if (engine?.rpc && engine.rpc.state === "not_started") engine.rpc.start();
  return engine;
}

/**
 * 重连恢复（P0）：引擎被空闲回收后用同一 clientId 回来 → 用原会话把新引擎切回去。
 * 契约：
 *   - 成功 → 广播 `session_attached`（复用现有帧，前端直接 setAttachState("attached")）+ `engine_restored` 日志；
 *   - 文件已删/被移 → `session_attach_failed{code:NOT_FOUND}` + `engine_restore_failed` 日志，
 *     引擎保持空会话（**不得静默**）；
 *   - 与用户显式 open 共用 attachToken：用户在恢复完成前自己打开了别的会话 → 本次恢复放弃，不广播噪音。
 */
function scheduleEngineRestore(engine, clientId, memory) {
  setImmediate(() => {
    restoreEngineSession(engine, clientId, memory).catch((err) => {
      log("error", "engine_restore_crashed", { client: clientId, engine: engine.id, reason: err?.code || err?.message });
    });
  });
}

/** 恢复时尽量把模型/思考级别也带回来（会话已恢复；失败只告警，不回退会话） */
async function restoreModelAndThinking(engine, clientId, memory, state) {
  const rpc = engine.rpc;
  if (!rpc || !memory) return state;
  let latest = state;
  let changed = false;
  const want = memory.model;
  if (want?.provider && want?.id) {
    const current = latest?.model ?? null;
    if (!current || current.provider !== want.provider || current.id !== want.id) {
      try {
        await rpc.request("set_model", { provider: want.provider, modelId: want.id });
        changed = true;
        log("info", "engine_restore_model", { client: clientId, engine: engine.id, provider: want.provider, modelId: want.id });
      } catch (err) {
        log("warn", "engine_restore_model_failed", {
          client: clientId,
          engine: engine.id,
          provider: want.provider,
          modelId: want.id,
          reason: err?.code || err?.message,
        });
      }
    }
  }
  const level = memory.thinkingLevel;
  if (level && latest?.thinkingLevel && latest.thinkingLevel !== level) {
    try {
      await rpc.request("set_thinking_level", { level });
      changed = true;
      log("info", "engine_restore_thinking", { client: clientId, engine: engine.id, level });
    } catch (err) {
      log("warn", "engine_restore_thinking_failed", { client: clientId, engine: engine.id, level, reason: err?.code || err?.message });
    }
  }
  if (!changed) return latest;
  const refreshed = await rpc.request("get_state").catch(() => null);
  if (refreshed) {
    rpc.noteGetState(refreshed);
    return refreshed;
  }
  return latest;
}

async function restoreEngineSession(engine, clientId, memory) {
  const sessionFile = memory?.path ?? null;
  if (!engine || !sessionFile) return;
  // v1.5.5：恢复期间引擎看起来 idle 且可能没有 SSE（脚本/纯 API 客户端）→ 标记 busy：
  // 否则 idleMs 短时 idle-sweep 会把正在 switch_session 的引擎 SIGTERM 掉，
  // 恢复只能以 engine_restore_failed PI_NOT_READY 收场（claim 已回 200，客户端等不到 engine_restored）。
  engine.beginBusy();
  syncWakeLock();
  try {
    await restoreEngineSessionInner(engine, clientId, memory);
  } finally {
    engine.endBusy();
    syncWakeLock();
  }
}

async function restoreEngineSessionInner(engine, clientId, memory) {
  const sessionFile = memory?.path ?? null;
  if (!engine || !sessionFile) return;
  const startedAt = Date.now();
  const token = ++engine.extra.attachToken; // 与用户显式 open 共用取消令牌
  attachCoordinator.reset(engine, "engine-restore"); // 恢复要独占这次切换，排队中的 open 目标作废
  const rpc = engine.rpc;
  const failed = (code, reason) => {
    broadcast(engine, {
      type: "session_attach_failed",
      sessionFile,
      code,
      reason,
      ms: Date.now() - startedAt,
    });
    log("warn", "engine_restore_failed", { client: clientId, engine: engine.id, sessionFile, code, reason });
    // 恢复不了原会话：
    // - NOT_FOUND（文件已删/被移）→ 从记忆里删掉该条（否则每次重连都撞同一个失败），
    //   后续用户在新会话里发消息时 noteSessionForEngine 会重新记上真实现状；
    // - 其余失败 → 记忆跟随引擎当前真相（pi 启动时会建一个空会话），
    //   否则用户在新会话里的内容会在回收后丢失；
    // - PI_NOT_READY（引擎没起来）不动记忆：留给下次重连再试。
    if (code === "NOT_FOUND") {
      forgetRememberedSession(clientId, "session-file-missing");
    } else if (code !== "PI_NOT_READY" && rpc && !rpc.failed) {
      noteSessionForEngine(engine, rpc.lastGetState ?? null, engine.extra.cwd);
    }
  };
  // 被新的 open 覆盖 / 引擎对象换了 rpc（重启 / 切工作区）→ 本次恢复作废
  const superseded = () => token !== engine.extra.attachToken || engine.rpc !== rpc;

  if (!rpc) {
    failed("PI_NOT_READY", "pi 未就绪");
    return;
  }
  try {
    await waitForState(rpc, (r) => r.state === "idle" || r.state === "failed", 45000);
  } catch {
    if (superseded()) return;
    failed("PI_NOT_READY", "pi 未在 45s 内就绪");
    return;
  }
  if (superseded()) {
    log("info", "engine_restore_superseded", { client: clientId, engine: engine.id, sessionFile });
    return;
  }
  if (rpc.state === "failed") {
    failed("PI_NOT_READY", "pi 启动失败");
    return;
  }
  // 文件已被删除/移动：明确失败（NOT_FOUND），引擎保持空会话，不静默
  let exists = false;
  try {
    exists = (await fsp.stat(sessionFile)).isFile();
  } catch {
    exists = false;
  }
  if (!exists) {
    failed("NOT_FOUND", "原会话文件已删除或移动");
    return;
  }
  // 不回归「同会话双开 409」：引擎被回收期间别的客户端可能已经打开了同一会话 → 不抢
  const owner = pool.sessionOwner(sessionFile, { except: engine.id });
  if (owner) {
    failed("CONFLICT", `该会话已在另一个标签页打开（${owner.id}）`);
    return;
  }
  // 用户在恢复完成前已经主动打开/切换了会话 → 尊重用户，不覆盖
  const claimed = engine.claimedSessionFile;
  if (claimed && !samePath(claimed, sessionFile)) {
    log("info", "engine_restore_skipped", { client: clientId, engine: engine.id, sessionFile, claimed });
    return;
  }
  try {
    resetSseTail(engine, "engine-restore");
    if (!engine.extra.claim) engine.extra.claim = sessionFile; // 恢复期间先占位（同会话双开拦得住）
    const switched = await rpc.request("switch_session", { sessionPath: sessionFile }, { timeoutMs: 60000 });
    if (superseded()) {
      log("info", "engine_restore_superseded", { client: clientId, engine: engine.id, sessionFile });
      return;
    }
    if (switched?.cancelled === true) {
      engine.extra.claim = null;
      failed("CANCELLED", "扩展取消了切换");
      return;
    }
    let state = await rpc.request("get_state");
    rpc.noteGetState(state);
    const attached = state?.sessionFile ? path.resolve(state.sessionFile) : sessionFile;
    if (!samePath(attached, sessionFile)) {
      engine.extra.claim = null;
      failed("RESTORE_MISMATCH", `pi 实际附着到 ${attached}`);
      return;
    }
    engine.extra.claim = attached;
    // cwd 真相：会话 header 优先（T2 的 readSessionCwd 复用）；恢复时引擎本来就是按它起的
    const cwd = applySessionCwd(engine, await readSessionCwd(attached), attached) ?? engine.extra.cwd;
    state = await restoreModelAndThinking(engine, clientId, memory, state);
    // #45：重连恢复的 leafId 走文件直读（大会话不再受单行上限约束，也不再等 30s 超时）
    const leaf = await readAttachLeafId(engine, attached, "reconnect-restore");
    const ms = Date.now() - startedAt;
    broadcast(engine, {
      type: "session_attached",
      sessionFile: attached,
      sessionId: state?.sessionId ?? null,
      leafId: leaf.leafId,
      ms,
      restored: true,
    });
    log("info", "engine_restored", {
      client: clientId,
      engine: engine.id,
      sessionFile: attached,
      cwd,
      sessionId: state?.sessionId ?? null,
      ms,
    });
    noteSessionForEngine(engine, state, cwd); // 记忆按最新真相刷新
  } catch (err) {
    if (superseded()) return;
    engine.extra.claim = null;
    const code = /working directory does not exist/i.test(err?.message || "") ? "CONFLICT" : err?.code || "PI_ERROR";
    failed(code, err?.message || "恢复原会话失败");
  }
}

/** 取/建一个客户端自己的引擎；超上限抛 PI_NOT_READY（不静默降级） */
function claimEngine(clientId, mcp = null, tabId = null) {
  // Q6：认领前先回收空闲引擎 —— 关标签页后 60s 内新开标签页不能被旧引擎占着名额（「开太多」）。
  // sweep 是同步移除池内记录的（rpc.stop 异步），所以下面的 find/unowned/full 看到的是清完僵尸后的池。
  pool.sweep();
  const hit = pool.find(clientId);
  if (hit) {
    hit.touchTab(tabId);
    return ensureStarted(hit.touch());
  }
  // 引导引擎（未被认领）先给第一个客户端：单标签页/既有脚本都只跑 1 个 pi 进程。
  // 【第四批修正】必须先看「有没有未认领的引擎」再判上限：PI_SHELL_MAX_ENGINES=1 时
  // 引导引擎已占满池子，先判 full 会把第一个标签页永远挡在 503 外（页面永远拿不到 pid/version）。
  const unowned = pool.list().find((engine) => !engine.owner);
  if (unowned) {
    const owned = pool.own(unowned, clientId);
    owned.touchTab(tabId);
    ensureStarted(owned);
    // v1.5.2：桥重启后引导引擎还没有归属 —— 第一次认领也要用（持久化的）记忆把原会话接回来。
    // 引导引擎按 INITIAL_CWD 起，恢复会 switch_session 并用会话 header 的 cwd 回写（restoreEngineSession）。
    const rememberedForAdopt = lastSessionByClient.get(clientId) ?? null;
    if (rememberedForAdopt?.path) {
      log("info", "session_memory_hit", {
        client: clientId,
        engine: owned.id,
        sessionFile: rememberedForAdopt.path,
        cwd: rememberedForAdopt.cwd ?? null,
        via: "bootstrap-adopt",
      });
      scheduleEngineRestore(owned, clientId, rememberedForAdopt);
    }
    return owned;
  }
  if (pool.full()) throw pool.capacityError();
  // P0 重连恢复：该客户端上次的会话（引擎被 idle-sweep 回收后仍然记得）→
  // 用原会话的 cwd 起引擎（不是 INITIAL_CWD），起来后立刻 switch_session 回去。
  const remembered = lastSessionByClient.get(clientId) ?? null;
  const restoreCwd = restoreCwdFor(remembered);
  log("info", "engine_created", {
    client: clientId,
    count: pool.liveCount() + 1,
    max: MAX_ENGINES,
    mcp,
    tab: tabId,
    cwd: restoreCwd ?? INITIAL_CWD,
    restore: remembered?.path ?? null,
  });
  const engine = pool.add(createEngine(clientId, { mcp, cwd: restoreCwd ?? INITIAL_CWD }));
  engine.touchTab(tabId);
  if (remembered?.path) scheduleEngineRestore(engine, clientId, remembered);
  return engine;
}

/** N1-a：同一 client 被新标签页认领后，旧 tab 的后续请求会被拒（409），避免两个页面互相顶掉 */
function tabConflictError(engine, tabId) {
  log("warn", "engine_tab_rejected", { client: engine.id, tab: tabId, currentTab: engine.tab });
  return Object.assign(new Error("该引擎已被另一个标签页接管，请刷新本页"), {
    code: "CONFLICT",
    status: 409,
  });
}

/**
 * 操作型端点的引擎归属：
 * - 该客户端已有引擎 → 用它；
 * - 缺省客户端（既有脚本）且池里只有一条引擎（标签页已认领）→ 共用它（单引擎兼容）；
 * - 其余 → 认领/新建（超上限 → 503）。
 */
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

/** 路由用：解析失败按错误码回（默认 503，tab 冲突 409） */
function opEngine(clientId, res, opts = {}) {
  try {
    return resolveOpEngine(clientId, opts);
  } catch (err) {
    if (err?.code === "CONFLICT") {
      sendError(res, err.status || 409, "CONFLICT", err.message);
      return null;
    }
    log("warn", "engine_capacity_reject", { client: clientId, count: pool.size, max: MAX_ENGINES, reason: err?.message });
    sendError(res, 503, "PI_NOT_READY", err.message);
    return null;
  }
}

// ---------- 路由 ----------

const handleRequest = async (req, res) => {
  const started = Date.now();
  let pathname = "/";
  try {
    pathname = new URL(req.url || "/", `http://${HOST}:${PORT}`).pathname;
  } catch {
    sendError(res, 400, "BAD_REQUEST", "malformed url");
    return;
  }

  const method = req.method || "GET";
  const clientId = clientIdOf(req);
  res.on("finish", () => {
    log("info", "request", {
      method,
      path: pathname,
      status: res.statusCode,
      ms: Date.now() - started,
      client: clientId === DEFAULT_CLIENT ? undefined : clientId,
    });
  });

  // 操作型端点的引擎（按需建）；超上限 → 已回 503，返回 null
  const needsEngine = () => opEngine(clientId, res, { tab: tabIdOf(req) });

  try {
    if (pathname === "/api/health") {
      if (method !== "GET" && method !== "HEAD") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      sendJson(res, 200, healthBody(clientId));
      return;
    }

    // MCP 按需：可选 server 清单 + 默认名单 + cwd 规则（UI 勾选面板的数据源）
    if (pathname === "/api/mcp/state") {
      if (method !== "GET" && method !== "HEAD") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      sendJson(res, 200, mcpStateBody(clientId));
      return;
    }

    // MCP 按需：写 pi-shell-mcp.json（default / rules）
    if (pathname === "/api/mcp/config") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      await handleMcpConfigWrite(req, res);
      return;
    }

    // N1-b：资源面板数据源（不创建引擎；一次返回所有引擎的 RSS/会话/MCP）
    if (pathname === "/api/engines/stats") {
      if (method !== "GET" && method !== "HEAD") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      sendJson(res, 200, await buildEngineStats());
      return;
    }

    // N1-b：用户主动释放引擎（资源面板「释放」/「只留当前列」）
    if (pathname === "/api/engine/release") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      await handleEngineRelease(req, res, clientId);
      return;
    }

    // 认领一个引擎（前端启动时就调）：超上限 → 503 + 明确文案，页面用 showNotice 显示
    if (pathname === "/api/engine/claim") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      // 请求体可带 {client, mcp}：client 覆盖请求头标识（脚本可直接指定列）；
      // mcp 缺省按 cwd 规则/配置 default 解析（默认空 = 不带 MCP）。
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendError(res, HTTP_STATUS[err?.code] || 400, err?.code || "BAD_REQUEST", err?.message || "请求体不合法");
        return;
      }
      const targetClient = typeof body.client === "string" && body.client.trim() ? body.client.trim() : clientId;
      const desiredMcp = Array.isArray(body.mcp) ? body.mcp : null;
      const engine = opEngine(targetClient, res, { mcp: desiredMcp, tab: tabIdOf(req) });
      if (!engine) return;
      // 已有引擎的 MCP 状态与请求不符：交给前端决定是否 POST /api/engine/restart
      // （pi 不支持进程内懒加载 MCP → 只能换子进程）。
      const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
      if (desiredMcp && !sameSet(engine.mcp, desiredMcp)) {
        log("info", "engine_mcp_mismatch", {
          client: targetClient,
          engine: engine.id,
          mcp: engine.mcp,
          requested: desiredMcp,
        });
        sendJson(res, 200, {
          needsRestart: true,
          mcp: engine.mcp,
          requestedMcp: desiredMcp,
          engine: engine.health(),
          engines: pool.snapshot(),
          engineCount: pool.size,
          maxEngines: MAX_ENGINES,
        });
        return;
      }
      log("info", "engine_claim", {
        client: targetClient,
        engine: engine.id,
        count: pool.size,
        max: MAX_ENGINES,
        mcp: engine.mcp,
      });
      sendJson(res, 200, {
        needsRestart: false,
        mcp: engine.mcp,
        engine: engine.health(),
        engines: pool.snapshot(),
        engineCount: pool.size,
        maxEngines: MAX_ENGINES,
      });
      return;
    }

    // 重建一个引擎以应用新的 MCP 设置（保持同一会话：switch_session 回原 sessionFile）
    if (pathname === "/api/engine/restart") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      await handleEngineRestart(req, res, clientId);
      return;
    }

    if (pathname === "/api/events") {
      if (method !== "GET") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      // SSE 也认领引擎（超上限 → 503，前端 EventSource 报错后走 claim 提示）
      const engine = needsEngine();
      if (!engine) return;
      openEventStream(req, res, engine);
      return;
    }

    if (pathname === "/api/sessions/title") {
      if (method !== "POST" && method !== "PATCH") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      await handleSessionTitle(req, res);
      return;
    }

    if (pathname === "/api/sessions/relocate") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      await handleSessionsRelocate(req, res);
      return;
    }

    if (pathname === "/api/sessions") {
      if (method !== "GET") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      await handleSessions(req, res, clientId);
      return;
    }

    if (pathname === "/api/workspace") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = needsEngine();
      if (!engine) return;
      await handleWorkspace(engine, req, res);
      return;
    }

    if (pathname === "/api/models") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = pickReadEngine({ client: explicitClientIdOf(req), find: (id) => pool.find(id), primary: primaryEngine() });
      await handleModels(req, res, engine);
      return;
    }

    if (pathname === "/api/models/reload") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      // #65/#66：按调用方那一列解析引擎（同一口径）；该列空闲则自动重启它拿新表
      const engine = pickReadEngine({ client: explicitClientIdOf(req), find: (id) => pool.find(id), primary: primaryEngine() });
      await handleModelsReload(req, res, engine);
      return;
    }

    if (pathname === "/api/model") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = needsEngine();
      if (!engine) return;
      await handleSetModel(engine, req, res);
      return;
    }

    if (pathname === "/api/thinking-levels") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = needsEngine();
      if (!engine) return;
      await handleThinkingLevels(engine, res);
      return;
    }

    if (pathname === "/api/thinking") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = needsEngine();
      if (!engine) return;
      await handleSetThinking(engine, req, res);
      return;
    }

    if (pathname === "/api/commands") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = pickReadEngine({ client: explicitClientIdOf(req), find: (id) => pool.find(id), primary: primaryEngine() });
      await handleCommands(res, engine);
      return;
    }

    if (pathname === "/api/clear-queue") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = needsEngine();
      if (!engine) return;
      await handleClearQueue(engine, res);
      return;
    }

    if (pathname === "/api/ext-ui-response") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = needsEngine();
      if (!engine) return;
      await handleExtUiResponse(engine, req, res);
      return;
    }

    if (pathname === "/api/builtin/exec") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      await handleBuiltinExec(req, res, clientId);
      return;
    }

    if (pathname === "/api/session/view") {
      if (method !== "GET" && method !== "HEAD") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      // 只读端点：解析不到引擎就 404，**不创建**新引擎（否则每个拼错的 client 都多一个 pi 进程）
      const engine = pickSessionEngine({ client: explicitClientIdOf(req), find: (id) => pool.find(id), primary: primaryEngine() });
      if (!engine) {
        sendError(res, 404, "NOT_FOUND", "未知 client：没有对应的会话引擎");
        return;
      }
      handleSessionView(engine, res);
      return;
    }

    if (pathname === "/api/session/entries") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      const engine = needsEngine();
      if (!engine) return;
      await handleSessionEntries(engine, req, res);
      return;
    }

    if (pathname === "/api/session/fork") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      // #51：显式 client 未绑定 → 409（不创建、不回落其他列的引擎）
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handleFork(ctx.engine, req, res);
      return;
    }

    if (pathname === "/api/session/clone") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handleClone(ctx.engine, res);
      return;
    }

    if (pathname === "/api/session/tree") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handleTree(ctx, res);
      return;
    }

    if (pathname === "/api/turn-changes") {
      if (method !== "GET") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handleTurnChanges(req, res, ctx);
      return;
    }

    if (pathname === "/api/git/diff") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handleGitDiff(req, res, ctx);
      return;
    }

    if (pathname === "/api/stats") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handleStats(ctx, res);
      return;
    }

    if (pathname === "/api/fs/dirs") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      await handleFsDirs(req, res);
      return;
    }

    if (pathname === "/api/fs/pick-dir") {
      if (method !== "POST") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      await handleFsPickDir(req, res);
      return;
    }

    if (pathname === "/api/files") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handleFiles(req, res, ctx);
      return;
    }

    if (pathname === "/api/file") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handleFile(req, res, ctx);
      return;
    }

    if (pathname === "/api/plan") {
      if (method !== "GET") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      let ctx;
      try {
        ctx = resolvePanelContext(req);
      } catch (err) {
        sendPanelError(res, err);
        return;
      }
      await handlePlan(req, res, ctx);
      return;
    }

    if (pathname === "/api/session/open") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      const engine = needsEngine();
      if (!engine) return;
      await handleSessionOpen(engine, req, res);
      return;
    }

    if (pathname === "/api/session") {
      if (method !== "DELETE") return sendError(res, 405, "BAD_REQUEST", "method not allowed");
      await handleSessionDelete(req, res);
      return;
    }

    if (pathname === "/api/session/new") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      const engine = needsEngine();
      if (!engine) return;
      await handleNewSession(engine, req, res);
      return;
    }

    if (pathname === "/api/prompt") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      const engine = needsEngine();
      if (!engine) return;
      await handlePrompt(engine, req, res);
      return;
    }

    if (pathname === "/api/abort") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      const engine = needsEngine();
      if (!engine) return;
      await handleAbort(engine, res);
      return;
    }

    // ---------- POST /api/restart（第四批）：界面内重启桥 ----------
    // 口径：先回 200 {ok:true}，200ms 后 process.exit(75)；
    // 75 是「非 0」，scripts/start-pi-shell.cmd 的重启循环会把它当成 crash 并在 1s 内重新拉起
    // （exit 0 会被当成「用户主动停止」而不重启，所以不能用 0）。
    // 退出前先杀掉本桥的 pi 子进程：Windows 上父进程 exit 不会带走子进程，
    // 否则守护进程重启后会多出一条孤儿 pi，还可能占着会话文件。
    if (pathname === "/api/restart") {
      if (method !== "POST") {
        sendError(res, 405, "BAD_REQUEST", "method not allowed");
        return;
      }
      const enginePids = pool
        .list()
        .map((engine) => engine.pid)
        .filter((pid) => Number.isInteger(pid));
      log("info", "restart_requested", { pid: process.pid, enginePids, client: clientId });
      sendJson(res, 200, { ok: true, pid: process.pid, enginePids, exitCode: 75 });
      setTimeout(() => {
        for (const pid of enginePids) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        log("info", "restart_exit", { code: 75 });
        process.exit(75);
      }, 200);
      return;
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      sendError(res, 404, "NOT_FOUND", "unknown endpoint"); // 其余端点属 M1/M2
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendError(res, 405, "BAD_REQUEST", "method not allowed");
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (err) {
    log("error", "unhandled_request_error", { reason: err?.code || err?.message });
    if (!res.headersSent) sendError(res, 500, "PI_ERROR", "internal error");
    else res.end();
  }
};

// 每个监听地址一个 http server，共享同一 handler（Tailscale = 双栈：127.0.0.1 + 100.x）。
const servers = HOSTS.map(() => http.createServer(handleRequest));

for (const srv of servers) {
  srv.on("clientError", (err, socket) => {
    log("warn", "client_error", { reason: err?.code || err?.message });
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  srv.on("error", (err) => {
    // 03 §3：端口占用直接报错，不换端口
    log("error", "listen_failed", { host: HOSTS.join(","), port: PORT_RAW, reason: err?.code || err?.message });
    process.exit(1);
  });
}

if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
  log("error", "bad_port", { port: PORT_RAW });
  process.exit(1);
}

// 安全护栏：通配绑定默认拒绝启动（文案见 bind.mjs）；非法值在上一步已回落回环。
if (!BIND.ok) {
  log("error", "bind_refused", { requested: BIND.requested, reason: BIND.reason });
  process.stderr.write(`[pi-shell] ${BIND.message}\n`);
  process.exit(1);
}
if (BIND.message) log("warn", "bind_adjusted", { requested: BIND.requested, bind: HOSTS.join(","), kind: BIND.kind, reason: BIND.reason });

// 非默认绑定时打印手机访问横幅（TTY 才写 stderr，H-15；非 TTY 只落 bridge.log）
function printBindBanner() {
  const lines = bindBannerLines(BIND, PORT);
  if (!lines.length) return;
  log("info", "bind_banner", { bind: HOSTS.join(","), kind: BIND.kind, url: `http://${HOST}:${PORT}` });
  if (process.stderr.isTTY) process.stderr.write(lines.map((line) => `[pi-shell] ${line}\n`).join(""));
}

HOSTS.forEach((host, index) => {
  servers[index].listen(PORT, host, () => {
    log("info", "listen_ok", { host, port: PORT });
    if (index !== 0) return; // 只跑一次启动钩子（日志/横幅/引擎握手）
    // 每次启动一行 start（pid / version / cwd / node）——旧日志保留时的分界点
    log("info", "bridge_start", {
      url: `http://${HOST}:${PORT}`,
      bind: HOSTS.join(","),
      hosts: HOSTS,
      bindKind: BIND.kind,
      port: PORT,
      pid: process.pid,
      node: process.version,
      webRoot: WEB_ROOT,
      cwd: primaryCwd(),
      piVersion: PI?.version ?? null,
      agentDir: AGENT_DIR,
      sessionsDir: SESSIONS_DIR || null,
      maxEngines: MAX_ENGINES,
      stderrMode: process.stderr.isTTY ? "tty" : "file-only",
    });
    printBindBanner();
    // 握手在监听之后启动：health 先能看到 not_started → starting → idle 的完整序列
    ensureStarted(bootstrapEngine);
  });
});

// 03 §3 生命周期：先 abort（T-05 接入）→ SIGTERM → 2s → SIGKILL；之后关监听
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", "shutdown", {
    signal,
    engines: pool.list().map((engine) => ({ id: engine.id, pid: engine.pid })),
  });
  clearInterval(heartbeat);
  clearInterval(extSweep);
  clearInterval(engineSweep);
  for (const res of sseClients) {
    try {
      res.end();
    } catch {}
  }
  sseClients.clear();
  try {
    await originStore.flush(); // 退出前把来源判定落盘（sidecar）
  } catch {}
  try {
    await pool.releaseAll(`bridge-${signal}`); // 所有引擎一起关（含引导引擎）
  } catch (err) {
    log("warn", "shutdown_pi_stop_failed", { reason: err?.message });
  }
  try {
    await wakeLock.dispose();
  } catch {}
  let pending = servers.length;
  for (const srv of servers) {
    srv.close(() => {
      pending -= 1;
      if (pending <= 0) process.exit(0);
    });
  }
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGBREAK", () => shutdown("SIGBREAK")); // Windows 控制台 Ctrl+Break（G1-6 正常退出验证路径）
process.on("SIGTERM", () => shutdown("SIGTERM"));

