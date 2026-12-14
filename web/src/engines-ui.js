// pi-shell · #87 引擎资源入口（顶栏下拉浮层 + 满池就地引导弹窗）
//
// 为什么单独一个模块：
//   - 顶栏 `引擎 N/4` 浮层、满池引导弹窗、`⋯ → 资源` 面板三处都要「同一套行排序 / 标题 / 状态标」，
//     写三份必然漂移 —— 这里的纯函数是唯一实现，三个 UI 都引用。
//   - 释放 = 一个动作（POST /api/engine/release + 本地列 markReleased + 跨标签页广播），
//     也只在这里实现一次；各入口只负责「释放后接着做什么」。
//
// 零第三方依赖；模块顶层不碰 DOM（纯函数部分可被 node 单测直接 import）。

const ENGINE_CHANNEL = "pi-shell-engines";
const RELEASED_STORAGE_KEY = "pi-shell-engine-released";

// ============================ 纯函数（可单测） ============================

/** RSS：整数 MB（≥100 不显示小数，其它一位小数）；null/非法 → "—" */
export function fmtMb(mb) {
  if (mb == null || !Number.isFinite(Number(mb))) return "—";
  const n = Number(mb);
  return `${n >= 100 ? Math.round(n) : Math.round(n * 10) / 10}MB`;
}

/** 占用/空闲时长的人话（60s 以下按秒，60m 以下按分，其它按小时）；非法 → null */
export function fmtSpan(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 60) return `${Math.round(n)} 秒`;
  const m = Math.round(n / 60);
  if (m < 60) return `${m} 分钟`;
  return `${Math.round(m / 60)} 小时`;
}

/** 项目短名：cwd 的最后一段（`C:/a/b` → `b`）；空 → "—" */
export function projectShortName(cwd) {
  const text = String(cwd ?? "").trim();
  if (!text) return "—";
  const parts = text.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "—";
}

/** 「标签页已关 · 后台闲置」= 没有 SSE 连接且不在流式中（释放它不会打断任何人） */
export function isDetachedIdle(row) {
  return Number(row?.sseCount ?? 0) === 0 && row?.state !== "streaming";
}

/**
 * 排序分档（浮层 / 满池弹窗 / 资源面板共用）：
 *   0 = 标签页已关闭且非流式（最该被释放，排最前）
 *   1 = 其它非当前页引擎（别的标签页 / 后台流式中）
 *   2 = 当前页的列（最后 —— 别让用户顺手关掉自己正在用的）
 */
export function engineRowRank(row, { localClients = [] } = {}) {
  const local = localClients.includes(row?.client);
  if (local) return 2;
  if (isDetachedIdle(row)) return 0;
  return 1;
}

/** 稳定排序：先分档，同档内「闲置最久」在前（idleSec 降序），其余保持原序 */
export function sortEngineRows(rows, { localClients = [] } = {}) {
  const local = [...(localClients ?? [])];
  return (Array.isArray(rows) ? rows : [])
    .map((row, index) => ({ row, index, rank: engineRowRank(row, { localClients: local }) }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const idleA = Number(a.row?.idleSec);
      const idleB = Number(b.row?.idleSec);
      if (Number.isFinite(idleA) && Number.isFinite(idleB) && idleA !== idleB) return idleB - idleA;
      return a.index - b.index;
    })
    .map((item) => item.row);
}

/** 行标题：自定义标题 → 本地列标题 → sessionId 前 8 位 → 「新会话」 */
export function engineDisplayTitle(row, col = null) {
  return row?.sessionTitle || col?.title || (row?.sessionId ? String(row.sessionId).slice(0, 8) : "新会话");
}

/** 状态标：当前页 / 当前页 · 其它列 / 标签页已关 · 后台闲置 / 其它标签页（· 后台运行中） */
export function engineStatusLabel(row, { localClients = [], activeClient = null } = {}) {
  if (localClients.includes(row?.client)) return row?.client === activeClient ? "当前页" : "当前页 · 其它列";
  if (isDetachedIdle(row)) return "标签页已关 · 后台闲置";
  if (row?.state === "streaming") return "其它标签页 · 后台运行中";
  return "其它标签页";
}

/** 行副信息：项目短名 · 状态标 · 空闲/占用时长（纯文本，浮层与弹窗同一口径） */
export function engineRowMeta(row, { localClients = [], activeClient = null } = {}) {
  const parts = [projectShortName(row?.cwd), engineStatusLabel(row, { localClients, activeClient })];
  const idle = fmtSpan(row?.idleSec);
  if (idle) parts.push(`空闲 ${idle}`);
  return parts.join(" · ");
}

/** 可一键清理的行（标签页已关且非流式） */
export function cleanableRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter(isDetachedIdle);
}

// ============================ 跨标签页释放广播 ============================

let channel = null;
let channelReady = false;

function engineChannel() {
  if (!channelReady) {
    channelReady = true;
    try {
      channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(ENGINE_CHANNEL) : null;
    } catch {
      channel = null;
    }
  }
  return channel;
}

/** 释放成功后广播一次：等引擎的标签页据此立即重认领（不等 3s 定时器） */
export function broadcastEngineReleased(detail = {}) {
  const payload = { type: "engine-released", at: Date.now(), ...detail };
  const ch = engineChannel();
  if (ch) {
    try {
      ch.postMessage(payload);
    } catch {}
  }
  // 降级：BroadcastChannel 不可用时靠 storage 事件（同源其它标签页；本页不会收到自己的写入）
  try {
    globalThis.localStorage?.setItem(RELEASED_STORAGE_KEY, JSON.stringify(payload));
  } catch {}
}

/** 监听其它标签页的释放广播；返回取消订阅函数 */
export function onEngineReleased(handler) {
  if (typeof handler !== "function") return () => {};
  const ch = engineChannel();
  const onMessage = (ev) => {
    if (ev?.data?.type === "engine-released") handler(ev.data);
  };
  ch?.addEventListener?.("message", onMessage);
  const onStorage = (ev) => {
    if (ev?.key !== RELEASED_STORAGE_KEY || !ev.newValue) return;
    try {
      const data = JSON.parse(ev.newValue);
      if (data?.type === "engine-released") handler(data);
    } catch {}
  };
  globalThis.window?.addEventListener?.("storage", onStorage);
  return () => {
    ch?.removeEventListener?.("message", onMessage);
    globalThis.window?.removeEventListener?.("storage", onStorage);
  };
}

// ============================ 释放动作（唯一实现） ============================

/** POST /api/engine/release；非 2xx → throw（调用方决定怎么提示） */
export async function requestEngineRelease(client) {
  const res = await fetch("/api/engine/release", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return data;
}

/** 拉一次引擎统计（浮层/弹窗打开时按需调用，不做周期轮询） */
export async function fetchEngineStats() {
  const res = await fetch("/api/engines/stats", { cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return data;
}

/**
 * 释放一个引擎行：流式中先确认；成功后标记本地列、广播、刷新顶栏计数。
 * @returns {Promise<boolean>} 是否真的释放了
 */
export async function releaseEngineRow(row, { getColumns, confirm, toast, refreshHealth, onReleased } = {}) {
  if (!row?.client) return false;
  if (row.state === "streaming") {
    const ok = await confirm?.("该引擎正在生成回答。释放会关掉它（会话文件保留，重新打开会话就能恢复）。继续？", {
      title: "释放引擎",
      confirmText: "释放",
      cancelText: "取消",
    });
    if (!ok) return false;
  }
  const data = await requestEngineRelease(row.client);
  const col = (getColumns?.() ?? []).find((c) => c.clientId === row.client) ?? null;
  if (col) col.markReleased?.("已释放（重新打开会话可恢复）");
  broadcastEngineReleased({ client: row.client, released: data?.released !== false });
  toast?.(data?.released === false ? "引擎已不在运行" : "已释放引擎", "info");
  refreshHealth?.();
  onReleased?.(row, data);
  return true;
}

/** 依次释放一批（一键清理已关标签页）；返回成功数量 */
export async function releaseEngineRows(rows, opts = {}) {
  let done = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    try {
      if (await releaseEngineRow(row, opts)) done += 1;
    } catch (err) {
      opts.toast?.(`释放失败：${err.message}`, "error");
    }
  }
  return done;
}

// ============================ DOM 小工具 ============================

const $ = (id) => document.getElementById(id);

function el(tag, className = "", text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** 行渲染：标题（+项目 tooltip）/ 副信息 / RSS / 操作按钮（actionLabel） */
function renderRow(row, { localClients, activeClient, actionLabel, onAction, disabled = false }) {
  const li = el("li", "engine-row");
  li.dataset.client = row.client;
  const main = el("div", "engine-row-main");
  const title = el("div", "engine-row-title", engineDisplayTitle(row));
  if (row.isCustomTitle) title.dataset.custom = "1";
  const meta = el("div", "engine-row-meta");
  const proj = el("span", "engine-row-proj", projectShortName(row.cwd));
  if (row.cwd) proj.title = String(row.cwd);
  const status = el("span", "engine-row-state", engineStatusLabel(row, { localClients, activeClient }));
  meta.append(proj, el("span", "engine-row-sep", "·"), status);
  const idle = fmtSpan(row.idleSec);
  if (idle) meta.append(el("span", "engine-row-sep", "·"), el("span", "engine-row-idle", `空闲 ${idle}`));
  meta.title = engineRowMeta(row, { localClients, activeClient });
  main.append(title, meta);

  const rss = el("span", "engine-row-rss", fmtMb(row.rssMB));
  rss.title = row.piPid ? `pi pid ${row.piPid}（含 MCP 子进程整棵树）` : "进程未启动";

  const btn = el("button", "engine-row-action", actionLabel);
  btn.type = "button";
  btn.dataset.role = "engine-row-action";
  btn.disabled = disabled;
  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    void onAction(row, btn);
  });

  li.append(main, rss, btn);
  return li;
}

// ============================ 顶栏下拉浮层 ============================

/**
 * 顶栏 `引擎 N/4` 的下拉浮层（1 步直达：看谁在占、谁已关、一键清理）。
 * @param {object} opts
 * @param {HTMLElement} opts.button 顶栏按钮（#engines）
 * @param {()=>Array} opts.getColumns 当前页的列
 * @param {()=>object|null} opts.getActive 当前活动列
 * @param {Function} opts.confirm 确认框
 * @param {Function} opts.toast 顶部提示
 * @param {()=>void} opts.refreshHealth 释放后刷新顶栏计数
 * @param {()=>void} opts.openResources 打开既有「资源」面板
 * @param {(info:{releasedClient?:string, count:number})=>void} [opts.onReleased] 释放后回调（唤醒等引擎的标签页）
 */
export function createEnginesPopover({
  button,
  getColumns,
  getActive,
  confirm,
  toast,
  refreshHealth,
  openResources,
  onReleased,
} = {}) {
  if (!button) return { open() {}, close() {}, toggle() {}, refresh() {}, get isOpen() { return false; } };

  const state = { open: false, rows: [], stats: null, busy: false };
  const panel = el("div", "engines-popover");
  panel.id = "engines-popover";
  panel.hidden = true;

  const head = el("div", "ep-head");
  const countEl = el("span", "ep-count", "引擎 —");
  const cleanBtn = el("button", "ep-clean", "清理已关标签页（0）");
  cleanBtn.type = "button";
  cleanBtn.dataset.role = "ep-clean";
  head.append(countEl, cleanBtn);

  const listEl = el("ul", "ep-list");
  const foot = el("div", "ep-foot");
  const detailBtn = el("button", "ep-detail", "详细资源面板…");
  detailBtn.type = "button";
  detailBtn.dataset.role = "ep-detail";
  foot.append(detailBtn);
  const statusEl = el("p", "ep-status");
  statusEl.hidden = true;

  panel.append(head, listEl, statusEl, foot);
  document.body.appendChild(panel);

  const localClients = () => (getColumns?.() ?? []).map((c) => c.clientId).filter(Boolean);
  const localColumn = (client) => (getColumns?.() ?? []).find((c) => c.clientId === client) ?? null;

  function setStatus(text, kind = "info") {
    statusEl.textContent = text || "";
    statusEl.dataset.kind = kind;
    statusEl.hidden = !text;
  }

  function paint() {
    const locals = localClients();
    const activeClient = getActive?.()?.clientId ?? null;
    const sorted = sortEngineRows(state.rows, { localClients: locals });
    const cleanables = cleanableRows(sorted);
    countEl.textContent = `引擎 ${state.stats?.count ?? sorted.length}/${state.stats?.max ?? "—"}`;
    cleanBtn.textContent = `清理已关标签页（${cleanables.length}）`;
    cleanBtn.disabled = state.busy || cleanables.length === 0;
    listEl.replaceChildren();
    for (const row of sorted) {
      listEl.appendChild(
        renderRow(row, {
          localClients: locals,
          activeClient,
          actionLabel: "释放",
          disabled: state.busy,
          onAction: (target) => releaseOne(target),
        }),
      );
    }
    if (!sorted.length) listEl.appendChild(el("li", "ep-empty", "当前没有运行中的引擎。"));
  }

  async function load() {
    try {
      state.stats = await fetchEngineStats();
      state.rows = Array.isArray(state.stats.engines) ? state.stats.engines : [];
      setStatus("");
    } catch (err) {
      setStatus(`读取引擎列表失败：${err.message}`, "error");
    }
    paint();
  }

  function position() {
    const r = button.getBoundingClientRect();
    panel.style.visibility = "hidden";
    panel.hidden = false;
    const width = panel.offsetWidth || 320;
    const left = Math.max(8, Math.min(Math.round(r.left), Math.round(window.innerWidth - width - 8)));
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.round(r.bottom + 6)}px`;
    panel.style.visibility = "";
  }

  async function open() {
    if (state.open) return;
    state.open = true;
    button.setAttribute("aria-expanded", "true");
    panel.hidden = false;
    position();
    await load();
    position();
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    button.setAttribute("aria-expanded", "false");
    panel.hidden = true;
    setStatus("");
  }

  function toggle() {
    return state.open ? close() : open();
  }

  async function releaseOne(row) {
    if (state.busy) return false;
    state.busy = true;
    setStatus("正在释放引擎…");
    paint();
    try {
      const released = await releaseEngineRow(row, {
        getColumns,
        confirm,
        toast,
        refreshHealth,
        onReleased: () => onReleased?.({ releasedClient: row.client, count: Math.max(0, (state.stats?.count ?? 1) - 1) }),
      });
      if (!released) setStatus("");
      else setStatus("");
      await load();
      return released;
    } catch (err) {
      setStatus(`释放失败：${err.message}`, "error");
      toast?.("释放引擎失败", "error");
      await load();
      return false;
    } finally {
      state.busy = false;
      paint();
    }
  }

  async function cleanDetached() {
    if (state.busy) return 0;
    const targets = cleanableRows(sortEngineRows(state.rows, { localClients: localClients() }));
    if (!targets.length) return 0;
    state.busy = true;
    setStatus(`正在清理 ${targets.length} 个已关标签页的引擎…`);
    paint();
    try {
      const done = await releaseEngineRows(targets, {
        getColumns,
        confirm,
        toast,
        refreshHealth,
        onReleased: () => onReleased?.({ releasedClient: targets[0]?.client, count: Math.max(0, (state.stats?.count ?? targets.length) - 1) }),
      });
      if (done) setStatus(`已清理 ${done} 个已关标签页的引擎`);
      await load();
      return done;
    } finally {
      state.busy = false;
      paint();
    }
  }

  button.addEventListener("click", (ev) => {
    ev.preventDefault();
    void toggle();
  });
  button.setAttribute("aria-haspopup", "true");
  button.setAttribute("aria-expanded", "false");

  cleanBtn.addEventListener("click", () => void cleanDetached());
  detailBtn.addEventListener("click", () => {
    close();
    openResources?.();
  });

  // 点外部关闭（按钮自身归 toggle 处理）
  document.addEventListener(
    "pointerdown",
    (ev) => {
      if (!state.open) return;
      if (panel.contains(ev.target) || button.contains(ev.target)) return;
      close();
    },
    true,
  );
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.open) {
      ev.preventDefault();
      close();
      button.focus();
    }
  });

  return {
    open,
    close,
    toggle,
    load,
    get isOpen() {
      return state.open;
    },
    get state() {
      return state;
    },
  };
}

// ============================ 满池就地引导弹窗 ============================

/**
 * 「引擎池已满」引导弹窗：列出引擎（已关标签页排最前），点「释放并继续」→ 释放 + 立即恢复挂起动作。
 * @param {object} opts 与 createEnginesPopover 同款依赖
 */
export function createCapacityModal({ getColumns, getActive, confirm, toast, refreshHealth, onReleased, openResources } = {}) {
  const state = { open: false, rows: [], stats: null, resume: null, busy: false, dismissed: false };
  const root = el("div", "capacity-modal");
  root.id = "capacity-modal";
  root.hidden = true;
  const box = el("div", "capacity-box");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-labelledby", "capacity-title");
  const head = el("header", "capacity-head");
  const title = el("h2", "capacity-title", "引擎池已满");
  title.id = "capacity-title";
  const closeX = el("button", "capacity-close", "×");
  closeX.type = "button";
  closeX.setAttribute("aria-label", "关闭");
  closeX.dataset.role = "capacity-later-x";
  head.append(title, closeX);
  const lead = el("p", "capacity-lead", "引擎默认不自动回收，释放一个不用的后台引擎即可立即使用当前会话。");
  const actions = el("div", "capacity-actions");
  const cleanBtn = el("button", "capacity-clean", "一键清理已关标签页并继续");
  cleanBtn.type = "button";
  cleanBtn.dataset.role = "capacity-clean";
  actions.append(cleanBtn);
  const listEl = el("ul", "capacity-list");
  const statusEl = el("p", "capacity-status");
  statusEl.hidden = true;
  const foot = el("footer", "capacity-foot");
  const laterBtn = el("button", "capacity-later", "稍后自己处理");
  laterBtn.type = "button";
  laterBtn.dataset.role = "capacity-later";
  foot.append(laterBtn);
  box.append(head, lead, actions, listEl, statusEl, foot);
  root.appendChild(box);
  document.body.appendChild(root);

  const localClients = () => (getColumns?.() ?? []).map((c) => c.clientId).filter(Boolean);

  function setStatus(text, kind = "info") {
    statusEl.textContent = text || "";
    statusEl.dataset.kind = kind;
    statusEl.hidden = !text;
  }

  function paint() {
    const locals = localClients();
    const activeClient = getActive?.()?.clientId ?? null;
    const sorted = sortEngineRows(state.rows, { localClients: locals });
    const cleanables = cleanableRows(sorted);
    const count = state.stats?.count ?? sorted.length;
    const max = state.stats?.max ?? "—";
    title.textContent = `引擎池已满（${count}/${max}）`;
    cleanBtn.textContent = `一键清理已关标签页并继续（${cleanables.length}）`;
    cleanBtn.disabled = state.busy || cleanables.length === 0;
    listEl.replaceChildren();
    for (const row of sorted) {
      listEl.appendChild(
        renderRow(row, {
          localClients: locals,
          activeClient,
          actionLabel: "释放并继续",
          disabled: state.busy,
          onAction: (target) => void releaseAndContinue(target),
        }),
      );
    }
    if (!sorted.length) listEl.appendChild(el("li", "ep-empty", "当前没有可释放的引擎。"));
  }

  async function load() {
    try {
      state.stats = await fetchEngineStats();
      state.rows = Array.isArray(state.stats.engines) ? state.stats.engines : [];
    } catch (err) {
      setStatus(`读取引擎列表失败：${err.message}`, "error");
    }
    paint();
  }

  function close({ dismissed = false } = {}) {
    state.open = false;
    root.hidden = true;
    setStatus("");
    if (dismissed) {
      state.dismissed = true;
      state.resume = null;
    }
  }

  /** 释放成功后的统一收尾：广播 + 刷新计数 + 关闭弹窗 + 立即执行挂起动作（不等 3s 定时器） */
  async function afterRelease(row, done) {
    if (!done) return false;
    onReleased?.({ releasedClient: row?.client, count: Math.max(0, (state.stats?.count ?? 1) - 1) });
    const resume = state.resume;
    state.resume = null;
    close();
    refreshHealth?.();
    if (typeof resume === "function") await resume();
    return true;
  }

  async function releaseAndContinue(row) {
    if (state.busy) return false;
    state.busy = true;
    setStatus("正在释放引擎…");
    paint();
    try {
      const done = await releaseEngineRow(row, { getColumns, confirm, toast, refreshHealth });
      return await afterRelease(row, done);
    } catch (err) {
      setStatus(`释放失败：${err.message}`, "error");
      toast?.("释放引擎失败", "error");
      await load();
      return false;
    } finally {
      state.busy = false;
      paint();
    }
  }

  async function cleanAndContinue() {
    if (state.busy) return 0;
    const targets = cleanableRows(sortEngineRows(state.rows, { localClients: localClients() }));
    if (!targets.length) return 0;
    state.busy = true;
    setStatus(`正在清理 ${targets.length} 个已关标签页的引擎…`);
    paint();
    try {
      const done = await releaseEngineRows(targets, { getColumns, confirm, toast, refreshHealth });
      await afterRelease(targets[0], done > 0);
      return done;
    } finally {
      state.busy = false;
      paint();
    }
  }

  cleanBtn.addEventListener("click", () => void cleanAndContinue());
  laterBtn.addEventListener("click", () => close({ dismissed: true }));
  closeX.addEventListener("click", () => close({ dismissed: true }));
  root.addEventListener("pointerdown", (ev) => {
    if (ev.target === root) close({ dismissed: true });
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.open) {
      ev.preventDefault();
      close({ dismissed: true });
    }
  });

  return {
    /**
     * 打开满池引导弹窗。
     * @param {{resume?:Function, force?:boolean}} [opts]
     *   resume = 释放成功后要立即继续的动作；force=true = 用户显式点开（清掉「稍后自己处理」标记）
     */
    async open({ resume = null, force = false } = {}) {
      if (force) state.dismissed = false;
      if (state.open) {
        // 同一时间只开一个：已有挂起动作时不被后来的覆盖（先到的那次仍是用户要continue的动作）
        if (!state.resume && typeof resume === "function") state.resume = resume;
        return false;
      }
      if (!force && state.dismissed) return false;
      state.open = true;
      state.resume = typeof resume === "function" ? resume : null;
      root.hidden = false;
      await load();
      return true;
    },
    close,
    get isOpen() {
      return state.open;
    },
    get dismissed() {
      return state.dismissed;
    },
    get state() {
      return state;
    },
  };
}
