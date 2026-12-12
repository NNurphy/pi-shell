// pi-shell bridge · POST /api/builtin/exec（#77c · 本批**唯一**新增端点）
//
// 设计依据：`docs/design/v1.8-interaction-upgrade.md` §2.1.3 第 20/23/24/25 条（settings / scoped-models /
// login / logout）+ §2.1.4 性能预算（常驻进程 0、外部进程按需 + detached + 超时 + 单例）。
//
// 白名单 8 个 name（其余一律 400 BAD_REQUEST —— `llama` / `reload` 等不走这里）：
//   login            拉起 `pi auth login <provider>`（**可见控制台**：OAuth 要浏览器回调 + 交互）
//   logout           `pi auth logout <provider>`（无交互，退出码即结果）
//   settings-set     `<agentDir>/settings.json` 的白名单键写入（原子 + 备份）
//   scoped-models-set  `settings.enabledModels`（= /scoped-models）
//   trust            写 `<agentDir>/trust.json`（下次启动生效）
//   changelog        （#77d）只读：解析 pi 安装目录的 CHANGELOG.md 最新 N 段
//   bug              （#77d）生成问题报告 md 到 `<cwd>/.pi/reports/`（日志尾部 50 行 + 脱敏）
//   share            （#77d）`gh gist create --private <sessionFile>`（**必须 confirm:true**）
//
// 请求：`{ client?, name, args?: string[] }`；响应统一 `{ ok, kind, result? | message? | code? }`。
// 参数编码（args 是字符串数组，见卡 A）：`settings-set` = `[键, JSON 值]`，
// `streaming` 这种裸字符串按原样（JSON.parse 失败即原文），`true` / `["a","b"]` 按 JSON 解析。
//
// 边界：
//   - 本模块不碰引擎 / 不碰会话；唯一 IO 是 pi 配置文件与（login/logout 期间的）一个外部进程；
//   - 找不到 pi CLI 时不猜路径：`501 PI_CLI_MISSING` + 可复制的命令；
//   - `PI_SHELL_PI_CLI` 指向桩脚本时按脚本跑（证据/单测用，**不真登录**）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { authFilePath, authMtimeMs, configError, setSettings, writeTrust } from "./pi-config.mjs";
import { resolveCliPath, resolvePiInstall } from "./rpc.mjs";

/** 白名单（顺序即文档顺序；不在表里 → 400） */
export const BUILTIN_EXEC_NAMES = Object.freeze([
  "login",
  "logout",
  "settings-set",
  "scoped-models-set",
  "trust",
  "changelog",
  "bug",
  "share",
]);

const PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const DEFAULT_LOGIN_TIMEOUT_MS = 180_000;
export const DEFAULT_LOGIN_POLL_MS = 500;
export const DEFAULT_LOGOUT_TIMEOUT_MS = 20_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 本模块目录（bridge/src）与仓库根——只用来定位 logs/ 与 CHANGELOG.md */
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, "..", "..");

function envOf(ctx) {
  return ctx?.env ?? process.env;
}

function positiveMs(raw, fallback) {
  const value = Number(String(raw ?? "").trim());
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function stderrFirstLine(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)[0] ?? "";
}

// ---------------------------------------------------------------------------
// pi CLI 解析（`pi` 可能不在 PATH；先看已知安装位置，再 `where pi`）
// ---------------------------------------------------------------------------

/** `where pi` / `which pi` 的第一个结果；找不到 → null */
function findOnPath(name) {
  const isWin = process.platform === "win32";
  try {
    const out = spawnSync(isWin ? "where.exe" : "which", [name], {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
    });
    if (out.status !== 0) return null;
    return (
      String(out.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)[0] ?? null
    );
  } catch {
    return null;
  }
}

/**
 * 解析可用的 pi CLI。
 * @returns {{source:"PI_SHELL_PI_CLI"|"install"|"PATH", file:string, viaNode:boolean, onPath:boolean}|null}
 */
export function resolvePiCli(ctx = {}) {
  const env = envOf(ctx);
  const stub = String(env.PI_SHELL_PI_CLI ?? "").trim();
  if (stub) {
    return {
      source: "PI_SHELL_PI_CLI",
      file: path.resolve(stub),
      viaNode: /\.(mjs|cjs|js)$/i.test(stub),
      onPath: false,
    };
  }
  try {
    const cliPath = resolveCliPath({ agentDir: ctx.agentDir, piBin: env.PI_SHELL_PI_BIN });
    if (cliPath && fs.existsSync(cliPath)) {
      return { source: "install", file: cliPath, viaNode: true, onPath: false };
    }
  } catch {
    // 安装目录不可解析（测试夹具 / 未装）→ 继续看 PATH
  }
  const onPath = findOnPath("pi");
  if (onPath) return { source: "PATH", file: onPath, viaNode: false, onPath: true };
  return null;
}

/** 允许单测/证据注入 `ctx.resolveCli`（否则用真实探测） */
function cliOf(ctx) {
  return typeof ctx?.resolveCli === "function" ? ctx.resolveCli(ctx) : resolvePiCli(ctx);
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function childEnv(ctx) {
  const env = { ...process.env, ...(ctx?.env ?? {}) };
  if (ctx?.agentDir) env.PI_SHELL_AGENT_DIR = ctx.agentDir;
  if (ctx?.cwd) env.PI_SHELL_CWD = ctx.cwd;
  return env;
}

/**
 * 登录命令的起法。
 * Windows + 真 pi：`Start-Process`（**可见控制台**，OAuth 的浏览器回调/交互才能正常）；
 * 其余（桩脚本 / 非 Windows）：直接起进程（detached，不阻塞桥）。
 */
export function buildLoginPlan(cli, provider) {
  const tail = ["auth", "login", provider];
  if (cli.source === "PI_SHELL_PI_CLI") {
    return cli.viaNode
      ? { command: process.execPath, args: [cli.file, ...tail], visible: false }
      : { command: cli.file, args: tail, visible: false };
  }
  if (process.platform !== "win32") {
    return cli.viaNode
      ? { command: process.execPath, args: [cli.file, ...tail], visible: false }
      : { command: cli.file, args: tail, visible: false };
  }
  // 卡 A1 的口径：Start-Process -FilePath 'pi' -ArgumentList 'auth','login','<provider>'
  const file = cli.viaNode ? process.execPath : "pi";
  const parts = cli.viaNode ? [cli.file, ...tail] : tail;
  const script = `Start-Process -FilePath ${psQuote(file)} -ArgumentList ${parts.map(psQuote).join(",")}`;
  return { command: "powershell.exe", args: ["-NoProfile", "-Command", script], visible: true };
}

/** 登出命令的起法：stdio 走管道、不要控制台窗口 */
function buildLogoutPlan(cli, provider) {
  return cli.viaNode
    ? { command: process.execPath, args: [cli.file, "auth", "logout", provider] }
    : { command: cli.file, args: ["auth", "logout", provider] };
}

// ---------------------------------------------------------------------------
// 各动作
// ---------------------------------------------------------------------------

function requireProvider(args, name) {
  const provider = String(Array.isArray(args) ? (args[0] ?? "") : "").trim();
  if (!provider) {
    throw configError(
      "PROVIDER_REQUIRED",
      `/${name} 需要 provider（例：/${name} openai）；可复制的命令：pi auth ${name === "logout" ? "logout" : "login"} <provider>`,
      400,
    );
  }
  if (!PROVIDER_RE.test(provider)) {
    throw configError("BAD_VALUE", `provider 只能是字母/数字/点/下划线/连字符（收到 ${JSON.stringify(provider)}）`, 400);
  }
  return provider;
}

function cliMissing(name, provider) {
  return {
    status: 501,
    body: {
      ok: false,
      kind: name,
      code: "PI_CLI_MISSING",
      message: `找不到 pi 命令行（where pi 为空，安装目录也没有 cli.js）。请复制命令在终端执行：pi auth ${name} ${provider}`,
      result: { command: `pi auth ${name} ${provider}` },
    },
  };
}

/** `login`：拉起进程 → 轮询 auth.json 的 mtimeMs（500ms / 上限 180s）→ changed / AUTH_TIMEOUT */
async function runLogin(ctx, provider) {
  const env = envOf(ctx);
  const timeoutMs = positiveMs(
    ctx?.loginTimeoutMs ?? env.PI_SHELL_LOGIN_TIMEOUT_MS,
    DEFAULT_LOGIN_TIMEOUT_MS,
  );
  const pollMs = positiveMs(ctx?.loginPollMs ?? env.PI_SHELL_LOGIN_POLL_MS, DEFAULT_LOGIN_POLL_MS);
  const cli = cliOf(ctx);
  if (!cli) return cliMissing("login", provider);

  const authFile = authFilePath(ctx.agentDir);
  const before = await authMtimeMs(ctx.agentDir);
  const plan = buildLoginPlan(cli, provider);
  const spawnFn = ctx?.spawnFn ?? spawn;
  try {
    const child = spawnFn(plan.command, plan.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: childEnv(ctx),
    });
    child?.on?.("error", () => {});
    child?.unref?.();
  } catch (err) {
    return {
      status: 500,
      body: {
        ok: false,
        kind: "login",
        code: "PI_SPAWN_FAILED",
        message: `拉起 pi auth login 失败：${err?.code ?? err?.message}`,
        result: { command: `pi auth login ${provider}` },
      },
    };
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    await sleep(pollMs);
    const after = await authMtimeMs(ctx.agentDir);
    if (after !== null && after !== before) {
      const ms = Date.now() - startedAt;
      ctx?.log?.("info", "auth_login", { provider, ms, changed: true, cli: cli.source, visible: plan.visible });
      return {
        status: 200,
        body: { ok: true, kind: "login", result: { changed: true, ms, provider, file: authFile } },
      };
    }
  }
  const ms = Date.now() - startedAt;
  ctx?.log?.("warn", "auth_login", { provider, ms, changed: false, cli: cli.source });
  return {
    status: 200,
    body: {
      ok: false,
      kind: "login",
      code: "AUTH_TIMEOUT",
      message: `${ms}ms 内 ${authFile} 没有变化：登录窗口可能还开着，完成浏览器授权后重试`,
      result: { changed: false, ms, provider, file: authFile },
    },
  };
}

/** `logout`：无交互，退出码即结果（stderr 只带首行，避免整段堆栈塞进响应） */
async function runLogout(ctx, provider) {
  const env = envOf(ctx);
  const timeoutMs = positiveMs(ctx?.logoutTimeoutMs ?? env.PI_SHELL_LOGOUT_TIMEOUT_MS, DEFAULT_LOGOUT_TIMEOUT_MS);
  const cli = cliOf(ctx);
  if (!cli) return cliMissing("logout", provider);
  const plan = buildLogoutPlan(cli, provider);
  const spawnFn = ctx?.spawnFn ?? spawn;
  const startedAt = Date.now();
  let stderrText = "";
  let code;
  try {
    const child = spawnFn(plan.command, plan.args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: childEnv(ctx),
    });
    child.stdout?.on?.("data", () => {});
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (chunk) => {
      if (stderrText.length < 4000) stderrText += chunk;
    });
    code = await new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        done("timeout");
      }, timeoutMs);
      child.once?.("error", () => done("error"));
      child.once?.("close", (exitCode) => done(exitCode));
    });
  } catch (err) {
    return {
      status: 500,
      body: {
        ok: false,
        kind: "logout",
        code: "PI_SPAWN_FAILED",
        message: `拉起 pi auth logout 失败：${err?.code ?? err?.message}`,
      },
    };
  }

  if (code === 0) {
    ctx?.log?.("info", "auth_logout", { provider, ms: Date.now() - startedAt, exitCode: 0 });
    return {
      status: 200,
      body: { ok: true, kind: "logout", result: { provider, exitCode: 0, ms: Date.now() - startedAt } },
    };
  }
  const message =
    code === "timeout"
      ? `${timeoutMs}ms 内 pi auth logout 未退出（已杀进程）`
      : code === "error"
        ? "pi auth logout 起不来（spawn error）"
        : stderrFirstLine(stderrText) || `pi auth logout 退出码 ${code}`;
  ctx?.log?.("warn", "auth_logout_failed", { provider, exitCode: code, ms: Date.now() - startedAt });
  return {
    status: 200,
    body: {
      ok: false,
      kind: "logout",
      code: "AUTH_LOGOUT_FAILED",
      message,
      result: { provider, exitCode: typeof code === "number" ? code : null },
    },
  };
}

/** args[1] → 值：能当 JSON 解析就解析（`true` / `["a"]`），否则原样字符串（`streaming`） */
function parseArgValue(raw) {
  if (raw === undefined) throw configError("BAD_VALUE", "settings-set 需要 args[1]=值", 400);
  if (typeof raw !== "string") return raw;
  const text = raw.trim();
  if (!text) return "";
  try {
    return JSON.parse(text);
  } catch {
    return raw;
  }
}

async function runSettingsSet(ctx, args) {
  const key = String(Array.isArray(args) ? (args[0] ?? "") : "").trim();
  if (!key) throw configError("BAD_REQUEST", "settings-set 需要 args[0]=键（例：[\"cacheWarming\",\"streaming\"]）", 400);
  const value = parseArgValue(args[1]);
  const result = await setSettings({ agentDir: ctx.agentDir, key, value, log: ctx?.log });
  return { status: 200, body: { ok: true, kind: "settings-set", result } };
}

/** `/scoped-models`：args 是模型模式清单；`["[\"a\",\"b\"]"]` 或 `["a,b"]` 也认 */
async function runScopedModelsSet(ctx, args) {
  const list = Array.isArray(args) ? args : [];
  let models;
  if (list.length === 1 && typeof list[0] === "string") {
    let parsed;
    try {
      parsed = JSON.parse(list[0]);
    } catch {
      parsed = null;
    }
    models = Array.isArray(parsed)
      ? parsed
      : list[0]
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
  } else {
    models = list.map((item) => String(item));
  }
  const result = await setSettings({ agentDir: ctx.agentDir, key: "enabledModels", value: models, log: ctx?.log });
  return { status: 200, body: { ok: true, kind: "scoped-models-set", result } };
}

async function runTrust(ctx, args) {
  const decision = Array.isArray(args) && args[0] !== undefined ? args[0] : "always";
  const result = await writeTrust({ agentDir: ctx.agentDir, cwd: ctx.cwd, decision, log: ctx?.log });
  return { status: 200, body: { ok: true, kind: "trust", result } };
}

// ---------------------------------------------------------------------------
// #77d · changelog（只读）
// ---------------------------------------------------------------------------

/** 默认取最新 5 段；单段超过 40 行就截断并标 truncated */
export const CHANGELOG_SECTIONS_DEFAULT = 5;
export const CHANGELOG_SECTIONS_MAX = 20;
export const CHANGELOG_LINES_PER_SECTION = 40;

/**
 * 解析 pi 的 CHANGELOG.md：`## [1.9.1] - 2026-12-10` 起一段，段内保留正文行。
 * 只认二级标题（`### xxx` 是段内小标题，算正文行）。
 * @returns {{sections: Array<{version:string, date:string|null, lines:string[], truncated:boolean}>}}
 */
export function parseChangelog(text, { sections = CHANGELOG_SECTIONS_DEFAULT, maxLines = CHANGELOG_LINES_PER_SECTION } = {}) {
  const want = Math.min(Math.max(Number(sections) || CHANGELOG_SECTIONS_DEFAULT, 1), CHANGELOG_SECTIONS_MAX);
  const chunks = [];
  let cur = null;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    if (/^##\s+/.test(raw) && !/^###/.test(raw)) {
      cur = { heading: raw.replace(/^##\s+/, "").trim(), lines: [] };
      chunks.push(cur);
      continue;
    }
    if (!cur) continue;
    const line = raw.trim();
    if (!line) continue;
    // 段内小标题降一级为纯文本行（`### New Features` → `New Features`），不抢版本段的结构
    cur.lines.push(line.replace(/^###\s+/, ""));
  }
  return {
    sections: chunks.slice(0, want).map((chunk) => {
      const m = /^\[?([^\]\s]+)\]?\s*(?:[-–—·]\s*(.+))?$/.exec(chunk.heading);
      const version = m?.[1] ? m[1] : chunk.heading;
      const date = m?.[2] ? String(m[2]).trim() : null;
      const truncated = chunk.lines.length > maxLines;
      return { version, date, lines: truncated ? chunk.lines.slice(0, maxLines) : chunk.lines, truncated };
    }),
  };
}

/** pi 安装根的版本号（读不到就不猜） */
function piVersionOf(ctx) {
  const dir = ctx?.agentDir || path.join(os.homedir(), ".pi", "agent");
  try {
    return fs.readFileSync(path.join(dir, "install", "current-version"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** CHANGELOG.md 的候选位置（显式指定 > priConfig 的 pi 安装根 > install/releases/<版本>/…） */
function changelogCandidates(ctx) {
  const env = envOf(ctx);
  const explicit = String(ctx?.changelogFile ?? env.PI_SHELL_PI_CHANGELOG ?? "").trim();
  if (explicit) return [path.resolve(explicit)];
  const list = [];
  try {
    const install = resolvePiInstall({ agentDir: ctx?.agentDir });
    list.push(path.join(install.pkgDir, "CHANGELOG.md"));
    list.push(path.join(install.installDir, "CHANGELOG.md"));
  } catch {
    // 安装目录不可解析（测试夹具 / 未装）→ 走下面的显式路径
  }
  const dir = ctx?.agentDir || path.join(os.homedir(), ".pi", "agent");
  const version = piVersionOf(ctx);
  if (version) {
    list.push(
      path.join(
        dir,
        "install",
        "releases",
        version,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "CHANGELOG.md",
      ),
    );
  }
  return [...new Set(list)];
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** `/changelog`：**只读**（不写盘、不联网） */
async function runChangelog(ctx, args) {
  const candidates = changelogCandidates(ctx);
  const file = candidates.find(isFile) ?? null;
  if (!file) {
    return {
      status: 501,
      body: {
        ok: false,
        kind: "changelog",
        code: "CHANGELOG_NOT_FOUND",
        message: `找不到 pi 的 CHANGELOG.md（已找：${candidates.join(" | ") || "无候选"}）`,
        result: { candidates },
      },
    };
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return {
      status: 500,
      body: { ok: false, kind: "changelog", code: "CHANGELOG_UNREADABLE", message: `读不了 ${file}：${err?.code ?? err?.message}` },
    };
  }
  const parsed = parseChangelog(text, {
    sections: Number(Array.isArray(args) ? args[0] : NaN) || ctx?.changelogSections || CHANGELOG_SECTIONS_DEFAULT,
  });
  const version = piVersionOf(ctx) ?? parsed.sections[0]?.version ?? null;
  ctx?.log?.("info", "changelog_read", { file, sections: parsed.sections.length });
  return { status: 200, body: { ok: true, kind: "changelog", result: { file, version, sections: parsed.sections } } };
}

// ---------------------------------------------------------------------------
// #77d · bug（生成问题报告；不联网、不读会话 jsonl）
// ---------------------------------------------------------------------------

/** 报告上限 256KB（超了截断并标 truncated） */
export const BUG_REPORT_MAX_BYTES = 256 * 1024;
/** 每个日志文件取尾部多少行 */
export const BUG_LOG_TAIL_LINES = 50;

/** 脱敏规则：`API-key-prefix` / `Bearer xxx` / `api_key|token|secret|password = 值` 一律替换成 ***（保留键名） */
const REDACT_RULES = [
  { re: /\bs[k]-[A-Za-z0-9_-]{10,}/g, to: () => "***" },
  { re: /\beyJ[A-Za-z0-9_-]{20,}/g, to: () => "***" },
  {
    re: /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|bearer)\s*["']?\s*[:=]\s*["']?)([^\s"',;)]{4,})/gi,
    to: (_match, prefix) => `${prefix}***`,
  },
  { re: /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi, to: (_match, word, space) => `${word}${space}***` },
];

/** @returns {{text:string, redactions:number}} */
export function redactSecrets(text) {
  let out = String(text ?? "");
  let redactions = 0;
  for (const rule of REDACT_RULES) {
    out = out.replace(rule.re, (...params) => {
      redactions += 1;
      return rule.to(...params);
    });
  }
  return { text: out, redactions };
}

/** 读文件尾部 n 行（只读最后 ~512KB，日志轮转后也只占用少量内存） */
export function tailLines(file, n = BUG_LOG_TAIL_LINES, maxBytes = 512 * 1024) {
  let fd = null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { lines: [], bytes: 0 };
    const start = Math.max(0, st.size - maxBytes);
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split(/\r?\n/);
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    return { lines: lines.slice(-n), bytes: st.size };
  } catch {
    return { lines: [], bytes: 0 };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function logDirOf(ctx) {
  const env = envOf(ctx);
  const raw = String(ctx?.logDir ?? env.PI_SHELL_LOG_DIR ?? "").trim();
  return raw ? path.resolve(raw) : path.join(PROJECT_ROOT, "logs");
}

function stamp(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

/** pi-shell 版本：`ctx.shellVersion` > 仓库根 CHANGELOG.md 的第一个 `## vX.Y.Z` */
function shellVersionOf(ctx) {
  if (typeof ctx?.shellVersion === "string" && ctx.shellVersion.trim()) return ctx.shellVersion.trim();
  try {
    const text = fs.readFileSync(path.join(PROJECT_ROOT, "CHANGELOG.md"), "utf8");
    const m = /^##\s+v?([0-9]+\.[0-9]+\.[0-9]+[^\s·]*)/m.exec(text);
    return m ? m[1] : "unknown";
  } catch {
    return "unknown";
  }
}

/** `/bug`：写 `<cwd>/.pi/reports/bug-<yyyymmdd-HHmmss>.md`（五段固定） */
async function runBug(ctx, args) {
  const description = (Array.isArray(args) ? args : []).map(String).join(" ").trim();
  const cwd = path.resolve(ctx?.cwd || process.cwd());
  const dir = path.join(cwd, ".pi", "reports");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    return {
      status: 500,
      body: { ok: false, kind: "bug", code: "REPORT_DIR_FAILED", message: `建不了报告目录 ${dir}：${err?.code ?? err?.message}` },
    };
  }

  const logDir = logDirOf(ctx);
  const logFiles = [{ file: ctx?.logFile ? path.resolve(ctx.logFile) : path.join(logDir, "bridge.log"), label: "bridge.log" }];
  try {
    for (const name of fs.readdirSync(logDir).filter((n) => /^web.*\.log$/i.test(n)).sort()) {
      logFiles.push({ file: path.join(logDir, name), label: name });
    }
  } catch {
    // log 目录不存在 / 读不了：报告里写明「日志目录不可读」即可
  }

  const health = ctx?.health ?? {};
  const env = {
    shellVersion: shellVersionOf(ctx),
    piVersion: ctx?.piVersion ?? piVersionOf(ctx) ?? "unknown",
    os: `${os.type()} ${os.release()} (${process.platform}/${process.arch})`,
    node: process.version,
    cwd,
    client: ctx?.client ? String(ctx.client) : "（未指定）",
  };

  const parts = [];
  parts.push("# 问题描述", "", description || "（未填写：`/bug 一句话描述` 可以在生成时带上）", "");
  parts.push("## 环境", "", `- pi-shell：${env.shellVersion}`, `- pi：${env.piVersion}`, `- OS：${env.os}`, `- node：${env.node}`, `- cwd：${env.cwd}`, `- client：${env.client}`, "");
  parts.push(
    "## 引擎状态",
    "",
    `- pid：${health.pid ?? "—"}`,
    `- state：${health.state ?? "unknown"}${health.starting ? "（启动中）" : ""}`,
    `- startingMs：${health.startingMs ?? 0}`,
    `- model：${health.model || "—"}`,
    "",
  );
  const logSections = [];
  for (const { file, label } of logFiles) {
    const tail = tailLines(file, BUG_LOG_TAIL_LINES);
    logSections.push(`### ${label}（尾部 ${Math.min(tail.lines.length, BUG_LOG_TAIL_LINES)} 行，${file}）`, "", "```", ...(tail.lines.length ? tail.lines : ["（没有日志）"]), "```", "");
  }
  parts.push("## 最近日志", "", ...logSections);
  parts.push("## 复现步骤", "", "1. ", "2. ", "3. ", "", "期望：", "", "实际：", "");

  const redacted = redactSecrets(parts.join("\n"));
  let body = redacted.text;
  let payload = Buffer.from(body, "utf8");
  let truncated = false;
  if (payload.length > BUG_REPORT_MAX_BYTES) {
    payload = payload.subarray(0, BUG_REPORT_MAX_BYTES);
    body = payload.toString("utf8");
    truncated = true;
  }
  const file = path.join(dir, `bug-${stamp(new Date())}.md`);
  try {
    fs.writeFileSync(file, body, "utf8");
  } catch (err) {
    return {
      status: 500,
      body: { ok: false, kind: "bug", code: "REPORT_WRITE_FAILED", message: `写不了报告 ${file}：${err?.code ?? err?.message}` },
    };
  }
  const bytes = fs.statSync(file).size;
  ctx?.log?.("info", "bug_report", { bytes, redactions: redacted.redactions, truncated });
  const result = { path: file, bytes, redactions: redacted.redactions, logs: logFiles.map((f) => f.label) };
  if (truncated) result.truncated = true;
  return { status: 200, body: { ok: true, kind: "bug", result } };
}

// ---------------------------------------------------------------------------
// #77d · share（gh gist create --private；**必须显式 confirm**）
// ---------------------------------------------------------------------------

export const SHARE_WARNING = "会话内容会上传到你的私有 gist，确认没有敏感信息";
export const DEFAULT_SHARE_TIMEOUT_MS = 60_000;

/** 单例：同一时刻只允许一个 gist 上传（第二个 → 409） */
let activeShare = null;

export function shareState() {
  if (!activeShare) return { active: false };
  return { active: true, startedAt: activeShare.startedAt };
}

/** gh CLI：`PI_SHELL_GH_CLI` 桩优先，否则 `where gh`（找不到 → 501，不猜路径） */
export function resolveGhCli(ctx = {}) {
  const env = envOf(ctx);
  // 单测用：`ghCli: null` = 强制「没装 gh」（不靠机器上是否真装了）
  if (ctx?.ghCli === null) return null;
  const stub = String(ctx?.ghCli ?? env.PI_SHELL_GH_CLI ?? "").trim();
  if (stub) return { source: "PI_SHELL_GH_CLI", file: path.resolve(stub), viaNode: /\.(mjs|cjs|js)$/i.test(stub) };
  const onPath = findOnPath("gh");
  return onPath ? { source: "PATH", file: onPath, viaNode: /\.[mc]?js$/i.test(onPath) } : null;
}

function ghMissing() {
  return {
    status: 501,
    body: {
      ok: false,
      kind: "share",
      code: "GITHUB_CLI_MISSING",
      message: "找不到 GitHub CLI（gh）",
      hint: "安装 GitHub CLI（gh）后重试，或改用 /export",
      result: { install: "winget install --id GitHub.cli", command: "gh auth login" },
    },
  };
}

/** `/share`：`gh gist create --private <sessionFile>`（60s 超时 + 单例） */
async function runShare(ctx) {
  const cli = resolveGhCli(ctx);
  if (!cli) return ghMissing();
  if (ctx?.confirm !== true) {
    return {
      status: 400,
      body: {
        ok: false,
        kind: "share",
        code: "CONFIRM_REQUIRED",
        message: "分享会话需要二次确认（确认框点「上传」后再请求：confirm:true）",
        warning: SHARE_WARNING,
      },
    };
  }
  const sessionFile = typeof ctx?.sessionFile === "string" ? ctx.sessionFile.trim() : "";
  if (!sessionFile || !isFile(sessionFile)) {
    return {
      status: 409,
      body: {
        ok: false,
        kind: "share",
        code: "NO_SESSION_FILE",
        message: "这个会话还没落盘（空会话）：先发一条消息再分享",
      },
    };
  }
  if (activeShare) {
    return {
      status: 409,
      body: {
        ok: false,
        kind: "share",
        code: "CONFLICT",
        message: "已有一个分享在上传，先等它结束",
        result: { startedAt: activeShare.startedAt },
      },
    };
  }

  const env = envOf(ctx);
  const timeoutMs = positiveMs(ctx?.shareTimeoutMs ?? env.PI_SHELL_SHARE_TIMEOUT_MS, DEFAULT_SHARE_TIMEOUT_MS);
  const label = String(ctx?.sessionTitle || ctx?.sessionId || path.basename(sessionFile).replace(/\.jsonl$/i, ""));
  const ghArgs = ["gist", "create", "--private", sessionFile, "--desc", `pi-shell session ${label}`];
  const plan = cli.viaNode ? { command: process.execPath, args: [cli.file, ...ghArgs] } : { command: cli.file, args: ghArgs };
  const spawnFn = ctx?.spawnFn ?? spawn;
  const startedAt = Date.now();
  activeShare = { startedAt };
  let stdoutText = "";
  let stderrText = "";
  let code;
  try {
    const child = spawnFn(plan.command, plan.args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: childEnv(ctx),
    });
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (chunk) => {
      if (stdoutText.length < 8000) stdoutText += chunk;
    });
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (chunk) => {
      if (stderrText.length < 8000) stderrText += chunk;
    });
    code = await new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        done("timeout");
      }, timeoutMs);
      child.once?.("error", () => done("error"));
      child.once?.("close", (exitCode) => done(exitCode));
    });
  } catch (err) {
    return {
      status: 502,
      body: { ok: false, kind: "share", code: "GH_FAILED", message: `gh 起不来：${err?.code ?? err?.message}` },
    };
  } finally {
    activeShare = null;
  }

  const bytes = (() => {
    try {
      return fs.statSync(sessionFile).size;
    } catch {
      return null;
    }
  })();
  if (code === 0) {
    const m = /(https?:\/\/gist\.github\.com\/[^\s"']+)/.exec(stdoutText);
    if (!m) {
      ctx?.log?.("warn", "share_no_url", { cli: cli.source, ms: Date.now() - startedAt });
      return {
        status: 502,
        body: { ok: false, kind: "share", code: "GH_FAILED", message: "gh 成功了但没认出 gist 链接", result: { stdout: stdoutText.slice(0, 400) } },
      };
    }
    const url = m[1].replace(/[.,)]+$/, "");
    let urlHost = "gist.github.com";
    try {
      urlHost = new URL(url).host;
    } catch {}
    ctx?.log?.("info", "share_created", { client: ctx?.client ?? null, urlHost, bytes });
    return {
      status: 200,
      body: {
        ok: true,
        kind: "share",
        result: { url, private: true, bytes },
        warning: SHARE_WARNING,
      },
    };
  }
  const message =
    code === "timeout"
      ? `${timeoutMs}ms 内 gh gist create 未退出（已杀进程）`
      : code === "error"
        ? "gh 起不来（spawn error）"
        : stderrFirstLine(stderrText) || `gh gist create 退出码 ${code}`;
  ctx?.log?.("warn", "share_failed", { cli: cli.source, exitCode: typeof code === "number" ? code : null, ms: Date.now() - startedAt });
  return {
    status: 502,
    body: {
      ok: false,
      kind: "share",
      code: "GH_FAILED",
      message,
      result: { exitCode: typeof code === "number" ? code : null },
    },
  };
}

// ---------------------------------------------------------------------------
// 单例（login 全局只允许一个）
// ---------------------------------------------------------------------------

let activeLogin = null;

/** 当前是否有登录在跑（前端可用它判灰；也可作排障快照） */
export function loginState() {
  if (!activeLogin) return { active: false };
  return { active: true, provider: activeLogin.provider, startedAt: activeLogin.startedAt };
}

/** 单测收尾用（清掉跨用例的单例状态） */
export function resetBuiltinExecState() {
  activeLogin = null;
  activeShare = null;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/**
 * 执行一个白名单动作。
 * @param {{name?:string, args?:string[], agentDir:string, cwd?:string,
 *   log?:(level:string,event:string,fields?:object)=>void, env?:object,
 *   resolveCli?:Function, spawnFn?:Function, loginTimeoutMs?:number, loginPollMs?:number,
 *   logoutTimeoutMs?:number,
 *   // #77d
 *   confirm?:boolean, sessionFile?:string|null, sessionId?:string|null, sessionTitle?:string|null,
 *   client?:string|null, health?:object, piVersion?:string|null, logDir?:string,
 *   logFile?:string, changelogFile?:string, changelogSections?:number,
 *   shellVersion?:string, ghCli?:string, shareTimeoutMs?:number}} input
 * @returns {Promise<{status:number, body:{ok:boolean, kind:string|null, result?:object,
 *   code?:string, message?:string}}>}
 */
export async function execBuiltin(input = {}) {
  const name = String(input.name ?? "").trim();
  if (!BUILTIN_EXEC_NAMES.includes(name)) {
    return {
      status: 400,
      body: {
        ok: false,
        kind: name || null,
        code: "BAD_REQUEST",
        message: `/api/builtin/exec 只接受 ${BUILTIN_EXEC_NAMES.join(" | ")}；${JSON.stringify(name || null)} 不走这里`,
      },
    };
  }
  try {
    if (name === "login") {
      const provider = requireProvider(input.args, "login");
      if (activeLogin) {
        return {
          status: 409,
          body: {
            ok: false,
            kind: "login",
            code: "CONFLICT",
            message: `已有一个登录在跑（${activeLogin.provider}），先等它结束或关掉那个窗口`,
            result: { provider: activeLogin.provider, startedAt: activeLogin.startedAt },
          },
        };
      }
      activeLogin = { provider, startedAt: Date.now() };
      try {
        return await runLogin(input, provider);
      } finally {
        activeLogin = null;
      }
    }
    if (name === "logout") {
      const provider = requireProvider(input.args, "logout");
      return await runLogout(input, provider);
    }
    if (name === "settings-set") return await runSettingsSet(input, input.args);
    if (name === "scoped-models-set") return await runScopedModelsSet(input, input.args);
    if (name === "changelog") return await runChangelog(input, input.args);
    if (name === "bug") return await runBug(input, input.args);
    if (name === "share") return await runShare(input);
    return await runTrust(input, input.args);
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    const code = typeof err?.code === "string" && /^[A-Z_]+$/.test(err.code) ? err.code : "PI_ERROR";
    input?.log?.("warn", "builtin_exec_failed", { name, code, status, reason: err?.message });
    return { status, body: { ok: false, kind: name, code, message: err?.message ?? String(err) } };
  }
}
