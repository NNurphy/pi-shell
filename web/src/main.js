// pi-shell 2.0 · 外壳入口（侧栏 / 顶栏 / 列管理 / 引擎认领 / 偏好 / MCP / 内置命令）
import { $, copyText, el, readStorage, samePath, writeStorage } from "./dom.js";
import { createSessionList } from "./list.js";
import { getCollapseState } from "./render.js";
import { hydrateIcons, xIcon } from "./icons.js";
import { createColumn } from "./column.js";
import { createToaster } from "./toast.js";
import { createTabIdentity } from "./tab-identity.js";
import { createResourcesPanel } from "./resources.js";
import { createCapacityModal, createEnginesPopover, onEngineReleased } from "./engines-ui.js";
import { createPanels } from "./panels.js";
import { createProjectPicker } from "./picker.js";
import { createSettingsModal } from "./notify-ui.js";
import { initMobile } from "./mobile.js";

const tabIdentity = await createTabIdentity();
let BASE_CLIENT_ID = tabIdentity.clientId;
const TAB_ID = tabIdentity.tabId;

const nativeFetch = window.fetch.bind(window);
window.fetch = (input, init = {}) => {
  const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  if (!headers.has("X-Pi-Shell-Client")) headers.set("X-Pi-Shell-Client", currentClientId());
  if (!headers.has("X-Pi-Shell-Tab")) headers.set("X-Pi-Shell-Tab", TAB_ID);
  return nativeFetch(input, { ...init, headers });
};

function panelFetch(url, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set("X-Pi-Shell-Client", currentClientId());
  if (!headers.has("X-Pi-Shell-Tab")) headers.set("X-Pi-Shell-Tab", TAB_ID);
  return nativeFetch(url, { ...init, headers });
}

async function panelJson(url, init = {}) {
  const res = await panelFetch(url, { cache: "no-store", ...init });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
    err.code = data?.error?.code || String(res.status);
    err.status = res.status;
    throw err;
  }
  if (data?.error) {
    const err = new Error(data.error.message || data.error.code || "PI_ERROR");
    err.code = data.error.code || "PI_ERROR";
    err.status = res.status;
    throw err;
  }
  return data;
}

function isModelNotFoundError(err) {
  const code = String(err?.code || "").toUpperCase();
  if (/MODEL_NOT_FOUND|MODEL_UNKNOWN|UNKNOWN_MODEL|MODEL_UNAVAILABLE/.test(code)) return true;
  return /model\s*(?:not\s*found|is\s*not\s*available|unknown)|unknown\s+model|模型不存在|模型未找到|找不到(?:该|这个)?模型/i
    .test(String(err?.message || ""));
}

const sameCwd = (a, b) => !!a && !!b && samePath(a, b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shortWorkspace = (cwd) => {
  const s = String(cwd || "").replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) : s;
};
const fmtElapsed = (start) => (!start ? "0s" : `${Math.max(0, Math.round((Date.now() - start) / 1000))}s`);

const els = {
  list: $("sidebar-body"), columns: $("columns"), switcher: $("col-switcher"), split: $("split-control"),
  state: $("state"), stateEngines: $("engines"), enginesText: $("engines-text"), wsToggle: $("ws-toggle"),
  wsPath: $("ws-path"), mbTitle: $("mb-title"), mbSub: $("mb-sub"), mbFiles: $("mb-files"),
  openWorkspace: $("open-workspace"), mainArea: $("main-area"), resourcesBadge: $("open-resources-badge"),
  openSettingsBadge: $("open-settings-badge"), mbNewSession: $("mb-new-session"),
  searchClear: $("search-clear"), reload: $("reload-list"), model: $("model-select"),
  reloadModels: $("reload-models"), thinking: $("thinking-select"), openPalette: $("open-palette"),
  newSession: $("new-session"), brandHome: $("brand-home"), openSettings: $("open-settings"), settings: $("settings"),
  prefTheme: $("pref-theme"), prefDensity: $("pref-density"), prefFont: $("pref-font"), prefHints: $("pref-hints"),
  settingsReset: $("settings-reset"), settingsClose: $("settings-close"), search: $("session-search"),
  toggleSidebar: $("toggle-sidebar"), collapseSidebar: $("collapse-sidebar"), pinSidebar: $("pin-sidebar"),
  sidebarScrim: $("sidebar-scrim"), sidebarResizer: $("sidebar-resizer"), toast: $("toast"),
  extStatus: $("ext-status"), modelsHint: $("models-hint"), modal: $("modal"), restartBridge: $("restart-bridge"),
  restartOverlay: $("restart-overlay"), restartTitle: $("restart-title"), restartNote: $("restart-note"),
  restartClose: $("restart-close"),
};

// ---- 移动端抽屉 & 桌面侧栏折叠 / 固定 / 拖拽 ----
const MOBILE_MAX = 768;
const isMobileLayout = () => window.matchMedia(`(max-width: ${MOBILE_MAX}px)`).matches;
const sidebarOpen = () => document.body.dataset.sidebar === "open";
function setSidebarOpen(open) {
  const next = Boolean(open) && isMobileLayout();
  document.body.dataset.sidebar = next ? "open" : "closed";
  if (els.sidebarScrim) els.sidebarScrim.hidden = !next;
  els.toggleSidebar?.setAttribute("aria-expanded", next ? "true" : "false");
  return next;
}
els.toggleSidebar?.addEventListener("click", () => setSidebarOpen(!sidebarOpen()));
els.sidebarScrim?.addEventListener("click", () => setSidebarOpen(false));
window.addEventListener("resize", () => { if (!isMobileLayout() && sidebarOpen()) setSidebarOpen(false); });
setSidebarOpen(false);

const SIDEBAR_COLLAPSED_KEY = "pi-shell.sidebarCollapsed";
const SIDEBAR_PIN_KEY = "pi-shell.sidebarPinned";
const isSidebarCollapsed = () => document.body.dataset.sidebarCollapsed === "true";
let sidebarPinned = readStorage(SIDEBAR_PIN_KEY, "0") === "1";
function syncSidebarPinUi() {
  if (!els.pinSidebar) return;
  els.pinSidebar.classList.toggle("is-pinned", sidebarPinned);
  els.pinSidebar.setAttribute("aria-pressed", sidebarPinned ? "true" : "false");
  els.pinSidebar.title = sidebarPinned ? "已固定左侧栏（点击正文不收起）" : "固定左侧栏（固定后点击正文不自动收起）";
}
function setSidebarPinned(pinned, { persist = true } = {}) {
  sidebarPinned = Boolean(pinned);
  syncSidebarPinUi();
  if (persist) writeStorage(SIDEBAR_PIN_KEY, sidebarPinned ? "1" : "0");
  return sidebarPinned;
}
syncSidebarPinUi();

function setSidebarCollapsed(collapsed, { persist = true } = {}) {
  const next = Boolean(collapsed);
  document.body.dataset.sidebarCollapsed = next ? "true" : "false";
  els.wsToggle?.setAttribute("aria-expanded", next ? "false" : "true");
  if (els.collapseSidebar) {
    els.collapseSidebar.setAttribute("aria-expanded", next ? "false" : "true");
    els.collapseSidebar.setAttribute("aria-label", next ? "展开会话列表" : "收起会话列表");
    els.collapseSidebar.title = next ? "展开会话列表 (Ctrl+B)" : "收起会话列表 (Ctrl+B)";
  }
  if (persist) writeStorage(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
  return next;
}
setSidebarCollapsed(readStorage(SIDEBAR_COLLAPSED_KEY, "0") === "1", { persist: false });
els.collapseSidebar?.addEventListener("click", () => setSidebarCollapsed(true));
els.pinSidebar?.addEventListener("click", () => setSidebarPinned(!sidebarPinned));
els.wsToggle?.addEventListener("click", () => {
  if (isMobileLayout()) setSidebarOpen(!sidebarOpen());
  else setSidebarCollapsed(!isSidebarCollapsed());
});

const SIDEBAR_MIN = 260, SIDEBAR_MAX = 520, SIDEBAR_DEFAULT = 320, SIDEBAR_KEY = "pi-shell.sidebarWidth";
const clampSidebarWidth = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(n))) : SIDEBAR_DEFAULT;
};
let sidebarWidth = SIDEBAR_DEFAULT;
function applySidebarWidth(raw, { persist = false } = {}) {
  sidebarWidth = clampSidebarWidth(raw);
  document.documentElement.style.setProperty("--sidebar-w", `${sidebarWidth}px`);
  if (els.sidebarResizer) {
    els.sidebarResizer.setAttribute("aria-valuenow", String(sidebarWidth));
    els.sidebarResizer.setAttribute("aria-valuemin", String(SIDEBAR_MIN));
    els.sidebarResizer.setAttribute("aria-valuemax", String(SIDEBAR_MAX));
  }
  if (persist) writeStorage(SIDEBAR_KEY, String(sidebarWidth));
  return sidebarWidth;
}
applySidebarWidth(readStorage(SIDEBAR_KEY, SIDEBAR_DEFAULT));

(() => {
  const handle = els.sidebarResizer;
  if (!handle) return;
  let dragging = false, startX = 0, startWidth = SIDEBAR_DEFAULT;
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove("resizing");
    applySidebarWidth(sidebarWidth, { persist: true });
  };
  handle.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    dragging = true; startX = ev.clientX; startWidth = sidebarWidth;
    document.body.classList.add("resizing");
    try { handle.setPointerCapture(ev.pointerId); } catch {}
    ev.preventDefault();
  });
  handle.addEventListener("pointermove", (ev) => {
    if (!dragging) return;
    applySidebarWidth(startWidth + (ev.clientX - startX));
    ev.preventDefault();
  });
  handle.addEventListener("pointerup", finish);
  handle.addEventListener("pointercancel", finish);
  window.addEventListener("pointerup", finish);
  handle.addEventListener("dblclick", () => applySidebarWidth(SIDEBAR_DEFAULT, { persist: true }));
  handle.addEventListener("keydown", (ev) => {
    const step = ev.shiftKey ? 48 : 16;
    if (ev.key === "ArrowLeft") applySidebarWidth(sidebarWidth - step, { persist: true });
    else if (ev.key === "ArrowRight") applySidebarWidth(sidebarWidth + step, { persist: true });
    else if (ev.key === "Home" || ev.key === "0") applySidebarWidth(SIDEBAR_DEFAULT, { persist: true });
    else return;
    ev.preventDefault();
  });
})();

let workspaceRoot = "";
let lastPiPid = null;
let lastPiVersion = "";
let healthMaxEngines = 0;
let fileOpenAvailable = null;
const STATE_LABELS = {
  not_started: "未启动", starting: "启动中…", idle: "空闲", streaming: "运行中", compacting: "正在压缩上下文",
  crashed: "已崩溃，等待重启", failed: "重启超限（请重启服务）", stopping: "停止中",
};

// ---- 提示 & 全局请求 ----
const showNotice = (text, isError = false) => activeColumn()?.showNotice(text, isError);
const toaster = createToaster({
  root: $("toast-stack"),
  mirror: els.toast,
  composerOf: () => activeColumn()?.el?.form ?? null,
  dockBoundaryOf: () => activeColumn()?.el?.logWrap ?? null,
  jumpZoneOf: () => ({ logWrap: activeColumn()?.el?.logWrap ?? null, jump: activeColumn()?.el?.jumpBottom ?? null }),
});
const toast = (text, type = "info", opts) => (text ? toaster.show(String(text), type || "info", opts) : null);

const CONTROL_TIMEOUT_MS = 15000;
const CONTROL_SLOW_RE = /^\/api\/session\/(open|new|fork|clone)\b/;
const CONTROL_SLOW_TIMEOUT_MS = 65000;
const BRIDGE_TIMEOUT_TEXT = "后台服务无响应，请用托盘或桌面快捷方式重启";

async function fetchWithTimeout(url, init = {}, ms = CONTROL_TIMEOUT_MS) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } catch (err) {
    if (ctl.signal.aborted) {
      const timeout = new Error(`${BRIDGE_TIMEOUT_TEXT}（${Math.round(ms / 1000)}s 无响应）`);
      timeout.code = "BRIDGE_TIMEOUT";
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function reqJson(method, url, body) {
  const res = await fetchWithTimeout(url, {
    method,
    ...(body === undefined ? { cache: "no-store" } : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  }, CONTROL_SLOW_RE.test(String(url || "")) ? CONTROL_SLOW_TIMEOUT_MS : CONTROL_TIMEOUT_MS);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(`${data?.error?.code || `HTTP_${res.status}`}: ${data?.error?.message || ""}`);
    err.code = data?.error?.code;
    err.status = res.status;
    throw err;
  }
  return data;
}
const postJson = (url, body) => reqJson("POST", url, body);
const deleteJson = (url) => reqJson("DELETE", url);

// ---- 确认框（复用 #modal） ----
let confirmResolve = null;
function confirmModal(text, { title = "请确认", confirmText = "继续", cancelText = "取消" } = {}) {
  if (confirmResolve) return Promise.resolve(false);
  return new Promise((resolve) => {
    const box = el("div", "modal-box", null, { "data-role": "confirm-box" });
    const bodyWrap = el("div", "modal-body");
    const options = el("div", "modal-options");
    const yes = el("button", "", confirmText, { type: "button", "data-role": "confirm-continue" });
    const no = el("button", "", cancelText, { type: "button", "data-role": "confirm-cancel" });
    options.append(yes, no);
    bodyWrap.append(el("p", "", text, { "data-role": "confirm-text" }), options);
    box.append(el("h2", "", title), bodyWrap);
    els.modal.replaceChildren(box);
    els.modal.hidden = false;
    const onKey = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); done(true); } };
    const done = (val) => {
      document.removeEventListener("keydown", onKey, true);
      if (confirmResolve !== done) return;
      confirmResolve = null;
      els.modal.hidden = true;
      els.modal.replaceChildren();
      resolve(val);
    };
    yes.addEventListener("click", () => done(true));
    no.addEventListener("click", () => done(false));
    document.addEventListener("keydown", onKey, true);
    confirmResolve = done;
    yes.focus();
  });
}

// ---- 会话列表 ----
function fmtSessionTime(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "时间未知";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const list = createSessionList({
  root: els.list,
  fetchJson: async (url) => {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  onOpen: (s) => activeColumn()?.requestOpen(s),
  onDelete: async (s) => {
    const title = s.title || "(无标题)";
    const ok = await confirmModal(
      `会话「${title}」（${fmtSessionTime(s.updatedAt)}）会移到 backups/deleted-sessions，可从磁盘恢复。`,
      { title: "删除会话", confirmText: "删除", cancelText: "取消" },
    );
    if (!ok) return;
    try {
      const data = await deleteJson(`/api/session?path=${encodeURIComponent(s.path)}`);
      toast(`已删除（备份：${data.backup}）`);
      await list.load();
    } catch (err) {
      toast(err.status === 409 ? "删除失败（409 CONFLICT）：会话正在使用，请先中止或切走" : `删除失败：${err.code || "ERROR"} ${err.message}`, "error");
    }
  },
  onRename: async (session, title) => {
    try {
      const data = await postJson("/api/sessions/title", { file: session.path, title });
      for (let i = 0; i < columns.length; i++) {
        if (String(columns[i].sessionId || "") === String(session.id)) {
          columns[i].title = data?.title || columns[i].title;
          columns[i].paintHead(i);
        }
      }
      return data;
    } catch (err) {
      toast(`重命名失败：${err?.code || "ERROR"} ${err?.message || err}`, "error");
      throw err;
    }
  },
  onRelocate: (group) => void picker.requestRelocate({ oldCwd: group?.cwd || "", col: activeColumn() }),
});

els.reload.addEventListener("click", () => list.load());
const AUTO_REFRESH_MIN_MS = 5000;
let autoRefreshAt = 0;
function autoRefreshSessions() {
  if (document.visibilityState === "hidden" || list.model.loading || document.querySelector(".s-title-input:not([hidden])")) return;
  const now = Date.now();
  if (now - (list.model.lastLoadedAt || 0) < AUTO_REFRESH_MIN_MS || now - autoRefreshAt < AUTO_REFRESH_MIN_MS) return;
  autoRefreshAt = now;
  void list.load(undefined, { silent: true });
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") autoRefreshSessions(); });
window.addEventListener("focus", autoRefreshSessions);

let searchTimer = null;
function updateSearchUi(count) {
  els.searchClear.hidden = !els.search.value;
  if (typeof count === "number") {
    els.search.dataset.hits = String(count);
    els.search.title = count >= 0 ? `命中 ${count} 条` : "";
  }
}
els.search.addEventListener("input", () => {
  updateSearchUi(list.filterLocally(els.search.value.trim()));
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    await list.setQuery(els.search.value.trim());
    updateSearchUi(list.model.rows.filter((r) => r.kind === "session").length);
  }, 250);
});
els.searchClear.addEventListener("click", async () => {
  els.search.value = "";
  updateSearchUi();
  await list.setQuery("");
});
updateSearchUi();

// ---- 顶栏：模型 / 思考级别 / 目录 ----
const MODEL_EMPTY_TEXT = "未检测到已配置的模型，点 ⟳ 重试";
const MODEL_LOADING_TEXT = "模型清单加载中…";
const MODEL_UNAVAILABLE_TEXT = "该模型不可用";
const MODEL_PENDING_MARK = " · 未加载";
const MODEL_PENDING_TITLE = "引擎还没加载这个模型；选用后发送时会自动提示重启";
const MODEL_RESTART_PROMPT_MS = 10000;
const MODEL_RETRY_START_MS = 1000, MODEL_RETRY_MAX_MS = 30000, MODEL_RETRY_CAP_MS = 8000;
const MODELS_STALE_TEXT = "引擎启动中…（模型表读自磁盘，待引擎加载后才能用）";

let pendingModel = null, pendingThinking = null, modelClientId = null;
const sessionViews = new Map();
const modelsByClient = new Map();
const modelsStaleByClient = new Map();
const modelsAutoRefreshInflight = new Set();
const modelsWarmingByClient = new Set();
const modelRetryByClient = new Map();
const headerSync = { timers: new Map(), inflight: new Map(), again: new Set(), fetchedAt: new Map() };
const warnedUnavailable = new Set();
const modelRestartPrompts = new Map();

function paintMobileHead() {
  if (!els.mbTitle || !els.mbSub) return;
  const colEl = document.querySelector(".column.is-active") || document.querySelector(".column");
  els.mbTitle.textContent = (colEl?.querySelector("[data-role=col-title]")?.textContent || "").trim() || "新会话";
  const proj = (els.wsPath?.textContent || "").trim() || "—";
  const model = String(els.model?.selectedOptions?.[0]?.textContent || "").trim();
  els.mbSub.textContent = model && model !== "—" ? `${proj} · ${model}` : proj;
}

function paintWsPath(cwd) {
  if (!els.wsPath) return;
  els.wsPath.textContent = shortWorkspace(cwd) || "—";
  els.wsPath.title = cwd || "";
  const pill = els.wsPath.closest(".ws-pill");
  if (pill) pill.title = cwd ? `当前工作区：${cwd}` : "当前工作区";
  paintMobileHead();
}

function measureScrollbarGutter() {
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;top:-9999px;left:-9999px;width:100px;height:100px;overflow-y:scroll;";
  document.body.appendChild(probe);
  const w = Math.max(0, probe.offsetWidth - probe.clientWidth);
  probe.remove();
  document.documentElement.style.setProperty("--sb-w", `${w}px`);
  return w;
}

const syncMobileFiles = () => { if (els.mbFiles) els.mbFiles.hidden = !isMobileLayout(); };
hydrateIcons();
measureScrollbarGutter();
syncMobileFiles();
window.addEventListener("resize", () => {
  measureScrollbarGutter();
  syncMobileFiles();
  paintMobileHead();
  list.relayout?.();
});

function applyThinkingToSelect(level) {
  if (!level) return false;
  pendingThinking = level;
  window.__lastThinkingLevel = level;
  if (![...els.thinking.options].some((o) => o.value === level)) return false;
  els.thinking.dataset.current = level;
  if (els.thinking.value !== level) els.thinking.value = level;
  return true;
}

function applyModelToSelect(model) {
  pendingModel = model ?? null;
  if (!model) {
    delete els.model.dataset.current;
    delete els.model.dataset.unavailable;
    els.model.selectedIndex = -1;
    return false;
  }
  window.__lastModel = model;
  els.model.dataset.current = model;
  const opt = [...els.model.options].find((o) => o.value === model);
  if (opt) {
    if (els.model.value !== model) els.model.value = model;
    if (opt.dataset.unavailable) els.model.dataset.unavailable = model;
    else delete els.model.dataset.unavailable;
    return !opt.dataset.unavailable;
  }
  if (!modelsByClient.has(modelClientId)) return false;
  els.model.appendChild(el("option", "", MODEL_UNAVAILABLE_TEXT, {
    value: model, title: `${model} 不在本列可用模型清单里（可能已被删除，或凭据失效）`, "data-unavailable": "1",
  }));
  els.model.dataset.unavailable = model;
  if (els.model.value !== model) els.model.value = model;
  const key = `${modelClientId}\n${model}`;
  if (!warnedUnavailable.has(key)) {
    warnedUnavailable.add(key);
    toast(`模型不可用：${model} 不在本列的模型清单里`, "warning");
  }
  return false;
}

function reportModelUnavailable(col, model, err) {
  if (!model || (col && col !== activeColumn())) return;
  const inList = [...els.model.options].some((o) => o.value === model && !o.dataset.unavailable);
  pendingModel = model;
  applyModelToSelect(model);
  els.model.dataset.unavailable = model;
  const key = `${col?.clientId ?? ""}\n${model}\nrejected`;
  if (inList && !warnedUnavailable.has(key)) {
    warnedUnavailable.add(key);
    toast(`该模型不可用：${model}${err?.message ? `（${err.message}）` : ""}`, "warning");
  }
}

function renderModelOptions(clientId) {
  const keep = modelClientId === clientId ? els.model.value : "";
  const models = modelsByClient.get(clientId);
  els.model.replaceChildren();
  delete els.model.dataset.empty;
  delete els.model.dataset.loading;
  delete els.model.dataset.unavailable;
  modelClientId = clientId;
  if (!models) {
    els.model.appendChild(el("option", "", MODEL_LOADING_TEXT, { value: "", disabled: true }));
    els.model.dataset.loading = "1";
    return;
  }
  if (!models.length) {
    const warming = modelsWarmingByClient.has(clientId);
    els.model.appendChild(el("option", "", warming ? MODEL_LOADING_TEXT : MODEL_EMPTY_TEXT, { value: "", disabled: true }));
    els.model.dataset[warming ? "loading" : "empty"] = "1";
    return;
  }
  const groups = new Map();
  for (const m of models) {
    const provider = m.provider || "unknown";
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(m);
  }
  for (const [provider, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const group = el("optgroup", "", null, { label: provider });
    for (const m of items) {
      const pending = m.loaded === false;
      group.appendChild(el("option", "", (m.name || m.id) + (pending ? MODEL_PENDING_MARK : ""), {
        value: `${m.provider}/${m.id}`, ...(pending ? { title: MODEL_PENDING_TITLE, "data-loaded": "0" } : null),
      }));
    }
    els.model.appendChild(group);
  }
  const wanted = pendingModel ?? keep ?? null;
  if (wanted) applyModelToSelect(wanted);
  else { els.model.selectedIndex = -1; delete els.model.dataset.current; }
}

function paintHeaderOptimistic(col) {
  if (!col) return;
  pendingModel = col.model ?? null;
  pendingThinking = col.thinkingLevel ?? null;
  if (modelClientId !== col.clientId) renderModelOptions(col.clientId);
  else applyModelToSelect(pendingModel);
  if (pendingThinking) applyThinkingToSelect(pendingThinking);
  else els.thinking.selectedIndex = -1;
  paintWsPath(col.cwd);
  paintMcpBadges();
}

function paintHeaderFromSession(col, view) {
  if (!col || !view) return;
  applyModelToSelect(view.model?.provider && view.model?.id ? `${view.model.provider}/${view.model.id}` : null);
  if (typeof view.thinkingLevel === "string" && view.thinkingLevel) applyThinkingToSelect(view.thinkingLevel);
  else els.thinking.selectedIndex = -1;
  paintWsPath(view.cwd || col.cwd || "");
  paintMcpBadges();
}

function rememberSessionView(col, view) {
  if (!col || !view) return;
  const prev = sessionViews.get(col.clientId);
  if (prev?.cwd && view.cwd && !sameCwd(prev.cwd, view.cwd)) modelsByClient.delete(col.clientId);
  sessionViews.set(col.clientId, view);
  if (typeof view.cwd === "string" && view.cwd) col.cwd = view.cwd;
  if (Array.isArray(view.mcp)) col.mcp = [...view.mcp];
  if (view.model?.provider && view.model?.id) col.model = `${view.model.provider}/${view.model.id}`;
  if (typeof view.thinkingLevel === "string" && view.thinkingLevel) col.thinkingLevel = view.thinkingLevel;
}

function syncHeaderFromSession(col = activeColumn(), { delay = 100, force = false } = {}) {
  const target = col ?? activeColumn();
  if (!target) return Promise.resolve(null);
  const clientId = target.clientId;
  if (target === activeColumn()) {
    const cached = sessionViews.get(clientId);
    if (cached) paintHeaderFromSession(target, cached);
    else paintHeaderOptimistic(target);
  }
  if (Date.now() - (headerSync.fetchedAt.get(clientId) ?? 0) < 250 && !force) {
    return Promise.resolve(sessionViews.get(clientId) ?? null);
  }
  clearTimeout(headerSync.timers.get(clientId));
  const run = () => { headerSync.timers.delete(clientId); return runHeaderSync(target); };
  if (!delay) return run();
  headerSync.timers.set(clientId, setTimeout(run, delay));
  return Promise.resolve(null);
}

async function runHeaderSync(col) {
  if (!col || col.released || col.state === "released" || col.claimPending) return null;
  const clientId = col.clientId;
  const inflight = headerSync.inflight.get(clientId);
  if (inflight) { headerSync.again.add(clientId); return inflight; }
  const task = (async () => {
    if (col.state === "not_started" || col.state === "starting") return null;
    let view = null;
    try {
      const res = await fetch(`/api/session/view?client=${encodeURIComponent(clientId)}`, { cache: "no-store" });
      if (res.ok) view = await res.json();
    } catch (err) { console.warn("session/view failed", err); }
    if (col.clientId !== clientId) return null;
    if (view) {
      rememberSessionView(col, view);
      headerSync.fetchedAt.set(clientId, Date.now());
      if (col === activeColumn()) paintHeaderFromSession(col, view);
    }
    if (col === activeColumn()) await loadModels(col);
    return view;
  })();
  headerSync.inflight.set(clientId, task);
  try { return await task; }
  finally {
    headerSync.inflight.delete(clientId);
    if (headerSync.again.delete(clientId)) void syncHeaderFromSession(col, { delay: 0, force: true });
  }
}

function paintModelsHint(col = activeColumn()) {
  if (!els.modelsHint) return;
  const info = col ? modelsStaleByClient.get(col.clientId) : null;
  const items = col ? modelsByClient.get(col.clientId) : null;
  const stale = info?.stale === true && Array.isArray(items) && items.length > 0;
  els.modelsHint.textContent = stale ? MODELS_STALE_TEXT : "";
  els.modelsHint.title = stale ? `引擎还在启动（state=${info?.engineState ?? "starting"}）：当前显示的是上次成功的模型表，启动完成后会自动刷新` : "";
  els.modelsHint.hidden = !stale;
}

function clearModelsRetry(clientId) {
  const st = modelRetryByClient.get(clientId);
  if (!st) return;
  clearTimeout(st.timer);
  modelRetryByClient.delete(clientId);
}

function scheduleModelsRetry(col) {
  const clientId = col?.clientId;
  if (!clientId) return;
  let st = modelRetryByClient.get(clientId);
  if (!st) { st = { timer: null, delay: MODEL_RETRY_START_MS, startedAt: Date.now() }; modelRetryByClient.set(clientId, st); }
  if (st.timer) return;
  if (Date.now() - st.startedAt > MODEL_RETRY_MAX_MS) {
    modelsWarmingByClient.delete(clientId);
    if (col === activeColumn() && modelClientId === clientId) renderModelOptions(clientId);
    return;
  }
  st.timer = setTimeout(() => {
    st.timer = null;
    if (col.clientId !== clientId) return void modelRetryByClient.delete(clientId);
    st.delay = Math.min(st.delay * 2, MODEL_RETRY_CAP_MS);
    void loadModels(col, { refresh: true });
  }, st.delay);
}

async function loadModels(col = activeColumn(), { refresh = false } = {}) {
  if (!col) return;
  const clientId = col.clientId;
  if (!refresh && modelsByClient.has(clientId)) {
    if (col === activeColumn()) {
      if (modelClientId !== clientId) renderModelOptions(clientId);
      else if (pendingModel) applyModelToSelect(pendingModel);
      paintModelsHint(col);
    }
    return;
  }
  try {
    const data = await (await fetch(`/api/models?client=${encodeURIComponent(clientId)}`, { cache: "no-store" })).json();
    if (col.clientId !== clientId) return;
    const items = Array.isArray(data?.models) ? data.models : [];
    const stale = data?.stale === true, warming = data?.warming === true;
    modelsByClient.set(clientId, items);
    modelsStaleByClient.set(clientId, { stale, warming, engineState: data?.engineState ?? null });
    if (!items.length && (stale || warming)) { modelsWarmingByClient.add(clientId); scheduleModelsRetry(col); }
    else { modelsWarmingByClient.delete(clientId); clearModelsRetry(clientId); }
    if (col === activeColumn()) { renderModelOptions(clientId); paintModelsHint(col); }
  } catch (err) {
    console.warn("loadModels failed", err);
    if (modelsWarmingByClient.has(clientId)) scheduleModelsRetry(col);
  }
}

function maybeRefreshStaleModels(col) {
  if (!col || col !== activeColumn()) return;
  if (!modelsStaleByClient.get(col.clientId)?.stale && !modelsWarmingByClient.has(col.clientId)) return;
  if (modelsAutoRefreshInflight.has(col.clientId)) return;
  if (["starting", "not_started", "crashed", "failed", "stopping"].includes(col.state)) return;
  modelsAutoRefreshInflight.add(col.clientId);
  loadModels(col, { refresh: true }).finally(() => modelsAutoRefreshInflight.delete(col.clientId));
}

async function loadThinkingLevels() {
  try {
    const { levels } = await (await fetch("/api/thinking-levels", { cache: "no-store" })).json();
    const prev = els.thinking.value;
    els.thinking.replaceChildren(...(levels ?? []).map((lv) => el("option", "", lv, { value: lv })));
    const wanted = pendingThinking ?? prev;
    if (wanted && !applyThinkingToSelect(wanted)) els.thinking.selectedIndex = -1;
  } catch (err) { console.warn("loadThinkingLevels failed", err); }
}

const isUnloadedModel = (clientId, model) =>
  Boolean(model && (modelsByClient.get(clientId) || []).find((m) => `${m.provider}/${m.id}` === model)?.loaded === false);

async function restartForUnloadedModel(col, model) {
  if (!col || !model) return false;
  const key = `${col.clientId}\n${model}`;
  if (Date.now() - (modelRestartPrompts.get(key) ?? 0) < MODEL_RESTART_PROMPT_MS) return false;
  modelRestartPrompts.set(key, Date.now());
  const ok = await confirmModal(
    "这个模型需要重启本列引擎才能用。现在重启？（会中断本列未落盘输出，约 2–4 秒）",
    { title: "模型未加载", confirmText: "重启并重试", cancelText: "取消" },
  );
  if (!ok) return false;
  try {
    const res = await fetchWithTimeout("/api/engine/restart", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Pi-Shell-Client": col.clientId },
      body: JSON.stringify({ client: col.clientId, mcp: Array.isArray(col.mcp) ? col.mcp : [], persist: false, force: true }),
    }, 60000);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || data?.error || `HTTP ${res.status}`);
    col.mcp = Array.isArray(data?.mcp) ? [...data.mcp] : col.mcp;
    col.manualRetry?.();
    modelsByClient.delete(col.clientId);
    modelsStaleByClient.delete(col.clientId);
    await loadModels(col, { refresh: true });
    void pollHealth();
    toast(`本列引擎已重启（模型 ${model} 应该可用了）`);
    return true;
  } catch (err) {
    toast(`重启引擎失败：${String(err.message).replace(/^PI_NOT_READY:\s*/, "")}`, "error");
    return false;
  }
}

els.reloadModels.addEventListener("click", async () => {
  if (els.reloadModels.disabled) return;
  els.reloadModels.disabled = true;
  try {
    const col = activeColumn();
    const data = await postJson("/api/models/reload", {});
    modelsByClient.clear();
    modelsStaleByClient.clear();
    modelsAutoRefreshInflight.clear();
    modelsWarmingByClient.clear();
    for (const id of [...modelRetryByClient.keys()]) clearModelsRetry(id);
    await loadModels(col, { refresh: true });
    const base = `已重读模型表（${Number(data?.models ?? 0)} 个可用，${Number(data?.pending ?? 0)} 个待加载）`;
    const text = data?.stale ? `${base} · 引擎启动中` : base;
    toast(text, data?.stale ? "warning" : "info");
  } catch (err) { toast(`刷新模型失败：${err.message}`, "error"); }
  finally { els.reloadModels.disabled = false; }
});

els.model.addEventListener("change", async () => {
  const col = activeColumn();
  if (!col) return;
  const providerId = els.model.value;
  const [provider, ...rest] = providerId.split("/");
  const modelId = rest.join("/");
  const apply = async () => {
    const data = await col.postJson("/api/model", { provider, modelId });
    els.model.dataset.current = els.model.value;
    for (const opt of [...els.model.options]) if (opt.dataset.unavailable) opt.remove();
    delete els.model.dataset.unavailable;
    col.clearModelFallback?.();
    col.applySessionState(data?.state);
    col.rememberWanted?.(data?.state);
    toast(`已切换模型：${provider} · ${modelId}`);
    await loadThinkingLevels();
  };
  try {
    await apply();
  } catch (err) {
    if (isModelNotFoundError(err) && isUnloadedModel(col.clientId, providerId)) {
      if (await restartForUnloadedModel(col, providerId)) {
        try { await apply(); return; }
        catch (e2) { return toast(`重启后仍无法切换：${e2.message}`, "error"); }
      }
      applyModelToSelect(providerId);
      els.model.dataset.unavailable = providerId;
      return toast(`模型未加载：${providerId}（取消重启：发消息前点 ⟳ 或选中后按发送会再提示）`, "warning");
    }
    toast(`切换模型失败：${err.message}`, "error");
  }
});

els.thinking.addEventListener("change", async () => {
  const col = activeColumn();
  if (!col) return;
  try {
    const data = await col.postJson("/api/thinking", { level: els.thinking.value });
    col.applySessionState(data?.state);
    col.rememberWanted?.(data?.state);
    if (Array.isArray(data?.levels)) {
      els.thinking.replaceChildren(...data.levels.map((lv) => el("option", "", lv, { value: lv })));
      if (data.state?.thinkingLevel) applyThinkingToSelect(data.state.thinkingLevel);
    }
    toast(`思考级别：${els.thinking.value}`);
  } catch (err) { toast(`切换思考级别失败：${err.message}`, "error"); }
});

// ---- 重启服务 ----
const setRestartText = (title, note = "", kind = "info") => {
  els.restartTitle.textContent = title;
  els.restartNote.textContent = note;
  els.restartNote.dataset.kind = kind;
};

async function restartBridge() {
  const ok = await confirmModal(
    "重启会先停掉所有 pi 引擎进程再退出，桌面守护进程会在 1 秒内拉起新服务。继续？",
    { title: "重启后台服务", confirmText: "重启", cancelText: "取消" },
  );
  if (!ok) return;
  const oldPid = lastPiPid;
  els.restartClose.hidden = true;
  els.restartOverlay.hidden = false;
  setRestartText("后台服务正在重启…", "正在等待新代码启动（最多 35 秒）");
  try { await postJson("/api/restart"); }
  catch (err) {
    if (err?.code === "BRIDGE_TIMEOUT") {
      setRestartText("服务无响应，请用托盘或桌面快捷方式重启", `${err.message}。后台进程可能已卡死（睡眠恢复/死锁），无法自行重启。`, "error");
      els.restartClose.hidden = false;
      return;
    }
  }
  const deadline = Date.now() + 32000;
  while (Date.now() < deadline) {
    await sleep(400);
    try {
      const body = await (await fetch("/api/health", { cache: "no-store" })).json();
      const pid = body?.pi?.pid ?? null;
      if (body?.ok && pid != null && pid !== oldPid) {
        setRestartText("后台服务已重启", `新引擎 pid ${pid}，正在刷新页面…`);
        toast("后台服务已重启");
        await sleep(600);
        location.reload();
        return;
      }
    } catch {}
  }
  setRestartText("未能自动恢复，请双击桌面上的「重启 pi-shell」", "未检测到守护进程：手动命令行启动的服务退出后不会自动拉起。", "error");
  els.restartClose.hidden = false;
}
els.restartBridge.addEventListener("click", restartBridge);
els.restartClose.addEventListener("click", () => { els.restartOverlay.hidden = true; });

// ---- 斜杠命令数据 ----
let commandCache = [], commandInflight = null, commandFetchedAt = 0;
function loadCommands() {
  if (commandInflight) return commandInflight;
  if (commandCache.length && Date.now() - commandFetchedAt < 1000) return Promise.resolve(commandCache);
  commandInflight = (async () => {
    try {
      const body = await (await fetch("/api/commands", { cache: "no-store" })).json();
      commandCache = Array.isArray(body?.commands) ? body.commands : [];
      commandFetchedAt = Date.now();
    } catch (err) { toast(`读取命令失败：${err.message}`, "error"); }
    finally { commandInflight = null; }
    return commandCache;
  })();
  return commandInflight;
}
els.openPalette?.addEventListener("click", () => activeColumn()?.openCommandPanel({ query: "" }));

// ---- 偏好设置 ----
const PREFS_KEY = "pi-shell.prefs";
const DEFAULT_PREFS = { theme: "system", density: "comfortable", font: "normal", hints: true };
let storageBroken = false;
let prefs = (() => {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_PREFS, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch { storageBroken = true; return { ...DEFAULT_PREFS }; }
})();

function writePrefs(next) {
  prefs = { ...DEFAULT_PREFS, ...next };
  if (!writeStorage(PREFS_KEY, JSON.stringify(prefs)) && !storageBroken) {
    storageBroken = true;
    toast("浏览器禁用了 localStorage：偏好只在本次会话生效", "warning");
  }
}

function applyPrefs() {
  const root = document.documentElement;
  const prevDensity = root.dataset.density;
  root.dataset.theme = prefs.theme;
  root.dataset.density = prefs.density;
  root.dataset.font = prefs.font;
  document.body.dataset.hints = prefs.hints ? "on" : "off";
  els.prefTheme.value = prefs.theme;
  els.prefDensity.value = prefs.density;
  els.prefFont.value = prefs.font;
  els.prefHints.checked = !!prefs.hints;
  if (prevDensity && prevDensity !== prefs.density) list.relayout?.();
}
applyPrefs();
if (storageBroken) toast("浏览器禁用了 localStorage：偏好只在本次会话生效", "warning");

const settingsModal = createSettingsModal({
  root: els.settings,
  toast,
  onConfigChange: (cfg) => {
    if (!els.openSettingsBadge) return;
    const on = Boolean(cfg?.enabled && cfg?.webhookUrl);
    els.openSettingsBadge.hidden = !on;
    els.openSettingsBadge.textContent = on ? "推送" : "";
  },
});

els.openSettings.addEventListener("click", () => settingsModal.open("prefs"));
els.settingsClose.addEventListener("click", () => settingsModal.close());
els.settings?.addEventListener("pointerdown", (ev) => { if (ev.target === els.settings) settingsModal.close(); });
els.prefTheme.addEventListener("change", () => { writePrefs({ ...prefs, theme: els.prefTheme.value }); applyPrefs(); });
els.prefDensity.addEventListener("change", () => { writePrefs({ ...prefs, density: els.prefDensity.value }); applyPrefs(); });
els.prefFont.addEventListener("change", () => { writePrefs({ ...prefs, font: els.prefFont.value }); applyPrefs(); });
els.prefHints.addEventListener("change", () => { writePrefs({ ...prefs, hints: els.prefHints.checked }); applyPrefs(); });
els.settingsReset.addEventListener("click", () => { writePrefs({ ...DEFAULT_PREFS }); applyPrefs(); toast("偏好已恢复默认"); });

// ---- MCP 面板 ----
const mcpPanel = { open: false, state: null, pending: false };
const setMcpStatus = (text, kind = "info") => {
  const s = $("mcp-status");
  if (!s) return;
  s.textContent = text || ""; s.dataset.kind = kind; s.hidden = !text;
};

function paintMcpBadges() {
  const total = columns.reduce((n, c) => n + (c.mcp?.length ?? 0), 0);
  const badge = $("open-mcp-badge");
  if (badge) { badge.textContent = total ? String(total) : ""; badge.hidden = total === 0; }
  for (let i = 0; i < columns.length; i++) columns[i].paintHead(i);
}

function renderMcpList(col, state) {
  const listEl = $("mcp-list");
  const sub = $("mcp-sub");
  if (!listEl) return;
  const current = new Set(col?.mcp ?? []);
  const available = Array.isArray(state?.available) ? state.available : [];
  listEl.replaceChildren();
  if (!available.length) {
    listEl.appendChild(el("p", "mcp-row-empty", "mcp.json 里没有配置任何 server（在 ~/.pi/agent/mcp.json 添加后重开本面板）。"));
  }
  for (const server of available) {
    const row = el("div", "mcp-row", null, { "data-server": server.name });
    const descText = server.description || (server.transport === "http" ? "HTTP server" : "stdio server");
    const text = el("span", "mcp-row-text");
    text.append(el("span", "mcp-row-name", server.name), el("span", "mcp-row-desc", descText, { title: descText }));
    const input = el("input", "mcp-switch", null, {
      type: "checkbox", role: "switch", "data-server": server.name, disabled: mcpPanel.pending,
      "aria-label": `启用 ${server.name}`,
      title: current.has(server.name) ? "已启用（取消会重启本列引擎）" : "未启用（勾选会重启本列引擎）",
    });
    input.checked = current.has(server.name);
    input.addEventListener("change", () => toggleMcpServer(col, server.name, input.checked));
    row.append(text, input);
    listEl.appendChild(row);
  }
  if (sub) {
    const ruleHit = state?.rules?.length ? ` · cwd 规则 ${state.rules.length} 条` : "";
    const def = state?.default?.length ? `默认 ${state.default.join("+")}` : "默认不带";
    const project = state?.project;
    const memory = project?.remembered === true
      ? `本项目已记住：${Array.isArray(project.servers) && project.servers.length ? project.servers.join(" + ") : "全关"}`
      : "本项目未记住（跟随默认/规则）";
    sub.textContent = `列 ${columns.indexOf(col) + 1} · ${def}${ruleHit} · 已启用 ${current.size} 项 · ${memory}`;
  }
}

async function openMcpPanel() {
  const col = activeColumn(), panel = $("mcp-panel");
  if (!col || !panel) return;
  mcpPanel.open = true;
  panel.hidden = false;
  setMcpStatus("");
  let state = null;
  try {
    const res = await fetch("/api/mcp/state", { cache: "no-store", headers: { "X-Pi-Shell-Client": col.clientId } });
    state = await res.json();
    if (!res.ok) throw new Error(state?.error || `HTTP ${res.status}`);
  } catch (err) { setMcpStatus(`读取 MCP 配置失败：${err.message}`, "error"); }
  mcpPanel.state = state;
  renderMcpList(col, state || {});
}

function closeMcpPanel() {
  mcpPanel.open = false;
  const panel = $("mcp-panel");
  if (panel) panel.hidden = true;
}

async function toggleMcpServer(col, name, on) {
  if (mcpPanel.pending) return;
  const next = new Set(col.mcp ?? []);
  on ? next.add(name) : next.delete(name);
  const desired = [...next];
  mcpPanel.pending = true;
  for (const i of $("mcp-list")?.querySelectorAll(".mcp-switch") ?? []) i.disabled = true;
  setMcpStatus("正在重启本列引擎…");
  try {
    const res = await fetchWithTimeout("/api/engine/restart", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Pi-Shell-Client": col.clientId },
      body: JSON.stringify({ client: col.clientId, mcp: desired, persist: true }),
    }, CONTROL_TIMEOUT_MS);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || data?.error || `HTTP ${res.status}`);
    col.mcp = Array.isArray(data?.mcp) ? [...data.mcp] : desired;
    if (data?.sessionKept === false) {
      setMcpStatus("已重启，但没能恢复原会话（已落新会话）", "error");
      toast("MCP 已切换：会话未能恢复", "warning");
    } else {
      setMcpStatus("");
      toast(`MCP ${col.mcp.length ? `已启用 ${col.mcp.join(" + ")}` : "已全部关闭"}（本列）`);
    }
    paintMcpBadges();
    renderMcpList(col, mcpPanel.state);
    col.manualRetry?.();
    void pollHealth();
  } catch (err) {
    setMcpStatus(`切换失败：${String(err.message).replace(/^PI_NOT_READY:\s*/, "")}`, "error");
    toast("MCP 切换失败", "error");
    renderMcpList(col, mcpPanel.state);
  } finally {
    mcpPanel.pending = false;
    for (const i of $("mcp-list")?.querySelectorAll(".mcp-switch") ?? []) i.disabled = false;
  }
}

$("open-mcp")?.addEventListener("click", () => void openMcpPanel());
$("mcp-close")?.addEventListener("click", closeMcpPanel);
$("mcp-panel")?.addEventListener("pointerdown", (ev) => { if (ev.target === $("mcp-panel")) closeMcpPanel(); });
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && mcpPanel.open) closeMcpPanel(); });

// ---- 内置命令前端落点 ----
async function postBuiltinExec(col, name, { args = [], confirm = false } = {}) {
  const clientId = col?.clientId || null;
  const res = await fetch("/api/builtin/exec", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(clientId ? { "X-Pi-Shell-Client": clientId } : {}) },
    body: JSON.stringify({ client: clientId, name, args, confirm }),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function builtinErrorCard(res) {
  const code = String(res?.data?.code || res?.data?.error?.code || "UNKNOWN");
  const message = String(res?.data?.message || res?.data?.error?.message || `HTTP ${res?.status}`);
  return { ok: false, rows: [{ k: "错误", v: message }, { k: "错误码", v: code }], copy: `code=${code}`, copyLabel: "复制错误码", note: "没有执行（原因见上）" };
}

async function runCommandUi(col, action, args = {}) {
  const target = col || activeColumn();
  switch (String(action || "")) {
    case "new":
    case "open-new-session":
      if (!target) return { ok: false, note: "没有可用的列" };
      if (target.state !== "idle") return { ok: false, note: "正在运行：先中止再新建会话" };
      void target.newSession();
      return { ok: true };
    case "resume":
    case "focus-session-list":
      if (!isMobileLayout() && isSidebarCollapsed()) setSidebarCollapsed(false, { persist: false });
      setSidebarOpen(true);
      els.search?.focus();
      if (!list.scrollToCurrent()) toast("当前会话还未落盘：发第一条消息后才会出现在列表里", "info");
      return { ok: true };
    case "tree": void panels.openTree(); return { ok: true };
    case "mcp": void openMcpPanel(); return { ok: true };
    case "open-model-picker":
    case "focus-thinking": {
      const sel = action === "focus-thinking" ? els.thinking : els.model;
      if (!sel) return { ok: false, note: "顶栏下拉还没就绪" };
      sel.focus();
      try { sel.showPicker?.(); } catch { try { sel.click(); } catch {} }
      return { ok: true };
    }
    case "quit-confirm": {
      if (!target) return { ok: false, note: "没有可用的列" };
      if (!(await confirmModal("停止本列引擎？会话与配置保留", { title: "停止本列引擎", confirmText: "停止", cancelText: "取消" }))) return { ok: true };
      try {
        const res = await fetch("/api/engine/release", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Pi-Shell-Client": target.clientId },
          body: JSON.stringify({ client: target.clientId }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
        target.markReleased?.("已停止（重新打开会话可恢复）");
        toast("已停止本列引擎（会话与配置保留）", "info");
      } catch (err) { toast(`停止引擎失败：${String(err.message).replace(/^PI_NOT_READY:\s*/, "")}`, "error"); }
      void pollHealth();
      return { ok: true };
    }
    case "changelog": {
      if (!target) return { ok: false, note: "没有可用的列" };
      let res;
      try { res = await postBuiltinExec(target, "changelog"); } catch (err) { return { ok: false, note: `读取 CHANGELOG 失败：${err.message}` }; }
      if (!res.data?.ok) return { ok: true, card: builtinErrorCard(res) };
      const r = res.data.result || {};
      const sections = (Array.isArray(r.sections) ? r.sections : []).map((s) => ({
        title: `${s?.version ?? "?"}${s?.date ? ` · ${s.date}` : ""}${s?.truncated ? "（已截断）" : ""}`,
        lines: Array.isArray(s?.lines) ? s.lines.map(String) : [],
      }));
      return {
        ok: true,
        card: {
          sections,
          rows: [{ k: "pi 版本", v: r.version ? String(r.version) : "—" }, { k: "文件", v: r.file || "—" }],
          note: sections.length ? `最近 ${sections.length} 个版本（点版本号可以折叠 / 展开）` : "CHANGELOG 里没有版本段",
        },
      };
    }
    case "bug": {
      if (!target) return { ok: false, note: "没有可用的列" };
      if (!(await confirmModal("生成问题报告？会读取日志尾部 50 行并脱敏", { title: "生成问题报告", confirmText: "生成", cancelText: "取消" }))) return { ok: true };
      const desc = typeof args?.description === "string" ? args.description.trim() : "";
      let res;
      try { res = await postBuiltinExec(target, "bug", { args: desc ? [desc] : [] }); } catch (err) { return { ok: false, note: `生成报告失败：${err.message}` }; }
      if (!res.data?.ok) return { ok: true, card: builtinErrorCard(res) };
      const r = res.data.result || {};
      return {
        ok: true,
        card: {
          rows: [{ k: "报告文件", v: r.path || "—" }, { k: "大小", v: `${r.bytes ?? 0} 字节` }, { k: "脱敏", v: `${r.redactions ?? 0} 处` }],
          copy: r.path || "", copyLabel: "复制路径", path: r.path || "",
          note: r.truncated ? "报告超过 256KB：已截断（前 256KB 落盘）" : "报告已生成（描述 / 环境 / 引擎状态 / 最近日志 / 复现步骤）",
        },
      };
    }
    case "share":
    case "share-confirm": {
      if (!target) return { ok: false, note: "没有可用的列" };
      if (!(await confirmModal("会话内容会上传到你的私有 GitHub gist（含工具输出，可能包含敏感信息）。继续？", { title: "分享会话", confirmText: "上传", cancelText: "取消" }))) return { ok: true };
      let res;
      try { res = await postBuiltinExec(target, "share", { confirm: true }); } catch (err) { return { ok: false, note: `上传失败：${err.message}` }; }
      const data = res.data || {};
      if (data.code === "GITHUB_CLI_MISSING") {
        const install = String(data.result?.install || "winget install --id GitHub.cli");
        return {
          ok: true,
          card: {
            ok: false,
            rows: [{ k: "缺少", v: "GitHub CLI（gh）" }, { k: "安装命令", v: install }, { k: "登录命令", v: String(data.result?.command || "gh auth login") }],
            copy: install, copyLabel: "复制安装命令", note: String(data.hint || "安装 GitHub CLI（gh）后重试，或改用 /export"),
          },
        };
      }
      if (!data.ok) return { ok: true, card: builtinErrorCard(res) };
      const url = String(data.result?.url || "");
      const rows = [{ k: "链接", v: url || "—" }, { k: "可见性", v: data.result?.private ? "私有（只有自己能看到）" : "公开" }];
      if (data.result?.bytes != null) rows.push({ k: "会话大小", v: `${data.result.bytes} 字节` });
      return {
        ok: true,
        card: {
          rows, copy: url, copyLabel: "复制链接",
          actions: url ? [{
            label: "在浏览器打开", role: "cmd-result-open-url",
            run: () => { try { window.open(url, "_blank", "noopener"); } catch (err) { toast(`打不开链接：${err.message}`, "error"); } },
          }] : [],
          note: String(data.warning || ""),
        },
      };
    }
    default:
      return { ok: false, note: `/${action || "该命令"}：该动作将在本批后续接线` };
  }
}

// ---- 列管理 & 装配 panels / picker ----
const MAX_COLUMNS = 2;
const NARROW_QUERY = window.matchMedia("(max-width: 900px)");
const columns = [];
const scrollMemory = new Map();
let activeKey = null, columnSeq = 0, desiredCount = 1;

const activeColumn = () => columns.find((c) => c.key === activeKey) || columns[0] || null;
const columnIndex = (col) => columns.indexOf(col);
const currentClientId = () => activeColumn()?.clientId || BASE_CLIENT_ID;

const fileLinkBaseName = (p) => String(p || "").replace(/[\\/]+$/, "").split(/[\\/]+/).pop() || String(p || "");

async function openLocalFile(filePath, { mode = "open" } = {}) {
  const raw = String(filePath || "").trim();
  if (!raw) return false;
  try {
    const res = await panelFetch("/api/file/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: raw, mode }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const code = data?.error?.code;
      const msg = data?.error?.message || `HTTP_${res.status}`;
      if (res.status === 403 || code === "FORBIDDEN") fileOpenAvailable = false;
      const copied = await copyText(raw);
      toast(
        res.status === 403 || code === "FORBIDDEN"
          ? (copied ? `已复制路径：${raw}` : `复制失败：${raw}`)
          : (copied ? `${msg}，已复制路径：${raw}` : `${msg}：${raw}`),
        res.status === 403 || code === "FORBIDDEN" ? (copied ? "info" : "error") : "warning",
      );
      return false;
    }
    if (data?.downgraded) {
      toast(`可执行/脚本文件，已在资源管理器中定位：${fileLinkBaseName(data.path || raw)}`, "warning");
    } else if (data?.effectiveMode === "reveal") {
      toast(`已在资源管理器中定位：${fileLinkBaseName(data.path || raw)}`, "info");
    } else {
      toast(`已请求系统打开：${fileLinkBaseName(data.path || raw)}`, "info");
    }
    return true;
  } catch (err) {
    const copied = await copyText(raw);
    toast(copied ? `系统打开失败（${err?.message || err}），已复制路径：${raw}` : `系统打开失败：${err?.message || err}`, "warning");
    return false;
  }
}

const panels = createPanels({
  panelJson, getActiveColumn: activeColumn, getWorkspaceRoot: () => workspaceRoot,
  list, toast, showNotice, setActive: (col) => setActive(col),
  fileOpenAvailable: () => fileOpenAvailable === true, openLocalFile, isMobileLayout,
});
const picker = createProjectPicker({
  list, getColumns: () => columns, getActiveColumn: activeColumn,
  getBaseClientId: () => BASE_CLIENT_ID, postJson, toast, showNotice, shortWorkspace,
});

// 对话内 file:/// 链接：项目内左键直接右侧工作区预览；项目外本机直接系统打开、远程复制路径；悬停浮出复制/预览/打开/定位快捷条
const filePop = el("div", "file-link-pop", null, {
  id: "file-link-pop", "data-role": "file-link-pop", role: "toolbar", "aria-label": "文件快捷操作", hidden: true,
});
const makePopBtn = (id, role, iconName, title) => {
  const b = el("button", "file-link-pop-btn", null, {
    type: "button", id, "data-role": role, "aria-label": title, title,
  });
  b.replaceChildren(xIcon(iconName, { size: 12 }));
  return b;
};
const fileCopyBtn = makePopBtn("file-link-copy", "file-link-copy", "copy", "复制路径");
const filePreviewBtn = makePopBtn("file-link-preview", "file-link-preview", "eye", "在工作区预览");
const fileOpenBtn = makePopBtn("file-link-open", "file-link-open", "external-link", "用系统默认程序打开");
const fileRevealBtn = makePopBtn("file-link-reveal", "file-link-reveal", "folder-open", "在资源管理器中显示");
filePop.append(filePreviewBtn, fileOpenBtn, fileRevealBtn, fileCopyBtn);
document.body.appendChild(filePop);

let hoverFilePath = "";
let hoverFileCol = null;
let hoverHideTimer = 0;
const canHover = () => window.matchMedia("(hover: hover)").matches;
const columnForEl = (node) => {
  const colRoot = node?.closest?.("[data-col-key]");
  return colRoot ? columns.find((c) => c.key === colRoot.dataset.colKey) ?? null : null;
};
const hideFilePop = () => {
  clearTimeout(hoverHideTimer);
  hoverHideTimer = 0;
  hoverFilePath = "";
  hoverFileCol = null;
  filePop.hidden = true;
};
const scheduleHideFilePop = () => {
  clearTimeout(hoverHideTimer);
  hoverHideTimer = setTimeout(hideFilePop, 180);
};
const showFilePopFor = (anchor) => {
  if (!canHover() || !anchor?.dataset?.filePath) return;
  clearTimeout(hoverHideTimer);
  hoverFilePath = anchor.dataset.filePath;
  hoverFileCol = columnForEl(anchor);
  const inside = panels.isInsideProject(hoverFilePath, hoverFileCol);
  const canSysOpen = fileOpenAvailable !== false;
  filePreviewBtn.hidden = !inside;
  fileOpenBtn.hidden = !canSysOpen;
  fileRevealBtn.hidden = !canSysOpen;
  fileCopyBtn.title = `复制路径：${hoverFilePath}`;
  const r = anchor.getBoundingClientRect();
  filePop.hidden = false;
  const popW = filePop.offsetWidth || 88;
  const popH = filePop.offsetHeight || 26;
  const preferredLeft = r.right + 6;
  const left = preferredLeft + popW <= window.innerWidth - 6
    ? Math.round(preferredLeft)
    : Math.max(6, Math.round(window.innerWidth - popW - 6));
  const preferredTop = r.top + (r.height - popH) / 2;
  const top = preferredLeft + popW <= window.innerWidth - 6
    ? Math.min(window.innerHeight - popH - 6, Math.max(6, Math.round(preferredTop)))
    : Math.max(6, Math.round(r.top - popH - 4));
  filePop.style.left = `${left}px`;
  filePop.style.top = `${top}px`;
};

filePop.addEventListener("mouseenter", () => clearTimeout(hoverHideTimer));
filePop.addEventListener("mouseleave", scheduleHideFilePop);
fileCopyBtn.addEventListener("click", async (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  const pathToCopy = hoverFilePath;
  if (!pathToCopy) return;
  const ok = await copyText(pathToCopy);
  toast(ok ? `已复制路径：${pathToCopy}` : `复制失败：${pathToCopy}`, ok ? "info" : "error");
});
filePreviewBtn.addEventListener("click", (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  const p = hoverFilePath;
  const c = hoverFileCol;
  if (!p) return;
  hideFilePop();
  void panels.openFileLink(p, c);
});
fileOpenBtn.addEventListener("click", (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  const p = hoverFilePath;
  if (!p) return;
  hideFilePop();
  void openLocalFile(p, { mode: "open" });
});
fileRevealBtn.addEventListener("click", (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  const p = hoverFilePath;
  if (!p) return;
  hideFilePop();
  void openLocalFile(p, { mode: "reveal" });
});
document.addEventListener("mouseover", (ev) => {
  const a = ev.target?.closest?.("a.md-file-link");
  if (a) showFilePopFor(a);
});
document.addEventListener("mouseout", (ev) => {
  const a = ev.target?.closest?.("a.md-file-link");
  if (!a) return;
  const next = ev.relatedTarget;
  if (next === filePop || filePop.contains?.(next) || a.contains?.(next)) return;
  scheduleHideFilePop();
});
document.addEventListener("scroll", hideFilePop, true);

document.addEventListener("click", async (ev) => {
  const a = ev.target?.closest?.("a.md-file-link");
  if (!a) return;
  ev.preventDefault();
  const filePath = a.dataset.filePath || "";
  if (!filePath) return;
  const col = columnForEl(a);
  if (col && col !== activeColumn()) setActive(col);
  if (panels.isInsideProject(filePath, col)) {
    void panels.openFileLink(filePath, col);
    return;
  }
  if (fileOpenAvailable !== false) {
    void openLocalFile(filePath, { mode: "open" });
  } else {
    const copied = await copyText(filePath);
    toast(copied ? `已复制路径：${filePath}` : `复制失败：${filePath}`, copied ? "info" : "error");
  }
});

const columnTemplate = (() => {
  const clone = els.columns.querySelector(".column").cloneNode(true);
  clone.removeAttribute("id");
  for (const child of clone.querySelectorAll("[id]")) child.removeAttribute("id");
  return clone;
})();

function titleForSession(sessionId) {
  if (!sessionId) return "";
  for (const pool of [list.model.agentSessions ?? [], ...(list.model.groups ?? []).map((g) => g.sessions ?? [])]) {
    const hit = pool.find((s) => String(s.id) === String(sessionId));
    if (hit?.title) return hit.title;
  }
  return "";
}

const shell = {
  toast, refreshToastLayout: () => toaster.refreshLayout?.(), confirm: confirmModal, list, modalOpen: () => !els.modal.hidden, setSidebarOpen,
  isActiveColumn: (col) => !!col && col === activeColumn(),
  setActive: (col) => { if (col && col.key !== activeKey) setActive(col); },
  columnUpdated, refreshChanges: () => { if (panels.isOpen()) void panels.updateDiffBadge(); },
  rememberScroll: (id, top) => scrollMemory.set(id, top),
  recallScroll: (id) => scrollMemory.get(id),
  titleFor: titleForSession,
  claimEngine: (col, resume) => claimEngineFor(col, { resume }),
  onCwd: (col) => { if (col && col === activeColumn() && col.cwd) paintWsPath(col.cwd); },
  syncHeaderFromSession: (col, opts) => syncHeaderFromSession(col, opts),
  pickCwd: (col) => picker.pickProjectDir(col),
  relocateCwd: (req) => picker.requestRelocate(req),
  loadCommands, commandsCached: () => commandCache,
  piVersion: () => lastPiVersion,
  commandUi: runCommandUi,
  openPath: (target) => panels.openPathInPanel(target),
  modelUnavailable: reportModelUnavailable,
  restartForUnloadedModel,
  isUnloadedModel: (col, model) => isUnloadedModel(col?.clientId, model),
  openPlanSource: (rel, abs) => panels.openPlanSource(rel, abs),
  forkAt: (entryId, col) => panels.forkAt(entryId, { col, silent: true }),
  focusModelPicker: (col) => {
    if (col && col !== activeColumn()) setActive(col);
    if (els.model && els.model.offsetParent !== null) {
      els.model.focus();
      try { els.model.showPicker?.(); } catch {}
    } else {
      document.getElementById("mb-more")?.click?.();
    }
  },
};

function setActive(col) {
  if (!col || col.key === activeKey) return;
  activeKey = col.key;
  for (const other of columns) if (other !== col) other.closeCommandPanel({ focus: false });
  maybeApplyLayout();
  syncHeaderFromSession(col, { delay: 0 });
  columnUpdated(col);
  panels.maybeRefreshForActiveColumn();
  toaster.refreshLayout?.();
}

let changesTimer = null;
function scheduleChanges() {
  if (!panels.isOpen()) return;
  clearTimeout(changesTimer);
  changesTimer = setTimeout(() => void panels.updateDiffBadge(), 250);
}

function columnUpdated(c) {
  c?.refreshHeadStreaming();
  paintSwitcher();
  syncSplitButtons();
  const active = activeColumn();
  if (!active || (c && c !== active)) return;
  els.state.textContent = active.state === "streaming"
    ? `streaming ${fmtElapsed(active.streamStartedAt)}`
    : active.state === "compacting"
      ? `压缩中 ${fmtElapsed(active.streamStartedAt)}`
      : active.state;
  els.state.dataset.state = active.state;
  els.state.title = STATE_LABELS[active.state] ?? active.state;
  document.body.dataset.engine = active.state;
  paintModelsHint(active);
  maybeRefreshStaleModels(active);
  const hardBlocked = ["not_started", "starting", "failed", "stopping"].includes(active.state);
  els.newSession.disabled = hardBlocked;
  els.newSession.setAttribute("aria-disabled", hardBlocked || active.state !== "idle" ? "true" : "false");
  if (modelClientId !== active.clientId) renderModelOptions(active.clientId);
  applyModelToSelect(active.model);
  applyThinkingToSelect(active.thinkingLevel);
  const ext = active.extStatus || "";
  els.extStatus.textContent = ext;
  els.extStatus.title = ext;
  els.extStatus.hidden = !ext;
  active.paintHead(columnIndex(active));
  panels.maybeRefreshForActiveColumn();
  paintMcpBadges();
  syncHeaderFromSession(active, { delay: 150 });
  if (c) scheduleChanges();
}

function createColumnEntry(reuse = null) {
  const seq = ++columnSeq;
  const node = reuse || columnTemplate.cloneNode(true);
  if (reuse) node.removeAttribute("hidden");
  else els.columns.appendChild(node);
  node.dataset.colKey = `c${seq}`;
  const col = createColumn({ key: `c${seq}`, clientId: `${BASE_CLIENT_ID}#c${seq}`, root: node, shell });
  columns.push(col);
  col.el.close?.addEventListener("click", () => void closeColumn(col));
  col.paintHead(columns.length - 1);
  return col;
}

let lastLayoutWidth = -1, lastLayoutSig = "";
const isNarrowLayout = () => NARROW_QUERY.matches || (window.innerWidth > 0 && window.innerWidth <= 900);
const layoutSignature = () => `${Math.round(window.innerWidth || 0)}|${isNarrowLayout() ? "narrow" : "wide"}|${columns.length}|${activeKey ?? ""}`;

function buildSwitcher() {
  if (!els.switcher || els.switcher.hidden) return;
  const want = columns.map((c) => c.key).join(",");
  const have = [...els.switcher.querySelectorAll("button")].map((b) => b.dataset.colKey).join(",");
  if (want !== have) {
    els.switcher.replaceChildren();
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      const btn = el("button", "", null, { type: "button", "data-col-key": col.key, role: "tab", title: `切到列 ${String(i + 1).padStart(2, "0")}` });
      btn.append(el("span", "", String(i + 1).padStart(2, "0")), el("span", "col-dot"));
      btn.addEventListener("click", () => setActive(col));
      els.switcher.appendChild(btn);
    }
  }
  for (const btn of els.switcher.querySelectorAll("button")) {
    const col = columns.find((c) => c.key === btn.dataset.colKey);
    if (!col) continue;
    btn.setAttribute("aria-selected", col.key === activeKey ? "true" : "false");
    btn.dataset.streaming = (col.state === "streaming" || col.state === "compacting") ? "true" : "false";
    btn.dataset.state = col.state === "failed" ? "error" : col.state;
  }
}
const paintSwitcher = () => { if (els.switcher && !els.switcher.hidden) buildSwitcher(); };
const syncSplitButtons = () => {
  for (const btn of els.split?.querySelectorAll("[data-split]") ?? []) {
    btn.setAttribute("aria-pressed", Number(btn.dataset.split) === desiredCount ? "true" : "false");
  }
};

function applyLayout() {
  const narrow = isNarrowLayout();
  const total = columns.length;
  for (let i = 0; i < total; i++) {
    const col = columns[i];
    col.el.root.hidden = narrow && col.key !== activeKey;
    col.el.root.classList.toggle("is-active", col.key === activeKey);
    if (col.el.head) col.el.head.hidden = total <= 1;
    col.paintHead(i);
  }
  document.body.dataset.cols = String(total);
  els.columns.dataset.count = String(total);
  if (els.switcher) els.switcher.hidden = !(narrow && total > 1);
  buildSwitcher();
  syncSplitButtons();
  lastLayoutSig = layoutSignature();
  lastLayoutWidth = Math.round(window.innerWidth || 0);
}

function maybeApplyLayout() {
  const width = Math.round(window.innerWidth || 0);
  if (width === lastLayoutWidth && layoutSignature() === lastLayoutSig) return false;
  applyLayout();
  return true;
}

// ---- 引擎认领 & 满池引导 ----
const claimInFlight = new WeakMap();
let capacityModal = null, enginesPopover = null;
let awaitingEngine = false, selfEngine = null, enginesSnapshot = [], healthWakeLock = null;
let started = false, claimRetryTimer = null;

const openCapacityModal = (opts = {}) => (capacityModal ? capacityModal.open(opts) : Promise.resolve(false));

async function reclaimColumn(col) {
  if (!col || !(await claimEngineFor(col, { capacity: false }))) return false;
  col.released = false;
  col.claimPending = false;
  col.showNotice?.("");
  col.paintStatus?.({ state: "idle" });
  col.connect?.();
  startUi();
  return true;
}

async function retryAwaitingClaim(source = "") {
  if (!awaitingEngine) return false;
  const col = columns[0];
  if (!col || col.released) { awaitingEngine = false; return false; }
  clearTimeout(claimRetryTimer);
  claimRetryTimer = null;
  if (!(await claimEngineFor(col, { capacity: false }))) return false;
  awaitingEngine = false;
  col.released = false;
  col.claimPending = false;
  col.showNotice("");
  col.connect();
  startUi();
  if (source) console.info(`[engine] reclaimed after ${source}`);
  return true;
}

async function claimEngineFor(col, { resume = null, capacity = true } = {}) {
  const inflight = claimInFlight.get(col);
  if (inflight) return inflight;
  const task = (async () => {
    try {
      const data = await col.postJson("/api/engine/claim");
      col.claimPending = false;
      if (col === activeColumn()) selfEngine = data?.engine ?? null;
      if (Array.isArray(data?.mcp)) { col.mcp = [...data.mcp]; col.paintHead(columns.indexOf(col)); }
      return true;
    } catch (err) {
      const message = String(err.message || "引擎不可用").replace(/^PI_NOT_READY:\s*/, "");
      const full = err.code === "PI_NOT_READY";
      col.claimPending = true;
      const retry = typeof resume === "function" ? resume : () => reclaimColumn(col);
      col.showNotice(
        full ? `引擎已达上限：${message}` : `引擎不可用：${message}`,
        true,
        full ? { label: "选择释放引擎…", onClick: () => openCapacityModal({ resume: retry, force: true }) } : null,
      );
      if (full && capacity) void openCapacityModal({ resume: retry });
      return false;
    } finally { claimInFlight.delete(col); }
  })();
  claimInFlight.set(col, task);
  return task;
}

async function handleTabClientChange(nextBase) {
  if (!nextBase || nextBase === BASE_CLIENT_ID) return;
  BASE_CLIENT_ID = nextBase;
  toast("检测到标签页标识冲突：已切换到独立引擎，正在恢复会话…", "warning");
  for (const col of columns) {
    const seq = String(col.key).replace(/^c/, "");
    const wasReleased = col.released;
    col.disconnect();
    col.setClientId(`${BASE_CLIENT_ID}#c${seq}`);
    if (wasReleased) continue;
    if (!(await claimEngineFor(col))) { col.markReleased?.("引擎认领失败：请稍后重新打开会话"); continue; }
    if (col.sessionPath) await col.openSession({ path: col.sessionPath, cwd: col.cwd, title: col.title });
    else col.connect();
  }
  void pollHealth();
}

async function addColumn() {
  if (columns.length >= MAX_COLUMNS) {
    toast(`已达列上限（最多 ${MAX_COLUMNS} 列${healthMaxEngines ? ` · 引擎上限 ${healthMaxEngines}` : ""}）`, "warning");
    return null;
  }
  const col = createColumnEntry();
  activeKey = col.key;
  maybeApplyLayout();
  if (!(await claimEngineFor(col, { resume: () => addColumn() }))) {
    col.el.root.remove();
    columns.splice(columns.indexOf(col), 1);
    activeKey = activeColumn()?.key ?? null;
    desiredCount = columns.length;
    maybeApplyLayout();
    syncHeaderFromSession(activeColumn(), { delay: 0 });
    return null;
  }
  col.connect();
  syncHeaderFromSession(col, { delay: 0 });
  columnUpdated(col);
  return col;
}

async function closeColumn(col, { confirm = true } = {}) {
  if (!col) return false;
  if (columns.length <= 1) { showNotice("至少保留 1 列", true); return false; }
  if (confirm && (col.state === "streaming" || col.state === "compacting")) {
    const ok = await confirmModal(
      "该列正在生成回答。关闭不会中止它，会继续在后台运行；回来打开这条会话就能看到继续生长/最终的结果。继续？",
      { title: "关闭列", confirmText: "关闭", cancelText: "取消" },
    );
    if (!ok) return false;
  }
  col.disconnect();
  const idx = columnIndex(col);
  col.el.root.remove();
  columns.splice(idx, 1);
  if (activeKey === col.key) activeKey = columns[Math.min(idx, columns.length - 1)]?.key ?? null;
  desiredCount = Math.max(1, Math.min(desiredCount, columns.length));
  maybeApplyLayout();
  syncHeaderFromSession(activeColumn(), { delay: 0 });
  if (activeColumn()) columnUpdated(activeColumn());
  return true;
}

async function setColumnCount(n) {
  const want = Math.max(1, Math.min(MAX_COLUMNS, Number(n) || 1));
  while (columns.length < want) if (!(await addColumn())) break;
  while (columns.length > want) if (!(await closeColumn(columns[columns.length - 1]))) break;
  desiredCount = columns.length;
  maybeApplyLayout();
  syncHeaderFromSession(activeColumn(), { delay: 0 });
  activeColumn()?.focus();
}

els.split?.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-split]");
  if (btn) void setColumnCount(Number(btn.dataset.split));
});
els.newSession.addEventListener("click", () => activeColumn()?.newSession());
els.mbNewSession?.addEventListener("click", () => {
  setSidebarOpen(false);
  void activeColumn()?.newSession();
});
els.brandHome?.addEventListener("click", () => activeColumn()?.brandHome());
window.__piShellNewSession = () => activeColumn()?.newSession();

// ---- 全局键盘 & 点击正文自动收起未固定侧栏 ----
els.mainArea?.addEventListener("click", (ev) => {
  if (ev.target?.closest?.(".sidebar-resizer, .panel-resizer")) return;
  if (!isMobileLayout()) {
    if (!isSidebarCollapsed() && !sidebarPinned) setSidebarCollapsed(true);
    if (panels.isOpen() && !panels.isPinned()) panels.closePanel();
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    if (picker.isOpen()) { ev.preventDefault(); picker.handleEscape(); return; }
    if (!els.modal.hidden) { confirmResolve?.(false); return; }
    if (settingsModal.isOpen()) { ev.preventDefault(); settingsModal.close(); return; }
    if (sidebarOpen()) { ev.preventDefault(); setSidebarOpen(false); els.toggleSidebar?.focus(); return; }
    const colWithPanel = columns.find((c) => c.commandPanelOpen());
    if (colWithPanel) { ev.preventDefault(); colWithPanel.closeCommandPanel(); return; }
    if (panels.handleEscape()) { ev.preventDefault(); return; }
    if (activeColumn()?.state !== "streaming" && activeColumn()?.state !== "compacting" && toaster.closeTop()) { ev.preventDefault(); return; }
    const editingCol = columns.find((c) => c.isEditing?.() === true);
    if (editingCol) { ev.preventDefault(); editingCol.cancelEdit(); return; }
    ev.preventDefault();
    activeColumn()?.abort();
    return;
  }
  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) {
    const modalOpen = picker.isOpen() || !els.modal.hidden || settingsModal.isOpen() || mcpPanel.open || ($("resources-panel") && !$("resources-panel").hidden);
    if (!modalOpen && ev.key === "ArrowUp") {
      ev.preventDefault();
      activeColumn()?.turnNav?.jumpPrev?.();
      return;
    }
    if (!modalOpen && ev.key === "ArrowDown") {
      ev.preventDefault();
      activeColumn()?.turnNav?.jumpNext?.();
      return;
    }
  }
  const mod = ev.ctrlKey || ev.metaKey;
  if (!mod) return;
  const k = ev.key.toLowerCase();
  if (k === "k") { ev.preventDefault(); activeColumn()?.toggleCommandPanel(); }
  else if (k === "u") { ev.preventDefault(); activeColumn()?.openFilePicker(); }
  else if (k === "b") {
    ev.preventDefault();
    if (isMobileLayout()) setSidebarOpen(!sidebarOpen());
    else setSidebarCollapsed(!isSidebarCollapsed());
  }
});

document.addEventListener("mousedown", (ev) => {
  for (const col of columns) {
    if (col.commandPanelOpen() && !col.commandPanelContains(ev.target)) col.closeCommandPanel({ focus: false });
  }
});

// ---- 健康轮询（可见或运行中 2s / 隐藏且空闲 10s，切回立即同步） ----
const HEALTH_VISIBLE_MS = 2000;
const HEALTH_HIDDEN_MS = 10000;
let healthTimer = null;

function scheduleHealthPoll() {
  clearTimeout(healthTimer);
  const busy = columns.some((c) => c.state === "streaming" || c.state === "compacting" || c.bridgeDownWaiting);
  healthTimer = setTimeout(() => void pollHealth(), document.hidden && !busy ? HEALTH_HIDDEN_MS : HEALTH_VISIBLE_MS);
}

function paintEngineCount() {
  if (!els.stateEngines) return;
  const count = enginesSnapshot.length, max = healthMaxEngines;
  const text = count ? `引擎 ${count}${max ? `/${max}` : ""}` : "";
  if (els.enginesText) els.enginesText.textContent = text;
  else els.stateEngines.textContent = text;
  if (els.resourcesBadge) {
    els.resourcesBadge.textContent = count ? `${count}${max ? `/${max}` : ""}` : "";
    els.resourcesBadge.hidden = count === 0;
  }
  els.stateEngines.hidden = count === 0;
  const full = count > 0 && max > 0 && count >= max;
  if (full) els.stateEngines.dataset.full = "1";
  else delete els.stateEngines.dataset.full;
  els.stateEngines.title = count
    ? `已启动 pi 引擎 ${count}${max ? ` / 上限 ${max}` : ""}${full ? " · 已满：点开可释放不用的引擎" : " · 点开查看/释放"}${healthWakeLock?.active ? " · 防休眠中（允许熄屏）" : ""}`
    : "";
}

async function pollHealth() {
  if (started) scheduleHealthPoll();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 1800);
  try {
    const res = await fetch("/api/health", { cache: "no-store", signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP_${res.status}`);
    const body = await res.json();
    enginesSnapshot = body.engines ?? [];
    healthMaxEngines = Number(body.maxEngines) || 0;
    healthWakeLock = body.wakeLock ?? null;
    if (typeof body.fileOpenAvailable === "boolean") fileOpenAvailable = body.fileOpenAvailable;
    const pi = body.pi;
    if (pi) {
      if (pi.pid != null) lastPiPid = pi.pid;
      if (pi.version) lastPiVersion = String(pi.version);
      workspaceRoot = pi.cwd ?? workspaceRoot;
    }
    for (const col of columns) {
      const engine = enginesSnapshot.find((e) => e.id === col.clientId);
      col.noteHealthRow?.(engine ?? null);
      if (!engine) continue;
      const mcpChanged = Array.isArray(engine.mcp) && engine.mcp.join(",") !== (col.mcp ?? []).join(",");
      if (mcpChanged) col.mcp = [...engine.mcp];
      if (engine.state !== col.state || mcpChanged) {
        col.paintStatus({ state: engine.state, pid: engine.pid, mcp: engine.mcp });
        col.paintHead(columns.indexOf(col));
      }
    }
    paintEngineCount();
    if (awaitingEngine && (!healthMaxEngines || enginesSnapshot.length < healthMaxEngines)) void retryAwaitingClaim("health");
    maybeApplyLayout();
  } catch {
    for (const col of columns) col.noteBridgeDown?.();
    els.state.textContent = "disconnected";
    els.state.dataset.state = "disconnected";
    els.state.title = "后台服务不可达（已断开）";
    document.body.dataset.engine = "disconnected";
  } finally {
    clearTimeout(timer);
  }
}

function tickStreamingClock() {
  if (document.hidden) return;
  const col = activeColumn();
  if (!col) return;
  if (col.state === "streaming") els.state.textContent = `streaming ${fmtElapsed(col.streamStartedAt)}`;
  else if (col.state === "compacting") els.state.textContent = `压缩中 ${fmtElapsed(col.streamStartedAt)}`;
}

let deepLinkSession = (() => {
  try { return new URLSearchParams(location.search).get("session") || ""; }
  catch { return ""; }
})();

async function tryApplyDeepLink() {
  if (!deepLinkSession) return;
  const targetRef = deepLinkSession;
  deepLinkSession = "";
  try {
    history.replaceState(null, "", location.pathname + location.hash);
  } catch {}
  const col = activeColumn();
  if (!col) return;
  const pools = [list.model.agentSessions ?? [], ...(list.model.groups ?? []).map((g) => g.sessions ?? [])];
  let matched = null;
  for (const pool of pools) {
    matched = pool.find((s) => s && (samePath(s.path, targetRef) || String(s.id) === targetRef));
    if (matched) break;
  }
  if (matched) {
    await col.openSession(matched);
    return;
  }
  if (/[\\/]|\.jsonl$/i.test(targetRef)) {
    await col.openSession({ path: targetRef, cwd: "" });
  }
}

function startUi() {
  if (started) return;
  started = true;
  hydrateIcons();
  measureScrollbarGutter();
  paintMobileHead();
  void pollHealth();
  setInterval(tickStreamingClock, 1000);
  void loadModels(activeColumn());
  void loadThinkingLevels();
  void list.load().then(() => void tryApplyDeepLink());
  void settingsModal.refreshConfig({ silent: true });
  void syncHeaderFromSession(activeColumn(), { delay: 0, force: true });
}

if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

window.addEventListener("pagehide", () => {
  const clients = columns.filter((c) => !c.released && c.clientId).map((c) => c.clientId);
  if (!clients.length) return;
  const payload = JSON.stringify({ clients });
  try {
    if (navigator.sendBeacon?.("/api/engine/detach", new Blob([payload], { type: "application/json" }))) return;
  } catch {}
  try {
    void nativeFetch("/api/engine/detach", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, keepalive: true });
  } catch {}
});

function scheduleClaimRetry() {
  clearTimeout(claimRetryTimer);
  claimRetryTimer = null;
  if (!awaitingEngine) return;
  claimRetryTimer = setTimeout(async () => {
    claimRetryTimer = null;
    if (!(await retryAwaitingClaim("timer")) && awaitingEngine) scheduleClaimRetry();
  }, 3000);
}

window.addEventListener("resize", () => maybeApplyLayout());
NARROW_QUERY.addEventListener?.("change", () => maybeApplyLayout());
window.visualViewport?.addEventListener("resize", () => maybeApplyLayout());
if (typeof ResizeObserver === "function") new ResizeObserver(() => maybeApplyLayout()).observe(document.documentElement);
document.addEventListener("visibilitychange", () => {
  maybeApplyLayout();
  if (document.visibilityState === "visible") {
    if (started) void pollHealth();
    void retryAwaitingClaim("visible");
  } else if (started) {
    scheduleHealthPoll();
  }
});
window.addEventListener("focus", () => void retryAwaitingClaim("focus"));

const resourcesPanel = createResourcesPanel({
  getColumns: () => columns, getActive: activeColumn, confirm: confirmModal, toast, refreshHealth: () => void pollHealth(),
});
enginesPopover = createEnginesPopover({
  button: els.stateEngines, getColumns: () => columns, getActive: activeColumn,
  confirm: confirmModal, toast, refreshHealth: () => void pollHealth(),
  openResources: () => resourcesPanel.open(),
  onReleased: () => void retryAwaitingClaim("local-release"),
});
capacityModal = createCapacityModal({
  getColumns: () => columns, getActive: activeColumn, confirm: confirmModal, toast,
  refreshHealth: () => void pollHealth(),
  onReleased: () => {
    void retryAwaitingClaim("capacity-release");
    if (enginesPopover?.isOpen) void enginesPopover.load();
  },
});
onEngineReleased(() => {
  void retryAwaitingClaim("broadcast");
  if (enginesPopover?.isOpen) void enginesPopover.load();
});
tabIdentity.onConflict((nextId) => void handleTabClientChange(nextId));

(async () => {
  const first = createColumnEntry(els.columns.querySelector(".column"));
  activeKey = first.key;
  maybeApplyLayout();
  first.setAttachState("idle");
  if (!(await claimEngineFor(first, { resume: () => retryAwaitingClaim("capacity") }))) {
    awaitingEngine = true;
    startUi();
    scheduleClaimRetry();
    return;
  }
  first.connect();
  startUi();
})();

initMobile({
  isMobileLayout,
  getActiveColumn: activeColumn,
  openNewSession: () => activeColumn()?.newSession(),
  openSettings: (tab) => settingsModal.open(tab),
  setSidebarOpen,
  sidebarOpen,
  els,
  toast,
  refreshModels: () => els.reloadModels?.click(),
  loadCommands,
  openWorkspace: (tab) => panels.openWorkspace(tab),
  closeWorkspace: () => panels.closePanel(),
});

window.__piShell = {
  get clientId() { return currentClientId(); },
  tabId: TAB_ID,
  get tabClientId() { return BASE_CLIENT_ID; },
  get columnClientId() { return currentClientId(); },
  get columnCount() { return columns.length; },
  get activeColumnKey() { return activeColumn()?.key ?? null; },
  columns: () => columns.map((c) => ({ key: c.key, clientId: c.clientId, sessionId: c.sessionId, state: c.state })),
  setColumns: (n) => setColumnCount(n),
  addColumn: () => addColumn(),
  closeColumn: (key) => closeColumn(columns.find((c) => c.key === key) || columns[columns.length - 1]),
  activateColumn: (key) => { const c = columns.find((x) => x.key === key); if (c) setActive(c); return c?.key ?? null; },
  claim: async () => { const c = activeColumn(); const ok = c ? await claimEngineFor(c) : false; if (ok) startUi(); return { ok, engine: selfEngine }; },
  get engine() { return selfEngine; },
  get engines() { return enginesSnapshot; },
  get awaitingEngine() { return awaitingEngine; },
  openEnginesPopover: () => enginesPopover?.open(),
  openCapacityModal: (opts) => openCapacityModal({ force: true, ...(opts || {}) }),
  get transcript() { return activeColumn()?.transcript ?? null; },
  list,
  openSessionPath: async (p) => {
    const c = activeColumn();
    if (!c) return { sessionId: null, entries: 0 };
    const data = await c.openSession({ path: p, cwd: "" });
    return { sessionId: data?.sessionId ?? null, entries: data?.entries?.length ?? 0 };
  },
  collapseState: getCollapseState,
  togglePalette: () => activeColumn()?.toggleCommandPanel(),
  syncHeader: (opts) => syncHeaderFromSession(activeColumn(), { delay: 0, force: true, ...(opts || {}) }),
  get sessionView() { const c = activeColumn(); return c ? sessionViews.get(c.clientId) ?? null : null; },
  get modelClientId() { return modelClientId; },
  ext: (frame) => activeColumn()?.handleExtRequest(frame),
  applyFrame: (frame) => activeColumn()?.applyFrame?.(frame),
  reconnect: () => activeColumn()?.manualRetry(),
  get watchdog() { return activeColumn()?.watchdogDebugState?.() ?? null; },
  setWatchdogIdleMs: (ms) => activeColumn()?.setWatchdogIdleMs?.(ms) ?? null,
  recoverColumn: (opts) => activeColumn()?.recover?.(opts) ?? null,
  dropConnection: ({ autoRetry = true } = {}) => {
    const c = activeColumn();
    if (!c) return false;
    c.disconnect();
    if (autoRetry) c.scheduleReconnect();
    return true;
  },
  get reconnectState() { return activeColumn()?.restoreDebug?.() ?? null; },
  get sessionPrefs() { const c = activeColumn(); return { model: c?.wantModel ?? null, thinkingLevel: c?.wantThinking ?? null }; },
  forceDisconnect: () => { const c = activeColumn(); if (!c) return; try { c.es?.close(); } catch {} c.scheduleReconnect(); },
  get connection() {
    const c = activeColumn();
    return {
      retryAttempt: c?.retryAttempt ?? 0, lastEntryId: c?.lastEntryId ?? null,
      disconnected: c ? c.el.reconnect.hidden === false : false,
      lastSeq: c?.lastSeq ?? null, lastResume: c?.lastResume ?? null,
    };
  },
  get currentSessionId() { return activeColumn()?.sessionId ?? null; },
  get liveNodeCount() { return activeColumn()?.liveView.size ?? 0; },
  get attachState() { return activeColumn()?.attachState ?? "idle"; },
  get isPinned() { return activeColumn()?.pinned ?? true; },
  isNearBottom: () => { const c = activeColumn(); if (!c) return true; const l = c.el.log; return l.scrollHeight - l.scrollTop - l.clientHeight <= 60; },
  scrollInfo: () => {
    const c = activeColumn();
    if (!c) return { scrollTop: 0, scrollHeight: 0, clientHeight: 0, pinned: true, jumpVisible: false };
    return {
      scrollTop: c.el.log.scrollTop, scrollHeight: c.el.log.scrollHeight, clientHeight: c.el.log.clientHeight,
      pinned: c.pinned, jumpVisible: !!(c.el.jumpBottom && !c.el.jumpBottom.hidden),
    };
  },
  jumpToBottom: () => activeColumn()?.el.jumpBottom.click(),
  openPath: async (p) => activeColumn()?.openSession({ path: p, cwd: "" }),
  retryAttach: () => { const c = activeColumn(); if (c?.attachSessionRef) c.openSession(c.attachSessionRef); },
  refreshStats: () => activeColumn()?.refreshStats(),
  prefs: () => ({ ...prefs }),
  setPreference: (key, value) => { writePrefs({ ...prefs, [key]: value }); applyPrefs(); return { ...prefs }; },
  toast: (text, kind, opts) => toast(text, kind, opts),
  closeToast: () => toaster.closeTop(),
  get toastState() { return toaster.debug(); },
  get searchHits() { return Number(els.search.dataset.hits ?? -1); },
  openResources: () => resourcesPanel.open(),
  closeResources: () => resourcesPanel.close(),
  get sidebarCollapsed() { return isSidebarCollapsed(); },
  setSidebarCollapsed,
  get sidebarPinned() { return sidebarPinned; },
  setSidebarPinned,
  openWorkspace: (tab) => panels.openWorkspace(tab),
  closeWorkspace: () => panels.closePanel(),
  get workspaceOpen() { return panels.isOpen(); },
  get workspacePinned() { return panels.isPinned(); },
  setWorkspacePinned: (v) => panels.setPinned(v),
  openSettingsTab: (tab) => settingsModal.open(tab),
  getTurnNav: () => activeColumn()?.turnNav?.getState?.() ?? null,
};
