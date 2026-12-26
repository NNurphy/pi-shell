// Per-column controller: engine clientId, session stream, live rAF paint, watchdog, plan cards, slash commands, composer resize.
import { apiFetch, copyText, el as mk, isAgyModel, readStorage, samePath, writeStorage } from "./dom.js";
import { renderEntry, fmtDuration, fmtClockTime, fmtFullTime, seedToolMeta, noteToolMeta, toolCommand } from "./render.js";
import { createTranscript } from "./stream.js";
import { renderMarkdown } from "./markdown.js";
import { xIcon } from "./icons.js";
import { createWatchdog, isDataFrame, evaluateTransport } from "./watchdog.js";
import { createExtStack } from "./ext-dialog.js";
import { createTurnNav } from "./turn-nav.js";

export { apiFetch };

const LAZY_CHUNK = 100;
const NEAR_BOTTOM = 60;
const COMPOSER_H_KEY = "pi-shell.composerHeight";
const MIN_COMPOSER_H = 64;
const AUTOGROW_MAX_H = 160;
const RECONNECT_SLOW_MS = 15000;
const PLAN_MAX_VERSIONS = 5;
const PLAN_LONG_LINES = 12;
const PLAN_LONG_CHARS = 600;
const PLAN_POLL_MS = 2000;
const PLAN_MARKER_RE = /^\s*PLAN_READY:\s*(\S.*)$/;
const PLAN_MODE_RE = /^\s*\/plan(?:\s|$)/;
const PLAN_MODE_REWRITTEN = /^\s*\[pi-shell 计划阶段\]/;
const RESULT_MAX_TEXT = 4000;
const RESULT_MAX_CARDS = 20;
const KIND_CLASS = { user: "msg-user", assistant: "msg-assistant", thinking: "msg-thinking", tool: "msg-tool", notice: "msg-notice" };
const CMD_SOURCES = ["builtin", "extension", "prompt", "skill"];
const CMD_SOURCE_LABEL = { extension: "扩展命令", prompt: "提示词模板", skill: "技能", builtin: "内置命令" };
const CMD_CLS_FLAG = { C1: "直通", C2: "壳内", C3: "需外部", C4: "不移植" };

const TEXT_BRIDGE_DOWN = "后台服务未响应，正在等待…";
const TEXT_STARTING = "引擎正在启动，请稍候…";
const TEXT_RECONNECT = "连接中断，正在重连…";
const TEXT_ENGINE_MAYBE_STALLED = "引擎可能卡住，正在自动恢复…";
const TEXT_ENGINE_STALLED = "引擎卡住，正在自动恢复…";
const TEXT_ENGINE_RECOVERED = "引擎已恢复，继续接收输出";
const TEXT_ENGINE_RECOVER_FAILED = "自动恢复失败：可用托盘「重启」或桌面快捷方式重启";

const HOTKEYS_TEXT = [
  "Enter             换行（不发送）",
  "Ctrl / ⌘ + Enter   发送",
  "/ 或 Ctrl+K        命令面板（内置 / 扩展 / 技能 / 模板）",
  "面板内 ↑ ↓         选择    Tab / Enter 插入（不发送）    Esc 关闭",
  "Ctrl+U            注入文件（落到本列附件）",
  "Esc               中止本轮（浮层 / 面板开着时先关它们）",
  "⋯ 菜单 / 工作区    会话树 / 文件 / 改动 / MCP / 资源 / 设置",
].join("\n");

const EL_ROLES = [
  ["no", "col-no"], ["title", "col-title"], ["mcp", "col-mcp"], ["model", "col-model"], ["close", "col-close"],
  ["log", "log"], ["logWrap", "log-wrap"], ["colStatus", "col-status"], ["jumpBottom", "jump-bottom"], ["sessionBar", "session-bar"], ["sessionMeta", "session-meta"],
  ["stats", "stats"], ["widget", "widget"], ["form", "composer"], ["input", "composer-input"],
  ["composerResizer", "composer-resizer"], ["send", "send"], ["abort", "abort"], ["behavior", "behavior"],
  ["planMode", "plan-mode"], ["planModeClose", "plan-mode-close"], ["imageInput", "image-input"],
  ["fileInput", "file-input"], ["cmdPanel", "cmd-panel"], ["cmdQuery", "cmd-query"], ["cmdCount", "cmd-count"],
  ["cmdClose", "cmd-close"], ["cmdList", "cmd-list"], ["attachBar", "attach-bar"], ["editBar", "edit-bar"],
  ["editBarText", "edit-bar-text"], ["extStack", "ext-stack"], ["notice", "notice"], ["attachBanner", "attach-banner"],
  ["attachText", "attach-text"], ["attachRelocate", "attach-relocate"], ["reconnect", "reconnect"],
  ["reconnectText", "reconnect-text"],
];

export function isModelNotFoundError(err) {
  if (/MODEL_NOT_FOUND|MODEL_UNKNOWN|UNKNOWN_MODEL|MODEL_UNAVAILABLE/.test(String(err?.code || "").toUpperCase())) return true;
  return /model\s*(?:not\s*found|is\s*not\s*available|unknown)|unknown\s+model|模型不存在|模型未找到|找不到(?:该|这个)?模型/i.test(String(err?.message || ""));
}

const fmtCost = (n) => { const v = Number(n ?? 0); return `$${v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`; };
const fmtClock = (ms) => { const d = new Date(Number(ms) || Date.now()); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const mkBtn = (cls, text, role, onClick, extra) => {
  const b = mk("button", cls, text, { type: "button", ...(extra || {}), dataset: { ...(extra?.dataset || {}), ...(role ? { role } : {}) } });
  if (onClick) b.addEventListener("click", onClick);
  return b;
};
const box = (tag, cls, kids, attrs) => { const n = mk(tag, cls, null, attrs); if (kids?.length) n.append(...kids); return n; };

function userMessageText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("\n");
}

function splitPlanMarker(text) {
  const src = String(text ?? "");
  if (!src.includes("PLAN_READY")) return { body: src, path: null };
  const lines = src.split("\n");
  let hit = -1;
  for (let i = 0; i < lines.length; i += 1) if (PLAN_MARKER_RE.test(lines[i])) hit = i;
  if (hit < 0) return { body: src, path: null };
  const path = PLAN_MARKER_RE.exec(lines[hit])[1].trim();
  lines.splice(hit, 1);
  return { body: lines.join("\n").replace(/\s+$/, ""), path: path || null };
}

function planAwareEntry(entry) {
  const msg = entry?.message;
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return { entry, planPath: null };
  let planPath = null;
  let changed = false;
  const content = msg.content.map((block) => {
    if (block?.type !== "text" || typeof block.text !== "string") return block;
    const split = splitPlanMarker(block.text);
    if (!split.path) return block;
    planPath = split.path;
    changed = true;
    return { ...block, text: split.body };
  });
  return changed ? { entry: { ...entry, message: { ...msg, content } }, planPath } : { entry, planPath: null };
}

function jsonRows(value) {
  const rows = [];
  const walk = (key, v, depth) => {
    if (v == null) return rows.push({ k: key || "值", v: "—" });
    if (Array.isArray(v)) return rows.push({ k: key || "值", v: `${v.length} 项${v.length ? `：${JSON.stringify(v).slice(0, 200)}` : ""}` });
    if (typeof v === "object") {
      for (const [k, sub] of Object.entries(v)) {
        const next = key ? `${key}.${k}` : k;
        if (depth >= 2) rows.push({ k: next, v: JSON.stringify(sub)?.slice(0, 200) ?? "—" });
        else walk(next, sub, depth + 1);
      }
      return;
    }
    rows.push({ k: key || "值", v: String(v) });
  };
  walk("", value, 0);
  return rows;
}

export function createColumn({ key, clientId: initialClientId, root, shell }) {
  let clientId = initialClientId;
  const q = (sel) => root.querySelector(sel);
  const el = {
    root, head: q(".col-head"), attachRetry: q(".attach-retry"), reconnectBtn: q(".reconnect-btn"),
    ...Object.fromEntries(EL_ROLES.map(([k, r]) => [k, q(`[data-role=${r}]`)])),
  };

  const c = {
    key, clientId, el,
    sessionId: null, sessionPath: null, cwd: "", cwdPending: false, title: "新会话", titleFromExt: false,
    attachState: "idle", cwdMissing: false, attachSessionRef: null, lastEntryId: null, lastSessionState: null,
    model: null, thinkingLevel: null, state: "not_started", mcp: [], released: false, streamStartedAt: null,
    liveNodes: null, liveView: new Map(), liveSeq: 0, expandedTools: new Set(), durTimer: null, lastTurn: null,
    transcript: createTranscript(), lazy: { entries: [], renderedFrom: 0, sessionId: null, body: null, more: null },
    pinned: true, pinScrollAt: 0, pinScrollTop: -1, attachments: [], es: null, lastSeq: null,
    watchdog: createWatchdog(), watchdogTimer: null, watchdogDebug: { fired: 0, lastSilentMs: 0, lastReason: "" },
    healthRow: null, healthAt: 0, lastEngineHealth: null, recovering: false, recoveryPending: false,
    recoveryReason: "", recoveryClearTimer: null, recoveryText: "", bridgeDownWaiting: false, bridgeDownNotified: false,
    needsAuthoritativeReload: false, reloadPending: false, reloading: false, lastResume: null, truncatedNotice: false,
    bridgeSessionId: null, bridgeDriftFile: null, engineRestarting: false, wantModel: null, wantThinking: null, restoreInflight: null, restoreTriedFor: null,
    restorePrefsPending: false, applyingWanted: false, restoreCheckPending: false, branchSwitching: 0,
    restoreCheckTimer: null, restoreAttempts: 0, retryAttempt: 0, retryTimer: null, backfilling: false,
    widgetLines: [], extStatuses: new Map(), extStatus: "", enginePid: null,
    planCards: new Map(), planSkeleton: null, planTicker: null, planMode: { active: false, dismissed: false },
    approvedPlans: new Set(), deltaCount: 0, firstDeltaAt: null,
  };

  const INPUT_PLACEHOLDER = el.input?.getAttribute("placeholder") || "";
  const PLAN_PLACEHOLDER = "描述要计划的事，例如「做个导出功能」";

  const turnNav = createTurnNav({
    logWrap: el.logWrap,
    logEl: el.log,
    onJumpBottom: () => {
      pinToBottom();
    },
    onNavigate: () => {
      c.pinned = false;
      c.pinScrollAt = 0;
    },
  });
  c.turnNav = turnNav;

  const DRAFT_KEY_PREFIX = "pi-shell.draft.";
  const draftKey = (sid = c.sessionId) => `${DRAFT_KEY_PREFIX}${sid || "new"}`;
  let draftSaveTimer = 0;
  function saveDraftNow() {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = 0;
    if (!el.input || editState) return;
    const val = el.input.value;
    writeStorage(draftKey(), val ? val : null);
  }
  function scheduleDraftSave() {
    if (!el.input || editState) return;
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(saveDraftNow, 250);
  }
  function clearDraft(sid = c.sessionId) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = 0;
    writeStorage(draftKey(sid), null);
  }
  function restoreDraft(sid = c.sessionId) {
    if (!el.input || editState || el.input.value) return false;
    const saved = readStorage(draftKey(sid), "");
    if (!saved) return false;
    el.input.value = saved;
    autoGrowInput();
    return true;
  }

  function decorateLongUserMessages(container) {
    if (!container) return;
    const blocks = container.querySelectorAll?.(".entry-user .text-block, [data-role=\"user\"].entry .text-block") ?? [];
    for (const tb of blocks) {
      if (tb.dataset.longUser === "1") continue;
      const text = String(tb.textContent || "");
      const lines = text.split(/\r?\n/).length;
      if (lines <= 6 && text.length <= 280) continue;
      const host = tb.closest(".entry-user, [data-role=\"user\"].entry") || tb.parentElement;
      if (!host) continue;
      tb.dataset.longUser = "1";
      tb.dataset.collapsed = "true";
      const btn = mk("button", "user-fold-toggle", "展开全文", {
        type: "button",
        dataset: { role: "user-fold-toggle" },
      });
      btn.addEventListener("click", () => {
        const collapsed = tb.dataset.collapsed !== "false";
        tb.dataset.collapsed = collapsed ? "false" : "true";
        btn.textContent = collapsed ? "收起" : "展开全文";
      });
      tb.after(btn);
    }
  }

  // ============================ Composer Height Drag-Resize & Auto-Grow ============================
  let manualComposerH = null;
  const maxComposerH = () => Math.max(260, Math.round(window.innerHeight * 0.55));

  function autoGrowInput() {
    if (manualComposerH != null || !el.input) return;
    el.input.style.height = "";
    if (el.input.value && el.input.scrollHeight > el.input.clientHeight) el.input.style.height = `${Math.min(AUTOGROW_MAX_H, el.input.scrollHeight)}px`;
  }

  function applyComposerHeight(px, { persist = true } = {}) {
    if (!el.input) return;
    if (px == null) {
      manualComposerH = null;
      el.input.style.height = "";
      if (persist) writeStorage(COMPOSER_H_KEY, null);
      autoGrowInput();
      return el.composerResizer?.setAttribute("aria-valuenow", String(Math.round(el.input.offsetHeight || MIN_COMPOSER_H)));
    }
    const maxH = maxComposerH(), h = Math.max(MIN_COMPOSER_H, Math.min(maxH, Math.round(px)));
    manualComposerH = h;
    el.input.style.height = `${h}px`;
    if (el.composerResizer) {
      el.composerResizer.setAttribute("aria-valuemin", String(MIN_COMPOSER_H));
      el.composerResizer.setAttribute("aria-valuemax", String(maxH));
      el.composerResizer.setAttribute("aria-valuenow", String(h));
    }
    if (persist) writeStorage(COMPOSER_H_KEY, String(h));
  }

  if (el.composerResizer) {
    let dragging = false, startY = 0, startH = MIN_COMPOSER_H;
    const stopDrag = (ev) => {
      if (!dragging) return;
      dragging = false;
      el.composerResizer.classList.remove("is-dragging");
      document.body.classList.remove("is-resizing-composer");
      try { el.composerResizer.releasePointerCapture(ev.pointerId); } catch {}
      if (manualComposerH != null) writeStorage(COMPOSER_H_KEY, String(manualComposerH));
    };
    el.composerResizer.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 && ev.pointerType === "mouse") return;
      ev.preventDefault();
      dragging = true;
      startY = ev.clientY;
      startH = el.input.getBoundingClientRect().height || MIN_COMPOSER_H;
      el.composerResizer.classList.add("is-dragging");
      document.body.classList.add("is-resizing-composer");
      try { el.composerResizer.setPointerCapture(ev.pointerId); } catch {}
    });
    el.composerResizer.addEventListener("pointermove", (ev) => { if (dragging) applyComposerHeight(startH + (startY - ev.clientY), { persist: false }); });
    el.composerResizer.addEventListener("pointerup", stopDrag);
    el.composerResizer.addEventListener("pointercancel", stopDrag);
    el.composerResizer.addEventListener("dblclick", () => applyComposerHeight(null, { persist: true }));
    el.composerResizer.addEventListener("keydown", (ev) => {
      const cur = manualComposerH ?? (el.input.getBoundingClientRect().height || MIN_COMPOSER_H);
      if (ev.key === "ArrowUp") { ev.preventDefault(); applyComposerHeight(cur + 20); }
      else if (ev.key === "ArrowDown") { ev.preventDefault(); applyComposerHeight(cur - 20); }
      else if (ev.key === "Home") { ev.preventDefault(); applyComposerHeight(null); }
    });
  }
  const savedComposerH = Number(readStorage(COMPOSER_H_KEY));
  if (Number.isFinite(savedComposerH) && savedComposerH >= MIN_COMPOSER_H) applyComposerHeight(savedComposerH, { persist: false });

  // ============================ Unified Status Strip (Connection > Attach > Fallback/Notice) ============================
  const statusState = { conn: false, attach: false, notice: false, modelFallback: false };
  const fallbackRow = el.colStatus
    ? box("div", "col-status-row model-fallback-banner", null, { hidden: true, dataset: { role: "model-fallback", kind: "warning" } })
    : null;
  if (fallbackRow && el.colStatus) el.colStatus.appendChild(fallbackRow);

  function syncStatusStrip() {
    const showConn = statusState.conn;
    const showAttach = !showConn && statusState.attach;
    const showFallback = !showConn && !showAttach && statusState.modelFallback;
    const showNotice = !showConn && !showAttach && statusState.notice;
    if (el.reconnect) el.reconnect.hidden = !showConn;
    if (el.attachBanner) el.attachBanner.hidden = !showAttach;
    if (fallbackRow) fallbackRow.hidden = !showFallback;
    if (el.notice) el.notice.hidden = !showNotice;
    if (el.colStatus) el.colStatus.hidden = !(showConn || showAttach || showFallback || showNotice);
    shell.refreshToastLayout?.();
  }

  function formatModelPair(m, fallback = "未知模型") {
    return m?.provider && m?.id ? `${m.provider}/${m.id}` : fallback;
  }

  function renderModelFallbackBanner() {
    if (!fallbackRow) return;
    const fb = c.modelFallback;
    if (!fb) {
      statusState.modelFallback = false;
      fallbackRow.replaceChildren();
      syncStatusStrip();
      return;
    }
    const expLabel = formatModelPair(fb.expected, "原模型");
    const actLabel = formatModelPair(fb.actual ?? c.lastSessionState?.model, c.model || "默认模型");
    const text = fb.message || `原模型 ${expLabel} 未恢复，已回退到 ${actLabel}`;
    const textEl = mk("span", "col-status-text", text);
    const retryBtn = mkBtn("col-status-btn model-fallback-retry", "重试切换", "model-fallback-retry", async () => {
      const exp = c.modelFallback?.expected;
      if (!exp?.provider || !exp?.id) return;
      retryBtn.disabled = true;
      try {
        const data = await c.postJson("/api/model", { provider: exp.provider, modelId: exp.id });
        c.clearModelFallback();
        applySessionState(data?.state);
        rememberWanted(data?.state);
        shell.syncHeaderFromSession?.(c, { delay: 0, force: true });
        shell.toast?.(`已切回原模型：${exp.provider}/${exp.id}`, "info");
      } catch (err) {
        shell.toast?.(`重试切换失败：${err.message}`, "error");
      } finally {
        retryBtn.disabled = false;
      }
    });
    const pickBtn = mkBtn("col-status-btn", "选模型", "model-fallback-pick", () => shell.focusModelPicker?.(c));
    const ackBtn = mkBtn("col-status-btn", "已知晓", "model-fallback-ack", () => c.clearModelFallback());
    const actionsEl = box("div", "col-status-actions", [retryBtn, pickBtn, ackBtn]);
    fallbackRow.replaceChildren(textEl, actionsEl);
    statusState.modelFallback = true;
    syncStatusStrip();
  }

  c.clearModelFallback = () => {
    c.modelFallback = null;
    statusState.modelFallback = false;
    if (fallbackRow) fallbackRow.replaceChildren();
    syncStatusStrip();
  };

  c.showNotice = (text, isErrorOrKind = false, action = null) => {
    if (!el.notice) return;
    const kind = typeof isErrorOrKind === "string" ? isErrorOrKind : isErrorOrKind ? "error" : "info";
    const msg = text || "";
    statusState.notice = Boolean(msg);
    el.notice.textContent = msg;
    el.notice.dataset.kind = kind;
    if (msg && action?.label && typeof action.onClick === "function") {
      el.notice.appendChild(mkBtn("notice-action", action.label, "notice-action", (ev) => { ev.preventDefault(); action.onClick(); }));
    }
    syncStatusStrip();
  };

  c.setAttachState = (next, text = "", { cwdMissing = false } = {}) => {
    c.attachState = next;
    c.cwdMissing = next === "failed" && (cwdMissing === true || /项目目录已移动或删除/.test(String(text || "")));
    statusState.attach = next !== "idle" && next !== "attached";
    el.attachText.textContent = text || (next === "viewing" ? "读取中…" : next === "failed" ? "接管失败：当前为只读浏览" : "");
    el.attachRetry.hidden = next !== "failed";
    if (el.attachRelocate) el.attachRelocate.hidden = !c.cwdMissing;
    applyComposerState();
    if (el.attachBanner) {
      el.attachBanner.dataset.state = next;
      el.attachBanner.dataset.kind = next === "failed" ? "warning" : "info";
    }
    syncStatusStrip();
    shell.columnUpdated(c);
  };

  function syncBehaviorOptions() {
    if (!el.behavior) return;
    const noSteer = isAgyModel(c.model || c.lastSessionState?.model || c.wantModel);
    const steerOpt = el.behavior.querySelector?.('option[value="steer"]');
    if (steerOpt) {
      steerOpt.hidden = noSteer;
      steerOpt.disabled = noSteer;
    }
    if (noSteer && el.behavior.value === "steer") el.behavior.value = "followUp";
  }

  function effectiveStreamingBehavior(raw) {
    if (el.behavior.hidden) return undefined;
    const picked = raw ?? el.behavior.value;
    if (picked === "steer" && isAgyModel(c.model || c.lastSessionState?.model || c.wantModel)) return "followUp";
    return picked || "followUp";
  }

  function syncSendButtonLabel(streaming) {
    const labelEl = el.send?.querySelector?.(".btn-text");
    if (!streaming) {
      if (labelEl) labelEl.textContent = "发送";
      el.send.title = "发送（Ctrl+Enter）";
      el.send.setAttribute("aria-label", "发送");
      return;
    }
    const mode = effectiveStreamingBehavior();
    const isSteer = mode === "steer";
    if (labelEl) labelEl.textContent = isSteer ? "插入" : "排队";
    el.send.title = isSteer
      ? "插话发送（Ctrl+Enter）"
      : isAgyModel(c.model || c.lastSessionState?.model || c.wantModel)
        ? "排队发送（Ctrl+Enter · 当前模型不支持插话）"
        : "排队发送（Ctrl+Enter）";
    el.send.setAttribute("aria-label", isSteer ? "插入发送" : "排队发送");
  }

  const isBusyState = (st = c.state) => st === "streaming" || st === "compacting";

  function applyComposerState() {
    syncAllUserActions();
    if (c.released) { el.send.disabled = el.abort.disabled = el.behavior.hidden = true; el.form.dataset.streaming = "false"; el.form.dataset.compacting = "false"; syncSendButtonLabel(false); el.input.placeholder = "引擎已释放：从左侧重新打开会话即可恢复"; return; }
    const canSend = c.attachState === "attached" || c.attachState === "idle";
    const streaming = c.state === "streaming";
    const compacting = c.state === "compacting";
    const abortable = streaming || compacting;
    el.send.disabled = !canSend || compacting || ["starting", "failed", "stopping"].includes(c.state);
    el.abort.disabled = !abortable;
    el.behavior.hidden = !streaming;
    el.form.dataset.streaming = abortable ? "true" : "false";
    el.form.dataset.compacting = compacting ? "true" : "false";
    el.abort.title = compacting ? "中止上下文压缩（Esc）" : "中止本轮（Esc）";
    syncBehaviorOptions();
    syncSendButtonLabel(streaming);
    const defaultPlaceholder = () => (
      window.matchMedia?.("(max-width: 768px)")?.matches
        ? (el.input.dataset.mobilePlaceholder || INPUT_PLACEHOLDER)
        : (el.input.dataset.desktopPlaceholder || INPUT_PLACEHOLDER)
    );
    el.input.placeholder = !canSend
      ? "只读浏览中：等待接管完成或重试…"
      : compacting
        ? "正在压缩上下文…可点「中止」或按 Esc 取消"
        : planModeVisible()
          ? PLAN_PLACEHOLDER
          : defaultPlaceholder();
  }

  el.behavior?.addEventListener("change", () => syncSendButtonLabel(c.state === "streaming"));

  // ============================ HTTP & Ext Dialogs ============================
  c.fetch = (url, init) => apiFetch(clientId, url, init);

  c.postJson = async (url, body) => {
    const res = await apiFetch(clientId, url, { method: "POST", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error(`${data?.error?.code || `HTTP_${res.status}`}: ${data?.error?.message || ""}`);
      Object.assign(err, { code: data?.error?.code, status: res.status, payload: data });
      throw err;
    }
    return data;
  };

  c.extStack = createExtStack({
    root: el.extStack,
    onRespond: async (id, payload) => { try { await c.postJson("/api/ext-ui-response", { id, ...payload }); } catch (err) { shell.toast?.(`回执失败：${err.message}`, "error"); } },
    restoreFocus: () => c.focus(),
    isActive: () => shell.isActiveColumn?.(c) ?? true,
    notify: (text, kind) => shell.toast(text, kind),
  });

  // ============================ Open Session & Rendering ============================
  async function ensureEngine(resume = null) {
    if (!c.released) return true;
    if (!(await shell.claimEngine?.(c, resume ?? (() => ensureEngine())))) return false;
    c.released = false;
    c.showNotice("");
    c.paintStatus({ state: "idle" });
    c.connect();
    return true;
  }

  c.requestOpen = async (session) => {
    if (!isBusyState()) return c.openSession(session);
    const ok = await shell.confirm("当前回答正在生成，切换会话会中止它（这一轮未落盘的部分不会保留）。继续？", { title: "切换会话", confirmText: "继续", cancelText: "取消" });
    return ok ? c.openSession(session) : undefined;
  };

  c.openSession = async (session) => {
    let adoptingOverCapacity = false;
    if (c.released) {
      const ok = await shell.claimEngine?.(c, () => c.openSession(session));
      if (!ok) adoptingOverCapacity = true;
      else {
        c.released = false;
        c.showNotice("");
        c.paintStatus({ state: "idle" });
        c.connect();
      }
    }
    if (c.sessionId) shell.rememberScroll(c.sessionId, { pinned: c.pinned, top: el.log.scrollTop });
    if (!adoptingOverCapacity) c.showNotice("");
    if (c.sessionPath && !samePath(c.sessionPath, session.path)) { markRestored(""); c.clearModelFallback(); }
    c.attachSessionRef = session;
    c.setAttachState("viewing");
    const openSeq = (c.openSeq = (c.openSeq || 0) + 1);
    try {
      const data = await c.postJson("/api/session/open", { path: session.path });
      if (openSeq !== c.openSeq) return data;
      if (adoptingOverCapacity || c.released) {
        c.released = false;
        c.claimPending = false;
        c.showNotice("");
        c.paintStatus({ state: data?.state?.isCompacting ? "compacting" : data?.state?.isStreaming ? "streaming" : "idle" });
        c.connect();
      }
      Object.assign(c, {
        sessionId: data.sessionId, lastTurn: null, bridgeSessionId: data.state?.sessionId ?? c.bridgeSessionId,
        bridgeDriftFile: null,
        sessionPath: session.path, cwd: session.cwd || data.cwd || "", lastEntryId: data.leafId ?? null,
        title: session.title || String(data.sessionId || "").slice(0, 8) || "会话", titleFromExt: false, restoreTriedFor: null,
      });
      if (data.adopted) c.lastSeq = null;
      shell.list.setCurrent(data.sessionId);
      shell.setSidebarOpen(false);
      el.sessionMeta.textContent = `${String(data.sessionId || "?").slice(0, 8)} · ${c.cwd} · ${data.entries?.length ?? 0} 条条目`;
      el.sessionBar.hidden = false;
      shell.onCwd(c);
      applySessionState(data.state);
      if (data.modelFallback) {
        const exp = data.modelFallback.expected ?? null;
        c.modelFallback = {
          expected: exp,
          actual: data.modelFallback.actual ?? data.state?.model ?? null,
          reason: data.modelFallback.reason ?? "",
          message: data.modelFallback.message ?? "",
          sessionFile: data.modelFallback.sessionFile ?? session.path ?? null,
        };
        if (exp?.provider && exp?.id) c.wantModel = `${exp.provider}/${exp.id}`;
        renderModelFallbackBanner();
      } else if (!c.restoreInflight && data.attach === "attached" && !c.modelFallback) {
        rememberWanted(data.state);
      }
      shell.refreshChanges?.();
      shell.syncHeaderFromSession?.(c, { delay: 0, force: true });
      if (data.attach === "attached") { c.setAttachState("attached"); c.refreshStats(); }
      else if (c.attachState !== "failed") c.setAttachState("viewing", "接管中…（内容已可读，可先向上滚动查看）");
      renderSession(data);
      if (data.adopted && !adoptingOverCapacity) c.connect();
      shell.columnUpdated(c);
      return data;
    } catch (err) {
      if (adoptingOverCapacity && err.status === 503) {
        c.setAttachState("idle");
        return;
      }
      if (err.status === 409) {
        const taken = /已在另一个标签页打开/.test(err.message);
        if (!taken) Object.assign(c, { sessionPath: session.path, cwd: session.cwd || c.cwd, title: session.title || c.title });
        c.setAttachState(
          "failed",
          taken
            ? `只读浏览：${err.message.replace(/^CONFLICT:\s*/, "")}`
            : `只读浏览：项目目录已移动或删除（409 CONFLICT）—— 点「重定位目录…」把会话迁到改名后的目录`,
          { cwdMissing: !taken },
        );
        if (!taken) void shell.list?.load?.(undefined, { silent: true });
        return;
      }
      c.showNotice(`打开失败：${err.message}`, true);
    }
  };

  function renderSession(data, { restoreScroll = true } = {}) {
    flushLivePaint();
    endEditState();
    const body = mk("div", "entries", null, { dataset: { role: "entries" } }), all = data.entries ?? [];
    el.log.replaceChildren(body);
    seedToolMeta(data.sessionId, all);
    c.lazy = { entries: all, renderedFrom: Math.max(0, all.length - LAZY_CHUNK), sessionId: data.sessionId, body, more: null };
    if (c.lazy.renderedFrom > 0) body.appendChild((c.lazy.more = mkBtn("load-more", `加载更早的 ${Math.min(LAZY_CHUNK, c.lazy.renderedFrom)} 条（共 ${all.length} 条）`, "load-more", loadEarlier)));
    for (const entry of all.slice(c.lazy.renderedFrom)) appendEntryNode(body, entry, data.sessionId);
    syncPlanModeFromEntries(all);
    Object.assign(body.dataset, { entries: String(all.length - c.lazy.renderedFrom), total: String(all.length), leafId: data.leafId ?? "" });
    c.liveNodes = null;
    resetLive();
    restoreResultCards(data.sessionId);
    decorateLongUserMessages(body);
    observePinTargets(body);
    turnNav.refresh();
    if (restoreScroll) restoreDraft(data.sessionId);
    const saved = restoreScroll ? shell.recallScroll(data.sessionId) : null;
    if (saved && saved.pinned === false && typeof saved.top === "number") {
      el.log.scrollTop = saved.top;
      c.pinScrollAt = 0;
      syncPinned();
    } else if (typeof saved === "number") {
      el.log.scrollTop = saved;
      c.pinScrollAt = 0;
      syncPinned();
    } else {
      pinToBottom();
      requestAnimationFrame(() => { if (c.pinned && c.sessionId === data.sessionId) pinToBottom(); });
    }
  }

  function loadEarlier(targetFrom = null) {
    const lazy = c.lazy;
    if (!lazy.body || lazy.renderedFrom <= 0) return;
    const from = Number.isInteger(targetFrom) ? Math.max(0, Math.min(lazy.renderedFrom, targetFrom)) : Math.max(0, lazy.renderedFrom - LAZY_CHUNK);
    if (from >= lazy.renderedFrom) return;
    const before = el.log.scrollTop, beforeH = el.log.scrollHeight;
    const anchor = lazy.more ? lazy.more.nextSibling : lazy.body.firstChild;
    const frag = document.createDocumentFragment();
    for (const entry of lazy.entries.slice(from, lazy.renderedFrom)) {
      noteToolMeta(lazy.sessionId, entry);
      const aware = planAwareEntry(entry), node = renderEntry(aware.entry, lazy.sessionId);
      if (!node) continue;
      frag.appendChild(node);
      if (aware.planPath) mountPlanCard(node, aware.planPath);
      decorateUserMessage(node, aware.entry);
    }
    if (anchor) lazy.body.insertBefore(frag, anchor);
    else lazy.body.appendChild(frag);
    lazy.renderedFrom = from;
    if (lazy.more) {
      if (from === 0) { lazy.more.remove(); lazy.more = null; }
      else lazy.more.textContent = `加载更早的 ${Math.min(LAZY_CHUNK, from)} 条（共 ${lazy.entries.length} 条）`;
    }
    el.log.scrollTop = before + (el.log.scrollHeight - beforeH);
    lazy.body.dataset.entries = String(lazy.entries.length - lazy.renderedFrom);
    decorateLongUserMessages(lazy.body);
    turnNav.refresh();
  }

  c.revealEntry = async (entryId) => {
    if (!entryId || !el.log) return null;
    const sel = `[data-entry-id="${CSS.escape(entryId)}"]`;
    let node = el.log.querySelector(sel);
    if (node) return node;
    const idx = c.lazy?.entries?.findIndex((e) => e?.id === entryId) ?? -1;
    if (idx >= 0 && idx < c.lazy.renderedFrom) {
      loadEarlier(idx);
      node = el.log.querySelector(sel);
      if (node) return node;
    }
    if (c.sessionPath && c.state !== "streaming" && el.log.querySelector('[data-entry-id^="live-"]')) {
      await authoritativeReload("tree-locate");
      node = el.log.querySelector(sel);
      if (node) return node;
    }
    return null;
  };

  const isNearBottom = (node, threshold = NEAR_BOTTOM) => !node || node.scrollHeight - node.scrollTop - node.clientHeight <= threshold;
  const setJumpVisible = (visible) => { if (el.jumpBottom) el.jumpBottom.hidden = !visible; };
  const syncPinned = () => { c.pinned = isNearBottom(el.log); setJumpVisible(!c.pinned); return c.pinned; };
  const pinToBottom = () => { el.log.scrollTop = el.log.scrollHeight; c.pinScrollAt = performance.now(); c.pinScrollTop = el.log.scrollTop; c.pinned = true; setJumpVisible(false); };
  const autoScrollIfPinned = (force = false) => { if (force) { pinToBottom(); return true; } if (!c.pinned) return false; el.log.scrollTop = el.log.scrollHeight; c.pinScrollAt = performance.now(); c.pinScrollTop = el.log.scrollTop; setJumpVisible(false); return true; };

  const pinObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => { if (c.pinned && el.log.isConnected) pinToBottom(); })
    : null;
  if (el.log) pinObserver?.observe(el.log);
  function observePinTargets(body = c.lazy?.body) {
    if (!pinObserver) return;
    pinObserver.disconnect();
    if (el.log) pinObserver.observe(el.log);
    if (body?.isConnected) pinObserver.observe(body);
    if (c.liveNodes?.isConnected) pinObserver.observe(c.liveNodes);
  }

  el.jumpBottom?.addEventListener("click", () => { pinToBottom(); el.input.focus(); });
  el.log.addEventListener("scroll", () => {
    if (el.log.scrollTop < 80 && c.lazy.renderedFrom > 0) loadEarlier();
    if (performance.now() - c.pinScrollAt < 300 && Math.abs(el.log.scrollTop - c.pinScrollTop) < 1) return;
    syncPinned();
  });

  // ============================ Live Messages (rAF Coalesced) ============================
  const liveDurEl = new WeakMap();
  const pendingLive = new Set();
  let liveRaf = 0, liveTimer = 0, pendingFullLive = false, pendingForceScroll = false;

  function scheduleLivePaint(changed, forceScroll = false) {
    if (!changed?.length) pendingFullLive = true;
    else for (const it of changed) pendingLive.add(it);
    if (forceScroll) pendingForceScroll = true;
    if (liveRaf || liveTimer) return;
    if (document.hidden) liveTimer = setTimeout(() => { liveTimer = 0; flushLivePaint(); }, 50);
    else liveRaf = requestAnimationFrame(() => flushLivePaint());
  }

  function flushLivePaint() {
    if (liveRaf) { cancelAnimationFrame(liveRaf); liveRaf = 0; }
    if (liveTimer) { clearTimeout(liveTimer); liveTimer = 0; }
    if (!pendingFullLive && !pendingLive.size) return;
    const list = pendingFullLive ? null : [...pendingLive], force = pendingForceScroll;
    pendingLive.clear();
    pendingFullLive = pendingForceScroll = false;
    paintLive(c.transcript.items, list, force);
  }

  function ensureLiveContainer() {
    if (c.liveNodes?.isConnected) return c.liveNodes;
    c.liveNodes = mk("div", "live", null, { dataset: { role: "live" } });
    el.log.appendChild(c.liveNodes);
    pinObserver?.observe(c.liveNodes);
    c.liveView = new Map();
    c.expandedTools.clear();
    stopDurationTicker();
    return c.liveNodes;
  }

  function resetLive() {
    if (liveRaf) { cancelAnimationFrame(liveRaf); liveRaf = 0; }
    if (liveTimer) { clearTimeout(liveTimer); liveTimer = 0; }
    pendingLive.clear();
    pendingFullLive = pendingForceScroll = false;
    c.transcript.items.length = 0;
    if (c.liveNodes?.isConnected) c.liveNodes.replaceChildren();
    c.liveView = new Map();
    c.expandedTools.clear();
    stopDurationTicker();
  }

  const liveElapsed = (it) => (it?.durationMs != null ? fmtDuration(it.durationMs) : it?.startedAt != null ? fmtDuration(performance.now() - it.startedAt) : "");
  const startDurationTicker = () => { if (!c.durTimer) { c.durTimer = setInterval(refreshLiveDurations, 500); c.durTimer.unref?.(); } };
  const stopDurationTicker = () => { if (c.durTimer) { clearInterval(c.durTimer); c.durTimer = null; } };

  function applyToolNesting() {
    if (!c.liveNodes) return;
    const vis = new Map();
    for (const node of c.liveNodes.querySelectorAll('[data-pix-tool], [data-role="live-tool"]')) {
      const pk = node.dataset.parentKey || "";
      const visible = Number(node.dataset.depth || 0) > 0 && pk ? (vis.has(pk) ? vis.get(pk) : true) && c.expandedTools.has(pk) : true;
      vis.set(node.dataset.toolKey || "", visible);
      node.hidden = !visible;
    }
  }

  function refreshLiveDurations() {
    if (document.hidden) return;
    let running = 0;
    for (const item of c.transcript.items) {
      if (item.kind !== "tool" || item.durationMs != null || item.startedAt == null || (item.status !== "运行中" && item.status !== "调用中")) continue;
      const node = c.liveView.get(item.key);
      const durEl = node ? liveDurEl.get(node) : null;
      if (!durEl) continue;
      running += 1;
      durEl.textContent = node.dataset.bound === "1" ? liveElapsed(item) : ` · ${liveElapsed(item)}`;
    }
    if (!running) stopDurationTicker();
  }

  el.log.addEventListener("click", (ev) => {
    const btn = ev.target.closest?.('[data-role="tool-children"]');
    const tk = btn?.closest('[data-pix-tool], [data-role="live-tool"]')?.dataset.toolKey;
    if (!tk) return;
    const exp = !c.expandedTools.has(tk);
    if (exp) c.expandedTools.add(tk); else c.expandedTools.delete(tk);
    btn.dataset.expanded = exp ? "1" : "0";
    btn.title = exp ? "收起子调用" : "展开子调用";
    applyToolNesting();
  });

  function ensureThinkingBeforeTurnText(node, item) {
    const items = c.transcript.items, idx = items.indexOf(item);
    if (idx < 0 || !node.isConnected) return;
    let ref = null;
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (items[i].kind === "user") break;
      if (items[i].kind === "assistant") { const n = c.liveView.get(items[i].key); if (n?.isConnected) { ref = n; break; } }
    }
    if (ref && ref !== node && !(node.compareDocumentPosition(ref) & Node.DOCUMENT_POSITION_FOLLOWING)) ref.before(node);
  }

  function syncLiveClock(label, item, hasDuration) {
    const time = label?.querySelector?.('[data-role="entry-time"]');
    if (!time) return;
    const clock = item?.timestamp != null ? fmtClockTime(item.timestamp) : "", title = clock ? fmtFullTime(item.timestamp) : "";
    if (time.textContent !== clock) time.textContent = clock;
    if ((time.title || "") !== title) time.title = title;
    time.hidden = !clock;
    const sep = label.querySelector(".sep");
    if (sep) sep.hidden = !(clock && hasDuration);
  }

  function paintLive(items, changed, forceScroll = false) {
    const reused = !!c.liveNodes?.isConnected, container = ensureLiveContainer();
    const list = reused && changed?.length ? changed : items;
    let hasRunningTool = false, toolChanged = false, planRelevant = false;

    for (const item of list) {
      let node = c.liveView.get(item.key);
      if (!node && item.kind === "tool") {
        if (item.status === "调用中") continue;
        if (item.toolCallId) {
          for (const cand of container.querySelectorAll("[data-pix-tool]")) {
            if (cand.dataset.toolId !== item.toolCallId) continue;
            node = cand;
            node.dataset.bound = "1";
            c.liveView.set(item.key, node);
            const d = node.firstChild?.querySelector?.('[data-role="tool-duration"]');
            if (d) liveDurEl.set(node, d);
            break;
          }
        }
      }
      if (!node) {
        const label = mk("div", "msg-label");
        if (item.kind === "user" || item.kind === "assistant") {
          label.append(mk("span", "msg-who", item.kind === "user" ? "我" : "pi"), mk("span", "entry-time", null, { dataset: { role: "entry-time" }, hidden: true }), mk("span", "sep", "·", { hidden: true }));
        } else label.textContent = { thinking: "思考", tool: "工具", notice: "提示" }[item.kind] || "";
        const dur = mk("span", "turn-dur", null, { dataset: { role: item.kind === "tool" ? "tool-duration" : "live-duration" } });
        label.appendChild(dur);
        if (item.kind === "tool") label.append(mk("span", "tool-fail", "失败", { dataset: { role: "tool-fail" }, hidden: true }), mkBtn("tool-children", null, "tool-children", null, { hidden: true }));
        node = box("div", `msg ${KIND_CLASS[item.kind] || ""}`, [label, mk("div", "msg-body")], { dataset: { role: `live-${item.kind}` } });
        liveDurEl.set(node, dur);
        container.appendChild(node);
        c.liveView.set(item.key, node);
      }

      const body = node.lastChild, bound = node.dataset.bound === "1";
      if (item.kind === "tool") {
        toolChanged = true;
        const depth = item.depth ?? 0, summary = node.firstChild, n = item.childCount ?? 0;
        Object.assign(node.dataset, { pixTool: "1", toolKey: item.key, toolId: item.toolCallId || "", depth: String(depth), parentKey: item.parentKey || "", status: item.status || "", failed: item.isError ? "1" : "0" });
        if (!bound) { node.dataset.role = "live-tool"; body.textContent = [item.toolName, item.status, toolCommand(item.args)].filter(Boolean).join(" · "); }
        node.style.setProperty("--tool-indent", `${depth * 20}px`);
        let failEl = summary?.querySelector?.('[data-role="tool-fail"]');
        if (!failEl && summary) summary.appendChild((failEl = mk("span", "tool-fail", "失败", { dataset: { role: "tool-fail" } })));
        if (failEl) { failEl.hidden = !item.isError; failEl.textContent = "失败"; }
        let kidsEl = summary?.querySelector?.('[data-role="tool-children"]');
        if (!kidsEl && summary && n > 0) summary.appendChild((kidsEl = mkBtn("tool-children", null, "tool-children")));
        if (kidsEl) {
          const exp = c.expandedTools.has(item.key);
          kidsEl.hidden = n <= 0;
          kidsEl.textContent = `+${n} 个子调用`;
          kidsEl.dataset.expanded = exp ? "1" : "0";
          kidsEl.title = exp ? "收起子调用" : "展开子调用";
        }
        if (item.durationMs == null && item.startedAt != null) hasRunningTool = true;
      } else {
        if (item.kind === "assistant") {
          const split = splitPlanMarker(item.text);
          item.planPath = split.path;
          body.textContent = split.body;
          if (split.path || planModeVisible() || c.planSkeleton?.isConnected) planRelevant = true;
        } else body.textContent = item.text || "";
        if (item.kind === "user") decorateUserActions(node, { text: item.text || "", entryId: null, attachments: 0 });
      }
      if (item.kind === "thinking") ensureThinkingBeforeTurnText(node, item);
      let durEl = liveDurEl.get(node);
      if (!durEl && (durEl = node.firstChild?.querySelector?.(bound ? '[data-role="tool-duration"]' : ".turn-dur") || null)) liveDurEl.set(node, durEl);
      if (durEl) {
        const text = item.kind === "tool" || item.kind === "assistant" ? liveElapsed(item) : "";
        const segmented = !bound && (item.kind === "user" || item.kind === "assistant");
        durEl.textContent = bound ? text : text ? (segmented ? text : ` · ${text}`) : "";
        durEl.dataset.source = item.kind === "tool" ? (item.durationMs == null ? "live" : item.durationSource || "local") : "";
        if (segmented) syncLiveClock(node.firstChild, item, Boolean(text));
      }
    }
    if (hasRunningTool) startDurationTicker();
    if (planRelevant) syncLivePlan();
    if (toolChanged) applyToolNesting();
    if (list.some((it) => it.kind === "user")) turnNav.refresh();
    autoScrollIfPinned(forceScroll);
  }

  function richifyMessage(message) {
    if (!message) return false;
    flushLivePaint();
    const container = ensureLiveContainer(), role = message.role;
    const kind = role === "assistant" ? "assistant" : role === "toolResult" ? "tool" : role === "user" ? "user" : null;
    const item = kind ? [...c.transcript.items].reverse().find((it) => it.kind === kind) : null;
    const node = item ? c.liveView.get(item.key) : null;
    const entry = { type: "message", id: `live-${++c.liveSeq}`, timestamp: new Date().toISOString(), message };
    const aware = planAwareEntry(entry);
    const rich = renderEntry(aware.entry, c.sessionId || "live");
    if (!rich) return false;

    if (role === "assistant" && item && Array.isArray(message.content) && message.content.some((b) => b?.type === "thinking")) {
      for (const t of c.transcript.dropThinking(item.key)) { c.liveView.get(t.key)?.remove(); c.liveView.delete(t.key); }
    }
    rich.classList.add("live-rich");
    rich.dataset.live = "rich";
    if (role === "user") decorateUserMessage(rich, entry);

    if (role === "toolResult" && message.toolCallId) {
      const callRow = [...container.querySelectorAll("[data-pix-tool]")].find((n) => n.dataset.toolId === message.toolCallId);
      if (callRow) {
        const dur = rich.querySelector('.collapse-toolResult [data-role="tool-duration"]'), callDur = callRow.querySelector('[data-role="tool-duration"]');
        if (dur) {
          if (callDur && !String(callDur.textContent || "").trim()) callDur.textContent = String(dur.textContent || "").replace(/^[\s·]+/, "");
          dur.textContent = "";
        }
        if (message.isError === true) {
          let fail = callRow.querySelector('[data-role="tool-fail"]');
          if (!fail) callRow.querySelector("summary")?.appendChild((fail = mk("span", "tool-fail", "失败", { dataset: { role: "tool-fail" } })));
          fail.hidden = false;
          fail.textContent = "失败";
        }
      }
    }

    if (node?.isConnected) {
      if (node.dataset?.bound === "1") (node.closest(".entry") || node).after(rich);
      else node.replaceWith(rich);
      c.liveView.delete(item.key);
      const idx = c.transcript.items.indexOf(item);
      if (idx >= 0) c.transcript.items.splice(idx, 1);
    } else container.appendChild(rich);
    if (role === "user") {
      decorateLongUserMessages(rich.parentElement || el.log);
      turnNav.refresh();
    }
    if (aware.planPath && rich.isConnected) mountPlanCard(rich, aware.planPath);
    autoScrollIfPinned();
    return true;
  }

  // ============================ Plan Protocol ============================
  const planMsgApprove = (p) => `计划已批准：${p}。请按计划实施。`;
  const planMsgRevise = (p, text) => `对计划 ${p} 的修改意见：${text}。请更新同一文件，并在回复末尾再次输出 PLAN_READY 标记。`;
  function planModeVisible() { return Boolean(c.planMode?.active && !c.planMode?.dismissed); }
  function paintPlanMode() { if (el.planMode) el.planMode.hidden = !planModeVisible(); applyComposerState(); }

  function appendEntryNode(parent, entry, sessionId, insertBefore = null) {
    const aware = planAwareEntry(entry), node = renderEntry(aware.entry, sessionId);
    if (!node) return null;
    if (insertBefore) parent.insertBefore(node, insertBefore); else parent.appendChild(node);
    if (aware.planPath) mountPlanCard(node, aware.planPath);
    decorateUserMessage(node, aware.entry);
    return node;
  }

  function notePlanModeFromText(text) {
    c.planMode.active = PLAN_MODE_RE.test(String(text ?? ""));
    if (c.planMode.active) c.planMode.dismissed = false;
    paintPlanMode();
  }

  function syncPlanModeFromEntries(entries) {
    let last = null;
    for (const entry of entries ?? []) {
      if (entry?.type !== "message" || entry.message?.role !== "user") continue;
      last = userMessageText(entry.message);
      const approved = /计划已批准：(.+?)。请按计划实施。/.exec(last || "");
      if (approved) c.approvedPlans.add(approved[1].trim());
    }
    c.planMode.active = typeof last === "string" && (PLAN_MODE_RE.test(last) || PLAN_MODE_REWRITTEN.test(last));
    c.planMode.dismissed = false;
    paintPlanMode();
  }

  el.planModeClose?.addEventListener("click", () => { c.planMode.dismissed = true; paintPlanMode(); });
  paintPlanMode();

  let planUid = 0;

  function createPlanCard(path) {
    const titleEl = mk("h3", "plan-title", "正在生成计划…"), srcEl = mk("span", "plan-src", path, { title: path });
    const timeEl = mk("span", "plan-time", "—"), verEl = mk("span", "plan-ver", "v—"), vers = mk("span", "plan-vers");
    const head = box("header", "plan-head", [box("div", "plan-titles", [titleEl, box("p", "plan-meta", [srcEl, mk("span", "plan-dot", "·"), timeEl, mk("span", "plan-dot", "·"), verEl, vers])])]);
    const noticeText = mk("div", "notice-text"), noticePath = mk("div", "path");
    const retryBtn = mkBtn("btn-quiet", "重新读取", "plan-retry"), copyPathBtn = mkBtn("btn-quiet", "复制路径", "plan-copy-path"), latestBtn = mkBtn("btn-quiet", "回到最新", "plan-latest");
    const notice = box("div", "plan-notice", [noticeText, noticePath, box("div", "notice-btns", [retryBtn, copyPathBtn, latestBtn])], { dataset: { role: "plan-notice" }, hidden: true });
    const toc = mk("div", "plan-toc", null, { dataset: { role: "plan-toc" }, hidden: true });
    const bodyEl = mk("div", "plan-body", null, { dataset: { role: "plan-body" }, tabIndex: 0 });
    const skelText = mk("div", "plan-skel-text", "正在生成计划…");
    const skel = box("div", "plan-skel", [skelText, box("div", "plan-skel-bars", [mk("i"), mk("i"), mk("i")])], { dataset: { role: "plan-skeleton" } });
    const moreBtn = mkBtn(null, null, "plan-expand"), more = box("div", "plan-more", [moreBtn]);
    const approve = mkBtn("btn-primary", "开始实施", "plan-approve"), revise = mkBtn("btn-ghost", "要求修改", "plan-revise");
    const copyBtn = mkBtn("btn-quiet", "复制", "plan-copy"), sourceBtn = mkBtn("btn-quiet", "查看源文件", "plan-source");
    const actions = box("footer", "plan-actions", [approve, revise, mk("span", "grow"), box("span", "plan-quiet", [copyBtn, sourceBtn])]);
    const ta = mk("textarea", null, null, { rows: 3, dataset: { role: "plan-revise-input" }, placeholder: "说明要改哪里，agent 会改同一份计划" });
    const submitBtn = mkBtn("btn-primary", "提交修改", "plan-revise-submit", null, { disabled: true }), cancelBtn = mkBtn("btn-ghost", "取消", "plan-revise-cancel");
    const reviseBox = box("div", "plan-revise", [ta, mk("p", "hint", "说明要改哪里，agent 会改同一份计划"), box("div", "btns", [submitBtn, cancelBtn])], { dataset: { role: "plan-revise-box" }, hidden: true });
    const genActions = box("footer", "plan-actions", [mk("span", "grow"), mkBtn("btn-quiet", "中止", "plan-abort", () => void c.abort?.())], { dataset: { role: "plan-gen-actions" }, hidden: true });
    const err = mk("div", "plan-error", null, { dataset: { role: "plan-error" }, hidden: true });
    const rootNode = box("article", "plan-card", [mk("span", "plan-bar", null, { "aria-hidden": "true" }), head, notice, toc, skel, bodyEl, more, reviseBox, err, genActions, actions], {
      role: "region", "aria-label": "计划", dataset: { role: "plan-card", state: "generating", planPath: path },
    });

    const card = {
      uid: ++planUid, path, absPath: path, relPath: null, el: rootNode, titleEl, srcEl, timeEl, verEl, vers,
      notice, noticeText, noticePath, retryBtn, copyPathBtn, latestBtn, toc, bodyEl, skel, skelText, genActions,
      more, moreBtn, actions, approve, revise, copyBtn, sourceBtn, reviseBox, ta, submitBtn, cancelBtn, err,
      versions: [], state: "generating", collapsed: true, viewIndex: -1, tocCount: 0, inflight: false, mode: "view",
    };

    approve.addEventListener("click", () => void approvePlan(card));
    revise.addEventListener("click", () => openRevise(card));
    submitBtn.addEventListener("click", () => void submitRevise(card));
    cancelBtn.addEventListener("click", () => closeRevise(card));
    ta.addEventListener("input", () => { submitBtn.disabled = !ta.value.trim(); });
    ta.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.preventDefault(); closeRevise(card); } });
    copyBtn.addEventListener("click", async () => { const v = currentVersion(card), ok = v ? await copyText(v.content) : false; shell.toast(ok ? "计划已复制" : "复制失败：请手动选择正文", ok ? "info" : "error"); });
    sourceBtn.addEventListener("click", () => openPlanSource(card));
    retryBtn.addEventListener("click", () => void refreshPlanCard(card, { force: true }));
    copyPathBtn.addEventListener("click", async () => { const ok = await copyText(card.absPath || card.path); shell.toast(ok ? "路径已复制" : "复制失败", ok ? "info" : "error"); });
    latestBtn.addEventListener("click", () => { card.viewIndex = -1; paintCard(card); });
    moreBtn.addEventListener("click", () => { card.collapsed = !card.collapsed; paintCard(card); });
    return card;
  }

  const currentVersion = (card) => (card.versions.length ? card.versions[card.viewIndex >= 0 ? card.viewIndex : card.versions.length - 1] : null);
  const isLongPlan = (card) => { const v = currentVersion(card); return !!v && (v.lines > PLAN_LONG_LINES || String(v.content).trim().length > PLAN_LONG_CHARS); };
  const cardFor = (path) => { let card = c.planCards.get(path); if (!card) { card = createPlanCard(path); c.planCards.set(path, card); } return card; };

  function renderPlanBody(card) {
    const v = currentVersion(card), keep = card.bodyEl.scrollTop;
    card.bodyEl.replaceChildren();
    card.toc.replaceChildren(mk("span", "lab", "目录"));
    card.tocCount = 0;
    if (!v) return;
    const frag = renderMarkdown(v.content), heads = [...frag.querySelectorAll("h1, h2, h3")];
    heads.forEach((h, i) => { h.id = `plan-${card.uid}-h${i}`; });
    card.bodyEl.appendChild(frag);
    card.tocCount = heads.length;
    for (const h of heads.slice(0, 5)) {
      const a = mk("a", null, h.textContent || "", { href: `#${h.id}` });
      a.addEventListener("click", (ev) => { ev.preventDefault(); card.bodyEl.scrollTop = Math.max(0, h.offsetTop - card.bodyEl.offsetTop - 4); });
      card.toc.appendChild(a);
    }
    card.bodyEl.scrollTop = keep;
  }

  function pushPlanVersion(card, data) {
    const n = (card.versions[card.versions.length - 1]?.n || 0) + 1, content = String(data.content ?? ""), lines = content.split("\n").length;
    card.versions.push({ n, content, mtimeMs: data.mtimeMs, bytes: data.bytes, title: data.title, at: Number(data.mtimeMs) || Date.now(), lines });
    while (card.versions.length > PLAN_MAX_VERSIONS) card.versions.shift();
    card.viewIndex = -1;
    card.collapsed = true;
    if (data.title) card.titleEl.textContent = data.title;
    card.el.setAttribute("aria-label", `计划：${data.title || card.path}`);
    card.timeEl.textContent = fmtClock(data.mtimeMs);
    Object.assign(card.el.dataset, { lines: String(lines), version: `v${n}` });
    renderPlanBody(card);
    card.el.classList.toggle("is-long", isLongPlan(card));
  }

  function paintCard(card) {
    const st = card.state, v = currentVersion(card), viewingOld = card.viewIndex >= 0 && card.viewIndex !== card.versions.length - 1;
    const skeleton = st === "generating" || st === "revising", hasPlan = Boolean(v), long = isLongPlan(card), errOrMiss = st === "missing" || st === "error";

    card.el.dataset.state = st;
    card.skel.hidden = !skeleton;
    card.skelText.textContent = st === "revising" ? "正在按意见修改…" : hasPlan ? "正在读取计划…" : "正在生成计划…";
    card.reviseBox.hidden = skeleton || card.mode !== "revise";
    card.bodyEl.hidden = skeleton || card.mode === "revise";
    card.err.hidden = true;
    card.el.classList.toggle("is-long", long);
    card.bodyEl.classList.toggle("expanded", long && !card.collapsed);
    card.more.hidden = skeleton || !long;
    if (long && v) { card.moreBtn.textContent = card.collapsed ? `展开全部 · 共 ${v.lines} 行 ▾` : "收起 ▴"; card.moreBtn.dataset.expanded = card.collapsed ? "0" : "1"; }
    card.toc.hidden = skeleton || !long || card.collapsed || card.tocCount === 0;

    card.verEl.textContent = v ? `v${v.n}` : "v—";
    card.vers.replaceChildren();
    for (const ver of card.versions) {
      if (!v || ver.n !== v.n) card.vers.appendChild(mkBtn("plan-ver-btn", `v${ver.n}`, "plan-ver-btn", () => { card.viewIndex = card.versions.indexOf(ver); paintCard(card); }, { title: `切到 v${ver.n}（本地内存，不回写文件）` }));
    }
    card.srcEl.textContent = card.relPath || card.path;
    card.srcEl.title = card.absPath || card.path;
    card.actions.hidden = skeleton;
    card.genActions.hidden = !skeleton;
    card.approve.disabled = st !== "pending" || viewingOld;
    card.approve.textContent = st === "approved" ? "已批准" : "开始实施";
    card.approve.classList.toggle("btn-primary", st !== "approved");
    card.approve.classList.toggle("btn-ghost", st === "approved");
    card.revise.disabled = !(st === "pending" || st === "approved") || viewingOld;
    card.copyBtn.disabled = !hasPlan;
    card.sourceBtn.disabled = !(card.absPath || card.path);

    card.notice.hidden = !(errOrMiss || viewingOld);
    card.notice.dataset.kind = st === "missing" ? "missing" : st === "error" ? "error" : "history";
    card.noticePath.hidden = card.retryBtn.hidden = card.copyPathBtn.hidden = !errOrMiss;
    card.noticePath.textContent = card.absPath || card.path;
    card.latestBtn.hidden = !viewingOld;
    if (st === "missing") card.noticeText.textContent = hasPlan ? "计划文件不在了（可能被移动或删除）；显示的是缓存内容" : "计划文件不在了（可能被移动或删除）";
    else if (st === "error") card.noticeText.textContent = `读取失败：${card.errorText || "未知原因"}`;
    else if (viewingOld) card.noticeText.textContent = `正在查看 v${v?.n}（历史版本）`;
  }

  const setCardState = (card, state) => { if (card.state !== state) { card.state = state; if (state !== "revising") card.mode = "view"; } paintCard(card); };

  async function refreshPlanCard(card, { force = false } = {}) {
    if (card.inflight) return;
    card.inflight = true;
    try {
      const res = await apiFetch(clientId, `/api/plan?path=${encodeURIComponent(card.path)}`, { cache: "no-store" });
      let data = null;
      try { data = await res.json(); } catch {}
      if (!res.ok) { const code = data?.error?.code || `HTTP_${res.status}`; card.errorText = data?.error?.message ? `${code}：${data.error.message}` : code; return setCardState(card, "error"); }
      card.errorText = "";
      if (!data?.exists) return setCardState(card, "missing");
      card.absPath = data.path || card.absPath;
      card.relPath = data.relPath || card.relPath;
      const last = card.versions[card.versions.length - 1];
      if (!last || last.mtimeMs !== data.mtimeMs || last.bytes !== data.bytes || force) pushPlanVersion(card, data);
      if (card.state === "generating" || card.state === "revising") setCardState(card, c.approvedPlans.has(card.path) || c.approvedPlans.has(card.relPath) ? "approved" : "pending");
      else paintCard(card);
    } catch (err) { card.errorText = String(err?.message || err); setCardState(card, "error"); }
    finally { card.inflight = false; }
  }

  function ensurePlanTicker() {
    if (c.planTicker) return;
    c.planTicker = setInterval(() => { if (!document.hidden) for (const card of c.planCards.values()) if (card.el.isConnected && card.state !== "generating") void refreshPlanCard(card); }, PLAN_POLL_MS);
    c.planTicker.unref?.();
  }

  function mountPlanCard(anchor, path) {
    if (!anchor || !path) return null;
    const card = cardFor(path);
    if (card.el.previousElementSibling !== anchor) anchor.after(card.el);
    void refreshPlanCard(card);
    ensurePlanTicker();
    return card;
  }

  function ensurePlanSkeleton() {
    if (!c.liveNodes || (c.planSkeleton?.isConnected && c.planSkeleton.parentNode === c.liveNodes)) return;
    if (!c.planSkeleton) {
      c.planSkeleton = box("article", "plan-card is-skeleton", [
        mk("span", "plan-bar", null, { "aria-hidden": "true" }),
        box("header", "plan-head", [box("div", "plan-titles", [mk("h3", "plan-title", "正在生成计划…")])]),
        box("div", "plan-skel", [box("div", "plan-skel-bars", [mk("i"), mk("i"), mk("i")])]),
        box("footer", "plan-actions", [mk("span", "grow"), mkBtn("btn-quiet", "中止", "plan-abort", () => void c.abort?.())]),
      ], { dataset: { role: "plan-skeleton", state: "generating" } });
    }
    c.liveNodes.appendChild(c.planSkeleton);
  }

  const clearPlanSkeleton = () => c.planSkeleton?.remove();

  function syncLivePlan() {
    if (!c.liveNodes?.isConnected) return;
    let lastPlan = null;
    for (const it of c.transcript.items) if (it.kind === "assistant" && it.planPath) lastPlan = it;
    if (lastPlan) { const node = c.liveView.get(lastPlan.key); if (node?.isConnected) mountPlanCard(node, lastPlan.planPath); return clearPlanSkeleton(); }
    if (c.state === "streaming" && planModeVisible()) ensurePlanSkeleton();
    else clearPlanSkeleton();
  }

  const showCardError = (card, text) => { card.err.hidden = !text; card.err.textContent = text || ""; };

  async function approvePlan(card) {
    if (card.state !== "pending") return;
    const path = card.relPath || card.path, before = card.state;
    showCardError(card, "");
    setCardState(card, "approved");
    c.approvedPlans.add(path);
    if (card.absPath) c.approvedPlans.add(card.absPath);
    if (!(await sendMessage(planMsgApprove(path)))) {
      c.approvedPlans.delete(path);
      if (card.absPath) c.approvedPlans.delete(card.absPath);
      setCardState(card, before);
      showCardError(card, "回传失败：批准没有发出去，点「开始实施」重试");
    }
  }

  function openRevise(card) {
    if (!(card.state === "pending" || card.state === "approved")) return;
    card.mode = "revise";
    card.ta.value = "";
    card.submitBtn.disabled = true;
    showCardError(card, "");
    paintCard(card);
    card.ta.focus();
  }

  const closeRevise = (card) => { card.mode = "view"; card.ta.value = ""; paintCard(card); card.revise.focus?.(); };

  async function submitRevise(card) {
    const text = card.ta.value.trim();
    if (!text) return;
    if (text.length > 2000) return showCardError(card, "意见过长（>2000 字），请分次提");
    showCardError(card, "");
    card.mode = "view";
    setCardState(card, "revising");
    if (!(await sendMessage(planMsgRevise(card.relPath || card.path, text)))) { setCardState(card, "pending"); return showCardError(card, "回传失败：修改意见没发出去，请重试"); }
    card.ta.value = "";
  }

  async function openPlanSource(card) {
    if (card.relPath && typeof shell.openPlanSource === "function" && (await shell.openPlanSource(card.relPath, card.absPath || card.relPath)) !== false) return;
    const ok = await copyText(card.absPath || card.path);
    shell.toast(ok ? "路径已复制（未打开文件面板）" : "复制失败：请手动复制路径", ok ? "info" : "error");
  }

  // ============================ Model / Thinking State ============================
  const isForeignEngineSession = (s) => Boolean(s?.sessionId && c.sessionId && c.sessionPath && String(s.sessionId) !== String(c.sessionId));

  function applySessionState(session) {
    if (!session) return;
    c.lastSessionState = session;
    if (!isForeignEngineSession(session)) {
      if (session.model?.provider && session.model?.id) c.model = `${session.model.provider}/${session.model.id}`;
      if (session.thinkingLevel) c.thinkingLevel = session.thinkingLevel;
      const exp = c.modelFallback?.expected;
      if (exp?.provider && exp?.id && session.model?.provider === exp.provider && session.model?.id === exp.id) {
        c.clearModelFallback();
      }
    }
    applyComposerState();
    shell.columnUpdated(c);
  }
  c.applySessionState = applySessionState;

  function rememberWanted(state) {
    if (!state || c.modelFallback) return;
    if (state.model?.provider && state.model?.id) c.wantModel = `${state.model.provider}/${state.model.id}`;
    if (typeof state.thinkingLevel === "string" && state.thinkingLevel) c.wantThinking = state.thinkingLevel;
  }
  c.rememberWanted = rememberWanted;

  c.paintStatus = (pi, from, to, session) => {
    const next = pi ? pi.state : from && to ? to : null;
    if (pi && Array.isArray(pi.mcp)) c.mcp = [...pi.mcp];
    if (next) {
      c.state = next;
      if (isBusyState(next) && c.streamStartedAt == null) c.streamStartedAt = Date.now();
      if (!isBusyState(next)) c.streamStartedAt = null;
      if (next === "compacting") {
        if (el.notice?.dataset.kind !== "error") {
          c.showNotice("正在压缩上下文…可随时点「中止」或按 Esc 取消", "info");
          c._compactingNotice = true;
        }
      } else if (c._compactingNotice) {
        c._compactingNotice = false;
        if (el.notice?.dataset.kind !== "error") c.showNotice("");
      }
    }
    applyComposerState();
    applySessionState(session);
    shell.columnUpdated(c);
  };

  // ============================ SSE & Universal Watchdog ============================
  const setConnection = (ok, text) => {
    statusState.conn = !ok;
    if (!ok) el.reconnectText.textContent = text;
    syncStatusStrip();
  };
  const showRecoveryText = (text) => { c.recoveryText = text; setConnection(false, text); };

  function clearRecoveryBanner() {
    c.recoveryPending = false;
    c.recoveryReason = c.recoveryText = "";
    clearTimeout(c.recoveryClearTimer);
    c.recoveryClearTimer = null;
    setConnection(true, "");
  }

  async function probeBridge(ms = 1500) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      const res = await apiFetch(clientId, "/api/health", { cache: "no-store", signal: ctl.signal });
      return res.ok ? await res.json() : null;
    } catch { return null; }
    finally { clearTimeout(timer); }
  }

  const myEngineRow = (health) => (Array.isArray(health?.engines) ? health.engines : []).find((r) => r && (r.client === clientId || r.id === clientId)) ?? null;

  function markEngineData() {
    c.watchdog.noteData();
    if (!c.recoveryPending && !c.recoveryText) return;
    const shouldToast = c.recoveryReason === "stalled" || c.recoveryReason === "bridge-wait" || c.recoveryReason === "bridge-back";
    clearRecoveryBanner();
    if (shouldToast) shell.toast?.(TEXT_ENGINE_RECOVERED);
  }

  function showTransientText(text, ms = 10000) {
    showRecoveryText(text);
    clearTimeout(c.recoveryClearTimer);
    c.recoveryClearTimer = setTimeout(() => {
      c.recoveryClearTimer = null;
      if (c.recoveryText === text) { c.recoveryText = ""; setConnection(true, ""); }
    }, ms);
  }

  c.noteHealthRow = (row) => {
    c.healthRow = row && typeof row === "object" ? row : null;
    c.healthAt = Date.now();
    if (!c.healthRow || !c.bridgeDownWaiting) return;
    c.bridgeDownWaiting = c.bridgeDownNotified = false;
    c.recoveryPending = true;
    c.recoveryReason = "bridge-back";
    showTransientText("后台服务已回来，正在重新连接…", 15000);
  };

  c.noteBridgeDown = () => {
    c.healthRow = null;
    c.healthAt = 0;
    if (c.released) return;
    c.bridgeDownWaiting = true;
    showRecoveryText(TEXT_BRIDGE_DOWN);
  };

  function handleEngineHealth(frame) {
    const verdict = String(frame.verdict ?? "");
    c.lastEngineHealth = { verdict, pid: frame.pid ?? null, silentMs: Number.isFinite(Number(frame.silentMs)) ? Number(frame.silentMs) : null, state: frame.state ?? null, reason: frame.reason ?? null, at: frame.at ?? null };
    if (verdict === "ok") clearRecoveryBanner();
    else if (verdict === "stalled") { c.recoveryReason = "stalled"; showRecoveryText(TEXT_ENGINE_STALLED); }
    else if (verdict === "recovered") { const fromStalled = c.recoveryReason === "stalled"; c.recoveryPending = false; c.recoveryReason = ""; if (fromStalled) showTransientText(TEXT_ENGINE_RECOVERED); else clearRecoveryBanner(); }
    else if (verdict === "recover_failed") { c.recoveryPending = false; c.recoveryReason = ""; showRecoveryText(TEXT_ENGINE_RECOVER_FAILED); shell.toast?.(TEXT_ENGINE_RECOVER_FAILED, "error"); }
  }

  async function recoverColumn({ reason = "retry", text = TEXT_RECONNECT } = {}) {
    if (c.released) return { ok: false, stage: "released" };
    if (c.recovering) return { ok: false, stage: "inflight" };
    c.recovering = true;
    try {
      const health = reason === "retry" ? await probeBridge(1500) : null;
      if (reason === "retry" && !health) {
        c.bridgeDownWaiting = true;
        showRecoveryText(TEXT_BRIDGE_DOWN);
        if (!c.bridgeDownNotified) { c.bridgeDownNotified = true; shell.toast?.("后台服务无响应：正在等待它回来，页面会自动接上", "warning"); }
        clearTimeout(c.retryTimer);
        c.retryTimer = setTimeout(() => { c.retryTimer = null; void recoverColumn({ reason: "bridge-wait" }); }, 5000);
        return { ok: false, stage: "bridge-down" };
      }
      const wasBridgeDown = c.bridgeDownWaiting;
      c.bridgeDownNotified = c.bridgeDownWaiting = false;
      if (health && (wasBridgeDown || reason === "bridge-wait")) {
        Object.assign(c, { recoveryPending: true, recoveryReason: "bridge-back", retryAttempt: 0, restoreTriedFor: null });
        showTransientText("后台服务已回来，正在重新连接…", 15000);
        c.connect();
        return { ok: true, stage: "bridge-back" };
      }
      const row = health ? myEngineRow(health) : c.healthRow;
      if (row && (row.state === "starting" || row.starting === true)) { showRecoveryText(TEXT_STARTING); return { ok: false, stage: "starting" }; }
      Object.assign(c, { recoveryPending: true, recoveryReason: reason, retryAttempt: 0, restoreTriedFor: null });
      clearTimeout(c.retryTimer);
      c.retryTimer = null;
      c.watchdog.restartClock();
      c.watchdog.markFired();
      showRecoveryText(text);
      c.connect();
      return { ok: true, stage: "reconnect", engine: row?.id ?? null, reason };
    } finally { c.recovering = false; }
  }
  c.recover = recoverColumn;

  function watchdogTick() {
    c.watchdogTimer = null;
    if (c.released) return;
    const wd = c.watchdog.state(), now = Date.now(), sseSilentMs = wd.lastDataAt ? Math.max(0, now - wd.lastDataAt) : 0;
    const transportSilentMs = wd.lastTransportAt ? Math.max(0, now - wd.lastTransportAt) : sseSilentMs;
    const verdict = evaluateTransport({ streamingFromHealth: isBusyState(c.healthRow?.state), bridgeSilentMs: c.healthRow?.silentMs, sseSilentMs, transportSilentMs, sseSilentThresholdMs: wd.idleMs });
    const nextTick = (reason, bump = 0) => { c.watchdogDebug = { fired: c.watchdogDebug.fired + bump, lastSilentMs: sseSilentMs, lastReason: reason }; c.watchdogTimer = setTimeout(watchdogTick, 2000); };
    if (verdict.mode === "bridge" && transportSilentMs <= wd.idleMs) return nextTick("none");
    if (verdict.mode === "none" || c.recoveryPending || c.recovering) return nextTick(verdict.mode);
    if (!c.watchdog.evaluate({ streaming: true, at: now }).due) return nextTick(`${verdict.mode}:cooldown`);
    c.watchdog.markFired();
    nextTick(verdict.mode, 1);
    void recoverColumn({ reason: verdict.mode === "bridge" ? "watchdog-bridge" : "watchdog", text: verdict.mode === "bridge" ? TEXT_ENGINE_MAYBE_STALLED : TEXT_RECONNECT });
  }

  const startWatchdog = () => { if (c.watchdogTimer == null) { c.watchdog.restartClock(); c.watchdogTimer = setTimeout(watchdogTick, 2000); } };
  const stopWatchdog = () => { clearTimeout(c.watchdogTimer); clearTimeout(c.recoveryClearTimer); c.watchdogTimer = c.recoveryClearTimer = null; c.recoveryPending = false; c.recoveryReason = ""; };

  c.watchdogDebugState = () => {
    const wd = c.watchdog.state(), now = Date.now(), silentMs = wd.lastDataAt ? now - wd.lastDataAt : 0;
    return {
      idleMs: wd.idleMs, cooldownMs: wd.cooldownMs, lastDataAt: wd.lastDataAt, lastTransportAt: wd.lastTransportAt,
      silentMs, transportSilentMs: wd.lastTransportAt ? now - wd.lastTransportAt : silentMs, fires: wd.fires,
      streaming: c.state === "streaming", recoveryPending: c.recoveryPending, recoveryText: c.recoveryText,
      bannerText: statusState.conn ? el.reconnectText.textContent : "", bannerVisible: statusState.conn,
      bridgeState: c.healthRow?.state ?? null, bridgeSilentMs: c.healthRow?.silentMs ?? null,
      bridgePending: c.healthRow?.pending ?? null, healthAgeMs: c.healthAt ? now - c.healthAt : null,
      lastEngineHealth: c.lastEngineHealth, ...c.watchdogDebug,
    };
  };

  c.setWatchdogIdleMs = (ms) => {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return c.watchdog.state();
    c.watchdog = createWatchdog({ idleMs: value, cooldownMs: Math.min(value, c.watchdog.cooldownMs) });
    c.watchdog.restartClock();
    return c.watchdog.state();
  };

  function scheduleReconnect() {
    const fast = [1000, 2000, 4000], delay = c.retryAttempt < fast.length ? fast[c.retryAttempt] : RECONNECT_SLOW_MS;
    c.retryAttempt += 1;
    setConnection(false, c.bridgeDownWaiting ? `后台服务未响应，正在等待…（第 ${c.retryAttempt} 次重连，${delay / 1000}s 后）` : c.retryAttempt <= fast.length ? `事件流断开：${delay / 1000}s 后第 ${c.retryAttempt} 次重连…` : `事件流断开：已重试 ${c.retryAttempt} 次，仍在后台重试（每 ${RECONNECT_SLOW_MS / 1000}s 一次，可用「重试」立即重连）…`);
    clearTimeout(c.retryTimer);
    c.retryTimer = setTimeout(() => { c.retryTimer = null; c.connect(); }, delay);
  }

  c.manualRetry = () => { if (!c.released) { c.retryAttempt = 0; c.restoreTriedFor = null; clearTimeout(c.retryTimer); c.retryTimer = null; clearRecoveryBanner(); c.connect(); } };

  function handleResume(frame) {
    if (frame.truncated === true) { c.lastResume = { ...frame }; c.needsAuthoritativeReload = c.truncatedNotice = true; return c.showNotice("断线期间部分输出未能补齐（超过缓冲上限）：本轮结束后会自动重新加载权威内容", true); }
    if (Number.isFinite(Number(frame.from)) && Number.isFinite(Number(frame.to)) && Number(frame.to) >= Number(frame.from)) c.needsAuthoritativeReload = true;
  }

  function onVisibilityChange() {
    if (!el.root.isConnected) return document.removeEventListener("visibilitychange", onVisibilityChange);
    if (document.visibilityState === "visible" && !c.released && c.es?.readyState !== 1 && (c.es || c.sessionPath)) c.manualRetry();
  }
  document.addEventListener("visibilitychange", onVisibilityChange);

  async function backfill() {
    if (!c.lastEntryId || !c.sessionPath || c.cwdPending) return;
    try {
      const res = await c.fetch(`/api/session/entries?since=${encodeURIComponent(c.lastEntryId)}`), data = await res.json();
      if (!res.ok) return;
      if (data.resync) return void (await c.openSession({ path: c.sessionPath, cwd: c.cwd }));
      const container = el.log.querySelector("[data-role=entries]");
      if (!container) return;
      const seen = new Set([...container.querySelectorAll("[data-entry-id]")].map((n) => n.dataset.entryId));
      let appended = 0;
      for (const entry of data.entries ?? []) {
        if (!entry?.id || seen.has(entry.id)) continue;
        noteToolMeta(c.sessionId || "live", entry);
        const node = renderEntry(entry, c.sessionId || "live");
        if (node) { container.appendChild(node); appended += 1; }
      }
      if (data.leafId) c.lastEntryId = data.leafId;
      if (appended) shell.toast(`补齐 ${appended} 条断线期间条目`);
    } catch (err) { console.warn("backfill failed", err); }
  }

  async function authoritativeReload(reason = "settled") {
    if (c.reloading) { c.reloadPending = true; return false; }
    if (!c.sessionPath || c.cwdPending) return false;
    c.reloading = true;
    c.needsAuthoritativeReload = false;
    const scrollBefore = el.log.scrollTop, wasPinned = c.pinned;
    try {
      const data = await c.postJson("/api/session/open", { path: c.sessionPath });
      if (!data) return false;
      Object.assign(c, { sessionId: data.sessionId ?? c.sessionId, bridgeSessionId: data.state?.sessionId ?? c.bridgeSessionId, lastEntryId: data.leafId ?? c.lastEntryId });
      renderSession(data, { restoreScroll: false });
      if (data.attach === "attached") c.setAttachState("attached");
      if (c.truncatedNotice) { c.truncatedNotice = false; c.showNotice("已按会话文件重新加载（断线期间仍有输出未能补齐）"); }
      el.sessionMeta.textContent = `${String(c.sessionId || "?").slice(0, 8)} · ${c.cwd} · ${data.entries?.length ?? 0} 条条目`;
      if (wasPinned) pinToBottom(); else { el.log.scrollTop = scrollBefore; syncPinned(); }
      c.refreshStats();
      return true;
    } catch (err) { c.needsAuthoritativeReload = true; console.warn(`authoritative reload failed (${reason})`, err); return false; }
    finally { c.reloading = false; if (c.reloadPending) { c.reloadPending = false; void authoritativeReload(`${reason}:pending`); } }
  }
  c.authoritativeReload = authoritativeReload;

  // ============================ Reconnect Restore & SSE Connect ============================
  const needsRestore = () => Boolean(
    c.sessionPath && !c.released && !c.cwdPending && !c.engineRestarting && !c.restoreInflight
    && c.attachState !== "viewing"
    && (!c.bridgeSessionId || !c.sessionId || String(c.bridgeSessionId) !== String(c.sessionId))
  );
  c.needsRestore = needsRestore;

  function maybeAutoRestore(reason) {
    if (c.cwdPending || c.engineRestarting || (c.branchSwitching || 0) > 0 || !needsRestore() || c.restoreTriedFor === c.sessionPath || ["starting", "not_started", "streaming", "compacting"].includes(c.state)) return false;
    c.restoreTriedFor = c.sessionPath;
    c.restoreAttempts += 1;
    void restoreSession(reason);
    return true;
  }
  c.maybeAutoRestore = maybeAutoRestore;
  c.beginBranch = () => { c.branchSwitching = (c.branchSwitching || 0) + 1; };
  c.endBranch = () => { c.branchSwitching = Math.max(0, (c.branchSwitching || 0) - 1); };

  function markRestored(text) {
    c.restoredMark = text || "";
    if (!el.sessionBar) return;
    let tag = el.sessionBar.querySelector("[data-role=restored]");
    if (!c.restoredMark) return tag?.remove();
    if (!tag) { tag = mk("span", "restored", null, { dataset: { role: "restored" } }); el.sessionMeta?.after(tag); }
    tag.textContent = c.restoredMark;
    tag.title = "引擎被空闲回收后，已按上次的会话文件重新接管（模型/思考级别已跟回）";
  }
  c.markRestored = markRestored;

  async function restoreSession(reason = "reconnect") {
    if (!c.sessionPath || c.released) return null;
    if (c.restoreInflight) return c.restoreInflight;
    const { sessionPath: path, cwd } = c;
    const task = (async () => {
      try {
        const data = await c.openSession({ path, cwd });
        if (!data) { c.showNotice("会话恢复失败：未能重新接管上次的会话（点上方「重试接管」或刷新页面）", true); setConnection(false, "会话未接管：点「重试」重新接管"); return null; }
        c.restorePrefsPending = data.attach !== "attached";
        if (data.attach === "attached") await applyWanted();
        markRestored("已恢复上次会话");
        if (data.attach === "attached") shell.toast("已恢复上次会话（引擎已重新接管）", "info");
        return data;
      } catch (err) { c.showNotice(`会话恢复失败：${err.message}（点上方「重试接管」或刷新页面）`, true); setConnection(false, "会话未接管：点「重试」重新接管"); return null; }
    })();
    c.restoreInflight = task;
    try { return await task; }
    finally { if (c.restoreInflight === task) c.restoreInflight = null; }
  }
  c.restoreSession = restoreSession;

  async function applyWanted() {
    if (c.applyingWanted || (!c.wantModel && !c.wantThinking)) return;
    c.applyingWanted = true;
    try {
      const st = c.lastSessionState ?? {};
      const engineModel = st.model?.provider && st.model?.id ? `${st.model.provider}/${st.model.id}` : null;
      if (c.wantModel && c.wantModel !== engineModel) {
        const [provider, ...rest] = String(c.wantModel).split("/");
        const modelId = rest.join("/");
        if (provider && modelId) {
          try {
            const data = await c.postJson("/api/model", { provider, modelId });
            applySessionState(data?.state);
            rememberWanted(data?.state);
          } catch (err) {
            const unavailable = err.status === 404 || err.status === 400;
            if (unavailable) shell.modelUnavailable?.(c, c.wantModel, err);
            c.showNotice(`${unavailable ? "该模型不可用" : "模型未跟回"}：${c.wantModel}${err.message ? `（${err.message}）` : ""}`, true);
          }
        }
      }
      if (c.wantThinking && c.wantThinking !== (c.lastSessionState?.thinkingLevel ?? c.thinkingLevel)) {
        try {
          const data = await c.postJson("/api/thinking", { level: c.wantThinking });
          applySessionState(data?.state);
          rememberWanted(data?.state);
        } catch (err) { c.showNotice(`思考级别未跟回：${c.wantThinking}（${err.message}）`, true); }
      }
    } finally { c.applyingWanted = false; }
  }
  c.applyWanted = applyWanted;

  c.restoreDebug = () => ({
    sessionPath: c.sessionPath, sessionId: c.sessionId, bridgeSessionId: c.bridgeSessionId,
    wantModel: c.wantModel, wantThinking: c.wantThinking, attachState: c.attachState,
    restoreInflight: Boolean(c.restoreInflight), restoreTriedFor: c.restoreTriedFor,
    restoreAttempts: c.restoreAttempts, restoredMark: c.restoredMark ?? "", notice: el.notice?.textContent || "",
  });

  c.connect = () => {
    if (c.released) return null;
    startWatchdog();
    try { c.es?.close(); } catch {}
    const since = Number.isFinite(c.lastSeq) ? `&since=${c.lastSeq}` : "";
    c.bridgeSessionId = null;
    const es = new EventSource(`/api/events?client=${encodeURIComponent(clientId)}&tab=${encodeURIComponent(shell.tabId ?? "")}${since}`);
    c.es = es;
    const noteTransportAlive = () => c.watchdog.noteTransport();

    es.addEventListener("ping", () => { if (c.es === es) noteTransportAlive(); });

    es.onopen = () => {
      if (c.es !== es) return;
      noteTransportAlive();
      c.retryAttempt = 0;
      c.bridgeDownWaiting = false;
      if (c.recoveryReason !== "stalled") {
        c.recoveryPending = false;
        if (c.recoveryReason !== "watchdog") { c.recoveryReason = c.recoveryText = ""; setConnection(true, ""); }
      }
      backfill();
      c.restoreCheckPending = true;
      clearTimeout(c.restoreCheckTimer);
      c.restoreCheckTimer = setTimeout(() => {
        if (!c.restoreCheckPending) return;
        c.restoreCheckPending = false;
        maybeAutoRestore("reconnect-snapshot-timeout");
      }, 1500);
    };

    es.onerror = () => { try { es.close(); } catch {} if (c.es === es) scheduleReconnect(); };

    c.applyFrame = (frame) => {
      if (!frame || typeof frame !== "object") return;
      if (Number.isFinite(frame.seq)) c.lastSeq = frame.seq;
      if (isDataFrame(frame)) markEngineData();
      if (frame.type === "engine_health") return handleEngineHealth(frame);
      if (frame.type === "resume") return handleResume(frame);
      if (frame.type === "bridge_state") {
        c.engineRestarting = frame.restarting === true;
        if (frame.session && "sessionId" in frame.session) c.bridgeSessionId = frame.session.sessionId ?? null;
        if (Number.isInteger(frame.pi?.pid)) {
          if (c.enginePid != null && frame.pi.pid !== c.enginePid) clearExtStatuses();
          c.enginePid = frame.pi.pid;
        }
        c.paintStatus(frame.pi, frame.from, frame.to, frame.session);
        if (c.recoveryReason === "watchdog") { c.recoveryPending = false; c.recoveryReason = ""; showTransientText(TEXT_RECONNECT, 2000); }
        if (c.restoreCheckPending) { c.restoreCheckPending = false; clearTimeout(c.restoreCheckTimer); c.restoreCheckTimer = null; }
        maybeAutoRestore("bridge-state");
        const st = frame.pi?.state ?? frame.to ?? null;
        if (c.needsAuthoritativeReload && st && !isBusyState(st)) void authoritativeReload("reconnect-idle");
        return;
      }
      if (frame.type === "session_model_fallback") {
        if (frame.sessionFile && c.sessionPath && !samePath(frame.sessionFile, c.sessionPath)) return;
        const expected = frame.expected ?? null;
        const actual = frame.actual ?? null;
        c.modelFallback = {
          expected,
          actual,
          reason: frame.reason ?? "",
          message: frame.message ?? "",
          sessionFile: frame.sessionFile ?? c.sessionPath ?? null,
        };
        if (expected?.provider && expected?.id) c.wantModel = `${expected.provider}/${expected.id}`;
        if (actual) applySessionState({ model: actual });
        renderModelFallbackBanner();
        return;
      }
      if (frame.type === "session_attached") {
        if (!c.sessionPath) {
          if (frame.sessionId) c.bridgeSessionId = frame.sessionId;
          if (frame.sessionFile) c.bridgeDriftFile = frame.sessionFile;
          return;
        }
        if (frame.sessionFile && !samePath(frame.sessionFile, c.sessionPath)) {
          if (frame.sessionId) c.bridgeSessionId = frame.sessionId;
          return;
        }
        c.bridgeDriftFile = null;
        c.sessionId = frame.sessionId ?? c.sessionId;
        if (frame.sessionId) c.bridgeSessionId = frame.sessionId;
        c.lastEntryId = frame.leafId ?? c.lastEntryId;
        c.restoreTriedFor = c.sessionPath;
        c.setAttachState("attached");
        if (frame.model) {
          const exp = c.modelFallback?.expected;
          if (exp?.provider && exp?.id && frame.model.provider === exp.provider && frame.model.id === exp.id) {
            c.clearModelFallback();
          }
          applySessionState({ model: frame.model });
        }
        c.refreshStats();
        shell.refreshChanges();
        shell.syncHeaderFromSession?.(c, { delay: 0, force: true });
        if ((frame.restored === true || c.restorePrefsPending) && !c.modelFallback && frame.modelFallback !== true) {
          c.restorePrefsPending = false;
          void applyWanted();
        } else {
          c.restorePrefsPending = false;
        }
        if (frame.restored === true) markRestored("已恢复上次会话");
        shell.toast(frame.restored ? "已恢复上次会话，可以继续发送" : `接管完成（${frame.ms}ms），现在可以发送`);
        return void shell.list.load();
      }
      if (frame.type === "session_attach_failed") {
        const targetFile = c.sessionPath || c.attachSessionRef?.path || null;
        if (targetFile && frame.sessionFile && !samePath(frame.sessionFile, targetFile)) return;
        const cwdMissing = /项目目录已移动或删除/.test(String(frame.reason || ""));
        c.setAttachState("failed", cwdMissing ? `接管失败（${frame.code}）：项目目录已移动或删除 — 仍可只读浏览，点「重定位目录…」迁移会话` : `接管失败（${frame.code}）：${frame.reason || ""} — 仍可只读浏览，点「重试接管」`, { cwdMissing });
        if (cwdMissing) void shell.list?.load?.(undefined, { silent: true });
        return;
      }
      if (frame.type === "turn_changes") { if (Number.isInteger(frame.turn)) c.lastTurn = frame.turn; if (frame.phase !== "start") shell.refreshChanges?.(); return; }
      if (frame.type === "resync") { if (c.sessionPath && !c.cwdPending) c.openSession({ path: c.sessionPath, cwd: c.cwd }); return; }
      if (frame.type === "extension_ui_request") return c.handleExtRequest(frame);
      if (frame.type === "rpc_reconciled") {
        if (frame.ok === true) { if (/504|超时/.test(String(el.notice?.textContent ?? ""))) c.showNotice(""); c.refreshStats?.(); shell.syncHeaderFromSession?.(c, { delay: 0 }); }
        return;
      }
      if (frame.type === "compaction_start") {
        c.state = "compacting";
        if (c.streamStartedAt == null) c.streamStartedAt = Date.now();
        c._compactingNotice = true;
        c.showNotice("正在压缩上下文…可随时点「中止」或按 Esc 取消", "info");
        applyComposerState();
        shell.columnUpdated(c);
        const { changed } = c.transcript.apply(frame);
        flushLivePaint();
        paintLive(c.transcript.items, changed);
        return;
      }
      if (frame.type === "compaction_end") {
        if (c._compactingNotice) {
          c._compactingNotice = false;
          c.showNotice("");
        }
        if (frame.aborted === true) {
          shell.toast?.("已中止上下文压缩", "info");
        } else if (frame.errorMessage) {
          c.showNotice(`上下文压缩失败：${frame.errorMessage}`, true);
        } else {
          shell.toast?.("上下文压缩完成", "info");
          c.refreshStats?.();
        }
        if (c.state === "compacting") {
          c.state = c.lastSessionState?.isStreaming ? "streaming" : "idle";
          if (!isBusyState(c.state)) c.streamStartedAt = null;
          applyComposerState();
          shell.columnUpdated(c);
        }
        const { changed } = c.transcript.apply(frame);
        flushLivePaint();
        paintLive(c.transcript.items, changed);
        return;
      }
      if (frame.type === "message_update" && frame.assistantMessageEvent?.type === "text_delta") { c.deltaCount += 1; if (c.firstDeltaAt == null) c.firstDeltaAt = performance.now(); }
      if (frame.type === "message_end" && richifyMessage(frame.message)) { c.transcript.apply(frame); return; }
      const { changed } = c.transcript.apply(frame);
      if (frame.type === "message_update" && changed.length && changed.every((it) => c.liveView.has(it.key))) scheduleLivePaint(changed);
      else { flushLivePaint(); paintLive(c.transcript.items, changed); }
      if (frame.type === "agent_settled") {
        flushLivePaint();
        c.refreshStats();
        shell.refreshChanges();
        c.deltaCount = 0;
        c.firstDeltaAt = null;
        clearPlanSkeleton();
        for (const card of c.planCards.values()) if (card.el.isConnected) void refreshPlanCard(card);
        void shell.list.load().then(() => c.refreshTitle());
        void authoritativeReload(c.needsAuthoritativeReload ? "agent_settled" : "agent_settled-order");
      }
    };

    es.onmessage = (ev) => { let frame; try { frame = JSON.parse(ev.data); } catch { return; } if (c.es === es) { noteTransportAlive(); c.applyFrame(frame); } };
    return es;
  };

  c.scheduleReconnect = scheduleReconnect;
  c.disconnect = () => {
    flushLivePaint();
    clearTimeout(c.retryTimer);
    clearTimeout(c.restoreCheckTimer);
    stopWatchdog();
    stopDurationTicker();
    c.retryTimer = c.restoreCheckTimer = c.bridgeSessionId = null;
    c.restoreCheckPending = false;
    try { c.es?.close(); } catch {}
    c.es = null;
  };
  c.markReleased = (text = "已释放（重新打开会话可恢复）") => {
    c.released = true;
    c.disconnect();
    c.state = "released";
    c.streamStartedAt = c.enginePid = null;
    clearExtStatuses();
    c.setAttachState("idle");
    c.showNotice(text, "warning");
    applyComposerState();
    shell.columnUpdated(c);
  };
  c.setClientId = (next) => { if (next && next !== clientId) { clientId = c.clientId = next; el.root.dataset.client = next; } };

  // ============================ Extension UI & Attachments ============================
  const clearExtStatuses = () => { c.extStatuses.clear(); c.extStatus = ""; };

  c.handleExtRequest = (req) => {
    const method = req?.method;
    if (method === "notify") return shell.toast(req.message || "", req.notifyType || "info");
    if (method === "setStatus") {
      const sk = typeof req.statusKey === "string" && req.statusKey ? req.statusKey : "default";
      const text = typeof req.statusText === "string" ? req.statusText.replace(/\u001b\[[0-9;]*m/g, "").trim() : "";
      if (text) c.extStatuses.set(sk, text); else c.extStatuses.delete(sk);
      c.extStatus = [...c.extStatuses.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v).filter(Boolean).join(" · ");
      return shell.columnUpdated(c);
    }
    if (method === "setWidget") {
      const lines = Array.isArray(req.widgetLines) ? req.widgetLines : Array.isArray(req.lines) ? req.lines : [];
      c.widgetLines = lines;
      el.widget.textContent = lines.join("\n");
      el.widget.hidden = lines.length === 0;
      return;
    }
    if (method === "select" || method === "confirm" || method === "input" || method === "editor") return c.extStack.push(req);
    if (method === "setTitle") {
      const next = typeof req.title === "string" ? req.title.trim() : "";
      if (!c.extStack || !el.title || !next) return console.debug("[ext] setTitle 已忽略", { key: c.key, hasHead: !!el.title, hasStack: !!c.extStack, title: req.title });
      c.title = next;
      c.titleFromExt = true;
      el.title.textContent = next;
      el.title.title = `${next}${c.sessionId ? ` · ${String(c.sessionId).slice(0, 8)}` : ""}`;
      return;
    }
    if (method === "set_editor_text" && el.input) {
      const text = typeof req.text === "string" ? req.text : "", cur = String(el.input.value ?? "");
      if (!cur) el.input.value = text;
      else { el.input.value = `${cur}${text}`; shell.toast("扩展已追加文本到输入框", "info"); }
      try { el.input.setSelectionRange(el.input.value.length, el.input.value.length); } catch {}
      el.input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => { const s = String(r.result || ""), i = s.indexOf(","); resolve({ data: i >= 0 ? s.slice(i + 1) : s, mimeType: file.type || "application/octet-stream" }); };
      r.onerror = () => reject(r.error || new Error("读取图片失败"));
      r.readAsDataURL(file);
    });
  }

  async function readTextFile(file) {
    if (file.size > 200 * 1024) throw new Error(`文件超过 200KB（${file.size} 字节）：${file.name}`);
    const text = await file.text();
    if (text.includes("\u0000")) throw new Error(`二进制文件不支持注入：${file.name}`);
    return { path: file.webkitRelativePath || file.name, text, size: file.size };
  }

  function paintAttachments() {
    el.attachBar.replaceChildren();
    el.attachBar.hidden = c.attachments.length === 0;
    c.attachments.forEach((att, i) => {
      const chip = mk("span", "chip", att.kind === "image" ? `图片 ${Math.round((att.data.length * 3) / 4 / 1024)}KB` : `${att.path} · ${Math.round(att.size / 1024)}KB`, { dataset: { role: "attachment", kind: att.kind } });
      const x = mkBtn(null, null, null, () => { c.attachments.splice(i, 1); paintAttachments(); }, { "aria-label": "移除附件" });
      x.appendChild(xIcon("close", { size: 12 }));
      chip.appendChild(x);
      el.attachBar.appendChild(chip);
    });
    shell.refreshToastLayout?.();
  }

  el.imageInput.addEventListener("change", async () => {
    for (const f of el.imageInput.files ?? []) {
      if (!f.type.startsWith("image/")) shell.toast?.(`不是图片文件：${f.name}`, "error");
      else try { c.attachments.push({ kind: "image", ...(await fileToBase64(f)) }); } catch (err) { shell.toast?.(err.message, "error"); }
    }
    el.imageInput.value = "";
    paintAttachments();
  });

  el.fileInput.addEventListener("change", async () => {
    for (const f of el.fileInput.files ?? []) try { c.attachments.push({ kind: "file", ...(await readTextFile(f)) }); } catch (err) { shell.toast?.(err.message, "error"); }
    el.fileInput.value = "";
    paintAttachments();
  });

  c.openFilePicker = () => {
    const input = mk("input", null, null, { type: "file", accept: "text/*,.md,.json,.jsonl,.txt,.js,.mjs,.ts,.py,.css,.html,.yml,.yaml" });
    input.addEventListener("change", async () => {
      if (!input.files?.[0]) return;
      try { c.attachments.push({ kind: "file", ...(await readTextFile(input.files[0])) }); paintAttachments(); } catch (err) { shell.toast?.(err.message, "error"); }
    });
    input.click();
  };

  const composeMessage = (text) => c.attachments.reduce((m, a) => (a.kind === "file" ? `${m}\n\n[File: ${a.path}]\n${a.text}` : m), text);

  // ============================ Send / Abort ============================
  async function ensureSessionIdentity() {
    if (c.cwdPending) {
      c.showNotice("正在切换目录并新建会话，请稍候再发送", true);
      return false;
    }
    if (!c.sessionId && !c.sessionPath && c.bridgeDriftFile) {
      c.showNotice("后端引擎已切到其他会话，为避免串台已拦截发送：请重新点「新会话」或点左侧列表刷新", true);
      return false;
    }
    if (c.attachState !== "attached") return true;
    let bridgeId = c.bridgeSessionId;
    if (!bridgeId && c.sessionPath) {
      const data = await restoreSession("identity");
      bridgeId = c.bridgeSessionId;
      if (!data || !bridgeId || c.attachState !== "attached") {
        c.showNotice("未能确认当前会话，请刷新或重试接管（避免把消息发进空会话）", true);
        setConnection(false, "未能确认当前会话：点「重试」重新接管");
        return false;
      }
    }
    if (!bridgeId || !c.sessionId || String(bridgeId) === String(c.sessionId)) return true;
    if (!c.sessionPath) { c.showNotice("引擎已在另一个会话上：先重新打开这条会话再发送", true); return false; }
    if (!(await c.openSession({ path: c.sessionPath, cwd: c.cwd }))) { c.showNotice("引擎已在另一个会话上，重新打开本会话失败：暂不发送（避免发进空会话）", true); return false; }
    return true;
  }
  c.ensureSessionIdentity = ensureSessionIdentity;

  function dropLocalBubble(item) {
    if (!item) return;
    flushLivePaint();
    const idx = c.transcript.items.indexOf(item);
    if (idx >= 0) c.transcript.items.splice(idx, 1);
    c.liveView.get(item.key)?.remove();
    c.liveView.delete(item.key);
  }

  async function sendMessage(message, { images = [], streamingBehavior, identityChecked = false, onBusyReject = null, onUnsent = null } = {}) {
    if (!identityChecked && !(await ensureSessionIdentity())) return false;
    const bubble = c.transcript.addUser(message), startedAt = performance.now();
    flushLivePaint();
    paintLive(c.transcript.items, null, true);
    c.showNotice("");
    const body = { message, ...(images.length ? { images } : {}), ...(streamingBehavior ? { streamingBehavior } : {}) };
    const deliver = async () => {
      const data = await c.postJson("/api/prompt", body);
      if (data?.handled === true) { dropLocalBubble(bubble); await renderBuiltinResult(data, { message, startedAt }); return true; }
      console.info(`[pi-shell] disposition = ${data?.disposition}`);
      return true;
    };
    try { return await deliver(); }
    catch (err) {
      if (err.status === 409 && (err.payload?.error?.code === "COMPACTING" || err.code === "COMPACTING")) { dropLocalBubble(bubble); onBusyReject?.(); shell.toast?.("正在压缩上下文，请稍候完成或点「中止」取消", "warning"); return false; }
      if (err.status === 409 && err.payload?.code === "COMMAND_BUSY") { dropLocalBubble(bubble); onBusyReject?.(); shell.toast?.(err.payload?.message || "正在跑，先中止再执行这条命令", "warning"); return false; }
      if (err.status === 504) { c.showNotice(shell.modalOpen() ? "扩展命令正在等待你的输入（回执超时属预期，对话框仍在）" : "命令回执超时（504）：pi 可能仍在处理，请不要重复发送；等待事件流更新。", true); return true; }
      if (err.status === 503) { c.showNotice("pi 未就绪（503）：正在重启或已停止。", true); return false; }
      if (isModelNotFoundError(err) && shell.isUnloadedModel?.(c, c.model)) {
        if (await shell.restartForUnloadedModel?.(c, c.model)) {
          try { return await deliver(); } catch (retryErr) { c.showNotice(`重启后重发仍失败：${retryErr.message}`, true); return false; }
        }
        dropLocalBubble(bubble);
        onUnsent?.();
        shell.modelUnavailable?.(c, c.model, err);
        c.showNotice(`模型未加载（引擎回：${err.message}）：内容已退回输入框`, true);
        return false;
      }
      c.showNotice(err.message, true);
      return false;
    }
  }

  c.submitPrompt = async (streamingBehavior) => {
    endEditState();
    const text = el.input.value.trim(), images = c.attachments.filter((a) => a.kind === "image").map((a) => ({ type: "image", data: a.data, mimeType: a.mimeType }));
    if ((!text && !images.length) || !(await ensureSessionIdentity())) return;
    if (c.modelFallback) {
      const expLabel = formatModelPair(c.modelFallback.expected, "原模型");
      const actLabel = formatModelPair(c.modelFallback.actual ?? c.lastSessionState?.model, c.model || "当前回退模型");
      const ok = await shell.confirm?.(
        `当前会话未能恢复原模型（${expLabel}），已回退到「${actLabel}」。继续发送将使用当前回退模型运行本轮对话。`,
        { title: "模型已回退，确认继续发送？", confirmText: "继续发送", cancelText: "去选模型" },
      );
      if (!ok) {
        shell.focusModelPicker?.(c);
        return;
      }
      c.clearModelFallback();
    }
    const message = composeMessage(text), typed = el.input.value;
    const submitSid = c.sessionId;
    el.input.value = "";
    autoGrowInput();
    c.attachments.length = 0;
    paintAttachments();
    notePlanModeFromText(message);
    const restore = () => {
      el.input.value = typed;
      autoGrowInput();
      if (typed) writeStorage(draftKey(submitSid), typed);
      el.input.focus();
      el.input.setSelectionRange(typed.length, typed.length);
    };
    const sent = await sendMessage(message, { images, streamingBehavior, identityChecked: true, onBusyReject: restore, onUnsent: restore });
    if (sent) clearDraft(submitSid);
  };

  c.abort = async () => {
    const compacting = c.state === "compacting";
    if (!compacting) {
      try {
        const cleared = await c.postJson("/api/clear-queue"), restored = [...(cleared?.steering ?? []), ...(cleared?.followUp ?? [])].join("\n");
        if (restored) { el.input.value = [el.input.value, restored].filter(Boolean).join("\n"); autoGrowInput(); shell.toast("已清空队列并把内容放回输入框"); }
      } catch (err) { console.warn("clear_queue failed", err); }
    }
    try {
      await c.postJson("/api/abort");
      shell.toast?.(compacting ? "已发送中止压缩请求" : "已中止（pi 会执行完队列里剩余的已排队消息）", "info");
    } catch (err) { shell.toast?.(`中止失败：${err.message}`, "error"); }
  };

  el.form.addEventListener("submit", (ev) => { ev.preventDefault(); c.submitPrompt(effectiveStreamingBehavior()); });

  // ============================ User Message Actions ============================
  const userActions = new WeakMap();
  let editState = null;
  function actionBlockReason() { return c.released || !(c.attachState === "attached" || c.attachState === "idle") ? "会话未接管" : isBusyState() ? "正在跑，先中止" : ""; }
  function actionButton(kind, label, iconName) { const b = mkBtn(`msg-act msg-act-${kind}`, null, `msg-${kind}`, null, { "aria-label": label, title: label }); b.appendChild(xIcon(iconName)); return b; }

  function syncUserActionState(node) {
    const reason = actionBlockReason(), attachNote = userActions.get(node)?.attachments ? "（附件不随重发）" : "";
    for (const btn of node.querySelectorAll('[data-role="msg-resend"], [data-role="msg-edit"]')) {
      const base = btn.dataset.role === "msg-resend" ? "重发这条消息" : "编辑并重发这条消息";
      if (reason || btn.dataset.busy === "1") btn.setAttribute("aria-disabled", "true"); else btn.removeAttribute("aria-disabled");
      btn.title = reason ? `${base}${attachNote} · ${reason}` : `${base}${attachNote}`;
    }
  }

  function syncAllUserActions() { if (el.log) for (const n of el.log.querySelectorAll('[data-user-actions="1"]')) syncUserActionState(n); }

  function decorateUserActions(node, { text, entryId = null, attachments = 0 } = {}) {
    const raw = String(text ?? "");
    if (!node || node.dataset.userActions === "1" || !raw.trim()) return;
    node.dataset.userActions = "1";
    userActions.set(node, { text: raw, entryId: entryId ?? null, attachments: Number(attachments) || 0 });
    (node.querySelector(".entry-head, .msg-label") || node).appendChild(box("div", "msg-actions", [actionButton("resend", "重发这条消息", "resend"), actionButton("edit", "编辑并重发这条消息", "edit")], { dataset: { role: "msg-actions" } }));
    syncUserActionState(node);
  }

  function decorateUserMessage(node, entry) {
    const msg = entry?.message ?? {};
    if (node && msg.role === "user") decorateUserActions(node, { text: userMessageText(msg), entryId: entry?.id ?? null, attachments: Array.isArray(msg.content) ? msg.content.filter((b) => b?.type === "image").length : 0 });
  }

  function beginEdit(node, entity, { prevValue, ordinal }) {
    editState = { prevValue, node, text: entity.text };
    el.input.value = entity.text;
    autoGrowInput();
    el.input.focus();
    el.input.setSelectionRange(entity.text.length, entity.text.length);
    if (el.editBar) { el.editBar.hidden = false; if (el.editBarText) el.editBarText.textContent = `正在编辑第 ${ordinal} 条消息 · Esc 取消编辑`; }
  }

  function endEditState({ restore = false } = {}) {
    if (!editState) return false;
    if (restore) { el.input.value = editState.prevValue; autoGrowInput(); el.input.setSelectionRange(el.input.value.length, el.input.value.length); }
    editState = null;
    if (el.editBar) el.editBar.hidden = true;
    return true;
  }

  c.isEditing = () => Boolean(editState);
  c.cancelEdit = () => endEditState({ restore: true });

  function setNodeBusy(node, btn, busy) {
    if (!node) return;
    if (busy) node.dataset.busy = "1"; else delete node.dataset.busy;
    if (btn) { btn.dataset.busy = busy ? "1" : ""; btn.classList.toggle("is-loading", busy); }
    syncUserActionState(node);
  }

  async function resendUserMessage(node, btn) {
    const entity = userActions.get(node);
    if (!entity) return;
    setNodeBusy(node, btn, true);
    const startedAt = performance.now();
    const staged = c.attachments;
    c.attachments = [];
    try {
      el.input.value = entity.text;
      el.input.focus();
      el.input.setSelectionRange(entity.text.length, entity.text.length);
      await c.submitPrompt();
    } catch (err) { shell.toast?.(`重发失败：${err.message}`, "error"); }
    finally {
      c.attachments = staged;
      paintAttachments();
      setTimeout(() => setNodeBusy(node, btn, false), Math.max(0, 800 - (performance.now() - startedAt)));
    }
  }

  async function editUserMessage(node) {
    const entity = userActions.get(node);
    if (!entity) return;
    const prevValue = String(el.input.value ?? "");
    const nodes = el.log ? [...el.log.querySelectorAll('[data-user-actions="1"]')] : [];
    const ordinal = Math.max(1, nodes.indexOf(node) + 1);
    if (nodes.length && nodes[nodes.length - 1] !== node) {
      const forkable = entity.entryId && !String(entity.entryId).startsWith("live-");
      const res = forkable ? await shell.forkAt?.(entity.entryId, c) : { ok: false, reason: "这条消息还没有落盘条目 id" };
      beginEdit(node, entity, { prevValue, ordinal });
      if (res?.ok) shell.toast?.("已从这条重新开始（旧分支保留在树里）", "info");
      else shell.toast?.(`无法从这条重新开始（${res?.cancelled ? "扩展取消了 fork" : res?.reason || "fork 失败"}）：已只把原文回填到输入框，发送即追加到当前分支`, "warning");
      return;
    }
    beginEdit(node, entity, { prevValue, ordinal });
  }

  el.log.addEventListener("click", (ev) => {
    const btn = ev.target.closest?.('[data-role="msg-resend"], [data-role="msg-edit"]');
    const node = btn?.closest('[data-user-actions="1"]');
    if (!btn || !node) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (btn.dataset.busy === "1" || node.dataset.busy === "1" || actionBlockReason()) return;
    if (btn.dataset.role === "msg-resend") void resendUserMessage(node, btn);
    else void editUserMessage(node);
  });

  // ============================ Builtin Command Result Cards ============================
  const resultCards = [], resultTimers = new Map();
  function clearResultCards() { for (const card of [...resultCards]) dismissResultCard(card); }
  const slashName = (message) => (/^\s*\/(\S+)/.exec(String(message ?? ""))?.[1] ?? "");
  const fmtCmdElapsed = (ms) => (Number.isFinite(Number(ms)) && Number(ms) >= 0 ? fmtDuration(Number(ms)) : "");

  function restoreResultCards(sessionId = null) {
    if (!resultCards.length) return;
    const want = sessionId == null ? "" : String(sessionId);
    for (let i = resultCards.length - 1; i >= 0; i -= 1) if (String(resultCards[i].dataset.session || "") !== want) { resultCards[i].remove(); resultCards.splice(i, 1); }
    for (const card of resultCards) el.log.appendChild(card);
  }

  function dismissResultCard(card) {
    if (!card) return;
    const t = resultTimers.get(card);
    if (t) { clearTimeout(t.id); resultTimers.delete(card); }
    const idx = resultCards.indexOf(card);
    if (idx >= 0) resultCards.splice(idx, 1);
    card.remove();
  }

  function sessionStatsRows(result) {
    const rows = [], num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0), sid = result?.sessionId || c.sessionId;
    if (sid) rows.push({ k: "会话", v: String(sid).slice(0, 8) });
    if (c.model) rows.push({ k: "模型", v: c.model });
    const thinking = c.thinkingLevel || c.wantThinking;
    if (thinking) rows.push({ k: "思考", v: String(thinking) });
    const t = result?.tokens ?? {}, total = num(t.total) || num(t.input) + num(t.output);
    rows.push({ k: "tokens", v: `${total.toLocaleString()}（in ${num(t.input).toLocaleString()} / out ${num(t.output).toLocaleString()} / cacheR ${num(t.cacheRead).toLocaleString()} / cacheW ${num(t.cacheWrite).toLocaleString()}）` });
    if (result?.cost != null) rows.push({ k: "成本", v: fmtCost(result.cost) });
    const ctx = result?.contextUsage;
    if (ctx) rows.push({ k: "上下文", v: `${ctx.tokens == null ? "?" : `${Math.round(num(ctx.tokens) / 1000)}k`}${ctx.contextWindow ? `/${Math.round(ctx.contextWindow / 1000)}k` : ""}${ctx.percent != null ? `（${ctx.percent}%）` : ""}` });
    if ([result?.userMessages, result?.assistantMessages, result?.toolCalls].some((n) => typeof n === "number")) rows.push({ k: "条目", v: `${num(result.userMessages)} 问 / ${num(result.assistantMessages)} 答 / ${num(result.toolCalls)} 工具` });
    const file = result?.sessionFile || c.sessionPath;
    if (file) rows.push({ k: "路径", v: file });
    return rows;
  }

  function showResultCard({ name, kind = "rpc", rows = [], text = "", note = "", copy = "", path = "", ok = true, ms = null, copyLabel = "复制", sections = [], actions: extraActions = [], autoDismissMs = 0 }) {
    const dur = fmtCmdElapsed(ms);
    const card = mk("div", "cmd-result", null, { "aria-label": `命令结果 /${name}`, dataset: { role: "cmd-result", cmd: name || "", kind, session: c.sessionId ? String(c.sessionId) : "" } });
    const head = box("div", "cmd-res-head", [mk("span", ok ? "cmd-res-mark" : "cmd-res-mark is-fail", ok ? "✓" : "!"), mk("span", "cmd-res-title", `/${name}`, { dataset: { role: "cmd-result-title" } }), mk("span", "grow")]);
    if (dur) head.append(mk("span", "cmd-res-dur", dur, { dataset: { role: "cmd-result-dur" } }));
    head.append(mkBtn("cmd-res-close", "×", "cmd-result-close", () => dismissResultCard(card), { "aria-label": "关闭", title: "关闭" }));
    const body = mk("div", "cmd-res-body", null, { dataset: { role: "cmd-result-body" } });
    if (text) body.append(mk("pre", "cmd-res-pre", text.length > RESULT_MAX_TEXT ? `${text.slice(0, RESULT_MAX_TEXT)}\n…（已截断，共 ${text.length} 字）` : text));
    for (const sec of sections) {
      const all = Array.isArray(sec.lines) ? sec.lines.join("\n") : "";
      const fold = box("details", "cmd-res-sec", [mk("summary", "cmd-res-sec-title", sec.title), mk("pre", "cmd-res-pre", all.length > RESULT_MAX_TEXT ? `${all.slice(0, RESULT_MAX_TEXT)}\n…（已截断）` : all || "（这个版本段没有条目）")]);
      fold.open = sec.open === true || (sections[0] === sec && sec.open !== false);
      body.append(fold);
    }
    for (const row of rows) body.append(box("div", "cmd-res-row", [mk("span", "cmd-res-k", row.k), mk("span", "cmd-res-v", row.v, { title: row.v })]));
    if (!body.childNodes.length) body.append(box("div", "cmd-res-row", [mk("span", "cmd-res-k", "结果"), mk("span", "cmd-res-v", note || "已完成（该命令没有返回数据）")]));
    card.append(head, body);
    if (note && (text || rows.length || sections.length)) card.append(mk("div", "cmd-res-note", note));
    const actions = mk("div", "cmd-res-actions");
    if (copy) actions.append(mkBtn("cmd-res-btn", copyLabel, "cmd-result-copy", async () => { const done = await copyText(copy); shell.toast(done ? "已复制" : "复制失败：请选中后手动复制", done ? "info" : "error"); }));
    if (path) actions.append(mkBtn("cmd-res-btn", "打开路径", "cmd-result-open", async () => { if ((await shell.openPath?.(path)) === true) return; const done = await copyText(path); shell.toast(done ? "路径已复制（未打开文件面板）" : "复制失败：请手动复制路径", done ? "info" : "error"); }));
    for (const a of extraActions) actions.append(mkBtn("cmd-res-btn", a.label, a.role || "cmd-result-action", () => a.run?.()));
    if (actions.childNodes.length) card.append(actions);
    while (resultCards.length >= RESULT_MAX_CARDS) dismissResultCard(resultCards[0]);
    resultCards.push(card);
    ensureLiveContainer().appendChild(card);
    autoScrollIfPinned(true);
    if (Number.isFinite(autoDismissMs) && autoDismissMs > 0) {
      const entry = { id: setTimeout(() => dismissResultCard(card), autoDismissMs), left: autoDismissMs, since: Date.now() };
      resultTimers.set(card, entry);
      card.addEventListener("mouseenter", () => { if (entry.id) { clearTimeout(entry.id); entry.id = 0; entry.left = Math.max(0, entry.left - (Date.now() - entry.since)); } });
      card.addEventListener("mouseleave", () => { if (!entry.id) { entry.since = Date.now(); if (entry.left <= 0) dismissResultCard(card); else entry.id = setTimeout(() => dismissResultCard(card), entry.left); } });
    }
    return card;
  }

  async function renderBuiltinResult(data, { message, startedAt }) {
    const name = slashName(message) || String(data?.command || data?.action || ""), bridgeMs = Number(data?.result?.ms);
    const ms = Number.isFinite(bridgeMs) && bridgeMs >= 0 ? bridgeMs : Math.round(performance.now() - startedAt), result = data?.result ?? null;
    if (data?.kind === "rpc") {
      if (data.command === "get_session_stats") return showResultCard({ name, kind: "rpc", ms, rows: sessionStatsRows(result) });
      if (data.command === "export_html") { const file = typeof result?.path === "string" ? result.path : ""; return showResultCard({ name, kind: "rpc", ms, rows: file ? [{ k: "导出文件", v: file }] : [], note: file ? "会话已导出（HTML）：可用「打开路径」看文件" : "导出完成（服务未返回路径）", copy: file, path: file }); }
      if (data.command === "get_last_assistant_text") { const text = typeof result?.text === "string" && result.text ? result.text : ""; return showResultCard({ name, kind: "rpc", ms, ok: Boolean(text), text: text || "（没有可复制的回答：上一轮可能被中止，或只有工具调用）", copy: text }); }
      if (data.command === "set_session_name") return showResultCard({ name, kind: "rpc", ms, note: result ? "会话名已设置" : "已设置会话名（侧栏标题会同步刷新）" });
      const rows = result && typeof result === "object" ? jsonRows(result) : [];
      return showResultCard({ name, kind: "rpc", ms, rows, text: !rows.length && typeof result === "string" ? result : "", note: !rows.length && !result ? "已完成（该命令没有返回数据）" : "" });
    }
    if (data?.kind === "local") {
      const r = result ?? {};
      if (data.action === "restart") {
        const sess = c.sessionId ? String(c.sessionId).slice(0, 8) : c.sessionPath ? String(c.sessionPath).split(/[\\/]/).pop().replace(/\.jsonl$/i, "") : "（未落盘）";
        return showResultCard({ name, kind: "local", ms, autoDismissMs: 6000, rows: [{ k: "引擎 pid", v: r.pid == null ? "—" : String(r.pid) }, { k: "重启耗时", v: fmtCmdElapsed(r.ms) || "—" }, { k: "会话", v: sess }], note: "本列引擎已原地重启：会话 / 模型 / 思考级别 / MCP 名单全部保留（其它列不受影响）" });
      }
      if (data.action === "import") { const file = typeof r.sessionFile === "string" ? r.sessionFile : ""; return showResultCard({ name, kind: "local", ms, copy: file, path: file, rows: [{ k: "会话文件", v: file || "—" }, { k: "工作目录", v: r.cwd || "—" }, { k: "已接管", v: r.landed ? String(r.landed).slice(0, 8) : "—" }] }); }
      if (data.action === "trust") { const file = typeof r.path === "string" ? r.path : ""; return showResultCard({ name, kind: "local", ms, copy: file, path: file, rows: [{ k: "配置文件", v: file || "—" }, { k: "信任目录", v: r.cwd || "—" }], note: "已写入 pi 官方 trust.json：下次启动生效（需要立即应用就再执行 /reload）" }); }
      return showResultCard({ name, kind: "local", ms, rows: jsonRows(r), note: `本地动作：${data.action || "?"}` });
    }
    if (data?.kind === "ui") {
      const action = String(data.action || "");
      if (action === "hotkeys" || action === "help") return showResultCard({ name, kind: "ui", ms, text: HOTKEYS_TEXT, note: "pi-shell 自己的键位（与 pi TUI 不完全相同）", copy: HOTKEYS_TEXT });
      const res = await shell.commandUi?.(c, action, data.args || {});
      if (res?.card) return showResultCard({ name, kind: "ui", ms, ...res.card });
      return res?.ok ? null : showResultCard({ name, kind: "ui", ms, ok: false, rows: action ? [{ k: "动作", v: action }] : [], note: res?.note || "该命令将在本批后续接线" });
    }
    if (data?.kind === "external") {
      const args = Array.isArray(data.args) ? data.args.map(String) : [], rest = args.slice(2).filter(Boolean);
      const command = `pi auth ${args[1] || "login"}${rest.length ? ` ${rest.join(" ")}` : " <provider>"}`;
      return showResultCard({ name, kind: "external", ms, text: command, note: "需要拉起外部进程：将在下一步接线（本卡只给可复制的命令，不执行）。", copy: command });
    }
    if (data?.kind === "unsupported") {
      const text = `${String(data.reason || "本批不移植")}\n\n终端：${String(data.terminalHint || `在终端运行 pi，然后输入 /${name}`)}`;
      return showResultCard({ name, kind: "unsupported", ms, ok: false, text, note: "没执行，也没发给模型（避免模型回一句无关的话）", copy: text });
    }
    return showResultCard({ name, kind: String(data?.kind || "unknown"), ms, rows: jsonRows(data), ok: false });
  }

  // ============================ Slash Command Panel ============================
  const cmd = { open: false, commands: [], visible: [], active: 0, seq: 0, justPasted: false };
  if (el.cmdPanel) { el.cmdPanel.id = `cmd-panel-${key}`; el.input.setAttribute("aria-controls", el.cmdPanel.id); }
  const slashQuery = (value) => (/^\/(\S*)$/.exec(String(value ?? ""))?.[1] ?? null);
  const isBuiltinRow = (item) => String(item?.source || "") === "builtin" && typeof item?.cls === "string";

  function commandFlag(item) {
    if (isBuiltinRow(item)) {
      const cls = String(item.cls);
      let text = cls === "C2" && item.needsRestart === true ? "重启生效" : CMD_CLS_FLAG[cls] || "";
      if (item.busy === "deny" && c.state === "streaming") text = text ? `${text} · 跑着时不可用` : "跑着时不可用";
      return text;
    }
    if (typeof item.acceptsArgs === "boolean") return item.acceptsArgs ? "可追加内容" : "无参";
    const src = String(item.source || "");
    return src === "prompt" || src === "skill" ? "可追加内容" : src === "extension" || src === "builtin" ? "无参" : "";
  }

  function commandGroups(query) {
    const qStr = query.trim().toLowerCase();
    const hit = cmd.commands.filter((it) => it.name && (!qStr || String(it.name).toLowerCase().includes(qStr) || String(it.description ?? "").toLowerCase().includes(qStr)));
    const groups = CMD_SOURCES.map((source) => ({ source, items: hit.filter((it) => String(it.source || "") === source) }));
    const extra = new Map();
    for (const it of hit) { const src = String(it.source || "other"); if (!CMD_SOURCES.includes(src)) { if (!extra.has(src)) extra.set(src, []); extra.get(src).push(it); } }
    for (const [source, items] of extra) groups.push({ source, items });
    return groups.filter((g) => g.items.length > 0);
  }

  function paintCommandPanel(query) {
    el.cmdList.replaceChildren();
    cmd.visible = [];
    const groups = commandGroups(query), total = groups.reduce((n, g) => n + g.items.length, 0);
    el.cmdQuery.replaceChildren(mk("span", "slash", "/"), document.createTextNode(query));
    el.cmdCount.textContent = `${total} 项`;
    if (!total) {
      el.cmdList.append(box("div", "palette-empty", [mk("p", "t", "没有匹配的命令"), mk("p", "h", "试试 /plan、/skill 或直接输入文字")]));
      return el.input.setAttribute("aria-activedescendant", "");
    }
    let n = 0;
    for (const group of groups) {
      const head = box("div", "palette-source", [mk("span", "palette-source-name", CMD_SOURCE_LABEL[group.source] || group.source)], { id: `grp-${key}-${group.source}`, role: "presentation" });
      if (group.source === "builtin") {
        const table = group.items.filter(isBuiltinRow);
        if (table.length > 0) {
          const blocked = table.filter((it) => it.cls === "C4").length;
          const busyBlocked = c.state === "streaming" ? table.filter((it) => it.cls !== "C4" && it.busy === "deny").length : 0;
          const ok = table.length - blocked - busyBlocked, ver = shell.piVersion?.();
          if (ver) head.append(mk("span", "palette-source-ver", `· pi ${ver}`));
          head.append(mk("span", "palette-source-count", `${ok}/${table.length} 可执行`, {
            dataset: { role: "builtin-executable" },
            title: [`内置命令表 ${table.length} 条，当前可在壳内执行 ${ok} 条`, blocked ? `C4 不移植 ${blocked} 条` : "", busyBlocked ? `本列在跑，暂不可用 ${busyBlocked} 条` : ""].filter(Boolean).join(" · "),
          }));
        }
      }
      el.cmdList.append(head);
      for (const item of group.items) {
        const blocked = String(item.cls || "") === "C4", flag = commandFlag(item), index = n++;
        const row = box("div", blocked ? "palette-item is-blocked" : "palette-item", [
          mk("span", "palette-name", `/${item.name}`),
          mk("span", "palette-desc", item.description || "", { title: item.description || "" }),
          ...(flag ? [mk("span", blocked ? "palette-flag is-blocked" : "palette-flag", flag)] : []),
        ], {
          id: `opt-${key}-${String(item.name).replace(/[^\w-]/g, "_")}`, role: "option", "aria-selected": "false",
          "aria-disabled": blocked ? "true" : undefined, dataset: { command: item.name, cls: item.cls ? String(item.cls) : undefined },
        });
        row.addEventListener("mouseenter", () => setCommandActive(index));
        row.addEventListener("click", (ev) => { ev.preventDefault(); insertCommand(item); });
        el.cmdList.append(row);
        cmd.visible.push({ cmd: item, el: row, index });
      }
    }
    setCommandActive(Math.min(cmd.active, cmd.visible.length - 1), { scroll: false });
    el.cmdList.scrollTop = 0;
  }

  function syncPaletteWhy(current) {
    const existing = el.cmdList.querySelector(".palette-why"), item = current?.cmd;
    if (!item || String(item.cls || "") !== "C4") return existing?.remove();
    const why = existing || mk("div", "palette-why", null, { dataset: { role: "palette-why" } }), hint = String(item.terminalHint || "");
    why.textContent = `⚠ C4 不移植：${String(item.reason || item.description || "本批不移植")}${hint ? `\n终端：${hint}` : ""}`;
    if (why.previousElementSibling !== current.el) current.el.after(why);
  }

  function setCommandActive(index, opts = {}) {
    if (!cmd.visible.length) return;
    const next = Math.max(0, Math.min(index, cmd.visible.length - 1));
    cmd.active = next;
    for (const item of cmd.visible) item.el.setAttribute("aria-selected", item.index === next ? "true" : "false");
    const current = cmd.visible[next];
    el.input.setAttribute("aria-activedescendant", current.el.id);
    syncPaletteWhy(current);
    if (opts.scroll === false) return;
    const listRect = el.cmdList.getBoundingClientRect(), rowRect = current.el.getBoundingClientRect();
    const top = rowRect.top - listRect.top + el.cmdList.scrollTop, bottom = top + rowRect.height;
    if (top - 24 < el.cmdList.scrollTop) el.cmdList.scrollTop = Math.max(0, top - 28);
    else if (bottom > el.cmdList.scrollTop + el.cmdList.clientHeight) el.cmdList.scrollTop = bottom - el.cmdList.clientHeight + 2;
  }

  function insertCommand(item) {
    const m = /^\/\S*/.exec(el.input.value);
    el.input.value = `/${item.name} ${(m ? el.input.value.slice(m[0].length) : el.input.value).replace(/^\s+/, "")}`;
    autoGrowInput();
    closeCommandPanel({ focus: false });
    el.input.focus();
    el.input.setSelectionRange(item.name.length + 2, item.name.length + 2);
  }

  async function openCommandPanel(opts = {}) {
    const query = opts.query ?? slashQuery(el.input.value) ?? "", mine = ++cmd.seq;
    cmd.open = true;
    cmd.active = 0;
    el.cmdPanel.hidden = false;
    el.input.setAttribute("aria-expanded", "true");
    el.input.focus();
    if (cmd.commands.length) paintCommandPanel(query);
    const commands = await shell.loadCommands();
    if (!cmd.open || mine !== cmd.seq) return;
    cmd.commands = commands;
    const live = slashQuery(el.input.value);
    if (live == null && opts.query == null) return closeCommandPanel({ focus: false });
    paintCommandPanel(live ?? query);
  }

  function closeCommandPanel(opts = {}) {
    if (!cmd.open) return;
    cmd.open = false;
    cmd.seq += 1;
    el.cmdPanel.hidden = true;
    el.cmdList.replaceChildren();
    cmd.visible = [];
    el.input.setAttribute("aria-expanded", "false");
    el.input.setAttribute("aria-activedescendant", "");
    if (opts.focus !== false) { el.input.focus(); el.input.setSelectionRange(el.input.value.length, el.input.value.length); }
  }

  const toggleCommandPanel = () => (cmd.open ? closeCommandPanel() : void openCommandPanel({ query: slashQuery(el.input.value) ?? "" }));

  function handleCommandPanelKey(ev) {
    const nav = { ArrowDown: cmd.active + 1, ArrowUp: cmd.active - 1, Home: 0, End: cmd.visible.length - 1, PageDown: cmd.active + 10, PageUp: cmd.active - 10 };
    if (ev.key in nav) { ev.preventDefault(); setCommandActive(nav[ev.key]); return true; }
    if (ev.key === "Tab" || ev.key === "Enter") {
      if ((ev.key === "Tab" && ev.shiftKey) || (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey))) { closeCommandPanel({ focus: false }); return false; }
      ev.preventDefault();
      if (cmd.visible[cmd.active]) insertCommand(cmd.visible[cmd.active].cmd);
      return true;
    }
    if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closeCommandPanel(); return true; }
    return false;
  }

  el.input.addEventListener("input", () => {
    autoGrowInput();
    scheduleDraftSave();
    if (cmd.justPasted) { cmd.justPasted = false; return; }
    const query = slashQuery(el.input.value);
    if (query == null) closeCommandPanel({ focus: false });
    else void openCommandPanel({ query });
  });
  el.input.addEventListener("paste", () => { cmd.justPasted = true; setTimeout(() => { cmd.justPasted = false; }, 0); closeCommandPanel({ focus: false }); });
  el.cmdClose?.addEventListener("click", () => closeCommandPanel());
  el.input.addEventListener("keydown", (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (cmd.open && handleCommandPanelKey(ev)) return;
    if (ev.key !== "Enter" || !(ev.ctrlKey || ev.metaKey) || el.send.disabled) return;
    ev.preventDefault();
    closeCommandPanel({ focus: false });
    c.submitPrompt(effectiveStreamingBehavior());
  });

  Object.assign(c, { openCommandPanel, closeCommandPanel, toggleCommandPanel, commandPanelOpen: () => cmd.open, commandPanelContains: (n) => (el.cmdPanel && el.cmdPanel.contains(n)) || el.form.contains(n) });
  el.abort.addEventListener("click", () => c.abort());
  el.attachRetry.addEventListener("click", () => { if (needsRestore()) { c.restoreTriedFor = null; void restoreSession("retry-attach"); } else if (c.attachSessionRef) c.openSession(c.attachSessionRef); });
  el.attachRelocate?.addEventListener("click", () => { const t = c.attachSessionRef ?? null; void shell.relocateCwd?.({ oldCwd: t?.cwd || c.cwd, sessionPath: c.sessionPath || t?.path || null, col: c }); });
  el.reconnectBtn.addEventListener("click", () => void recoverColumn({ reason: "retry" }));
  for (const type of ["pointerdown", "focusin", "input"]) root.addEventListener(type, () => shell.setActive(c), { passive: true });

  // ============================ New Session / Stats / Header ============================
  c.newSession = async () => {
    if (!(await ensureEngine(() => c.newSession()))) return false;
    if (c.state !== "idle") { shell.toast?.("正在运行中：请先中止再新建会话", "warning"); return false; }
    return shell.pickCwd ? shell.pickCwd(c) : c.createSession(c.cwd || null);
  };

  c.createSession = async (cwd) => {
    if (!(await ensureEngine(() => c.createSession(cwd)))) return null;
    c.cwdPending = true;
    c.openSeq = (c.openSeq || 0) + 1;
    c.restoreCheckPending = false;
    clearTimeout(c.restoreCheckTimer);
    c.restoreCheckTimer = null;
    try {
      const data = await c.postJson("/api/session/new", cwd ? { cwd } : {});
      c.openSeq = (c.openSeq || 0) + 1;
      Object.assign(c, {
        sessionId: null, sessionPath: null, lastTurn: null, title: "新会话", titleFromExt: false,
        cwd: data?.cwd || data?.state?.cwd || c.cwd, lastEntryId: null, restoreTriedFor: null,
        bridgeSessionId: data?.sessionId ?? data?.state?.sessionId ?? null, bridgeDriftFile: null,
      });
      resetLive();
      el.log.replaceChildren();
      clearResultCards();
      turnNav.refresh();
      const welcome = mk("div", "welcome", null, { dataset: { role: "welcome-new" } });
      welcome.append(mk("p", null, "从左侧选择一个会话，或直接在下方输入消息开始新会话。"), mk("p", "muted", "空会话不落盘：发出第一条消息后才会出现在左侧列表（H-5）。"));
      el.log.appendChild(welcome);
      el.sessionMeta.textContent = c.cwd ? `新会话 · ${c.cwd}` : "新会话";
      el.sessionBar.hidden = false;
      el.stats.hidden = true;
      shell.list.setCurrent(null);
      void shell.list.load(undefined, { silent: true });
      c.setAttachState("attached");
      c.clearModelFallback();
      applySessionState(data?.state);
      rememberWanted(data?.state);
      c.showNotice("");
      shell.toast?.("已新建会话：发出第一条消息后才会出现在左侧列表", "info");
      markRestored("");
      shell.onCwd(c);
      shell.refreshChanges();
      shell.syncHeaderFromSession?.(c, { delay: 0, force: true });
      shell.columnUpdated(c);
      return data;
    } finally { c.cwdPending = false; shell.refreshChanges?.(); }
  };

  c.brandHome = async () => {
    if (c.state !== "idle" && !c.released) return shell.toast?.("正在运行中：请先中止再新建会话", "warning");
    if (c.sessionId || el.log.querySelector(".entry, .entry-user, .msg") !== null) {
      if (!(await shell.confirm("回到新会话会清空当前对话区（会话本身仍保留在左侧列表，可随时点回来）。", { title: "回到新会话？", confirmText: "新会话", cancelText: "取消" }))) return;
    }
    await c.newSession();
  };

  c.refreshStats = async () => {
    try {
      const res = await c.fetch("/api/stats", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(`${data?.error?.code || res.status}`);
      const tokens = data.tokens ?? {};
      const ctx = data.contextUsage ?? null;
      const ctxText = ctx
        ? ctx.tokens == null ? `ctx ${ctx.contextWindow ? `?/${Math.round(ctx.contextWindow / 1000)}k` : "?"}` : `ctx ${Math.round(ctx.tokens / 1000)}k${ctx.contextWindow ? `/${Math.round(ctx.contextWindow / 1000)}k` : ""}${ctx.percent != null ? ` (${ctx.percent}%)` : ""}`
        : "ctx ?";
      el.stats.textContent = `${Number(tokens.total ?? 0).toLocaleString()} tok · ${fmtCost(data.cost)} · ${ctxText}`;
      Object.assign(el.stats.dataset, { tokens: String(tokens.total ?? 0), cost: String(data.cost ?? 0), contextTokens: ctx?.tokens == null ? "null" : String(ctx.tokens) });
      el.stats.hidden = false;
      el.stats.title = `in ${tokens.input ?? 0} / out ${tokens.output ?? 0} / cacheRead ${tokens.cacheRead ?? 0} / cacheWrite ${tokens.cacheWrite ?? 0}`;
    } catch { el.stats.hidden = true; }
  };

  c.refreshTitle = () => {
    if (c.titleFromExt) return;
    const title = shell.titleFor(c.sessionId);
    if (title && title !== c.title) { c.title = title; shell.columnUpdated(c); }
  };

  c.paintHead = (index) => {
    if (el.no) el.no.textContent = String(index + 1).padStart(2, "0");
    if (el.title) { el.title.textContent = c.title; el.title.title = `${c.title}${c.sessionId ? ` · ${String(c.sessionId).slice(0, 8)}` : ""}`; }
    if (el.mcp) {
      const list = c.mcp ?? [];
      el.mcp.hidden = list.length === 0;
      el.mcp.textContent = list.length ? `MCP·${list.length}` : "";
      el.mcp.title = list.length ? `本列已启用：${list.join(" · ")}` : "";
    }
    if (el.model) { el.model.textContent = c.model ? String(c.model).split("/").pop() : "—"; el.model.title = c.model || ""; }
    el.root.dataset.state = c.state;
    el.root.dataset.client = c.clientId;
  };

  c.refreshHeadStreaming = () => { el.root.dataset.streaming = isBusyState() ? "true" : "false"; };
  c.focus = () => { el.input.focus(); };
  c.paintAttachments = paintAttachments;
  c.getDraftValue = () => el.input?.value ?? "";
  c.setDraftValue = (val) => {
    if (!el.input) return;
    el.input.value = String(val ?? "");
    el.input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  c.getLatestAssistantText = () => {
    const blocks = el.log?.querySelectorAll?.('.entry-assistant .text-block, [data-role="assistant"].entry .text-block, [data-role="live-assistant"] .msg-body');
    if (!blocks || !blocks.length) return "";
    return String(blocks[blocks.length - 1]?.textContent || "").trim();
  };
  c.submitComposer = () => el.form?.requestSubmit?.();
  c.openSlashPalette = () => {
    if (!el.input) return;
    if (!/^\/\S*$/.test(el.input.value)) {
      el.input.value = "/";
      autoGrowInput();
    }
    void openCommandPanel({ query: slashQuery(el.input.value) ?? "" });
  };
  c.triggerImageAttach = () => el.imageInput?.click();
  c.triggerFileAttach = () => el.fileInput?.click();

  applyComposerState();
  paintAttachments();
  c.paintHead(0);
  turnNav.refresh();
  return c;
}
