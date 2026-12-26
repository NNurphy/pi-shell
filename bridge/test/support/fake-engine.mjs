#!/usr/bin/env node
/**
 * 共享假 pi（假引擎 / 测试替身，全仓库唯一实现）——`pi --mode rpc` 协议子集的最小实现。
 *
 * 谁用它：`scripts/evidence/*.mjs` 里的 UI / API 套件。起桥时把
 * `PI_SHELL_AGENT_DIR` 指向夹具 install 树，夹具里的 `cli.js` 只是一行
 * `import(<本文件>)` 的动态导入；因此被桥 spawn 的进程就是本模块本身（pid 一致）。
 *
 * 口径（唯一契约）：
 *   - 不连真实模型、不带任何工具、不读写用户会话目录（会话文件落在夹具目录）。
 *   - 帧**由控制文件驱动**（测试 append 一行 → 引擎执行一条），不按墙钟吐字：
 *     没被测试 push 就没有任何 assistant 输出，时序因此是确定的。
 *   - `prompt` 到达时只回 `response success` + `agent_start` / `turn_start` /
 *     user `message_start`+`message_end` / assistant `message_start`，**不自动吐字**。
 *     唯一例外：`FAKE_FIRST_FRAME=1` 时首帧立刻到达（供「首字时延」类断言用，默认关）。
 *
 * 环境变量：
 *   FAKE_STATE=<JSON 或 JSON 文件路径>  初始状态（字段见下），默认空。
 *   FAKE_STATE_FILE=<文件或文件名>      按「本引擎 cwd」覆盖的状态文件（JSON，按字段覆盖 FAKE_STATE）：
 *                                       相对路径按 cwd 解析。多列各自切到不同目录时，用它让
 *                                       「同一份桥配置、不同目录」的引擎给出不同的 model / 候选清单。
 *   FAKE_CONTROL=<文件路径>             单引擎共享控制文件；测试 append JSONL 指令。
 *   FAKE_CONTROL_DIR=<目录>             多引擎各用各的控制文件：`<目录>/engine-<pid>.jsonl`。
 *                                       （与 FAKE_CONTROL 同时给时以 FAKE_CONTROL 为准）
 *   FAKE_SESSIONS_DIR=<目录>            自动生成的会话文件目录（缺省 PI_SHELL_SESSIONS_DIR / cwd）。
 *   FAKE_FIRST_FRAME=1                  prompt 到达即吐首帧（默认关）。
 *   FAKE_SWITCH_MS=<n>                  switch_session 延时 n 毫秒再回执（模拟真 pi 串行切换的 4–6s 耗时；
 *                                       默认 0 = 立即回执。attach-coalesce 证据脚本用它把「排队 vs 合并」量出来）。
 *   FAKE_ENGINE_STARTUP_DELAY_MS=<n>    「启动慢」模式：spawn 后 n 毫秒内收到的 RPC 一律缓冲（不丢、不乱序），
 *                                       到点再按顺序处理 —— 复刻真实机上挂 extension 扩展时握手要 13–19s 的情形
 *                                       （#64 慢启动不判死）。默认 0 = 行为与以前完全一致。
 *   FAKE_MODELS_STORE=0                 关掉「把 availableModels 落盘成 models-store.json」
 *                                       （默认开 = 模拟真 pi 的 FileModelsStore，供 #81 磁盘优先清单用）
 *   FAKE_LOG=<文件路径>                 调试日志（每行一个 JSON：启动 / 指令 / 命令）。
 *
 * FAKE_STATE 字段（都可选）：
 *   promptRejectsUnknownModel: true     prompt 时当前模型不在 availableModels 里 → 回
 *                                       `Model not found: provider/id`（模拟引擎未加载该模型，默认关）
 *   sessionFile · sessionId · cwd · model{provider,id,name} · thinkingLevel
 *   availableModels[] · availableThinkingLevels[] · entries[]（get_entries 返回）· commands[]
 *   规则：给了 sessionFile 且文件已存在 → 以文件里的 message 行为准（不覆盖夹具）；
 *         文件不存在 → 写 header，再把 entries[] 追加进去。没给 sessionFile → 按
 *         `fake-<pid>-<seq>.jsonl` 自动生成并写 header。
 *         sessionFile:null → 「还没落盘」（同真实 pi：出现第一条消息才创建 .jsonl）：get_state
 *         返回 null，第一次落条目时按 `fake-<pid>-<seq>.jsonl` 创建（桥据此判「这条引擎空转可接管」）。
 *   entriesMode: "file"                  get_entries 每次从磁盘重读会话文件（夹具在运行中追加条目时用）。
 *   promptEntry: false                   prompt 不为 user 落条目（user 的 message_start/end 事件照发）。
 *                                       夹具自己已有一条 user 条目、且断言按「落盘条目数」计数的套件用。
 *   字符串值都支持占位符：{{cwd}}（本引擎 cwd，原生分隔符）/ {{base}}（cwd 末段目录名）/ {{pid}}。
 *   new_session 生成的新文件落在「初始 sessionFile 所在目录」（没给 sessionFile 时仍是
 *   FAKE_SESSIONS_DIR），因此 `sessionFile:"{{cwd}}/.fake-session-0.jsonl"` 会一直留在该目录。
 *
 * 控制指令（JSONL，每行一条；可带 target 限定引擎：pid / sessionId / 会话文件名）：
 *   {"op":"frame","text":"…","count":1}   → message_update（text_delta；text 里 %s 替换为帧序号）
 *     mode:"replace"                     本帧的 message.content 只带本帧文本（不累积；「每帧一条独立文本」类断言用）
 *   {"op":"thinking","text":"…"}          → message_update（thinking_delta）
 *   {"op":"finish"}                       → message_end（完整 message）+ turn_end + agent_end
 *     text:"…"                           用给定文本作为落盘正文（不给则用累积文本）
 *   {"op":"settle"}                       → agent_settled
 *   {"op":"error","message":"…"}          → error（流式中再补 turn_end/agent_end/agent_settled）
 *   {"op":"pause"} / {"op":"resume"}      → 暂停/恢复消费控制文件（暂停期间的指令不丢，恢复后再执行）
 *   {"op":"ext-status","statusKey":"ext-a","statusText":"…"}
 *                                          → extension_ui_request/setStatus（省略 statusText = 清除该 key）
 *   {"op":"ext-dialog","method":"select","id":"ui-1","title":"…","options":[…],
 *     "message"…,"prefill"…,"placeholder"…,"timeout"…}
 *                                          → extension_ui_request/{select|confirm|input}（#76a：
 *                                            真实形态的对话框帧）。回执 `extension_ui_response`
 *                                            **不产生 response**（与真 pi 同构），而是回显一条 notify
 *                                            `ui-response <id> <method> <payload>`，供证据脚本在引擎侧核对。
 *   {"op":"mute"} / {"op":"unmute"}     → 此后不再回应任何请求（不写 stdout），模拟「管道已断的假活引擎」
 *                                          （#70 引擎假活恢复：连接建立时的 get_state 探活必须能判出它）
 *   没有 target 的指令对所有引擎生效（单引擎套件直接用）；有 target 时只有匹配的引擎执行。
 *
 * 支持的命令：get_state / new_session / switch_session / get_entries /
 *   get_available_models / get_available_thinking_levels / get_commands /
 *   get_session_stats / set_model / set_thinking_level / abort / clear_queue / prompt /
 *   steer / follow_up / get_tree / fork（#78：回到该条之前 + 返回该条文本；`FAKE_LOG` 记 `fork` / `forked`）。
 *   每次 prompt 在 `FAKE_LOG` 里落一条 `prompt`（带正文前 200 字 + disposition），供证据脚本核「发了几次 / 发了什么」。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const LOG_FILE = process.env.FAKE_LOG || "";
function debug(event, detail = {}) {
  if (!LOG_FILE) return;
  try {
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...detail })}\n`, "utf8");
  } catch {}
}

const out = (record) => {
  try {
    process.stdout.write(`${JSON.stringify(record)}\n`);
  } catch {}
};
const respond = (msg, data) => out({ type: "response", id: msg.id, command: msg.type, success: true, data });
const fail = (msg, error) => out({ type: "response", id: msg.id, command: msg.type, success: false, error });

function readJsonState(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {}
  try {
    return JSON.parse(fs.readFileSync(raw, "utf8"));
  } catch (err) {
    debug("state_parse_failed", { reason: String(err?.message || err) });
    return {};
  }
}

const NATIVE_CWD = process.cwd();

// 字符串占位符：同一份 FAKE_STATE 下，各引擎按「自己的 cwd」给出不同值（多列夹具用）。
const PLACEHOLDERS = {
  "{{cwd}}": NATIVE_CWD,
  "{{base}}": path.basename(NATIVE_CWD) || "root",
  "{{pid}}": String(process.pid),
};
function expandPlaceholders(value) {
  if (typeof value === "string") return value.replace(/\{\{(cwd|base|pid)\}\}/g, (m) => PLACEHOLDERS[m] ?? m);
  if (Array.isArray(value)) return value.map(expandPlaceholders);
  if (value && typeof value === "object") {
    const next = {};
    for (const [key, item] of Object.entries(value)) next[key] = expandPlaceholders(item);
    return next;
  }
  return value;
}

/** FAKE_STATE_FILE：按本引擎 cwd 覆盖的状态文件（相对路径按 cwd 解析），按字段覆盖 FAKE_STATE */
function readStateOverride() {
  const spec = process.env.FAKE_STATE_FILE;
  if (!spec) return {};
  const file = path.isAbsolute(spec) ? spec : path.join(NATIVE_CWD, spec);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    debug("state_override_loaded", { file });
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    debug("state_override_failed", { file, reason: String(err?.message || err) });
    return {};
  }
}

const envState = expandPlaceholders({ ...readJsonState(process.env.FAKE_STATE), ...readStateOverride() });
const SESSIONS_DIR = process.env.FAKE_SESSIONS_DIR || process.env.PI_SHELL_SESSIONS_DIR || process.cwd();
// new_session 生成的新会话文件落在初始 sessionFile 的同目录（没给 sessionFile → FAKE_SESSIONS_DIR）
const SESSION_DIR = envState.sessionFile ? path.dirname(String(envState.sessionFile)) : SESSIONS_DIR;
const entriesFromFile = envState.entriesMode === "file";
const promptPersists = envState.promptEntry !== false;
let seq = 0;

const state = {
  sessionId: String(envState.sessionId || `fake-${process.pid}-0`),
  sessionFile: "",
  cwd: String(envState.cwd || process.cwd()).replace(/\\/g, "/"),
  model: {
    provider: String(envState.model?.provider || "fake"),
    id: String(envState.model?.id || "model-fake"),
    name: String(envState.model?.name || "Fake"),
  },
  thinkingLevel: String(envState.thinkingLevel || "off"),
  availableModels: Array.isArray(envState.availableModels)
    ? envState.availableModels
    : [{ provider: "fake", id: "model-fake", name: "Fake" }],
  availableThinkingLevels: Array.isArray(envState.availableThinkingLevels)
    ? envState.availableThinkingLevels
    : ["off", "low", "medium", "high"],
  commands: Array.isArray(envState.commands) ? envState.commands : [],
};
// sessionFile:null = 还没有会话文件（懒创建）；否则固定路径（new_session 沿用同目录）
const lazySessionFile = envState.sessionFile === null;
state.sessionFile = lazySessionFile
  ? null
  : envState.sessionFile
    ? String(envState.sessionFile)
    : path.join(SESSIONS_DIR, `${state.sessionId}.jsonl`);

/**
 * #81：真 pi 会把 catalog 落盘到 `<agentDir>/models-store.json`（FileModelsStore），桥的
 * 「模型清单只读磁盘」因此需要这份文件。假引擎同构地把 FAKE_STATE.availableModels 写一份：
 * 用假引擎的套件不必逐个改夹具就能保持「下拉里有它自己的模型」。
 * 安全：只写夹具 agent 目录（PI_CODING_AGENT_DIR / PI_SHELL_AGENT_DIR），绝不写真实 ~/.pi/agent；
 *       FAKE_MODELS_STORE=0 可关。
 */
function writeModelsStore() {
  if (process.env.FAKE_MODELS_STORE === "0") return;
  const real = path.join(os.homedir(), ".pi", "agent");
  const norm = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();
  const dirs = [process.env.PI_CODING_AGENT_DIR, process.env.PI_SHELL_AGENT_DIR]
    .map((d) => String(d || "").trim())
    .filter((d) => d && norm(d) !== norm(real));
  if (!dirs.length) return;
  const store = {};
  for (const model of state.availableModels) {
    const provider = String(model?.provider || "fake");
    if (!store[provider]) store[provider] = { models: [], lastModified: 0, checkedAt: Date.now() };
    store[provider].models.push({
      id: String(model.id),
      name: String(model.name || model.id),
      provider,
      reasoning: model.reasoning === true,
      ...(Number.isFinite(model.contextWindow) ? { contextWindow: model.contextWindow } : {}),
      ...(Number.isFinite(model.maxTokens) ? { maxTokens: model.maxTokens } : {}),
    });
  }
  for (const dir of [...new Set(dirs)]) {
    const file = path.join(dir, "models-store.json");
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(store, null, 2), "utf8");
      debug("models_store_written", { file, providers: Object.keys(store).length });
    } catch (err) {
      debug("models_store_failed", { file, reason: String(err?.message || err) });
    }
  }
}
writeModelsStore();

let entries = Array.isArray(envState.entries) ? envState.entries.slice() : [];
let streaming = false;
let compacting = false;
let paused = false;
let muted = false;
let accText = "";
let accThinking = "";
let frameIndex = 0;
let extStatusSeq = 0;
let extUiSeq = 0;
const pendingUi = new Map(); // #76a：已发出、还没收到回执的扩展对话框 id → method

function ensureDir(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {}
}

function headerRow() {
  return {
    type: "session",
    version: 3,
    id: state.sessionId,
    timestamp: new Date().toISOString(),
    cwd: state.cwd.replace(/\\/g, "/"),
  };
}

function writeHeader() {
  ensureDir(state.sessionFile);
  try {
    fs.writeFileSync(state.sessionFile, `${JSON.stringify(headerRow())}\n`, "utf8");
  } catch (err) {
    debug("header_write_failed", { file: state.sessionFile, reason: String(err?.message || err) });
  }
}

/** 懒创建会话文件（sessionFile:null 的引擎在第一次落条目时才生成 .jsonl 并写 header） */
function ensureSessionFile() {
  if (state.sessionFile) return state.sessionFile;
  state.sessionFile = path.join(SESSIONS_DIR, `${state.sessionId}.jsonl`);
  writeHeader();
  debug("session_file_created", { file: state.sessionFile });
  return state.sessionFile;
}

function appendRow(row) {
  ensureSessionFile();
  ensureDir(state.sessionFile);
  try {
    fs.appendFileSync(state.sessionFile, `${JSON.stringify(row)}\n`, "utf8");
  } catch (err) {
    debug("append_failed", { file: state.sessionFile, reason: String(err?.message || err) });
  }
}

function readEntriesFromFile(file) {
  let rows = [];
  try {
    rows = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
  return rows
    .filter((row) => row && row.type !== "session")
    // 保留 type / parentId / timestamp：get_tree 需要真实父子链与技术节点（#52 树三档）
    .map((row) => ({ ...row }));
}

// 启动：文件已存在就以它为准（不覆盖夹具）；否则写 header 并灌入 FAKE_STATE.entries
// （sessionFile:null → 什么都不做，等第一条消息再落盘）
if (state.sessionFile && fs.existsSync(state.sessionFile)) {
  const fromFile = readEntriesFromFile(state.sessionFile);
  if (fromFile.length || entries.length === 0) entries = fromFile;
} else if (state.sessionFile) {
  writeHeader();
  for (const entry of entries) {
    if (entry?.type === "message") appendRow(entry);
  }
}

function nextEntryId() {
  return `${state.sessionId}-msg-${entries.length + 1}`;
}

function appendMessage(role, content) {
  const row = {
    type: "message",
    id: nextEntryId(),
    timestamp: new Date().toISOString(),
    message: { role, content },
  };
  entries.push(row);
  appendRow(row);
  return row;
}

function assistantContent() {
  const content = [];
  if (accThinking) content.push({ type: "thinking", thinking: accThinking });
  if (accText) content.push({ type: "text", text: accText });
  return content;
}

function textContentIndex(content) {
  const idx = content.findIndex((part) => part.type === "text");
  return idx >= 0 ? idx : 0;
}

function emitFrame(delta, { replace = false } = {}) {
  if (!streaming || paused) return false;
  frameIndex += 1;
  const text = String(delta ?? "");
  if (replace) accText = text;
  else accText += accText && text ? ` ${text}` : text;
  const content = assistantContent();
  out({
    type: "message_update",
    message: { role: "assistant", content },
    assistantMessageEvent: { type: "text_delta", contentIndex: textContentIndex(content), delta: text },
  });
  return true;
}

function emitThinking(delta) {
  if (!streaming || paused) return false;
  const text = String(delta ?? "");
  accThinking += accThinking && text ? ` ${text}` : text;
  const content = assistantContent();
  out({
    type: "message_update",
    message: { role: "assistant", content },
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: text },
  });
  return true;
}

function resetStream() {
  streaming = false;
  accText = "";
  accThinking = "";
  frameIndex = 0;
}

/** 一轮结束：落一条 assistant 条目 + message_end / turn_end / agent_end（settle 由 {op:"settle"} 单独负责） */
function finishRound(overrideText) {
  if (overrideText != null) accText = String(overrideText);
  const content = assistantContent();
  if (content.length) {
    appendMessage("assistant", content);
    out({ type: "message_end", message: { role: "assistant", content } });
  }
  out({ type: "turn_end" });
  out({ type: "agent_end" });
  resetStream();
  debug("finished", { entryCount: entries.length });
}

const firstFrameEnabled = process.env.FAKE_FIRST_FRAME === "1";
// switch_session 的人工耗时（毫秒）：真 pi 的切换与会话大小基本无关、固定 4–6s，且**串行**；
// 0 = 立即回执（既有套件的默认行为，零影响）
const SWITCH_MS = Math.max(0, Number.parseInt(process.env.FAKE_SWITCH_MS || "0", 10) || 0);

function startPrompt(messageText) {
  if (streaming) {
    if (promptPersists) appendMessage("user", [{ type: "text", text: String(messageText ?? "") }]);
    debug("prompt", { text: String(messageText ?? "").slice(0, 200), disposition: "followUp" });
    return { disposition: "followUp" };
  }
  resetStream();
  streaming = true;
  const text = String(messageText ?? "");
  debug("prompt", { text: text.slice(0, 200), disposition: "started" });
  if (promptPersists) appendMessage("user", [{ type: "text", text }]);
  out({ type: "agent_start" });
  out({ type: "turn_start" });
  out({ type: "message_start", message: { role: "user", content: [{ type: "text", text }] } });
  // user 的 message_end 不能省：前端靠它把直播气泡换成富渲染条目
  out({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
  out({ type: "message_start", message: { role: "assistant", content: [] } });
  if (firstFrameEnabled) emitFrame("tok%s".replace("%s", String(frameIndex + 1)));
  debug("prompt_started", { firstFrame: firstFrameEnabled });
  return { disposition: "started" };
}

function abortRound() {
  const wasCompacting = compacting;
  if (wasCompacting) {
    compacting = false;
    out({ type: "compaction_end", reason: "auto", aborted: true, willRetry: false });
  }
  const wasStreaming = streaming;
  resetStream();
  if (wasStreaming) {
    out({ type: "turn_end" });
    out({ type: "agent_end" });
  }
  out({ type: "agent_settled", aborted: true });
  debug("aborted", { wasStreaming, wasCompacting });
  return wasStreaming || wasCompacting;
}

function applyControl(op) {
  if (!op || typeof op !== "object") return;
  const target = op.target;
  if (target != null) {
    // state.sessionFile 为 null 是合法瞬时态（引擎刚起/还没落盘）：以前这里 path.basename(null) 会
    // 直接把假引擎打崩（attach-coalesce 的 120ms 沉降窗口让 control 指令更常落在这个窗口里）。
    const file = state.sessionFile ? String(state.sessionFile) : null;
    const keys = new Set([String(process.pid), state.sessionId, file ? path.basename(file) : null, file ? path.basename(file, ".jsonl") : null]);
    keys.delete(null);
    if (!keys.has(String(target))) return;
  }
  switch (op.op) {
    case "frame": {
      const count = Math.max(1, Number(op.count) || 1);
      const template = op.text != null ? String(op.text) : String(op.delta != null ? op.delta : "tok%s");
      const replace = op.mode === "replace" || op.replace === true;
      for (let i = 0; i < count; i++) {
        const body = template.includes("%s") ? template.replace("%s", String(frameIndex + 1)) : template;
        emitFrame(body, { replace });
      }
      return;
    }
    case "thinking": {
      emitThinking(op.text != null ? op.text : op.delta);
      return;
    }
    case "finish":
      if (streaming) finishRound(op.text);
      return;
    case "settle":
      out({ type: "agent_settled" });
      resetStream();
      debug("settled");
      return;
    case "error": {
      const message = String(op.message || "fake engine error");
      out({ type: "error", message });
      if (streaming) {
        out({ type: "turn_end" });
        out({ type: "agent_end" });
        out({ type: "agent_settled", error: true });
      }
      resetStream();
      debug("emitted_error", { message });
      return;
    }
    case "ext-status": {
      // #69：扩展状态灯（pi 1.9.1 的 setStatus 帧）。statusKey 缺省 "default"；
      // statusText 省略/非字符串 = 清除该 key（与真 pi 日志同形：省字段，不是发空串）。
      const statusKey = typeof op.statusKey === "string" && op.statusKey ? op.statusKey : "default";
      const frame = { type: "extension_ui_request", id: `fake-ext-${process.pid}-${(extStatusSeq += 1)}`, method: "setStatus", statusKey };
      if (typeof op.statusText === "string") frame.statusText = op.statusText;
      out(frame);
      debug("emitted_ext_status", { statusKey, cleared: !("statusText" in frame) });
      return;
    }
    case "ext-dialog": {
      // #76a/#76b：真实形态的扩展 UI 帧（pi 1.9.1 docs/rpc-extension-ui.md）。
      // 只带协议里有的字段：标题/正文/选项/预填/占位/超时/编辑器文本/通知类型；
      // id 由测试给定（便于按 id 对账）。
      const method = String(op.method || "select");
      extUiSeq += 1;
      const id = typeof op.id === "string" && op.id ? op.id : `fake-ui-${process.pid}-${extUiSeq}`;
      const frame = { type: "extension_ui_request", id, method };
      // text = set_editor_text 的正文；notifyType = notify 的级别（其余方法不带）
      for (const key of ["title", "message", "prefill", "placeholder", "text", "notifyType"]) {
        if (typeof op[key] === "string") frame[key] = op[key];
      }
      if (Array.isArray(op.options)) frame.options = op.options.map((option) => String(option));
      if (Number.isFinite(op.timeout)) frame.timeout = Number(op.timeout);
      pendingUi.set(id, method);
      out(frame);
      debug("emitted_ext_dialog", { id, method, options: frame.options?.length ?? 0 });
      return;
    }
    case "pause":
      paused = true;
      debug("paused");
      return;
    case "resume":
      paused = false;
      debug("resumed");
      return;
    case "compaction_start": {
      compacting = true;
      const reason = typeof op.reason === "string" && op.reason ? op.reason : "threshold";
      out({ type: "compaction_start", reason });
      debug("emitted_compaction_start", { reason });
      return;
    }
    case "compaction_end": {
      compacting = false;
      const frame = {
        type: "compaction_end",
        reason: typeof op.reason === "string" && op.reason ? op.reason : "threshold",
        aborted: op.aborted === true,
        willRetry: op.willRetry === true,
      };
      if (typeof op.errorMessage === "string" && op.errorMessage) frame.errorMessage = op.errorMessage;
      out(frame);
      debug("emitted_compaction_end", { aborted: frame.aborted, hasError: Boolean(frame.errorMessage) });
      return;
    }
    case "mute":
      // #70：此后不再回应任何请求（连 response 都不回），但进程还活着 = 假活引擎。
      // 新起的进程不受影响（muted 是进程内状态），所以桥重启该列后能自愈。
      muted = true;
      debug("muted");
      return;
    case "unmute":
      muted = false;
      debug("unmuted");
      return;
    default:
      debug("unknown_control_op", { op: String(op.op) });
  }
}

// ---------- 控制文件（测试 append 一行 → 这里消费一行） ----------
const CONTROL_FILE =
  process.env.FAKE_CONTROL ||
  (process.env.FAKE_CONTROL_DIR ? path.join(process.env.FAKE_CONTROL_DIR, `engine-${process.pid}.jsonl`) : "");
const controlPath = CONTROL_FILE;

function readControlLines() {
  if (!controlPath) return [];
  try {
    return fs.readFileSync(controlPath, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

// 只认本进程启动之后追加的指令（防止重放夹具里已有的剧本）
let consumed = readControlLines().length;
let pausedOps = [];
const controlTimer = setInterval(() => {
  const lines = readControlLines();
  while (consumed < lines.length) {
    const line = lines[consumed];
    consumed += 1;
    let op = null;
    try {
      op = JSON.parse(line);
    } catch {
      op = null;
    }
    if (!op) continue;
    // 暂停：指令先入队（不丢、不乱序）；resume 一到就按原顺序重放
    if (paused) {
      if (op.op === "resume") {
        paused = false;
        const queued = pausedOps;
        pausedOps = [];
        debug("resumed", { replay: queued.length });
        for (const queuedOp of queued) applyControl(queuedOp);
      } else {
        pausedOps.push(op);
      }
      continue;
    }
    debug("control_op", { op: op.op ?? null, target: op.target ?? null });
    applyControl(op);
  }
}, 40);
controlTimer.unref?.();

debug("started", { controlPath, sessionId: state.sessionId, sessionFile: state.sessionFile, sessionsDir: SESSIONS_DIR });

// ---------- RPC 命令 ----------

/**
 * 「启动慢」模式（FAKE_ENGINE_STARTUP_DELAY_MS）：延迟期间到达的 RPC 行先缓冲，到点按原顺序处理。
 * 语义上等价于「子进程起来了，但扩展还在跑 extension model probe，暂时不答话」，这正是 #64 要覆盖的场景。
 */
const STARTUP_DELAY_MS = Math.max(0, Number.parseInt(process.env.FAKE_ENGINE_STARTUP_DELAY_MS || "0", 10) || 0);
let startupReady = STARTUP_DELAY_MS === 0;
let startupBuffer = [];
if (!startupReady) {
  debug("startup_delay_active", { delayMs: STARTUP_DELAY_MS });
  setTimeout(() => {
    startupReady = true;
    const pending = startupBuffer;
    startupBuffer = [];
    debug("startup_delay_done", { delayMs: STARTUP_DELAY_MS, buffered: pending.length });
    for (const line of pending) handleLine(line);
  }, STARTUP_DELAY_MS);
}

function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!msg || typeof msg.id === "undefined") return;
  if (muted) {
    // 假活：进程活着、stdin 还在收，但一个字节都不回（睡眠恢复后的真实现场）
    debug("muted_skip", { type: msg.type });
    return;
  }

  if (msg.type === "extension_ui_response") {
    // #76a：扩展 UI 回执。与真 pi 同构：**不是命令、不产生 response**（否则桥会当陌生响应告警）。
    // 回显一条 notify，证据脚本因此能在引擎侧核对「哪一帧 id 收到了什么」。
    const method = pendingUi.get(msg.id) ?? null;
    pendingUi.delete(msg.id);
    const payload =
      msg.cancelled === true
        ? "cancelled"
        : msg.confirmed !== undefined
          ? `confirmed=${msg.confirmed}`
          : `value=${JSON.stringify(msg.value ?? null)}`;
    out({
      type: "extension_ui_request",
      id: `fake-ui-ack-${process.pid}-${(extUiSeq += 1)}`,
      method: "notify",
      message: `ui-response ${msg.id} ${method ?? "?"} ${payload}`,
    });
    debug("ext_dialog_response", {
      id: msg.id,
      method,
      cancelled: msg.cancelled === true,
      confirmed: msg.confirmed ?? null,
      value: typeof msg.value === "string" ? msg.value.slice(0, 60) : null,
    });
    return;
  }

  switch (msg.type) {
    case "get_state":
      return respond(msg, {
        sessionId: state.sessionId,
        sessionFile: state.sessionFile,
        cwd: state.cwd,
        isStreaming: streaming,
        isCompacting: compacting,
        thinkingLevel: state.thinkingLevel,
        model: state.model,
        queue: { steering: [], followUp: [] },
      });
    case "new_session": {
      resetStream();
      seq += 1;
      state.sessionId = `fake-${process.pid}-${seq}`;
      state.sessionFile = path.join(SESSION_DIR, `${state.sessionId}.jsonl`);
      entries = [];
      writeHeader();
      debug("new_session", { sessionId: state.sessionId });
      return respond(msg, { cancelled: false, sessionId: state.sessionId, sessionFile: state.sessionFile });
    }
    case "switch_session": {
      const apply = () => {
        resetStream();
        const nextFile = msg.sessionPath ? String(msg.sessionPath) : state.sessionFile;
        const nextId = path.basename(nextFile).replace(/[.]jsonl$/i, "");
        state.sessionFile = nextFile;
        state.sessionId = nextId || state.sessionId;
        entries = fs.existsSync(nextFile) ? readEntriesFromFile(nextFile) : [];
        debug("switch_session", { sessionId: state.sessionId, sessionFile: state.sessionFile, entries: entries.length, delayMs: SWITCH_MS });
        respond(msg, { cancelled: false, sessionId: state.sessionId, sessionFile: state.sessionFile });
      };
      if (SWITCH_MS > 0) {
        // FAKE_SWITCH_MS：延时回执，用于「连发合并」类断言（桥侧若真发多次，耗时会叠成 N×SWITCH_MS）
        setTimeout(apply, SWITCH_MS);
        return;
      }
      return apply();
    }
    // #78：与真 pi 同构的 fork —— 回到该条**之前**（该条本身不进新分支），返回该条文本 + 切到新会话文件。
    // 证据脚本用它核对 entryId 是否正确、以及「重发/编辑」有没有真的触发 fork。
    case "fork": {
      const entryId = String(msg.entryId || "");
      debug("fork", { entryId, entries: entries.length });
      const idx = entries.findIndex((e) => e?.id === entryId);
      if (idx < 0) return fail(msg, `unknown entry: ${entryId}`);
      const target = entries[idx];
      const content = target?.message?.content;
      const text = Array.isArray(content)
        ? content.map((b) => (b?.type === "text" ? String(b.text ?? "") : "")).join("\n")
        : String(content ?? "");
      const keep = entries.slice(0, idx).map((e) => ({ ...e }));
      resetStream();
      seq += 1;
      state.sessionId = `fake-${process.pid}-${seq}`;
      state.sessionFile = path.join(SESSION_DIR, `${state.sessionId}.jsonl`);
      entries = keep;
      writeHeader();
      for (const row of entries) appendRow(row);
      debug("forked", { entryId, text: text.slice(0, 200), sessionId: state.sessionId, entries: entries.length });
      return respond(msg, { cancelled: false, text });
    }
    case "get_entries": {
      if (entriesFromFile) entries = readEntriesFromFile(state.sessionFile);
      const leafId = entries.length ? entries[entries.length - 1].id ?? null : null;
      return respond(msg, { entries, leafId });
    }
    case "get_available_models":
      return respond(msg, { models: state.availableModels });
    case "get_available_thinking_levels":
      return respond(msg, { levels: state.availableThinkingLevels });
    case "get_session_stats":
      // 页面 /api/stats 走这条（不实现会让 UI 报 502 控制台错误）
      return respond(msg, {
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
        contextUsage: null,
      });
    case "get_commands":
      return respond(msg, { commands: state.commands });
    case "set_model":
      state.model = {
        provider: String(msg.provider || state.model.provider),
        id: String(msg.modelId || msg.id || state.model.id),
        name: String(msg.name || state.model.name || "Fake"),
      };
      return respond(msg, state.model);
    case "set_thinking_level":
      state.thinkingLevel = String(msg.level || state.thinkingLevel);
      return respond(msg, { level: state.thinkingLevel });
    case "abort": {
      const aborted = abortRound();
      return respond(msg, { cancelled: true, aborted });
    }
    case "clear_queue":
      return respond(msg, { steering: [], followUp: [] });
    case "prompt": {
      // #81：引擎不认当前模型（磁盘有、还没加载）时的真实表现 → `Model not found` 错误回执。
      // 只在 FAKE_STATE.promptRejectsUnknownModel=true 时生效（默认关 = 与以前完全一致）。
      if (envState.promptRejectsUnknownModel === true) {
        const key = `${state.model.provider}/${state.model.id}`;
        const known = state.availableModels.some((m) => `${m.provider}/${m.id}` === key);
        if (!known) {
          debug("prompt_model_not_found", { model: key });
          return fail(msg, `Model not found: ${key}`);
        }
      }
      const data = startPrompt(msg.message ?? msg.text);
      return respond(msg, data);
    }
    case "steer": {
      if (streaming) appendMessage("user", [{ type: "text", text: String(msg.message ?? "") }]);
      return respond(msg, { disposition: "steered", cancelled: false });
    }
    case "follow_up": {
      if (streaming) appendMessage("user", [{ type: "text", text: String(msg.message ?? "") }]);
      return respond(msg, { disposition: "followUp" });
    }
    case "get_tree": {
      const leafId = entries.length ? entries[entries.length - 1].id ?? null : null;
      // 与真 pi 同构：`{entry, children}` 嵌套树（前端 buildSessionTreeIndex 依赖 entry.id/type/message）。
      const nodes = new Map();
      for (const entry of entries) nodes.set(entry.id, { entry, children: [] });
      const tree = [];
      for (const entry of entries) {
        const node = nodes.get(entry.id);
        const parent = entry.parentId ? nodes.get(entry.parentId) : null;
        if (parent) parent.children.push(node);
        else tree.push(node);
      }
      return respond(msg, { tree, leafId });
    }
    default:
      return fail(msg, `unknown command: ${String(msg.type)}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!startupReady) {
    startupBuffer.push(line); // 启动慢：先攒着（不丢、不乱序）
    return;
  }
  handleLine(line);
});

// 桥先退出时 stdout 会 EPIPE：不静默崩溃，直接收工
process.stdout.on("error", () => {
  try {
    process.exit(0);
  } catch {}
});
rl.on("close", () => {
  controlTimer.unref?.();
  process.exit(0);
});