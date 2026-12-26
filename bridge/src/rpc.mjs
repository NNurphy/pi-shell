// bridge/src/rpc.mjs · Pi RPC 子进程管理、JSONL 配对队列、慢启动握手、静默超时与优雅停机

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { JsonlDecoder, parseRecord, DEFAULT_MAX_LINE_BYTES } from "./framing.mjs";

const RESTART_DELAYS_MS = [1000, 2000, 4000];
const CRASH_WINDOW_MS = 5 * 60 * 1000;
const MAX_CRASHES_IN_WINDOW = 3;
const KILL_GRACE_MS = 2000;
const STOP_HARD_EXTRA_MS = 1500;
const TIMED_OUT_MAX = 64;
const TIMED_OUT_TTL_MS = 15 * 60 * 1000;
const INTERACTIVE_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);

export const STOP_GRACE_MS = 8000;
export const HANDSHAKE_TIMEOUT_MS = 15000;
export const HANDSHAKE_DEADLINE_MS = 120000;
export const HANDSHAKE_RETRY_MS = 2000;
export const REQUEST_TIMEOUT_MS = 30000;
export const MAX_REQUEST_TIMEOUT_MS = 3600000;

export function parseStopGraceMs(raw, log) {
  const text = String(raw ?? "").trim();
  if (text && /^\d+$/.test(text)) {
    const v = Number(text);
    if (Number.isSafeInteger(v) && v > 0) return v;
  }
  if (text) log?.("warn", "pi_stop_grace_invalid", { raw: text, fallbackMs: STOP_GRACE_MS });
  return STOP_GRACE_MS;
}

export function resolveHandshakeDeadlineMs(raw, log) {
  const text = raw == null ? "" : String(raw).trim();
  if (!text) return HANDSHAKE_DEADLINE_MS;
  const v = Number(text);
  if (!Number.isFinite(v) || v <= 0) {
    log?.("warn", "pi_handshake_deadline_invalid", { raw: text, fallbackMs: HANDSHAKE_DEADLINE_MS });
    return HANDSHAKE_DEADLINE_MS;
  }
  return Math.floor(v);
}

export const rpcError = (code, message) => Object.assign(new Error(message), { code });

export function resolvePiInstall({ agentDir } = {}) {
  const dir = agentDir || process.env.PI_SHELL_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const installDir = path.join(dir, "install");
  const version = fs.readFileSync(path.join(installDir, "current-version"), "utf8").trim();
  const pkgDir = path.join(installDir, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
  if (!binRel) throw new Error("package.json 缺少 bin.pi");
  return { agentDir: dir, installDir, pkgDir, version: pkg.version || version, cliPath: path.resolve(pkgDir, binRel) };
}

export function resolveCliPath({ agentDir, piBin } = {}) {
  const raw = (piBin ?? process.env.PI_SHELL_PI_BIN ?? "").trim();
  if (!raw) return resolvePiInstall({ agentDir }).cliPath;
  if (/\.[Cc][Mm][Dd]$|\.[Bb][Aa][Tt]$/.test(raw)) {
    throw new Error("PI_SHELL_PI_BIN 不支持 .cmd/.bat：请指向 cli.js 的绝对路径，或留空自动解析");
  }
  return path.resolve(raw);
}

export class PiRpc extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.log = opts.log;
    this.state = "not_started";
    this.child = null;
    this.childPid = null;
    this.stopping = false;
    this.failed = false;
    this.stopGraceMs = Number.isFinite(opts.stopGraceMs) && opts.stopGraceMs > 0 ? Math.floor(opts.stopGraceMs) : STOP_GRACE_MS;
    this.restartTimer = null;
    this.crashTimes = [];
    this.spawnCount = 0;
    this.lastGetState = null;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.maxRequestTimeoutMs = opts.maxRequestTimeoutMs ?? MAX_REQUEST_TIMEOUT_MS;
    this.lastActivityAt = null;
    this.lastActivitySource = null;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.handshakeRetryMs = opts.handshakeRetryMs ?? HANDSHAKE_RETRY_MS;
    this.handshakeDeadlineMs = opts.handshakeDeadlineMs ?? resolveHandshakeDeadlineMs(process.env.PI_SHELL_HANDSHAKE_DEADLINE_MS, this.log);
    this.handshakeStartedAt = null;
    this.handshakeAttempts = 0;
    this._handshakeDone = false;
    this._handshakeRetryTimer = null;
    this._decoder = null;
    this._pending = new Map();
    this._openUiRequests = new Map();
    this._timedOut = new Map();
    this._reqSeq = 0;
    this._writeQueue = [];
    this._writing = false;
    this.compacting = false;
    this._streaming = false;
  }

  snapshot() {
    const starting = this.state === "starting";
    return {
      pid: this.childPid, state: this.state, starting, compacting: this.compacting === true,
      startingMs: starting && this.handshakeStartedAt ? Math.max(0, Date.now() - this.handshakeStartedAt) : 0,
      handshakeDeadlineMs: this.handshakeDeadlineMs,
    };
  }

  extraArgs() {
    const text = String(this.opts.extraArgs ?? "").trim();
    if (!text) return [];
    if (text.startsWith("[")) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) return parsed;
        this.log("warn", "pi_extra_args_not_string_array", {});
      } catch { this.log("warn", "pi_extra_args_bad_json", { fallback: "whitespace-split" }); }
    }
    return text.split(/\s+/).filter(Boolean);
  }

  modelOptions() {
    const norm = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
    return { provider: norm(this.opts.provider), model: norm(this.opts.model) };
  }

  args() {
    const args = ["--mode", "rpc"];
    if (this.opts.sessionsDir) args.push("--session-dir", this.opts.sessionsDir);
    if (this.opts.noMcp === true) args.push("--no-mcp");
    const { provider, model } = this.modelOptions();
    if (provider) args.push("--provider", provider);
    if (model) args.push("--model", model);
    return [...args, ...this.extraArgs()];
  }

  env() {
    return {
      ...process.env,
      PI_MANAGED_INSTALL_ROOT: this.opts.installDir,
      PI_CODING_AGENT_DIR: this.opts.agentDirOverride || this.opts.agentDir,
    };
  }

  start() {
    if (this.failed || this.stopping || this.child) return;
    const args = this.args();
    this.compacting = false;
    this._streaming = false;
    this._setState("starting", { via: "spawn" });
    this.spawnCount += 1;
    this.handshakeStartedAt = Date.now();
    this.handshakeAttempts = 0;
    this._handshakeDone = false;
    this._clearHandshakeRetry();

    const child = spawn(process.execPath, [this.opts.cliPath, ...args], {
      cwd: this.opts.workspaceCwd, env: this.env(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    this.child = child;
    this.childPid = child.pid ?? null;
    this._decoder = new JsonlDecoder({
      maxLineBytes: this.opts.maxLineBytes || DEFAULT_MAX_LINE_BYTES,
      onLine: (line) => {
        const record = parseRecord(line);
        if (!record) return void this.log("warn", "pi_stdout_unparsable", { bytes: line.length });
        this._onRecord(record);
      },
      onSkip: (info) => this.log("warn", "pi_line_skipped", info),
    });

    this.log("info", "pi_spawn", {
      pid: this.childPid, attempt: this.spawnCount, cli: this.opts.cliPath, args: JSON.stringify(args),
      cwd: this.opts.workspaceCwd, noMcp: this.opts.noMcp === true, agentDir: this.opts.agentDirOverride || this.opts.agentDir,
    });
    this.log("info", "engine_spawn", { pid: this.childPid, ...this.modelOptions() });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this._onStdoutData(chunk));
    child.stdout.on("error", (err) => this.log("warn", "pi_stdout_error", { reason: err?.code || err?.message }));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const t = String(chunk).trim();
      if (!t) return;
      this.log("warn", "pi_stderr", { text: t.slice(0, 600) });
      this.emit("stderr", t);
    });
    child.stderr.on("error", (err) => this.log("warn", "pi_stderr_error", { reason: err?.code || err?.message }));
    child.stdin.on("error", (err) => {
      this.log("warn", "pi_stdin_error", { pid: this.childPid, reason: err?.code || err?.message });
      this._writeQueue.length = 0;
      this._writing = false;
    });
    child.on("error", (err) => this.log("error", "pi_spawn_error", { pid: this.childPid, reason: err?.code || err?.message }));
    child.on("exit", (code, signal) => this.log("warn", "pi_exit", { pid: child.pid, code, signal }));
    child.on("close", (code, signal) => this._onClose(code, signal));
    this._handshake();
  }

  _onStdoutData(chunk) {
    this._touchActivity("stdout");
    this._decoder?.push(chunk);
  }

  _write(record) {
    if (!this.child?.stdin?.writable) {
      this.log("warn", "pi_write_skipped", { reason: "stdin not writable", pid: this.childPid });
      return false;
    }
    this._writeQueue.push(JSON.stringify(record) + "\n");
    this._pumpWrites();
    return true;
  }

  _pumpWrites() {
    if (this._writing || !this.child?.stdin?.writable) return;
    const stdin = this.child.stdin;
    this._writing = true;
    while (this._writeQueue.length) {
      let ok = false;
      try { ok = stdin.write(this._writeQueue.shift(), "utf8"); } catch (err) {
        this.log("warn", "pi_stdin_write_failed", { reason: err?.code || err?.message });
        this._writing = false;
        this._writeQueue.length = 0;
        return;
      }
      if (!ok) {
        stdin.once("drain", () => {
          this._writing = false;
          this.log("info", "pi_stdin_drain", { queued: this._writeQueue.length });
          this._pumpWrites();
        });
        return;
      }
    }
    this._writing = false;
  }

  request(type, params = {}, opts = {}) {
    if (!this.child?.stdin?.writable) return Promise.reject(rpcError("PI_NOT_READY", "pi 未就绪"));
    const id = opts.id || `req-${++this._reqSeq}`;
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    const fixedTimeout = opts.fixedTimeout === true;
    const maxTimeoutMs = Math.max(opts.maxTimeoutMs ?? this.maxRequestTimeoutMs, timeoutMs);
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, type, at: Date.now(), timeoutMs, maxTimeoutMs, fixedTimeout, silentTimer: null, maxTimer: null };
      this._pending.set(id, entry);
      if (fixedTimeout) {
        entry.maxTimer = setTimeout(() => this._timeoutRequest(id, "fixed"), timeoutMs);
        entry.maxTimer.unref?.();
      } else {
        this._startSilentTimer(id, entry);
        entry.maxTimer = setTimeout(() => this._timeoutRequest(id, "max_timeout"), maxTimeoutMs);
        entry.maxTimer.unref?.();
      }
      if (!this._write({ id, type, ...params })) {
        this._pending.delete(id);
        this._clearTimers(entry);
        reject(rpcError("PI_NOT_READY", "pi 未就绪"));
      }
    });
  }

  _clearTimers(entry) {
    if (!entry) return;
    clearTimeout(entry.silentTimer);
    clearTimeout(entry.maxTimer);
    entry.silentTimer = entry.maxTimer = null;
  }

  _startSilentTimer(id, entry) {
    if (!entry || entry.fixedTimeout) return;
    clearTimeout(entry.silentTimer);
    entry.silentTimer = null;
    if (this.compacting || this._openUiRequests.size > 0) return;
    entry.silentTimer = setTimeout(() => this._timeoutRequest(id, "inactivity"), entry.timeoutMs);
    entry.silentTimer.unref?.();
  }

  _pauseSilentTimers() {
    for (const entry of this._pending.values()) if (!entry.fixedTimeout) { clearTimeout(entry.silentTimer); entry.silentTimer = null; }
  }

  _resumeSilentTimers() {
    for (const [id, entry] of this._pending) this._startSilentTimer(id, entry);
  }

  _touchActivity(source) {
    this.lastActivityAt = Date.now();
    this.lastActivitySource = source;
    if (!this._openUiRequests.size && !this.compacting) for (const [id, entry] of this._pending) this._startSilentTimer(id, entry);
  }

  _timeoutRequest(id, reason) {
    const entry = this._pending.get(id);
    if (!entry) return;
    if (reason === "inactivity" && (this._openUiRequests.size > 0 || this.compacting)) return void this._startSilentTimer(id, entry);
    this._pending.delete(id);
    this._clearTimers(entry);
    const now = Date.now();
    this.log("error", "pi_request_timeout", {
      id, type: entry.type, timeoutMs: entry.timeoutMs, silentMs: now - (this.lastActivityAt ?? entry.at),
      elapsedMs: now - entry.at, reason, lastActivitySource: this.lastActivitySource,
    });
    this._rememberTimedOut(id, entry, now);
    entry.reject(rpcError("TIMEOUT", `pi 请求超时：${entry.type}`));
  }

  _rememberTimedOut(id, entry, now) {
    this._timedOut.delete(id);
    this._timedOut.set(id, { id, type: entry.type, at: entry.at, timedOutAt: now });
    while (this._timedOut.size > TIMED_OUT_MAX) {
      const oldest = this._timedOut.keys().next();
      if (oldest.done) break;
      this._timedOut.delete(oldest.value);
    }
  }

  _takeTimedOut(id, now = Date.now()) {
    for (const [key, v] of this._timedOut) if (now - v.timedOutAt > TIMED_OUT_TTL_MS) this._timedOut.delete(key);
    const entry = this._timedOut.get(id);
    if (!entry) return null;
    this._timedOut.delete(id);
    return entry;
  }

  _clearHandshakeRetry() {
    if (!this._handshakeRetryTimer) return;
    clearTimeout(this._handshakeRetryTimer);
    this._handshakeRetryTimer = null;
  }

  _failHandshakeDeadline(attempt, elapsedMs) {
    this.log("error", "pi_handshake_deadline", { pid: this.childPid, attempt, elapsedMs, deadlineMs: this.handshakeDeadlineMs });
    this._killChild("handshake-deadline");
  }

  _handshake() {
    if (this._handshakeDone || this.failed || this.stopping || !this.child) return;
    this._clearHandshakeRetry();
    const attempt = ++this.handshakeAttempts;
    this.log("info", "pi_handshake_sent", { pid: this.childPid, attempt });
    this.request("get_state", {}, { timeoutMs: this.handshakeTimeoutMs, fixedTimeout: true })
      .then((data) => this._onHandshakeOk(data, "response"))
      .catch((err) => this._onHandshakeError(err, attempt));
  }

  _onHandshakeOk(data, via) {
    if (this._handshakeDone || !this.child) return;
    this._handshakeDone = true;
    this._clearHandshakeRetry();
    const elapsedMs = this.handshakeStartedAt ? Date.now() - this.handshakeStartedAt : null;
    const slow = elapsedMs != null && elapsedMs > this.handshakeTimeoutMs;
    this.log(slow ? "warn" : "info", "pi_handshake_ok", { pid: this.childPid, via, attempt: this.handshakeAttempts, elapsedMs, slow });
    this.noteGetState(data ?? {});
  }

  _onHandshakeError(err, attempt) {
    if (this._handshakeDone || this.failed || this.stopping || !this.child) return;
    const code = err?.code;
    const elapsedMs = this.handshakeStartedAt ? Date.now() - this.handshakeStartedAt : 0;
    if (code === "TIMEOUT") {
      if (elapsedMs >= this.handshakeDeadlineMs) return void this._failHandshakeDeadline(attempt, elapsedMs);
      this.log("warn", "pi_handshake_slow", { pid: this.childPid, attempt, elapsedMs, deadlineMs: this.handshakeDeadlineMs, retryInMs: this.handshakeRetryMs });
      return void this._scheduleHandshakeRetry();
    }
    this.log("error", "pi_handshake_failed", { pid: this.childPid, attempt, code, reason: err?.message, elapsedMs });
    this._killChild(`handshake-${code || "error"}`);
  }

  _scheduleHandshakeRetry() {
    this._clearHandshakeRetry();
    this._handshakeRetryTimer = setTimeout(() => {
      this._handshakeRetryTimer = null;
      if (this._handshakeDone || this.failed || this.stopping || !this.child) return;
      const elapsedMs = this.handshakeStartedAt ? Date.now() - this.handshakeStartedAt : 0;
      if (elapsedMs >= this.handshakeDeadlineMs) return void this._failHandshakeDeadline(this.handshakeAttempts, elapsedMs);
      this._handshake();
    }, this.handshakeRetryMs);
    this._handshakeRetryTimer.unref?.();
  }

  sendUiResponse(id, fields = {}) {
    const ok = this._write({ type: "extension_ui_response", id, ...fields });
    if (this._openUiRequests.delete(id) && this._openUiRequests.size === 0 && !this.compacting) this._resumeSilentTimers();
    this.log(ok ? "info" : "warn", "ext_ui_response", { id, sent: ok });
    return ok;
  }

  noteEvent(record) {
    if (this.failed || this.stopping) return;
    if (record?.type === "agent_start") {
      this._streaming = true;
      if (!this.compacting) this._setState("streaming", { via: "agent_start" });
    } else if (record?.type === "agent_settled") {
      this._streaming = false;
      if (!this.compacting) this._setState("idle", { via: "agent_settled", aborted: record.aborted === true });
    } else if (record?.type === "compaction_start") {
      this.compacting = true;
      this._pauseSilentTimers();
      this._setState("compacting", { via: "compaction_start", reason: record.reason ?? null });
    } else if (record?.type === "compaction_end") {
      this.compacting = false;
      if (this._openUiRequests.size === 0) this._resumeSilentTimers();
      if (record.aborted === true) this._streaming = false;
      this._setState(this._streaming ? "streaming" : "idle", {
        via: "compaction_end", reason: record.reason ?? null, aborted: record.aborted === true,
      });
    }
  }

  noteGetState(data) {
    this.lastGetState = data ?? {};
    if (this.failed || this.stopping) return;
    const isStreaming = this.lastGetState.isStreaming === true;
    const isCompacting = this.lastGetState.isCompacting === true;
    this._streaming = isStreaming;
    this.compacting = isCompacting;
    if (this.compacting) this._pauseSilentTimers();
    else if (this._openUiRequests.size === 0) this._resumeSilentTimers();
    this._setState(isCompacting ? "compacting" : isStreaming ? "streaming" : "idle", { via: "get_state", isStreaming, isCompacting });
  }

  notePromptDisposition(disposition) {
    if (this.failed || this.stopping) return;
    if (disposition === "started" || disposition === "queued") {
      this._streaming = true;
      if (!this.compacting) this._setState("streaming", { via: `disposition:${disposition}` });
    } else if (disposition === "handled") {
      this._streaming = false;
      if (!this.compacting) this._setState("idle", { via: "disposition:handled" });
    }
  }

  _onRecord(record) {
    if (record?.type === "response") {
      const entry = this._pending.get(record.id);
      if (entry) {
        this._touchActivity(`response:${record.command || entry.type}`);
        this._pending.delete(record.id);
        this._clearTimers(entry);
        return record.success ? entry.resolve(record.data ?? null) : entry.reject(rpcError("PI_ERROR", record.error || "pi 命令失败"));
      }
      const late = this._takeTimedOut(record.id);
      if (late) {
        const success = record.success === true, lateMs = Date.now() - late.timedOutAt;
        this.log("info", "pi_response_late_reconciled", { id: record.id, type: late.type, command: record.command, success, lateMs });
        if (late.type === "get_state" && success) {
          if (!this._handshakeDone && this.state === "starting") this._onHandshakeOk(record.data, "late");
          else this.noteGetState(record.data);
        }
        if (late.type === "prompt" && success && record.data?.disposition) this.notePromptDisposition(record.data.disposition);
        this.emit("late_response", { id: record.id, type: late.type, command: record.command || late.type, success, data: record.data ?? null, error: record.error ?? null, lateMs });
        return;
      }
      return void this.log("warn", "pi_response_unmatched", { id: record.id, command: record.command });
    }
    this._touchActivity(`record:${record?.type ?? "unknown"}`);
    this.emit("record", record);
    if (record?.type === "extension_ui_request") {
      this.log("info", "pi_ext_ui_request", { method: record.method, id: record.id });
      if (INTERACTIVE_UI_METHODS.has(record.method)) {
        this._openUiRequests.set(record.id, record.method);
        this._pauseSilentTimers();
        this.log("info", "pi_ext_ui_pending", { id: record.id, method: record.method, open: this._openUiRequests.size });
      }
    }
  }

  _rejectPending(reason) {
    if (!this._pending.size) return;
    const count = this._pending.size;
    for (const [id, entry] of this._pending) {
      this._clearTimers(entry);
      entry.reject(rpcError("PI_NOT_READY", `pi 子进程已退出（${reason}）`));
      this._pending.delete(id);
    }
    this.log("warn", "pi_pending_rejected", { count, reason });
  }

  _onClose(code, signal) {
    const pid = this.childPid;
    this._clearHandshakeRetry();
    this.child = this.childPid = null;
    this.compacting = false;
    this._streaming = false;
    this._decoder?.reset();
    this._decoder = null;
    this._writeQueue.length = 0;
    this._writing = false;
    this._openUiRequests.clear();
    this._timedOut.clear();
    this._rejectPending(`close code=${code} signal=${signal}`);
    this.log("warn", "pi_close", { pid, code, signal });

    if (this.stopping) {
      this._setState("stopping", { via: "close" });
      this.emit("stopped");
      return;
    }
    const now = Date.now();
    this.crashTimes = [...this.crashTimes, now].filter((t) => t >= now - CRASH_WINDOW_MS);
    this._setState("crashed", { via: "close", code, signal, crashesInWindow: this.crashTimes.length });
    if (this.crashTimes.length > MAX_CRASHES_IN_WINDOW) {
      this.failed = true;
      this._setState("failed", { via: "crash-limit", crashesInWindow: this.crashTimes.length });
      return void this.log("error", "pi_crash_limit_reached", { crashesInWindow: this.crashTimes.length, windowMs: CRASH_WINDOW_MS });
    }
    const delay = RESTART_DELAYS_MS[Math.min(this.crashTimes.length - 1, RESTART_DELAYS_MS.length - 1)];
    this.log("info", "pi_restart_scheduled", { delayMs: delay, crashesInWindow: this.crashTimes.length });
    this.restartTimer = setTimeout(() => { this.restartTimer = null; if (!this.stopping && !this.failed) this.start(); }, delay);
  }

  _sendSignal(child, signal, okEvent, failEvent, extra) {
    this.log(signal === "SIGKILL" ? "warn" : "info", okEvent, { pid: child.pid, ...extra });
    try { child.kill(signal); } catch (err) { this.log("warn", failEvent, { pid: child.pid, reason: err?.message }); }
  }

  _killChild(reason) {
    const child = this.child;
    if (!child?.pid) return;
    this._sendSignal(child, "SIGTERM", "pi_kill_sigterm", "pi_kill_sigterm_failed", { reason });
    const timer = setTimeout(() => {
      if (this.child === child) this._sendSignal(child, "SIGKILL", "pi_kill_sigkill", "pi_kill_sigkill_failed", { reason: "grace expired" });
    }, KILL_GRACE_MS);
    timer.unref?.();
  }

  _setState(next, fields) {
    const prev = this.state;
    if (prev === next) return;
    this.state = next;
    this.log("info", "pi_state", { from: prev, to: next, pid: this.childPid, ...(fields || {}) });
    this.emit("state", { from: prev, to: next, ...(fields || {}) });
  }

  _closeChildStdin(child, reason) {
    if (!child.stdin || child.stdin.writable === false) return;
    try { child.stdin.end(); this.log("info", "pi_stop_stdin_closed", { pid: child.pid, reason }); }
    catch (err) { this.log("warn", "pi_stop_stdin_error", { pid: child.pid, reason: err?.message || String(err) }); }
  }

  async stop(reason = "shutdown") {
    this.stopping = true;
    this._clearHandshakeRetry();
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    if (!this.child) return void this._setState("stopping", { via: reason });
    await new Promise((resolve) => {
      const child = this.child, graceMs = this.stopGraceMs;
      let t1 = null, t2 = null, t3 = null;
      const done = () => { clearTimeout(t1); clearTimeout(t2); clearTimeout(t3); resolve(); };
      this._closeChildStdin(child, reason);
      t1 = setTimeout(() => {
        if (this.child !== child) return;
        this._sendSignal(child, "SIGTERM", "pi_stop_sigterm", "pi_kill_sigterm_failed", { reason, graceMs });
        t2 = setTimeout(() => {
          if (this.child === child) this._sendSignal(child, "SIGKILL", "pi_kill_sigkill", "pi_kill_sigkill_failed", { reason: "shutdown grace expired" });
        }, KILL_GRACE_MS);
      }, graceMs);
      t3 = setTimeout(() => { this.log("warn", "pi_stop_timeout", { pid: child.pid }); resolve(); }, graceMs + KILL_GRACE_MS + STOP_HARD_EXTRA_MS);
      child.once("close", done);
    });
  }
}
