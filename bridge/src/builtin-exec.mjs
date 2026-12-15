// pi-shell bridge · POST /api/builtin/exec whitelist actions
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { authFilePath, authMtimeMs, configError, setSettings, writeTrust } from "./pi-config.mjs";
import { resolveCliPath, resolvePiInstall } from "./rpc.mjs";

export const BUILTIN_EXEC_NAMES = Object.freeze([
  "login", "logout", "settings-set", "scoped-models-set", "trust", "changelog", "bug", "share",
]);
export const DEFAULT_LOGIN_TIMEOUT_MS = 180_000;
export const DEFAULT_LOGIN_POLL_MS = 500;
export const DEFAULT_LOGOUT_TIMEOUT_MS = 20_000;
export const CHANGELOG_SECTIONS_DEFAULT = 5;
export const CHANGELOG_SECTIONS_MAX = 20;
export const CHANGELOG_LINES_PER_SECTION = 40;
export const BUG_REPORT_MAX_BYTES = 256 * 1024;
export const BUG_LOG_TAIL_LINES = 50;
export const SHARE_WARNING = "会话内容会上传到你的私有 gist，确认没有敏感信息";
export const DEFAULT_SHARE_TIMEOUT_MS = 60_000;

const PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envOf = (ctx) => ctx?.env ?? process.env;
const psQuote = (v) => `'${String(v).replace(/'/g, "''")}'`;
const isFile = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const okRes = (kind, result, extra) => ({ status: 200, body: { ok: true, kind, result, ...extra } });
const errRes = (status, kind, code, message, extra) => ({ status, body: { ok: false, kind, code, message, ...extra } });

function positiveMs(raw, fallback) {
  const value = Number(String(raw ?? "").trim());
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const firstLine = (text) => String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";

function findOnPath(name) {
  try {
    const out = spawnSync(process.platform === "win32" ? "where.exe" : "which", [name], {
      encoding: "utf8", timeout: 4000, windowsHide: true,
    });
    return out.status === 0 ? (firstLine(out.stdout) || null) : null;
  } catch { return null; }
}

export function resolvePiCli(ctx = {}) {
  const env = envOf(ctx);
  const stub = String(env.PI_SHELL_PI_CLI ?? "").trim();
  if (stub) return { source: "PI_SHELL_PI_CLI", file: path.resolve(stub), viaNode: /\.(mjs|cjs|js)$/i.test(stub), onPath: false };
  try {
    const cliPath = resolveCliPath({ agentDir: ctx.agentDir, piBin: env.PI_SHELL_PI_BIN });
    if (cliPath && fs.existsSync(cliPath)) return { source: "install", file: cliPath, viaNode: true, onPath: false };
  } catch {}
  const onPath = findOnPath("pi");
  return onPath ? { source: "PATH", file: onPath, viaNode: false, onPath: true } : null;
}

const cliOf = (ctx) => (typeof ctx?.resolveCli === "function" ? ctx.resolveCli(ctx) : resolvePiCli(ctx));

function childEnv(ctx) {
  const env = { ...process.env, ...(ctx?.env ?? {}) };
  if (ctx?.agentDir) env.PI_SHELL_AGENT_DIR = ctx.agentDir;
  if (ctx?.cwd) env.PI_SHELL_CWD = ctx.cwd;
  return env;
}

/** Run a short-lived child with piped stdio + kill timeout. */
async function runChild(spawnFn, command, args, { env, timeoutMs, maxBuf = 8000, captureStdout = false }) {
  let stdout = "", stderr = "";
  const child = spawnFn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
  if (captureStdout) {
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (c) => { if (stdout.length < maxBuf) stdout += c; });
  } else {
    child.stdout?.on?.("data", () => {});
  }
  child.stderr?.setEncoding?.("utf8");
  child.stderr?.on?.("data", (c) => { if (stderr.length < maxBuf) stderr += c; });
  const code = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} done("timeout"); }, timeoutMs);
    child.once?.("error", () => done("error"));
    child.once?.("close", (exitCode) => done(exitCode));
  });
  return { code, stdout, stderr };
}

export function buildLoginPlan(cli, provider) {
  const tail = ["auth", "login", provider];
  if (cli.source === "PI_SHELL_PI_CLI" || process.platform !== "win32") {
    return cli.viaNode
      ? { command: process.execPath, args: [cli.file, ...tail], visible: false }
      : { command: cli.file, args: tail, visible: false };
  }
  const file = cli.viaNode ? process.execPath : "pi";
  const parts = cli.viaNode ? [cli.file, ...tail] : tail;
  const script = `Start-Process -FilePath ${psQuote(file)} -ArgumentList ${parts.map(psQuote).join(",")}`;
  return { command: "powershell.exe", args: ["-NoProfile", "-Command", script], visible: true };
}

function requireProvider(args, name) {
  const provider = String(Array.isArray(args) ? (args[0] ?? "") : "").trim();
  if (!provider) {
    throw configError("PROVIDER_REQUIRED", `/${name} 需要 provider（例：/${name} openai）；可复制的命令：pi auth ${name === "logout" ? "logout" : "login"} <provider>`, 400);
  }
  if (!PROVIDER_RE.test(provider)) {
    throw configError("BAD_VALUE", `provider 只能是字母/数字/点/下划线/连字符（收到 ${JSON.stringify(provider)}）`, 400);
  }
  return provider;
}

const cliMissing = (name, provider) => errRes(
  501, name, "PI_CLI_MISSING",
  `找不到 pi 命令行（where pi 为空，安装目录也没有 cli.js）。请复制命令在终端执行：pi auth ${name} ${provider}`,
  { result: { command: `pi auth ${name} ${provider}` } },
);

async function runLogin(ctx, provider) {
  const env = envOf(ctx);
  const timeoutMs = positiveMs(ctx?.loginTimeoutMs ?? env.PI_SHELL_LOGIN_TIMEOUT_MS, DEFAULT_LOGIN_TIMEOUT_MS);
  const pollMs = positiveMs(ctx?.loginPollMs ?? env.PI_SHELL_LOGIN_POLL_MS, DEFAULT_LOGIN_POLL_MS);
  const cli = cliOf(ctx);
  if (!cli) return cliMissing("login", provider);
  const authFile = authFilePath(ctx.agentDir);
  const before = await authMtimeMs(ctx.agentDir);
  const plan = buildLoginPlan(cli, provider);
  try {
    const child = (ctx?.spawnFn ?? spawn)(plan.command, plan.args, {
      detached: true, stdio: "ignore", windowsHide: true, env: childEnv(ctx),
    });
    child?.on?.("error", () => {});
    child?.unref?.();
  } catch (err) {
    return errRes(500, "login", "PI_SPAWN_FAILED", `拉起 pi auth login 失败：${err?.code ?? err?.message}`, {
      result: { command: `pi auth login ${provider}` },
    });
  }
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    await sleep(pollMs);
    const after = await authMtimeMs(ctx.agentDir);
    if (after !== null && after !== before) {
      const ms = Date.now() - startedAt;
      ctx?.log?.("info", "auth_login", { provider, ms, changed: true, cli: cli.source, visible: plan.visible });
      return okRes("login", { changed: true, ms, provider, file: authFile });
    }
  }
  const ms = Date.now() - startedAt;
  ctx?.log?.("warn", "auth_login", { provider, ms, changed: false, cli: cli.source });
  return errRes(200, "login", "AUTH_TIMEOUT", `${ms}ms 内 ${authFile} 没有变化：登录窗口可能还开着，完成浏览器授权后重试`, {
    result: { changed: false, ms, provider, file: authFile },
  });
}

async function runLogout(ctx, provider) {
  const env = envOf(ctx);
  const timeoutMs = positiveMs(ctx?.logoutTimeoutMs ?? env.PI_SHELL_LOGOUT_TIMEOUT_MS, DEFAULT_LOGOUT_TIMEOUT_MS);
  const cli = cliOf(ctx);
  if (!cli) return cliMissing("logout", provider);
  const plan = cli.viaNode
    ? { command: process.execPath, args: [cli.file, "auth", "logout", provider] }
    : { command: cli.file, args: ["auth", "logout", provider] };
  const startedAt = Date.now();
  let run;
  try {
    run = await runChild(ctx?.spawnFn ?? spawn, plan.command, plan.args, { env: childEnv(ctx), timeoutMs, maxBuf: 4000 });
  } catch (err) {
    return errRes(500, "logout", "PI_SPAWN_FAILED", `拉起 pi auth logout 失败：${err?.code ?? err?.message}`);
  }
  const ms = Date.now() - startedAt;
  if (run.code === 0) {
    ctx?.log?.("info", "auth_logout", { provider, ms, exitCode: 0 });
    return okRes("logout", { provider, exitCode: 0, ms });
  }
  const message = run.code === "timeout"
    ? `${timeoutMs}ms 内 pi auth logout 未退出（已杀进程）`
    : run.code === "error"
      ? "pi auth logout 起不来（spawn error）"
      : firstLine(run.stderr) || `pi auth logout 退出码 ${run.code}`;
  ctx?.log?.("warn", "auth_logout_failed", { provider, exitCode: run.code, ms });
  return errRes(200, "logout", "AUTH_LOGOUT_FAILED", message, {
    result: { provider, exitCode: typeof run.code === "number" ? run.code : null },
  });
}

function parseArgValue(raw) {
  if (raw === undefined) throw configError("BAD_VALUE", "settings-set 需要 args[1]=值", 400);
  if (typeof raw !== "string") return raw;
  const text = raw.trim();
  if (!text) return "";
  try { return JSON.parse(text); } catch { return raw; }
}

async function runSettingsSet(ctx, args) {
  const key = String(Array.isArray(args) ? (args[0] ?? "") : "").trim();
  if (!key) throw configError("BAD_REQUEST", "settings-set 需要 args[0]=键（例：[\"cacheWarming\",\"streaming\"]）", 400);
  return okRes("settings-set", await setSettings({ agentDir: ctx.agentDir, key, value: parseArgValue(args[1]), log: ctx?.log }));
}

async function runScopedModelsSet(ctx, args) {
  const list = Array.isArray(args) ? args : [];
  let models;
  if (list.length === 1 && typeof list[0] === "string") {
    let parsed = null;
    try { parsed = JSON.parse(list[0]); } catch {}
    models = Array.isArray(parsed) ? parsed : list[0].split(",").map((s) => s.trim()).filter(Boolean);
  } else {
    models = list.map(String);
  }
  return okRes("scoped-models-set", await setSettings({ agentDir: ctx.agentDir, key: "enabledModels", value: models, log: ctx?.log }));
}

async function runTrust(ctx, args) {
  const decision = Array.isArray(args) && args[0] !== undefined ? args[0] : "always";
  return okRes("trust", await writeTrust({ agentDir: ctx.agentDir, cwd: ctx.cwd, decision, log: ctx?.log }));
}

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
    const line = cur ? raw.trim() : "";
    if (line) cur.lines.push(line.replace(/^###\s+/, ""));
  }
  return {
    sections: chunks.slice(0, want).map((c) => {
      const m = /^\[?([^\]\s]+)\]?\s*(?:[-–—·]\s*(.+))?$/.exec(c.heading);
      const truncated = c.lines.length > maxLines;
      return {
        version: m?.[1] || c.heading,
        date: m?.[2] ? String(m[2]).trim() : null,
        lines: truncated ? c.lines.slice(0, maxLines) : c.lines,
        truncated,
      };
    }),
  };
}

function piVersionOf(ctx) {
  const dir = ctx?.agentDir || path.join(os.homedir(), ".pi", "agent");
  try { return fs.readFileSync(path.join(dir, "install", "current-version"), "utf8").trim() || null; } catch { return null; }
}

function changelogCandidates(ctx) {
  const explicit = String(ctx?.changelogFile ?? envOf(ctx).PI_SHELL_PI_CHANGELOG ?? "").trim();
  if (explicit) return [path.resolve(explicit)];
  const list = [];
  try {
    const install = resolvePiInstall({ agentDir: ctx?.agentDir });
    list.push(path.join(install.pkgDir, "CHANGELOG.md"), path.join(install.installDir, "CHANGELOG.md"));
  } catch {}
  const dir = ctx?.agentDir || path.join(os.homedir(), ".pi", "agent");
  const version = piVersionOf(ctx);
  if (version) {
    list.push(path.join(dir, "install", "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "CHANGELOG.md"));
  }
  return [...new Set(list)];
}

async function runChangelog(ctx, args) {
  const candidates = changelogCandidates(ctx);
  const file = candidates.find(isFile) ?? null;
  if (!file) {
    return errRes(501, "changelog", "CHANGELOG_NOT_FOUND", `找不到 pi 的 CHANGELOG.md（已找：${candidates.join(" | ") || "无候选"}）`, {
      result: { candidates },
    });
  }
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (err) {
    return errRes(500, "changelog", "CHANGELOG_UNREADABLE", `读不了 ${file}：${err?.code ?? err?.message}`);
  }
  const parsed = parseChangelog(text, {
    sections: Number(Array.isArray(args) ? args[0] : NaN) || ctx?.changelogSections || CHANGELOG_SECTIONS_DEFAULT,
  });
  const version = piVersionOf(ctx) ?? parsed.sections[0]?.version ?? null;
  ctx?.log?.("info", "changelog_read", { file, sections: parsed.sections.length });
  return okRes("changelog", { file, version, sections: parsed.sections });
}

const REDACT_RULES = [
  { re: /\bs[k]-[A-Za-z0-9_-]{10,}/g, to: () => "***" },
  { re: /\beyJ[A-Za-z0-9_-]{20,}/g, to: () => "***" },
  { re: /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|bearer)\s*["']?\s*[:=]\s*["']?)([^\s"',;)]{4,})/gi, to: (_m, p) => `${p}***` },
  { re: /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi, to: (_m, w, s) => `${w}${s}***` },
];

export function redactSecrets(text) {
  let out = String(text ?? ""), redactions = 0;
  for (const rule of REDACT_RULES) out = out.replace(rule.re, (...a) => { redactions += 1; return rule.to(...a); });
  return { text: out, redactions };
}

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
  } catch { return { lines: [], bytes: 0 }; } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

function logDirOf(ctx) {
  const raw = String(ctx?.logDir ?? envOf(ctx).PI_SHELL_LOG_DIR ?? "").trim();
  return raw ? path.resolve(raw) : path.join(PROJECT_ROOT, "logs");
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function shellVersionOf(ctx) {
  if (typeof ctx?.shellVersion === "string" && ctx.shellVersion.trim()) return ctx.shellVersion.trim();
  try {
    const m = /^##\s+v?([0-9]+\.[0-9]+\.[0-9]+[^\s·]*)/m.exec(fs.readFileSync(path.join(PROJECT_ROOT, "CHANGELOG.md"), "utf8"));
    return m ? m[1] : "unknown";
  } catch { return "unknown"; }
}

async function runBug(ctx, args) {
  const description = (Array.isArray(args) ? args : []).map(String).join(" ").trim();
  const cwd = path.resolve(ctx?.cwd || process.cwd());
  const dir = path.join(cwd, ".pi", "reports");
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) {
    return errRes(500, "bug", "REPORT_DIR_FAILED", `建不了报告目录 ${dir}：${err?.code ?? err?.message}`);
  }
  const logDir = logDirOf(ctx);
  const logFiles = [{ file: ctx?.logFile ? path.resolve(ctx.logFile) : path.join(logDir, "bridge.log"), label: "bridge.log" }];
  try {
    for (const name of fs.readdirSync(logDir).filter((n) => /^web.*\.log$/i.test(n)).sort()) {
      logFiles.push({ file: path.join(logDir, name), label: name });
    }
  } catch {}
  const health = ctx?.health ?? {};
  const logSections = logFiles.flatMap(({ file, label }) => {
    const tail = tailLines(file, BUG_LOG_TAIL_LINES);
    return [`### ${label}（尾部 ${Math.min(tail.lines.length, BUG_LOG_TAIL_LINES)} 行，${file}）`, "", "```", ...(tail.lines.length ? tail.lines : ["（没有日志）"]), "```", ""];
  });
  const parts = [
    "# 问题描述", "", description || "（未填写：`/bug 一句话描述` 可以在生成时带上）", "",
    "## 环境", "",
    `- pi-shell：${shellVersionOf(ctx)}`, `- pi：${ctx?.piVersion ?? piVersionOf(ctx) ?? "unknown"}`,
    `- OS：${os.type()} ${os.release()} (${process.platform}/${process.arch})`, `- node：${process.version}`,
    `- cwd：${cwd}`, `- client：${ctx?.client ? String(ctx.client) : "（未指定）"}`, "",
    "## 引擎状态", "",
    `- pid：${health.pid ?? "—"}`, `- state：${health.state ?? "unknown"}${health.starting ? "（启动中）" : ""}`,
    `- startingMs：${health.startingMs ?? 0}`, `- model：${health.model || "—"}`, "",
    "## 最近日志", "", ...logSections,
    "## 复现步骤", "", "1. ", "2. ", "3. ", "", "期望：", "", "实际：", "",
  ];
  const redacted = redactSecrets(parts.join("\n"));
  let body = redacted.text, payload = Buffer.from(body, "utf8"), truncated = false;
  if (payload.length > BUG_REPORT_MAX_BYTES) {
    body = payload.subarray(0, BUG_REPORT_MAX_BYTES).toString("utf8");
    truncated = true;
  }
  const file = path.join(dir, `bug-${stamp(new Date())}.md`);
  try { fs.writeFileSync(file, body, "utf8"); } catch (err) {
    return errRes(500, "bug", "REPORT_WRITE_FAILED", `写不了报告 ${file}：${err?.code ?? err?.message}`);
  }
  const bytes = fs.statSync(file).size;
  ctx?.log?.("info", "bug_report", { bytes, redactions: redacted.redactions, truncated });
  const result = { path: file, bytes, redactions: redacted.redactions, logs: logFiles.map((f) => f.label) };
  if (truncated) result.truncated = true;
  return okRes("bug", result);
}

let activeShare = null;
let activeLogin = null;
export const shareState = () => (activeShare ? { active: true, startedAt: activeShare.startedAt } : { active: false });
export const loginState = () => (activeLogin ? { active: true, provider: activeLogin.provider, startedAt: activeLogin.startedAt } : { active: false });
export function resetBuiltinExecState() { activeLogin = null; activeShare = null; }

export function resolveGhCli(ctx = {}) {
  if (ctx?.ghCli === null) return null;
  const stub = String(ctx?.ghCli ?? envOf(ctx).PI_SHELL_GH_CLI ?? "").trim();
  if (stub) return { source: "PI_SHELL_GH_CLI", file: path.resolve(stub), viaNode: /\.(mjs|cjs|js)$/i.test(stub) };
  const onPath = findOnPath("gh");
  return onPath ? { source: "PATH", file: onPath, viaNode: /\.[mc]?js$/i.test(onPath) } : null;
}

async function runShare(ctx) {
  const cli = resolveGhCli(ctx);
  if (!cli) {
    return errRes(501, "share", "GITHUB_CLI_MISSING", "找不到 GitHub CLI（gh）", {
      hint: "安装 GitHub CLI（gh）后重试，或改用 /export",
      result: { install: "winget install --id GitHub.cli", command: "gh auth login" },
    });
  }
  if (ctx?.confirm !== true) {
    return errRes(400, "share", "CONFIRM_REQUIRED", "分享会话需要二次确认（确认框点「上传」后再请求：confirm:true）", { warning: SHARE_WARNING });
  }
  const sessionFile = typeof ctx?.sessionFile === "string" ? ctx.sessionFile.trim() : "";
  if (!sessionFile || !isFile(sessionFile)) {
    return errRes(409, "share", "NO_SESSION_FILE", "这个会话还没落盘（空会话）：先发一条消息再分享");
  }
  if (activeShare) {
    return errRes(409, "share", "CONFLICT", "已有一个分享在上传，先等它结束", { result: { startedAt: activeShare.startedAt } });
  }
  const timeoutMs = positiveMs(ctx?.shareTimeoutMs ?? envOf(ctx).PI_SHELL_SHARE_TIMEOUT_MS, DEFAULT_SHARE_TIMEOUT_MS);
  const label = String(ctx?.sessionTitle || ctx?.sessionId || path.basename(sessionFile).replace(/\.jsonl$/i, ""));
  const ghArgs = ["gist", "create", "--private", sessionFile, "--desc", `pi-shell session ${label}`];
  const plan = cli.viaNode ? { command: process.execPath, args: [cli.file, ...ghArgs] } : { command: cli.file, args: ghArgs };
  const startedAt = Date.now();
  activeShare = { startedAt };
  let run;
  try {
    run = await runChild(ctx?.spawnFn ?? spawn, plan.command, plan.args, { env: childEnv(ctx), timeoutMs, captureStdout: true });
  } catch (err) {
    return errRes(502, "share", "GH_FAILED", `gh 起不来：${err?.code ?? err?.message}`);
  } finally { activeShare = null; }
  let bytes = null;
  try { bytes = fs.statSync(sessionFile).size; } catch {}
  if (run.code === 0) {
    const m = /(https?:\/\/gist\.github\.com\/[^\s"']+)/.exec(run.stdout);
    if (!m) {
      ctx?.log?.("warn", "share_no_url", { cli: cli.source, ms: Date.now() - startedAt });
      return errRes(502, "share", "GH_FAILED", "gh 成功了但没认出 gist 链接", { result: { stdout: run.stdout.slice(0, 400) } });
    }
    const url = m[1].replace(/[.,)]+$/, "");
    let urlHost = "gist.github.com";
    try { urlHost = new URL(url).host; } catch {}
    ctx?.log?.("info", "share_created", { client: ctx?.client ?? null, urlHost, bytes });
    return okRes("share", { url, private: true, bytes }, { warning: SHARE_WARNING });
  }
  const message = run.code === "timeout"
    ? `${timeoutMs}ms 内 gh gist create 未退出（已杀进程）`
    : run.code === "error"
      ? "gh 起不来（spawn error）"
      : firstLine(run.stderr) || `gh gist create 退出码 ${run.code}`;
  ctx?.log?.("warn", "share_failed", { cli: cli.source, exitCode: typeof run.code === "number" ? run.code : null, ms: Date.now() - startedAt });
  return errRes(502, "share", "GH_FAILED", message, { result: { exitCode: typeof run.code === "number" ? run.code : null } });
}

export async function execBuiltin(input = {}) {
  const name = String(input.name ?? "").trim();
  if (!BUILTIN_EXEC_NAMES.includes(name)) {
    return errRes(400, name || null, "BAD_REQUEST", `/api/builtin/exec 只接受 ${BUILTIN_EXEC_NAMES.join(" | ")}；${JSON.stringify(name || null)} 不走这里`);
  }
  try {
    if (name === "login") {
      const provider = requireProvider(input.args, "login");
      if (activeLogin) {
        return errRes(409, "login", "CONFLICT", `已有一个登录在跑（${activeLogin.provider}），先等它结束或关掉那个窗口`, {
          result: { provider: activeLogin.provider, startedAt: activeLogin.startedAt },
        });
      }
      activeLogin = { provider, startedAt: Date.now() };
      try { return await runLogin(input, provider); } finally { activeLogin = null; }
    }
    if (name === "logout") return await runLogout(input, requireProvider(input.args, "logout"));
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
    return errRes(status, name, code, err?.message ?? String(err));
  }
}
