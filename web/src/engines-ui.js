// pi-shell · #87 引擎资源入口（纯函数 + 跨标签页广播 + 顶栏浮层 + 满池弹窗）
// 零外部依赖、顶层不碰 DOM，供 bridge/test/engines-ui-pure.test.mjs 直接 import。

const ENGINE_CHANNEL = "pi-shell-engines";
const RELEASED_STORAGE_KEY = "pi-shell-engine-released";

// ---- 纯函数（可单测） ----
export function fmtMb(mb) {
  if (mb == null || !Number.isFinite(Number(mb))) return "—";
  const n = Number(mb);
  return `${n >= 100 ? Math.round(n) : Math.round(n * 10) / 10}MB`;
}

export function fmtSpan(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 60) return `${Math.round(n)} 秒`;
  const m = Math.round(n / 60);
  return m < 60 ? `${m} 分钟` : `${Math.round(m / 60)} 小时`;
}

export function projectShortName(cwd) {
  const parts = String(cwd ?? "").trim().replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "—";
}

export function isDetachedIdle(row) {
  return Number(row?.sseCount ?? 0) === 0 && row?.state !== "streaming";
}

export function engineRowRank(row, { localClients = [] } = {}) {
  if (localClients.includes(row?.client)) return 2;
  return isDetachedIdle(row) ? 0 : 1;
}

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

export function engineDisplayTitle(row, col = null) {
  return row?.sessionTitle || col?.title || (row?.sessionId ? String(row.sessionId).slice(0, 8) : "新会话");
}

export function engineStatusLabel(row, { localClients = [], activeClient = null } = {}) {
  if (localClients.includes(row?.client)) return row?.client === activeClient ? "当前页" : "当前页 · 其它列";
  if (isDetachedIdle(row)) return "标签页已关 · 后台闲置";
  return row?.state === "streaming" ? "其它标签页 · 后台运行中" : "其它标签页";
}

export function engineRowMeta(row, { localClients = [], activeClient = null } = {}) {
  const parts = [projectShortName(row?.cwd), engineStatusLabel(row, { localClients, activeClient })];
  const idle = fmtSpan(row?.idleSec);
  if (idle) parts.push(`空闲 ${idle}`);
  return parts.join(" · ");
}

export function cleanableRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter(isDetachedIdle);
}

// ---- 跨标签页释放广播 ----
let channel = null;
let channelReady = false;
function engineChannel() {
  if (!channelReady) {
    channelReady = true;
    try { channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(ENGINE_CHANNEL) : null; }
    catch { channel = null; }
  }
  return channel;
}

export function broadcastEngineReleased(detail = {}) {
  const payload = { type: "engine-released", at: Date.now(), ...detail };
  try { engineChannel()?.postMessage(payload); } catch {}
  try { globalThis.localStorage?.setItem(RELEASED_STORAGE_KEY, JSON.stringify(payload)); } catch {}
}

export function onEngineReleased(handler) {
  if (typeof handler !== "function") return () => {};
  const ch = engineChannel();
  const onMessage = (ev) => { if (ev?.data?.type === "engine-released") handler(ev.data); };
  const onStorage = (ev) => {
    if (ev?.key !== RELEASED_STORAGE_KEY || !ev.newValue) return;
    try {
      const data = JSON.parse(ev.newValue);
      if (data?.type === "engine-released") handler(data);
    } catch {}
  };
  ch?.addEventListener?.("message", onMessage);
  globalThis.window?.addEventListener?.("storage", onStorage);
  return () => {
    ch?.removeEventListener?.("message", onMessage);
    globalThis.window?.removeEventListener?.("storage", onStorage);
  };
}

// ---- 释放动作 ----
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

export async function fetchEngineStats() {
  const res = await fetch("/api/engines/stats", { cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return data;
}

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
  col?.markReleased?.("已释放（重新打开会话可恢复）");
  broadcastEngineReleased({ client: row.client, released: data?.released !== false });
  toast?.(data?.released === false ? "引擎已不在运行" : "已释放引擎", "info");
  refreshHealth?.();
  onReleased?.(row, data);
  return true;
}

export async function releaseEngineRows(rows, opts = {}) {
  let done = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    try { if (await releaseEngineRow(row, opts)) done += 1; }
    catch (err) { opts.toast?.(`释放失败：${err.message}`, "error"); }
  }
  return done;
}

// ---- DOM 辅助 ----
function el(tag, className = "", text = null, attrs = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, String(v));
  return node;
}

function renderRow(row, { localClients, activeClient, actionLabel, onAction, disabled = false }) {
  const li = el("li", "engine-row", null, { "data-client": row.client });
  const main = el("div", "engine-row-main");
  const title = el("div", "engine-row-title", engineDisplayTitle(row), row.isCustomTitle ? { "data-custom": "1" } : null);
  const meta = el("div", "engine-row-meta", null, { title: engineRowMeta(row, { localClients, activeClient }) });
  const proj = el("span", "engine-row-proj", projectShortName(row.cwd), row.cwd ? { title: String(row.cwd) } : null);
  meta.append(proj, el("span", "engine-row-sep", "·"), el("span", "engine-row-state", engineStatusLabel(row, { localClients, activeClient })));
  const idle = fmtSpan(row.idleSec);
  if (idle) meta.append(el("span", "engine-row-sep", "·"), el("span", "engine-row-idle", `空闲 ${idle}`));
  main.append(title, meta);

  const rss = el("span", "engine-row-rss", fmtMb(row.rssMB), {
    title: row.piPid ? `pi pid ${row.piPid}（含 MCP 子进程整棵树）` : "进程未启动",
  });
  const btn = el("button", "engine-row-action", actionLabel, { type: "button", "data-role": "engine-row-action" });
  btn.disabled = disabled;
  btn.addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); void onAction(row, btn); });
  li.append(main, rss, btn);
  return li;
}

// ---- 顶栏下拉浮层 ----
export function createEnginesPopover({ button, getColumns, getActive, confirm, toast, refreshHealth, openResources, onReleased } = {}) {
  if (!button) return { open() {}, close() {}, toggle() {}, load() {}, get isOpen() { return false; } };
  const state = { open: false, rows: [], stats: null, busy: false };
  const panel = el("div", "engines-popover", null, { id: "engines-popover", hidden: "" });
  const countEl = el("span", "ep-count", "引擎 —");
  const cleanBtn = el("button", "ep-clean", "清理已关标签页（0）", { type: "button", "data-role": "ep-clean" });
  const head = el("div", "ep-head");
  head.append(countEl, cleanBtn);
  const listEl = el("ul", "ep-list");
  const statusEl = el("p", "ep-status", null, { hidden: "" });
  const detailBtn = el("button", "ep-detail", "详细资源面板…", { type: "button", "data-role": "ep-detail" });
  const foot = el("div", "ep-foot");
  foot.append(detailBtn);
  panel.append(head, listEl, statusEl, foot);
  document.body.appendChild(panel);

  const localClients = () => (getColumns?.() ?? []).map((c) => c.clientId).filter(Boolean);
  const setStatus = (text, kind = "info") => { statusEl.textContent = text || ""; statusEl.dataset.kind = kind; statusEl.hidden = !text; };

  function paint() {
    const locals = localClients();
    const activeClient = getActive?.()?.clientId ?? null;
    const sorted = sortEngineRows(state.rows, { localClients: locals });
    const cleanables = cleanableRows(sorted);
    countEl.textContent = `引擎 ${state.stats?.count ?? sorted.length}/${state.stats?.max ?? "—"}`;
    cleanBtn.textContent = `清理已关标签页（${cleanables.length}）`;
    cleanBtn.disabled = state.busy || cleanables.length === 0;
    listEl.replaceChildren(
      ...(sorted.length
        ? sorted.map((row) => renderRow(row, { localClients: locals, activeClient, actionLabel: "释放", disabled: state.busy, onAction: releaseOne }))
        : [el("li", "ep-empty", "当前没有运行中的引擎。")]),
    );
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
    panel.style.left = `${Math.max(8, Math.min(Math.round(r.left), Math.round(window.innerWidth - width - 8)))}px`;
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

  async function releaseOne(row) {
    if (state.busy) return false;
    state.busy = true;
    setStatus("正在释放引擎…");
    paint();
    try {
      const released = await releaseEngineRow(row, {
        getColumns, confirm, toast, refreshHealth,
        onReleased: () => onReleased?.({ releasedClient: row.client, count: Math.max(0, (state.stats?.count ?? 1) - 1) }),
      });
      setStatus("");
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
        getColumns, confirm, toast, refreshHealth,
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

  button.setAttribute("aria-haspopup", "true");
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", (ev) => { ev.preventDefault(); void (state.open ? close() : open()); });
  cleanBtn.addEventListener("click", () => void cleanDetached());
  detailBtn.addEventListener("click", () => { close(); openResources?.(); });
  document.addEventListener("pointerdown", (ev) => {
    if (state.open && !panel.contains(ev.target) && !button.contains(ev.target)) close();
  }, true);
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.open) { ev.preventDefault(); close(); button.focus(); }
  });

  return { open, close, toggle: () => (state.open ? close() : open()), load, get isOpen() { return state.open; }, get state() { return state; } };
}

// ---- 满池就地引导弹窗 ----
export function createCapacityModal({ getColumns, getActive, confirm, toast, refreshHealth, onReleased } = {}) {
  const state = { open: false, rows: [], stats: null, resume: null, busy: false, dismissed: false };
  const root = el("div", "capacity-modal", null, { id: "capacity-modal", hidden: "" });
  const box = el("div", "capacity-box", null, { role: "dialog", "aria-modal": "true", "aria-labelledby": "capacity-title" });
  const head = el("header", "capacity-head");
  const title = el("h2", "capacity-title", "引擎池已满", { id: "capacity-title" });
  const closeX = el("button", "capacity-close", "×", { type: "button", "aria-label": "关闭", "data-role": "capacity-later-x" });
  head.append(title, closeX);
  const lead = el("p", "capacity-lead", "引擎默认不自动回收，释放一个不用的后台引擎即可立即使用当前会话。");
  const cleanBtn = el("button", "capacity-clean", "一键清理已关标签页并继续", { type: "button", "data-role": "capacity-clean" });
  const actions = el("div", "capacity-actions");
  actions.append(cleanBtn);
  const listEl = el("ul", "capacity-list");
  const statusEl = el("p", "capacity-status", null, { hidden: "" });
  const laterBtn = el("button", "capacity-later", "稍后自己处理", { type: "button", "data-role": "capacity-later" });
  const foot = el("footer", "capacity-foot");
  foot.append(laterBtn);
  box.append(head, lead, actions, listEl, statusEl, foot);
  root.appendChild(box);
  document.body.appendChild(root);

  const localClients = () => (getColumns?.() ?? []).map((c) => c.clientId).filter(Boolean);
  const setStatus = (text, kind = "info") => { statusEl.textContent = text || ""; statusEl.dataset.kind = kind; statusEl.hidden = !text; };

  function paint() {
    const locals = localClients();
    const activeClient = getActive?.()?.clientId ?? null;
    const sorted = sortEngineRows(state.rows, { localClients: locals });
    const cleanables = cleanableRows(sorted);
    title.textContent = `引擎池已满（${state.stats?.count ?? sorted.length}/${state.stats?.max ?? "—"}）`;
    cleanBtn.textContent = `一键清理已关标签页并继续（${cleanables.length}）`;
    cleanBtn.disabled = state.busy || cleanables.length === 0;
    listEl.replaceChildren(
      ...(sorted.length
        ? sorted.map((row) => renderRow(row, { localClients: locals, activeClient, actionLabel: "释放并继续", disabled: state.busy, onAction: (t) => void releaseAndContinue(t) }))
        : [el("li", "ep-empty", "当前没有可释放的引擎。")]),
    );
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
    if (dismissed) { state.dismissed = true; state.resume = null; }
  }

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
  root.addEventListener("pointerdown", (ev) => { if (ev.target === root) close({ dismissed: true }); });
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && state.open) { ev.preventDefault(); close({ dismissed: true }); } });

  return {
    async open({ resume = null, force = false } = {}) {
      if (force) state.dismissed = false;
      if (state.open) {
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
    get isOpen() { return state.open; },
    get dismissed() { return state.dismissed; },
    get state() { return state; },
  };
}
