// pi-shell bridge · rpc.mjs
// T-03：直连 spawn `process.execPath + <cli.js>`、get_state 握手、状态映射、崩溃重启。
// T-04：完整 JSONL 分帧（framing.mjs）、通用 id 配对队列、30s 请求超时、握手走同一套队列。
// T-05：事件驱动的状态归并（agent_start/agent_settled/disposition），供 /api/events 与 health 使用。
// 不在本任务内：SSE / prompt / abort 端点（T-05）、扩展 UI 桥（T-12）。
// `.cmd` 退路：**不实现**（03 §3 / 04 R-02，H-13/H-14）。PI_SHELL_PI_BIN 语义 = cli.js 绝对路径。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { JsonlDecoder, parseRecord, DEFAULT_MAX_LINE_BYTES } from "./framing.mjs";

const RESTART_DELAYS_MS = [1000, 2000, 4000]; // 03 §3：1s/2s/4s
const CRASH_WINDOW_MS = 5 * 60 * 1000; // 5 分钟内
const MAX_CRASHES_IN_WINDOW = 3; // ≤3 次，超限转 failed，不做无限守护
const KILL_GRACE_MS = 2000; // SIGTERM → 2s → SIGKILL
export const STOP_GRACE_MS = 8000; // 关机宽限：先关 stdin（礼貌下班），grace 内自己退出就不发任何信号
const STOP_HARD_EXTRA_MS = 1500; // 硬上限 = stopGraceMs + KILL_GRACE_MS + 1500（既有行为保持）
export const HANDSHAKE_TIMEOUT_MS = 15000; // 单次握手 15s 无应答（固定窗口，不随活跃度延长）→ 慢启动重试，**不判死**
export const HANDSHAKE_DEADLINE_MS = 120000; // 握手总截止（硬上限）：到点仍无应答才按崩溃处理
export const HANDSHAKE_RETRY_MS = 2000; // 慢启动期间每 2s 重发一次 get_state
// #64 判死契约：**崩溃的唯一依据是子进程 close/exit**，不是「15 秒没说话」。
// 事故背景：extension 扩展在 provider 注册时同步跑 `extension model probe`（联网 13–26s），裸 pi 只要 1.2s；
// 旧逻辑 15s 固定超时即 kill → close → 计一次崩溃 → 重试时又起一个 `extension model probe`（并发拖到 26s）
// → 4 次后 crash-limit 永久 failed。用户看到的就是「壳子启动不了」。
export const REQUEST_TIMEOUT_MS = 30000; // 静默超时窗口：30s 无任何 pi 活动才算超时（不重发）
export const MAX_REQUEST_TIMEOUT_MS = 3600000; // 绝对上限安全网（1h）：只防永久死锁，不当故障探测器

// 交互等待类扩展 UI 方法：弹窗等待用户输入期间暂停静默计时（notify/setStatus 等纯通知不算）
const INTERACTIVE_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);
// 迟到对账表：有界 + TTL，按插入顺序淘汰最旧项
const TIMED_OUT_MAX = 64;
const TIMED_OUT_TTL_MS = 15 * 60 * 1000;

/**
 * 解析 PI_SHELL_STOP_GRACE_MS：正整数毫秒 → 用之；空/非法/≤0 → STOP_GRACE_MS（非法记 warn）。
 * 纯函数、不读 env——index.mjs 启动时读 env 调这里是唯一入口（与 framing.mjs 的
 * parseMaxLineBytes / resolveHandshakeDeadlineMs 同一口径）。
 * @param {string|undefined|null} raw 环境变量原始值
 * @param {(level:string,event:string,fields?:object)=>void} [log]
 * @returns {number} 毫秒
 */
export function parseStopGraceMs(raw, log) {
  const text = String(raw ?? "").trim();
  if (text && /^\d+$/.test(text)) {
    const value = Number(text);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  if (text) {
    log?.("warn", "pi_stop_grace_invalid", { raw: text, fallbackMs: STOP_GRACE_MS });
  }
  return STOP_GRACE_MS;
}

/**
 * 握手总截止（env PI_SHELL_HANDSHAKE_DEADLINE_MS 可覆盖）：非法值回退默认并 warn。
 * @param {string|undefined} raw 原始 env 值
 * @param {(level:string,event:string,fields?:object)=>void} [log]
 */
export function resolveHandshakeDeadlineMs(raw, log) {
  const text = raw == null ? "" : String(raw).trim();
  if (!text) return HANDSHAKE_DEADLINE_MS;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    log?.("warn", "pi_handshake_deadline_invalid", { raw: text, fallbackMs: HANDSHAKE_DEADLINE_MS });
    return HANDSHAKE_DEADLINE_MS;
  }
  return Math.floor(value);
}

/** 带错误码的 Error（03 §5 的 code 语义由上层映射到 HTTP） */
export function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** 解析 pi 安装：version + cli 路径（按 package.json 的 bin.pi，不硬编码 dist 路径） */
export function resolvePiInstall({ agentDir } = {}) {
  const dir = agentDir || process.env.PI_SHELL_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const installDir = path.join(dir, "install");
  const version = fs.readFileSync(path.join(installDir, "current-version"), "utf8").trim();
  const pkgDir = path.join(installDir, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
  if (!binRel) throw new Error("package.json 缺少 bin.pi");
  return {
    agentDir: dir,
    installDir,
    pkgDir,
    version: pkg.version || version,
    cliPath: path.resolve(pkgDir, binRel),
  };
}

/** 从 env 判定 cli.js 路径：PI_SHELL_PI_BIN 非空时视为 cli.js 绝对路径（.cmd/.bat 直接拒绝） */
export function resolveCliPath({ agentDir, piBin } = {}) {
  const raw = (piBin ?? process.env.PI_SHELL_PI_BIN ?? "").trim();
  if (raw) {
    if (/\.[Cc][Mm][Dd]$|\.[Bb][Aa][Tt]$/.test(raw)) {
      throw new Error("PI_SHELL_PI_BIN 不支持 .cmd/.bat：请指向 cli.js 的绝对路径，或留空自动解析");
    }
    return path.resolve(raw);
  }
  return resolvePiInstall({ agentDir }).cliPath;
}

export class PiRpc extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.cliPath         pi 的 cli.js 绝对路径
   * @param {string} opts.agentDir        agent 目录（同时作为 PI_CODING_AGENT_DIR 传入）
   * @param {string} opts.installDir      install 根（作为 PI_MANAGED_INSTALL_ROOT 传入）
   * @param {string} opts.workspaceCwd    子进程 cwd
   * @param {string} [opts.sessionsDir]   非空则传 --session-dir
   * @param {string} [opts.extraArgs]     PI_SHELL_EXTRA_ARGS：优先 JSON 字符串数组，否则空白切分
   * @param {boolean} [opts.noMcp]        true → 追加 --no-mcp（pi 1.5.0：不连 MCP、不加载 MCP 工具）
   * @param {string} [opts.provider]      非空 → 追加 `--provider <p>`（引擎模型透传；空 = 沿用 pi 自身默认）
   * @param {string} [opts.model]         非空 → 追加 `--model <m>`（同上；不读写 settings.json）
   * @param {string} [opts.agentDirOverride] 非空 → 子进程 PI_CODING_AGENT_DIR 指向它（MCP shim 用）
   * @param {number} [opts.maxLineBytes]  单行上限（默认 32MiB，见 framing.mjs；桥层经 PI_SHELL_MAX_LINE_BYTES 覆盖后显式传入）
   * @param {number} [opts.requestTimeoutMs] 静默超时窗口（默认 30s：只有完全无 pi 活动才算超时）
   * @param {number} [opts.maxRequestTimeoutMs] 绝对上限安全网（默认 1h）
   * @param {number} [opts.handshakeTimeoutMs] 单次握手窗口（默认 15s；单测注入用）
   * @param {number} [opts.handshakeRetryMs] 慢启动重发间隔（默认 2s；单测注入用）
   * @param {number} [opts.handshakeDeadlineMs] 握手总截止（默认 120s，env PI_SHELL_HANDSHAKE_DEADLINE_MS 可覆盖）
   * @param {number} [opts.stopGraceMs] 关机宽限（默认 8s，非法值回退默认；桥层经 PI_SHELL_STOP_GRACE_MS 覆盖后显式传入）
   * @param {(level:string, event:string, fields?:object)=>void} opts.log
   */
  constructor(opts) {
    super();
    this.opts = opts;
    this.log = opts.log;
    this.state = "not_started"; // not_started|starting|idle|streaming|crashed|failed|stopping
    this.child = null;
    this.childPid = null;
    this.stopping = false;
    this.failed = false;
    // 关机宽限：只认正整数毫秒，其余（含 undefined/NaN/≤0）回退默认
    this.stopGraceMs =
      Number.isFinite(opts.stopGraceMs) && opts.stopGraceMs > 0 ? Math.floor(opts.stopGraceMs) : STOP_GRACE_MS;
    this.restartTimer = null;
    this.crashTimes = [];
    this.spawnCount = 0;
    this.lastGetState = null; // 最近一次 get_state 的 data（T-05 起交给 SSE）
    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.maxRequestTimeoutMs = opts.maxRequestTimeoutMs ?? MAX_REQUEST_TIMEOUT_MS;
    this.lastActivityAt = null; // 最近一次 pi 活动（stdout / 解析后的 JSON-RPC 记录）
    this.lastActivitySource = null; // 活动来源（stdout / record:<type> / response:<command>）
    // #64 握手（慢启动不判死）：单次窗口 / 重试间隔 / 总截止都可注入（单测按比例压缩时间）
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.handshakeRetryMs = opts.handshakeRetryMs ?? HANDSHAKE_RETRY_MS;
    this.handshakeDeadlineMs =
      opts.handshakeDeadlineMs ?? resolveHandshakeDeadlineMs(process.env.PI_SHELL_HANDSHAKE_DEADLINE_MS, this.log);
    this.handshakeStartedAt = null; // 本轮 spawn 的时刻（startingMs 的起点）
    this.handshakeAttempts = 0; // 已发出的 get_state 次数（排障：1 = 一次就起）
    this._handshakeDone = false;
    this._handshakeRetryTimer = null;

    this._decoder = null;
    this._pending = new Map(); // id → {resolve, reject, type, at, timeoutMs, maxTimeoutMs, fixedTimeout, silentTimer, maxTimer}
    this._openUiRequests = new Map(); // 交互式扩展对话框 id → method（非空 = 静默计时暂停）
    this._timedOut = new Map(); // id → {id, type, at, timedOutAt}（迟到回执对账，有界 + TTL）
    this._reqSeq = 0;
    this._writeQueue = []; // 写队列（背压）
    this._writing = false;
  }

  /**
   * 引擎快照。`starting` / `startingMs` 供 /api/health 与 /api/engines/stats 暴露「正在启动、已等多久」；
   * state 枚举保持原样（不塞新值，既有映射不受影响）。
   */
  snapshot() {
    const starting = this.state === "starting";
    return {
      pid: this.childPid,
      state: this.state,
      starting,
      startingMs: starting && this.handshakeStartedAt ? Math.max(0, Date.now() - this.handshakeStartedAt) : 0,
      handshakeDeadlineMs: this.handshakeDeadlineMs,
    };
  }

  /** PI_SHELL_EXTRA_ARGS：JSON 字符串数组优先（支持含空格路径），非 JSON 退化为空白切分 */
  extraArgs() {
    const raw = this.opts.extraArgs;
    if (!raw) return [];
    const text = String(raw).trim();
    if (!text) return [];
    if (text.startsWith("[")) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) return parsed;
        this.log("warn", "pi_extra_args_not_string_array", {});
      } catch {
        this.log("warn", "pi_extra_args_bad_json", { fallback: "whitespace-split" });
      }
    }
    return text.split(/\s+/).filter(Boolean);
  }

  /** 归一化后的模型透传参数：空串/非字符串 → null（表示「不传，用 pi 自己的默认」） */
  modelOptions() {
    const norm = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
    return { provider: norm(this.opts.provider), model: norm(this.opts.model) };
  }

  args() {
    const args = ["--mode", "rpc"];
    if (this.opts.sessionsDir) args.push("--session-dir", this.opts.sessionsDir);
    if (this.opts.noMcp === true) args.push("--no-mcp");
    // 引擎模型透传：只在调用方显式给了值时才加，未设（空 / 非字符串）→ 参数列表与旧版完全一致
    const { provider, model } = this.modelOptions();
    if (provider) args.push("--provider", provider);
    if (model) args.push("--model", model);
    args.push(...this.extraArgs());
    return args;
  }

  env() {
    return {
      ...process.env,
      PI_MANAGED_INSTALL_ROOT: this.opts.installDir,
      // MCP 按需：临时 agentDir（shim）里只有选中的 mcp.json，其余内容 junction/拷贝过来
      PI_CODING_AGENT_DIR: this.opts.agentDirOverride || this.opts.agentDir,
    };
  }

  start() {
    if (this.failed || this.stopping) return;
    if (this.child) return; // 防双实例：有活子进程就不再起
    const args = this.args();
    this._setState("starting", { via: "spawn" });
    this.spawnCount += 1;
    // #64：本轮启动计时 + 握手状态复位（startingMs 从 spawn 算起，含扩展加载那段慢启动）
    this.handshakeStartedAt = Date.now();
    this.handshakeAttempts = 0;
    this._handshakeDone = false;
    this._clearHandshakeRetry();
    const child = spawn(process.execPath, [this.opts.cliPath, ...args], {
      cwd: this.opts.workspaceCwd,
      env: this.env(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.childPid = child.pid ?? null;

    this._decoder = new JsonlDecoder({
      maxLineBytes: this.opts.maxLineBytes || DEFAULT_MAX_LINE_BYTES,
      onLine: (line) => {
        const record = parseRecord(line);
        if (!record) {
          this.log("warn", "pi_stdout_unparsable", { bytes: line.length }); // 不记内容
          return;
        }
        this._onRecord(record);
      },
      onSkip: (info) => this.log("warn", "pi_line_skipped", info),
    });

    this.log("info", "pi_spawn", {
      pid: this.childPid,
      attempt: this.spawnCount,
      cli: this.opts.cliPath,
      args: JSON.stringify(args), // JSON 形式可审计：含空格路径应为单个元素
      cwd: this.opts.workspaceCwd,
      noMcp: this.opts.noMcp === true,
      agentDir: this.opts.agentDirOverride || this.opts.agentDir,
    });
    // 排障用：本条引擎实际要求的模型（null = 用了 pi 自己的默认，不读 settings.json）
    this.log("info", "engine_spawn", { pid: this.childPid, ...this.modelOptions() });

    child.stdout.setEncoding("utf8");
    // 任何 stdout 数据块都算 pi 活着（大图片回传 / 压缩进度 / 慢流式都靠这条保活）
    child.stdout.on("data", (chunk) => this._onStdoutData(chunk));
    child.stdout.on("error", (err) => this.log("warn", "pi_stdout_error", { reason: err?.code || err?.message }));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) this.log("warn", "pi_stderr", { text: text.slice(0, 600) }); // 只脱敏转发，不参与协议解析
    });
    child.stderr.on("error", (err) => this.log("warn", "pi_stderr_error", { reason: err?.code || err?.message }));
    // pi 死后写入会触发 EPIPE；不监听 stream error 会打死整个桥
    child.stdin.on("error", (err) => {
      this.log("warn", "pi_stdin_error", { pid: this.childPid, reason: err?.code || err?.message });
      this._writeQueue.length = 0;
      this._writing = false;
    });

    child.on("error", (err) => {
      this.log("error", "pi_spawn_error", { pid: this.childPid, reason: err?.code || err?.message });
      // spawn 失败也会走到 close；统一由 close 处理重启
    });

    // exit 只记日志（stdout 可能尚未排空）；重启一律等 close
    child.on("exit", (code, signal) => this.log("warn", "pi_exit", { pid: child.pid, code, signal }));
    child.on("close", (code, signal) => this._onClose(code, signal));

    this._handshake();
  }

  /** stdout 数据块：先算活跃度（重置在途静默计时），再交给 JSONL 解码器 */
  _onStdoutData(chunk) {
    this._touchActivity("stdout");
    this._decoder?.push(chunk);
  }

  // ---------- 写入（背压） ----------

  _write(record) {
    const stdin = this.child?.stdin;
    if (!stdin?.writable) {
      this.log("warn", "pi_write_skipped", { reason: "stdin not writable", pid: this.childPid });
      return false;
    }
    this._writeQueue.push(JSON.stringify(record) + "\n");
    this._pumpWrites();
    return true;
  }

  /** write() 返回 false 时等 drain 再写下一条，否则大 prompt 会被截断 */
  _pumpWrites() {
    if (this._writing) return;
    const stdin = this.child?.stdin;
    if (!stdin?.writable) return;
    this._writing = true;
    while (this._writeQueue.length) {
      const buf = this._writeQueue.shift();
      let ok = false;
      try {
        ok = stdin.write(buf, "utf8");
      } catch (err) {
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

  // ---------- 请求/响应（id 配对 + 超时） ----------

  /**
   * 发送一条命令并等待同 id 的 response。
   * @param {string} type 命令名（如 "get_state"）
   * @param {object} [params] 附加字段
   * @param {{timeoutMs?:number, maxTimeoutMs?:number, fixedTimeout?:boolean, id?:string}} [opts]
   *   fixedTimeout=true → 固定超时（握手用：子进程刚起就假死不能被活跃度掩盖）
   * @returns {Promise<any>} 成功时 resolve(data)；失败 reject(Error{code})
   */
  request(type, params = {}, opts = {}) {
    if (!this.child?.stdin?.writable) return Promise.reject(rpcError("PI_NOT_READY", "pi 未就绪"));
    const id = opts.id || `req-${++this._reqSeq}`;
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    const fixedTimeout = opts.fixedTimeout === true;
    const maxTimeoutMs = Math.max(opts.maxTimeoutMs ?? this.maxRequestTimeoutMs, timeoutMs);
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        type,
        at: Date.now(),
        timeoutMs,
        maxTimeoutMs,
        fixedTimeout,
        silentTimer: null,
        maxTimer: null,
      };
      this._pending.set(id, entry);
      if (fixedTimeout) {
        // 固定窗口：从发起时刻算，活跃度不能延长（握手）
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

  // ---------- 活跃度 / 静默超时 / 迟到对账 ----------

  _clearTimers(entry) {
    if (!entry) return;
    clearTimeout(entry.silentTimer);
    clearTimeout(entry.maxTimer);
    entry.silentTimer = null;
    entry.maxTimer = null;
  }

  /** 按完整窗口重启某请求的静默计时（固定超时的请求不参与） */
  _startSilentTimer(id, entry) {
    if (!entry || entry.fixedTimeout) return;
    clearTimeout(entry.silentTimer);
    entry.silentTimer = setTimeout(() => this._timeoutRequest(id, "inactivity"), entry.timeoutMs);
    entry.silentTimer.unref?.();
  }

  /** 挂起用户交互 → 暂缓所有在途非固定请求的静默计时 */
  _pauseSilentTimers() {
    for (const entry of this._pending.values()) {
      if (entry.fixedTimeout) continue;
      clearTimeout(entry.silentTimer);
      entry.silentTimer = null;
    }
  }

  /** 交互结束 → 按完整 timeoutMs 重新计时（不按暂停前的剩余时间） */
  _resumeSilentTimers() {
    for (const [id, entry] of this._pending) this._startSilentTimer(id, entry);
  }

  /**
   * pi 有活动（stdout 数据块 / 任何解析后的 JSON-RPC 记录）→ 重置在途请求的静默计时。
   * 有交互式对话框挂着时只更新活跃时间戳，不重启计时（用户看弹窗不算 pi 死）。
   */
  _touchActivity(source) {
    this.lastActivityAt = Date.now();
    this.lastActivitySource = source;
    if (this._openUiRequests.size > 0) return;
    for (const [id, entry] of this._pending) this._startSilentTimer(id, entry);
  }

  /** 真实超时：清计时器 + 出表 + 结构化日志 + 登记迟到对账表 + reject TIMEOUT（不重发） */
  _timeoutRequest(id, reason) {
    const entry = this._pending.get(id);
    if (!entry) return;
    if (reason === "inactivity" && this._openUiRequests.size > 0) {
      // 弹窗还在：不因用户思考而假超时，继续等交互结束
      this._startSilentTimer(id, entry);
      return;
    }
    this._pending.delete(id);
    this._clearTimers(entry);
    const now = Date.now();
    this.log("error", "pi_request_timeout", {
      id,
      type: entry.type,
      timeoutMs: entry.timeoutMs,
      silentMs: now - (this.lastActivityAt ?? entry.at),
      elapsedMs: now - entry.at,
      reason,
      lastActivitySource: this.lastActivitySource,
    });
    this._rememberTimedOut(id, entry, now);
    entry.reject(rpcError("TIMEOUT", `pi 请求超时：${entry.type}`));
  }

  /** 登记迟到对账（有界 64 条 / TTL 15min / 按插入顺序淘汰最旧） */
  _rememberTimedOut(id, entry, now) {
    this._timedOut.delete(id);
    this._timedOut.set(id, { id, type: entry.type, at: entry.at, timedOutAt: now });
    while (this._timedOut.size > TIMED_OUT_MAX) {
      const oldest = this._timedOut.keys().next();
      if (oldest.done) break;
      this._timedOut.delete(oldest.value);
    }
  }

  /** 取一条未过期的迟到登记（顺带做过期清理）；没有则 null */
  _takeTimedOut(id, now = Date.now()) {
    for (const [key, value] of this._timedOut) {
      if (now - value.timedOutAt > TIMED_OUT_TTL_MS) this._timedOut.delete(key);
    }
    const entry = this._timedOut.get(id);
    if (!entry) return null;
    this._timedOut.delete(id);
    return entry;
  }

  _clearHandshakeRetry() {
    if (this._handshakeRetryTimer) {
      clearTimeout(this._handshakeRetryTimer);
      this._handshakeRetryTimer = null;
    }
  }

  /**
   * 握手（#64）：单次固定 15s 窗口；超时但子进程活着 → 日志 + 每 2s 重发，直到总截止。
   * 判死的唯一依据是子进程 close/exit（见 _onClose）；总截止到点才主动 kill。
   */
  _handshake() {
    if (this._handshakeDone || this.failed || this.stopping) return;
    if (!this.child) return;
    this._clearHandshakeRetry();
    this.handshakeAttempts += 1;
    const attempt = this.handshakeAttempts;
    this.log("info", "pi_handshake_sent", { pid: this.childPid, attempt });
    // 握手走固定超时：子进程刚启动就假死不能被 stdout 噪声无限延后（重试间隔与总截止才是延展手段）
    this.request("get_state", {}, { timeoutMs: this.handshakeTimeoutMs, fixedTimeout: true })
      .then((data) => this._onHandshakeOk(data, "response"))
      .catch((err) => this._onHandshakeError(err, attempt));
  }

  /** 握手成功（含迟到应答）：记状态 + 转 idle/streaming；幂等（重试/迟到重复到达只认第一次） */
  _onHandshakeOk(data, via) {
    if (this._handshakeDone) return;
    if (!this.child) return; // 子进程已换/已死：上一轮的应答不得覆盖新引擎
    this._handshakeDone = true;
    this._clearHandshakeRetry();
    const elapsedMs = this.handshakeStartedAt ? Date.now() - this.handshakeStartedAt : null;
    this.log(elapsedMs != null && elapsedMs > this.handshakeTimeoutMs ? "warn" : "info", "pi_handshake_ok", {
      pid: this.childPid,
      via,
      attempt: this.handshakeAttempts,
      elapsedMs,
      slow: elapsedMs != null && elapsedMs > this.handshakeTimeoutMs,
    });
    this.noteGetState(data ?? {});
  }

  /** 握手失败分类：超时 → 重试（到总截止才 kill）；其它（PI_NOT_READY / PI_ERROR）→ 按崩溃处理 */
  _onHandshakeError(err, attempt) {
    if (this._handshakeDone || this.failed || this.stopping) return;
    if (!this.child) return; // 子进程已经没了：close 路径负责崩溃计数
    const code = err?.code;
    const elapsedMs = this.handshakeStartedAt ? Date.now() - this.handshakeStartedAt : 0;
    if (code === "TIMEOUT") {
      if (elapsedMs >= this.handshakeDeadlineMs) {
        this.log("error", "pi_handshake_deadline", {
          pid: this.childPid,
          attempt,
          elapsedMs,
          deadlineMs: this.handshakeDeadlineMs,
        });
        this._killChild("handshake-deadline"); // close 后按崩溃处理（既有逻辑）
        return;
      }
      this.log("warn", "pi_handshake_slow", {
        pid: this.childPid,
        attempt,
        elapsedMs,
        deadlineMs: this.handshakeDeadlineMs,
        retryInMs: this.handshakeRetryMs,
      });
      this._scheduleHandshakeRetry();
      return;
    }
    this.log("error", "pi_handshake_failed", {
      pid: this.childPid,
      attempt,
      code,
      reason: err?.message,
      elapsedMs,
    });
    this._killChild(`handshake-${code || "error"}`);
  }

  /** 慢启动重发（总截止是硬上限：不因 stdout 噪声续命，也不因重发而无上限） */
  _scheduleHandshakeRetry() {
    this._clearHandshakeRetry();
    this._handshakeRetryTimer = setTimeout(() => {
      this._handshakeRetryTimer = null;
      if (this._handshakeDone || this.failed || this.stopping || !this.child) return;
      const elapsedMs = this.handshakeStartedAt ? Date.now() - this.handshakeStartedAt : 0;
      if (elapsedMs >= this.handshakeDeadlineMs) {
        this.log("error", "pi_handshake_deadline", {
          pid: this.childPid,
          attempt: this.handshakeAttempts,
          elapsedMs,
          deadlineMs: this.handshakeDeadlineMs,
        });
        this._killChild("handshake-deadline");
        return;
      }
      this._handshake();
    }, this.handshakeRetryMs);
    this._handshakeRetryTimer.unref?.();
  }

  /**
   * 扩展 UI 对话框回执（T-12）：不是命令，不产生 response，直接写 stdin。
   * @param {string} id 对应 extension_ui_request 的 id
   * @param {object} fields {value} | {confirmed} | {cancelled:true}
   */
  sendUiResponse(id, fields = {}) {
    const record = { type: "extension_ui_response", id, ...fields };
    const ok = this._write(record);
    // 交互结束：该对话框出挂起集合；全部关完 → 在途请求按完整窗口重新计时
    if (this._openUiRequests.delete(id) && this._openUiRequests.size === 0) this._resumeSilentTimers();
    this.log(ok ? "info" : "warn", "ext_ui_response", { id, sent: ok });
    return ok;
  }

  /** 事件驱动状态归并（03 §8）：agent_start → streaming；agent_settled → idle */
  noteEvent(record) {
    if (this.failed || this.stopping) return;
    if (record?.type === "agent_start") {
      this._setState("streaming", { via: "agent_start" });
    } else if (record?.type === "agent_settled") {
      this._setState("idle", { via: "agent_settled", aborted: record.aborted === true });
    }
  }

  /** 记录一次显式的 get_state 结果（session/open 之后调用），并把状态映射为 idle/streaming */
  noteGetState(data) {
    this.lastGetState = data ?? {};
    if (this.failed || this.stopping) return;
    const isStreaming = this.lastGetState.isStreaming === true;
    this._setState(isStreaming ? "streaming" : "idle", { via: "get_state", isStreaming });
  }

  /**
   * prompt 回执三态（03 §4①）：
   * started/queued → streaming；handled → **立即 idle**（扩展命令已消费，不会再有 agent_settled）
   */
  notePromptDisposition(disposition) {
    if (this.failed || this.stopping) return;
    if (disposition === "started" || disposition === "queued") {
      this._setState("streaming", { via: `disposition:${disposition}` });
    } else if (disposition === "handled") {
      this._setState("idle", { via: "disposition:handled" });
    }
  }

  _onRecord(record) {
    if (record?.type === "response") {
      const entry = this._pending.get(record.id);
      if (entry) {
        this._touchActivity(`response:${record.command || entry.type}`);
        this._pending.delete(record.id);
        this._clearTimers(entry);
        if (record.success) entry.resolve(record.data ?? null);
        else entry.reject(rpcError("PI_ERROR", record.error || "pi 命令失败"));
        return;
      }
      // 迟到回执：该 id 已超时出表 → 对账（校准状态 + 通知前端），不再当陌生响应丢弃
      const late = this._takeTimedOut(record.id);
      if (late) {
        const success = record.success === true;
        const lateMs = Date.now() - late.timedOutAt;
        this.log("info", "pi_response_late_reconciled", {
          id: record.id,
          type: late.type,
          command: record.command,
          success,
          lateMs,
        });
        if (late.type === "get_state" && success) {
          // #64：握手的迟到应答同样要采纳（先转 idle/streaming，再对账）——绝不在它到达前把引擎杀了
          if (!this._handshakeDone && this.state === "starting") this._onHandshakeOk(record.data, "late");
          else this.noteGetState(record.data);
        }
        if (late.type === "prompt" && success && record.data?.disposition) {
          this.notePromptDisposition(record.data.disposition);
        }
        this.emit("late_response", {
          id: record.id,
          type: late.type,
          command: record.command || late.type,
          success,
          data: record.data ?? null,
          error: record.error ?? null,
          lateMs,
        });
        return;
      }
      this.log("warn", "pi_response_unmatched", { id: record.id, command: record.command });
      return;
    }
    // 事件：T-04 只透传 + 计数，SSE 广播在 T-05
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

  /** 拒绝所有在途请求（子进程关闭时调用），避免调用方永久挂起 */
  _rejectPending(reason) {
    if (this._pending.size === 0) return;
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
    this._clearHandshakeRetry(); // 子进程已走：慢启动重发没有意义
    this.child = null;
    this.childPid = null;
    this._decoder?.reset();
    this._decoder = null;
    this._writeQueue.length = 0;
    this._writing = false;
    this._openUiRequests.clear(); // 子进程没了，弹窗等待也不再成立
    this._timedOut.clear();
    this._rejectPending(`close code=${code} signal=${signal}`);
    this.log("warn", "pi_close", { pid, code, signal });

    if (this.stopping) {
      this._setState("stopping", { via: "close" });
      this.emit("stopped");
      return;
    }

    this.crashTimes.push(Date.now());
    const cutoff = Date.now() - CRASH_WINDOW_MS;
    this.crashTimes = this.crashTimes.filter((t) => t >= cutoff);
    this._setState("crashed", { via: "close", code, signal, crashesInWindow: this.crashTimes.length });

    if (this.crashTimes.length > MAX_CRASHES_IN_WINDOW) {
      this.failed = true;
      this._setState("failed", { via: "crash-limit", crashesInWindow: this.crashTimes.length });
      this.log("error", "pi_crash_limit_reached", { crashesInWindow: this.crashTimes.length, windowMs: CRASH_WINDOW_MS });
      return;
    }

    const delay = RESTART_DELAYS_MS[Math.min(this.crashTimes.length - 1, RESTART_DELAYS_MS.length - 1)];
    this.log("info", "pi_restart_scheduled", { delayMs: delay, crashesInWindow: this.crashTimes.length });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping || this.failed) return;
      this.start(); // 只在 close 之后起新进程 → 避免同会话双实例
    }, delay);
  }

  _killChild(reason) {
    const child = this.child;
    if (!child || !child.pid) return;
    const pid = child.pid;
    // 一律按 PID 终止，不用命令行匹配（pkill -f 对 env-only 变量无效）
    this.log("info", "pi_kill_sigterm", { pid, reason });
    try {
      child.kill("SIGTERM");
    } catch (err) {
      this.log("warn", "pi_kill_sigterm_failed", { pid, reason: err?.message });
    }
    const timer = setTimeout(() => {
      if (this.child === child) {
        this.log("warn", "pi_kill_sigkill", { pid, reason: "grace expired" });
        try {
          child.kill("SIGKILL");
        } catch (err) {
          this.log("warn", "pi_kill_sigkill_failed", { pid, reason: err?.message });
        }
      }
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

  /** 礼貌下班：关 stdin（EOF）。pi 1.8+ 会先把手里的活干完再退出；失败只记日志，不影响后续信号路径 */
  _closeChildStdin(child, reason) {
    const stdin = child.stdin;
    if (!stdin || stdin.writable === false) return;
    try {
      stdin.end();
      this.log("info", "pi_stop_stdin_closed", { pid: child.pid, reason });
    } catch (err) {
      // EPIPE 等：子进程已经没了，后续 close 正常到达，无需额外处理
      this.log("warn", "pi_stop_stdin_error", { pid: child.pid, reason: err?.message || String(err) });
    }
  }

  /**
   * 优雅停止：不再重启。三段式：关 stdin → grace 内没退才 SIGTERM → 2s 后 SIGKILL。
   * 返回 Promise 在子进程退出或硬上限（stopGraceMs + 2s + 1.5s）后 resolve。
   */
  async stop(reason = "shutdown") {
    this.stopping = true;
    this._clearHandshakeRetry();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    // TODO(T-05)：此处先发 abort 并等 response，再 SIGTERM
    if (!this.child) {
      this._setState("stopping", { via: reason });
      return;
    }
    await new Promise((resolve) => {
      const child = this.child;
      const graceMs = this.stopGraceMs;
      let sigtermTimer = null;
      let sigkillTimer = null;
      let hardTimer = null;
      const clearAll = () => {
        clearTimeout(sigtermTimer);
        clearTimeout(sigkillTimer);
        clearTimeout(hardTimer);
      };
      const done = () => {
        clearAll();
        resolve();
      };
      // 1) 礼貌下班：关 stdin，让 pi 把会话落盘 / token 刷新做完自己退；不等信号
      this._closeChildStdin(child, reason);
      // 2) grace 到期仍活着才 SIGTERM；再给 KILL_GRACE_MS，还没走才 SIGKILL
      sigtermTimer = setTimeout(() => {
        if (this.child !== child) return;
        this.log("info", "pi_stop_sigterm", { pid: child.pid, reason, graceMs });
        try {
          child.kill("SIGTERM");
        } catch (err) {
          this.log("warn", "pi_kill_sigterm_failed", { pid: child.pid, reason: err?.message });
        }
        sigkillTimer = setTimeout(() => {
          if (this.child !== child) return;
          this.log("warn", "pi_kill_sigkill", { pid: child.pid, reason: "shutdown grace expired" });
          try {
            child.kill("SIGKILL");
          } catch (err) {
            this.log("warn", "pi_kill_sigkill_failed", { pid: child.pid, reason: err?.message });
          }
        }, KILL_GRACE_MS);
      }, graceMs);
      hardTimer = setTimeout(() => {
        this.log("warn", "pi_stop_timeout", { pid: child.pid });
        resolve();
      }, graceMs + KILL_GRACE_MS + STOP_HARD_EXTRA_MS);
      child.once("close", done);
    });
  }
}
