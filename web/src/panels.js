// pi-shell · 右侧面板（会话树三档 / 工作区文件 + 单槽预览 / Git Diff / 本轮改动）
import { $, copyText, el } from "./dom.js";
import { xIcon } from "./icons.js";
import { renderMarkdown } from "./markdown.js";

const TREE_TYPE_LABELS = {
  model_change: "模型切换", thinking_level_change: "思考级别", toolResult: "工具结果",
  compaction: "系统压缩", branch_summary: "分支摘要", mode_change: "模式切换", system: "系统",
};
const TREE_MODES = [
  ["user", "仅我的消息", "只看我发出的提问"],
  ["chat", "完整对话", "我 + AI 对话节点"],
  ["all", "全部原始节点", "含模型切换 / 思考级别 / 工具结果等技术节点"],
];
const ROLE_TEXT = { user: "你的消息", assistant: "pi 回复", tool: "工具结果", toolResult: "工具结果", system: "system" };
const KIND_LABELS = { A: "新增", M: "修改", D: "删除" };

const TREE_INDENT_STEP = 12;
const TREE_INDENT_LEVELS = 3;
const TREE_ROW_CAP = 4000;
const TREE_MAIN_ALL_MAX = 1500;
const TREE_MAIN_HEAD = 300;
const TREE_MAIN_TAIL = 1200;
const TREE_PAGE = 500;

const pathDirname = (p) => { const i = p.lastIndexOf("/"); return i >= 0 ? p.slice(0, i) : ""; };
const pathBase = (p) => {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) : s;
};
const fmtBytes = (n) => (n < 1024 ? `${n}B` : n < 1048576 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1048576).toFixed(1)}MB`);
const fmtMs = (ms) => {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const t = Math.round(n / 1000);
  return `${Math.floor(t / 60)}m ${String(t % 60).padStart(2, "0")}s`;
};
const treeClock = (ts) => {
  const d = ts ? new Date(ts) : null;
  if (!d || Number.isNaN(d.getTime())) return "--:--";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const nodeClock = (ts) => {
  const d = ts ? new Date(ts) : null;
  if (!d || Number.isNaN(d.getTime())) return "--:--:--";
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
};

function entryLabel(entry) {
  if (entry?.type !== "message") return TREE_TYPE_LABELS[entry?.type] || "其他节点";
  const role = entry.message?.role || "?";
  const who = role === "user" ? "我" : role === "assistant" ? "AI" : role === "system" ? "系统" : role === "tool" || role === "toolResult" ? "工具" : role;
  const content = entry.message?.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content) ? content.filter((b) => b.type === "text").map((b) => b.text).join(" ") : "";
  return `${who}: ${text.replace(/\s+/g, " ").slice(0, 48) || "(无文本)"}`;
}

function entryTextOf(entry) {
  const content = entry?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b?.type === "text" ? b.text || "" : b?.type === "thinking" ? `[思考] ${b.thinking || ""}` : b?.type === "toolCall" ? `[工具] ${b.name || ""}` : ""))
    .filter(Boolean)
    .join("\n");
}

function treeCopyText(entry) {
  const content = entry?.message?.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content) ? content.filter((b) => b.type === "text").map((b) => b.text).join(" ") : "";
  return text.trim() || entryLabel(entry);
}

function treeKindSymbol(entry) {
  if (entry?.type !== "message") return "·";
  const role = entry.message?.role;
  return role === "user" ? "○" : role === "assistant" ? "◆" : role === "tool" || role === "toolResult" ? "▸" : role === "system" ? "▪" : "◇";
}

function buildSessionTreeIndex(tree) {
  const nodes = new Map();
  const order = [];
  const stack = [];
  const roots = Array.isArray(tree) ? tree : [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push({ node: roots[i], parentId: null, depth: 0 });
  while (stack.length) {
    const { node, parentId, depth } = stack.pop();
    const entry = node?.entry || {};
    const id = entry.id || `__anon_${order.length}`;
    const record = { id, entry, parentId, depth, childIds: [], size: 1, text: `${id} ${entryLabel(entry)}`.toLowerCase() };
    nodes.set(id, record);
    order.push(id);
    if (parentId && nodes.has(parentId)) nodes.get(parentId).childIds.push(id);
    const kids = Array.isArray(node?.children) ? node.children : [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], parentId: id, depth: depth + 1 });
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const rec = nodes.get(order[i]);
    for (const cid of rec.childIds) rec.size += nodes.get(cid)?.size || 0;
  }
  return { nodes, order };
}

function sessionMainPath(index, leafId) {
  let id = leafId && index.nodes.has(leafId) ? leafId : index.order[index.order.length - 1];
  const path = [];
  const seen = new Set();
  while (id && index.nodes.has(id) && !seen.has(id)) {
    seen.add(id);
    const rec = index.nodes.get(id);
    path.push(rec);
    id = rec.parentId;
  }
  return path.reverse();
}

function relativeInside(root, abs) {
  const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const r = norm(root);
  const a = norm(abs);
  if (!r || !a) return null;
  if (a.toLowerCase() === r.toLowerCase()) return "";
  return a.toLowerCase().startsWith(`${r.toLowerCase()}/`) ? a.slice(r.length + 1) : null;
}

function panelErrorText(err, prefix) {
  if (err?.status === 409 || err?.code === "ENGINE_NOT_BOUND") return "当前列正在连接或未绑定会话";
  return `${prefix}：${err?.code ? `${err.code} ` : ""}${err?.message || err}`;
}

function panelErrorBox(err, prefix, retry) {
  const box = el("div", "panel-error", null, { "data-role": "panel-error" });
  box.appendChild(el("span", "", panelErrorText(err, prefix)));
  if (retry) {
    const btn = el("button", "panel-retry", "重试", { type: "button", "data-role": "panel-retry" });
    btn.addEventListener("click", () => void retry());
    box.appendChild(btn);
  }
  return box;
}

export function createPanels({
  panelJson,
  getActiveColumn,
  getWorkspaceRoot,
  list,
  toast,
  showNotice,
  setActive,
}) {
  const panelEl = $("panel");
  const panelTitle = $("panel-title");
  const panelBody = $("panel-body");
  const panelClose = $("panel-close");
  const panelAction = $("panel-action");
  const panelProj = $("panel-proj");

  let openPanelKind = null;
  let panelSigAtOpen = "";
  let panelRefreshTimer = null;
  let treePanelCache = null;
  let fileCwd = "";
  let filePanelState = null;
  const changesPanel = { open: false, mode: "turn", sessionId: null, turn: null, signature: "", body: null };

  const currentSessionId = () => getActiveColumn()?.sessionId || null;
  const panelSignature = () => {
    const c = getActiveColumn();
    return `${c?.clientId || ""}|${c?.sessionId || ""}|${c?.cwd || ""}|${c?.attachState || ""}`;
  };

  function setPanelProj(name, cwd) {
    if (!panelProj) return;
    panelProj.textContent = name ? `· ${name}` : "";
    panelProj.title = name ? `所属项目：${cwd || name}` : "";
    panelProj.hidden = !name;
  }

  function openPanel(title, { actionLabel, onAction, projectName } = {}) {
    changesPanel.open = false;
    changesPanel.body = null;
    panelEl.hidden = false;
    panelTitle.textContent = title;
    const col = getActiveColumn();
    setPanelProj(projectName || col?.cwd?.split(/[\\/]/).filter(Boolean).pop() || "", col?.cwd);
    panelBody.classList.remove("is-files", "is-tree");
    panelAction.hidden = !actionLabel;
    panelAction.textContent = actionLabel || "";
    panelAction.onclick = onAction || null;
    panelBody.replaceChildren();
  }

  function closePanel() {
    panelEl.hidden = true;
    panelBody.replaceChildren();
    panelBody.classList.remove("is-files", "is-tree");
    openPanelKind = null;
    filePanelState = null;
    changesPanel.open = false;
    changesPanel.body = null;
  }

  function markPanelOpen(kind) {
    clearTimeout(panelRefreshTimer);
    panelRefreshTimer = null;
    openPanelKind = kind;
    panelSigAtOpen = panelSignature();
  }

  function refreshForActiveColumn() {
    if (panelEl.hidden || !openPanelKind) return;
    panelSigAtOpen = panelSignature();
    if (openPanelKind === "tree") void openTree();
    else if (openPanelKind === "files") void openFiles("");
    else if (openPanelKind === "diff") void openDiff();
    else if (openPanelKind === "changes") void openChanges();
  }

  function maybeRefreshForActiveColumn() {
    if (panelEl.hidden || !openPanelKind) return;
    if (panelSignature() === panelSigAtOpen) return;
    clearTimeout(panelRefreshTimer);
    panelRefreshTimer = setTimeout(refreshForActiveColumn, 120);
  }

  // ---- Fork / Clone ----
  async function refreshAfterBranch(sessionFile, col = getActiveColumn()) {
    if (sessionFile && col) {
      try { await col.openSession({ path: sessionFile, cwd: col.cwd }); }
      catch (err) { showNotice(`刷新分支会话失败：${err.message}`, true); }
    }
    await list.load();
  }

  async function forkAt(entryId, { col = getActiveColumn(), silent = false } = {}) {
    if (!col) return { ok: false, reason: "没有活动列" };
    col.beginBranch?.();
    try {
      const data = await col.postJson("/api/session/fork", { entryId });
      if (data?.cancelled) {
        if (!silent) showNotice("扩展取消了 fork", true);
        return { ok: false, cancelled: true, reason: "cancelled" };
      }
      if (!silent) toast(`已 fork 到新会话 ${String(data.sessionId).slice(0, 8)}`);
      await refreshAfterBranch(data.sessionFile, col);
      return { ok: true, data };
    } catch (err) {
      if (!silent) showNotice(`fork 失败：${err.message}`, true);
      return { ok: false, reason: err.code || err.message, status: err.status ?? null };
    } finally {
      col.endBranch?.();
    }
  }

  async function cloneSession() {
    const col = getActiveColumn();
    if (!col) return;
    try {
      const data = await col.postJson("/api/session/clone");
      if (data?.cancelled) return showNotice("扩展取消了 clone", true);
      toast(`已 clone 到新会话 ${String(data.sessionId).slice(0, 8)}`);
      await refreshAfterBranch(data.sessionFile);
    } catch (err) {
      showNotice(`clone 失败：${err.message}`, true);
    }
  }

  // ---- 会话树（3 档：仅我的消息 / 完整对话 / 全部原始节点） ----
  let locateTimer = null;
  function locateEntryInLog(id, mainIds = null, flashMs = 1200) {
    const log = getActiveColumn()?.root?.querySelector?.("[data-role=log]") || $("log");
    if (!log || !id) return false;
    const node = log.querySelector(`[data-entry-id="${CSS.escape(id)}"]`);
    if (!node) { toast("该条目不在当前分支，可用「从此处继续」从它新建分支", "warning"); return false; }
    if (mainIds && !mainIds.has(id)) toast("该条目不在当前分支，可用「从此处继续」从它新建分支", "warning");
    for (const old of log.querySelectorAll(".is-located")) old.classList.remove("is-located");
    const logBox = log.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    log.scrollTop = Math.max(0, log.scrollTop + (box.top - logBox.top) - Math.max(0, (log.clientHeight - box.height) / 2));
    node.classList.add("is-located");
    clearTimeout(locateTimer);
    locateTimer = setTimeout(() => node.classList.remove("is-located"), flashMs);
    return true;
  }

  function treeRowElement(record, { branch = false, isLeaf = false } = {}) {
    const row = el("div", `tree-row tree-node${branch ? " is-branch" : ""}${isLeaf ? " is-leaf" : ""}`, null, {
      "data-entry-id": record.id,
      "data-depth": String(record.depth),
      "data-leaf": isLeaf ? "true" : "false",
      tabIndex: -1,
      role: "option",
      "aria-selected": "false",
    });
    const level = branch ? Math.min(record.depth, TREE_INDENT_LEVELS) + 1 : Math.min(record.depth, TREE_INDENT_LEVELS);
    row.style.paddingLeft = `${Math.min(level, TREE_INDENT_LEVELS) * TREE_INDENT_STEP}px`;
    const lblText = entryLabel(record.entry);
    row.append(
      el("span", "tree-time", treeClock(record.entry?.timestamp)),
      el("span", "tree-kind", treeKindSymbol(record.entry)),
      el("span", "tree-label", lblText, { title: lblText }),
    );
    if (isLeaf) row.appendChild(el("span", "tree-current", "当前"));
    if (record.depth > TREE_INDENT_LEVELS) row.appendChild(el("span", "tree-depth", `D${record.depth}`));
    if (record.entry?.type === "message" && record.entry?.message?.role === "user") {
      const btn = el("button", "tree-fork", "fork", { type: "button", "data-fork-entry": record.id });
      btn.addEventListener("click", (ev) => { ev.stopPropagation(); void forkAt(record.id); });
      row.appendChild(btn);
    }
    return row;
  }

  function renderTreeView(tree, leafId) {
    const index = buildSessionTreeIndex(tree);
    const total = index.order.length;
    const listEl = el("div", "tree tree-flat", null, { "data-role": "tree", "data-leaf-id": leafId || "" });
    panelBody.appendChild(listEl);
    if (!total) return void listEl.appendChild(el("p", "panel-note", "（这个会话还没有条目）"));

    const path = sessionMainPath(index, leafId);
    const mainIds = new Set(path.map((r) => r.id));
    const pathIndex = new Map(path.map((r, i) => [r.id, i]));
    const leafRecord = path[path.length - 1] || null;
    const rowsById = new Map();
    const branchStates = new Map();
    let rowCount = 0;
    let mode = "main";
    let fullLoaded = 0, middleLoaded = 0, middleStart = 0, middleEnd = 0;
    let middleFold = null, tailAnchor = null;
    let branchOnlyOn = false, branchList = [], branchLoaded = 0, branchIdSet = new Set();

    const toolbar = el("div", "tree-toolbar", null, { "data-role": "tree-toolbar" });
    const stats = el("span", "tree-stats", null, { "data-role": "tree-stats" });
    toolbar.appendChild(stats);
    const toolBtn = (text, role) => {
      const b = el("button", "tree-tool", text, { type: "button", "data-role": role });
      toolbar.appendChild(b);
      return b;
    };
    const btnLocate = toolBtn("跳到当前叶子", "tree-locate");
    const btnExpandAll = toolBtn("展开全部（分页）", "tree-expand");
    const btnCollapseAll = toolBtn("折叠全部", "tree-collapse");
    const btnBranchOnly = toolBtn("仅看分支点", "tree-branch-only");
    btnBranchOnly.setAttribute("aria-pressed", "false");
    const btnSearchFocus = toolBtn("搜索", "tree-search-focus");
    listEl.appendChild(toolbar);

    const searchRow = el("div", "tree-search");
    const searchInput = el("input", "tree-search-input", null, { type: "search", placeholder: "搜索节点 id / 内容…", "data-role": "tree-search" });
    const searchCount = el("span", "tree-search-count", null, { "data-role": "tree-search-count" });
    searchRow.append(searchInput, searchCount);
    listEl.appendChild(searchRow);

    const nodeInfo = el("div", "tree-nodeinfo", null, { "data-role": "tree-nodeinfo", hidden: true });
    const infoRole = el("span", "tree-nodeinfo-role", null, { "data-role": "tree-nodeinfo-role" });
    const infoTime = el("span", "tree-nodeinfo-time", null, { "data-role": "tree-nodeinfo-time" });
    const infoDur = el("span", "tree-nodeinfo-dur", null, { "data-role": "tree-nodeinfo-dur" });
    const infoTokens = el("span", "tree-nodeinfo-tokens", null, { "data-role": "tree-nodeinfo-tokens" });
    const infoHead = el("div", "tree-nodeinfo-head");
    infoHead.append(infoRole, infoTime, infoDur, infoTokens);
    const infoText = el("div", "tree-nodeinfo-text", null, { "data-role": "tree-nodeinfo-text" });
    const infoActions = el("div", "tree-nodeinfo-actions");
    const actBtn = (label, role) => {
      const b = el("button", "tree-nodeinfo-btn", label, { type: "button", "data-role": role });
      infoActions.appendChild(b);
      return b;
    };
    const btnContinue = actBtn("从此处继续", "tree-continue");
    const btnCopy = actBtn("复制消息", "tree-copy");
    const btnGoto = actBtn("在对话中定位", "tree-goto");
    nodeInfo.append(infoHead, infoText, infoActions);
    panelBody.appendChild(nodeInfo);

    const remaining = () => TREE_ROW_CAP - rowCount;
    const addRow = (node, before = null) => {
      if (remaining() <= 0) return false;
      if (before && before.parentNode === listEl) listEl.insertBefore(node, before);
      else listEl.appendChild(node);
      rowCount++;
      return true;
    };
    const addBatch = (nodes, before = null) => {
      let added = 0;
      if (before && before.parentNode === listEl) {
        for (const n of nodes) { if (remaining() <= 0) break; listEl.insertBefore(n, before); rowCount++; added++; }
        return added;
      }
      const frag = document.createDocumentFragment();
      for (const n of nodes) { if (remaining() <= 0) break; frag.appendChild(n); rowCount++; added++; }
      if (frag.childNodes.length) listEl.appendChild(frag);
      return added;
    };
    const removeRows = (nodes) => {
      for (const n of nodes) {
        if (!n?.parentNode) continue;
        n.remove();
        rowCount = Math.max(0, rowCount - 1);
        const id = n.dataset?.entryId;
        if (id && rowsById.get(id) === n) rowsById.delete(id);
      }
    };
    const clearRows = () => {
      for (const n of [...listEl.querySelectorAll(":scope > .tree-row")]) n.remove();
      rowCount = 0;
      rowsById.clear();
      branchStates.clear();
      middleFold = tailAnchor = null;
      middleLoaded = middleStart = middleEnd = fullLoaded = 0;
    };

    const syncStats = () => {
      stats.textContent = mode === "branch"
        ? `仅分支点 ${branchList.length} / ${total} 节点 · 显示 ${rowCount}`
        : `共 ${total} 节点 · 显示 ${rowCount}`;
      if (mode === "full") {
        if (remaining() <= 0) { btnExpandAll.textContent = `已达 DOM 上限 ${TREE_ROW_CAP} 行`; btnExpandAll.disabled = true; }
        else if (fullLoaded >= total) { btnExpandAll.textContent = "已全部展开"; btnExpandAll.disabled = true; }
        else { btnExpandAll.textContent = `继续展开（剩余 ${total - fullLoaded} 节点）`; btnExpandAll.disabled = false; }
      } else {
        btnExpandAll.textContent = "展开全部（分页）";
        btnExpandAll.disabled = remaining() <= 0;
      }
    };

    const mainRow = (rec) => {
      const node = treeRowElement(rec, { isLeaf: rec.id === leafRecord?.id });
      rowsById.set(rec.id, node);
      return node;
    };
    const branchRecords = (offs) => {
      const out = [];
      const st = [...offs].reverse();
      while (st.length) {
        const rec = index.nodes.get(st.pop());
        if (!rec) continue;
        out.push(rec);
        for (let i = rec.childIds.length - 1; i >= 0; i--) st.push(rec.childIds[i]);
      }
      return out;
    };

    const loadBranchPage = (rec, st) => {
      if (!st.records) st.records = branchRecords(st.offs);
      const chunk = st.records.slice(st.loaded, st.loaded + Math.min(TREE_PAGE, Math.max(0, remaining())));
      if (chunk.length) {
        const nodes = chunk.map((n) => { const r = treeRowElement(n, { branch: true }); rowsById.set(n.id, r); st.rowEls.push(r); return r; });
        addBatch(nodes, st.loadEl?.parentNode === listEl ? st.loadEl : null);
        st.loaded += chunk.length;
      }
      const left = st.records.length - st.loaded;
      if (st.loadEl) {
        const btn = st.loadEl.querySelector("button");
        if (left > 0 && remaining() > 0) { st.loadEl.hidden = false; btn.textContent = `继续加载这层（还有 ${left} 行）`; btn.disabled = false; }
        else if (left > 0) { st.loadEl.hidden = false; btn.textContent = `已达 DOM 上限 ${TREE_ROW_CAP} 行`; btn.disabled = true; }
        else { removeRows([st.loadEl]); st.loadEl = null; }
      }
      st.textEl.textContent = `−${st.offCount} 分支 · 展开 ${st.loaded}/${st.folded} 层`;
      syncStats();
    };

    const toggleBranch = (rec, summaryEl, textEl, offs, folded) => {
      let st = branchStates.get(rec.id);
      if (st?.expanded) {
        removeRows(st.rowEls);
        if (st.loadEl) removeRows([st.loadEl]);
        st.rowEls = []; st.loadEl = null; st.loaded = 0; st.expanded = false;
        summaryEl.setAttribute("aria-expanded", "false");
        textEl.textContent = `+${offs.length} 分支 · 折叠 ${folded} 层`;
        return syncStats();
      }
      if (!st) {
        st = { expanded: false, records: null, offs, folded, offCount: offs.length, loaded: 0, rowEls: [], loadEl: null, summaryEl, textEl };
        branchStates.set(rec.id, st);
      }
      st.expanded = true;
      summaryEl.setAttribute("aria-expanded", "true");
      if (!st.records) st.records = branchRecords(offs);
      if (!st.loadEl && st.loaded < st.records.length && remaining() > 0) {
        const loadEl = el("div", "tree-row tree-more", null, { "data-role": "tree-more" });
        const btn = el("button", "tree-more-btn", "继续加载这层", { type: "button" });
        btn.addEventListener("click", () => loadBranchPage(rec, st));
        loadEl.appendChild(btn);
        summaryEl.after(loadEl);
        rowCount++;
        st.loadEl = loadEl;
      }
      loadBranchPage(rec, st);
    };

    const summaryFor = (rec) => {
      const offs = rec.childIds.filter((id) => !mainIds.has(id));
      if (!offs.length) return null;
      const folded = offs.reduce((s, id) => s + (index.nodes.get(id)?.size || 0), 0);
      const box = el("div", "tree-row tree-branch-summary", null, {
        "data-role": "tree-branch-summary", "data-branch-of": rec.id, "data-folded": String(folded),
        role: "button", tabIndex: 0, "aria-expanded": "false",
      });
      const text = el("span", "tree-branch-text", `+${offs.length} 分支 · 折叠 ${folded} 层`);
      box.appendChild(text);
      const act = (ev) => {
        if (ev.type === "keydown" && ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        toggleBranch(rec, box, text, offs, folded);
      };
      box.addEventListener("click", act);
      box.addEventListener("keydown", act);
      return box;
    };

    const syncMiddleFold = () => {
      if (!middleFold) return;
      const left = middleEnd - middleStart - middleLoaded;
      middleFold._text.textContent = left > 0 ? `… 折叠中间 ${left} 个主干节点` : "… 中间主干已全部展开";
      middleFold._btn.textContent = left <= 0 ? "已展开" : remaining() <= 0 ? `已达 DOM 上限 ${TREE_ROW_CAP} 行` : "展开 500";
      middleFold._btn.disabled = left <= 0 || remaining() <= 0;
    };

    const loadMiddlePage = () => {
      const left = middleEnd - middleStart - middleLoaded;
      if (left <= 0) return;
      const want = Math.min(TREE_PAGE, left);
      const nodes = [];
      let placed = 0;
      while (placed < want && rowCount + nodes.length < TREE_ROW_CAP) {
        const rec = path[middleStart + middleLoaded + placed];
        if (!rec) break;
        nodes.push(mainRow(rec));
        const s = summaryFor(rec);
        if (s && rowCount + nodes.length < TREE_ROW_CAP) nodes.push(s);
        placed++;
      }
      if (placed) { addBatch(nodes, tailAnchor); middleLoaded += placed; }
      syncMiddleFold();
      syncStats();
    };

    const isUserRec = (rec) => rec?.entry?.type === "message" && rec.entry.message?.role === "user";
    const nodeDuration = (rec) => {
      const msg = rec.entry?.message;
      if (msg?.durationMs != null) return fmtMs(msg.durationMs);
      const ts = Date.parse(String(rec.entry?.timestamp ?? ""));
      if (!Number.isFinite(ts)) return "";
      let p = rec.parentId ? index.nodes.get(rec.parentId) : null;
      for (let g = 0; p && g < 20; g++) {
        if (p.entry?.message?.role === "user") {
          const st = Date.parse(String(p.entry?.timestamp ?? ""));
          const d = Number.isFinite(st) ? ts - st : 0;
          return d > 0 && d <= 1800000 ? fmtMs(d) : "";
        }
        p = p.parentId ? index.nodes.get(p.parentId) : null;
      }
      return "";
    };

    let selectedId = null, selectedRow = null, selectedRecord = null;
    const paintNodeInfo = (rec) => {
      if (!rec) { nodeInfo.hidden = true; nodeInfo.removeAttribute("data-entry-id"); return; }
      const msg = rec.entry?.message;
      const role = msg?.role || rec.entry?.type || "entry";
      nodeInfo.hidden = false;
      nodeInfo.dataset.entryId = rec.id;
      infoRole.textContent = ROLE_TEXT[role] || role;
      infoTime.textContent = nodeClock(rec.entry?.timestamp);
      const dur = nodeDuration(rec);
      infoDur.textContent = dur ? `耗时 ${dur}` : "";
      infoDur.hidden = !dur;
      const tok = Number(msg?.usage?.totalTokens);
      infoTokens.textContent = Number.isFinite(tok) && tok > 0 ? `${tok >= 1000 ? `${(tok / 1000).toFixed(1)}k` : tok} tokens` : "";
      infoTokens.hidden = !infoTokens.textContent;
      const text = entryTextOf(rec.entry).replace(/\s+/g, " ").trim();
      infoText.textContent = text ? (text.length > 140 ? `${text.slice(0, 140)}…` : text) : "（无文本）";
      const canFork = isUserRec(rec);
      btnContinue.disabled = !canFork;
      btnContinue.title = canFork ? "从此处继续：以这条消息为起点新建分支（POST /api/session/fork）" : "只能从你的消息处分叉";
      btnContinue.dataset.forkable = canFork ? "true" : "false";
    };

    const setSelected = (id, { focus = false } = {}) => {
      const row = id ? rowsById.get(id) : null;
      if (selectedRow && selectedRow !== row) {
        selectedRow.classList.remove("is-selected");
        selectedRow.setAttribute("aria-selected", "false");
        selectedRow.tabIndex = -1;
      }
      selectedId = row ? id : null;
      selectedRow = row || null;
      selectedRecord = row ? index.nodes.get(id) || null : null;
      listEl.dataset.selectedId = selectedId || "";
      if (!row) return paintNodeInfo(null);
      row.classList.add("is-selected");
      row.setAttribute("aria-selected", "true");
      row.tabIndex = 0;
      if (focus) row.focus({ preventScroll: true });
      paintNodeInfo(selectedRecord);
    };

    const syncBranchToggle = () => {
      btnBranchOnly.textContent = branchOnlyOn ? "看全部节点" : "仅看分支点";
      btnBranchOnly.setAttribute("aria-pressed", branchOnlyOn ? "true" : "false");
    };

    const buildMainView = () => {
      mode = "main";
      branchOnlyOn = false;
      syncBranchToggle();
      setSelected(null);
      clearRows();
      const longMain = path.length > TREE_MAIN_ALL_MAX;
      const headEnd = longMain ? Math.min(TREE_MAIN_HEAD, path.length) : path.length;
      middleStart = headEnd;
      middleEnd = longMain ? Math.max(headEnd, path.length - TREE_MAIN_TAIL) : headEnd;
      for (let i = 0; i < headEnd; i++) {
        if (!addRow(mainRow(path[i]))) break;
        const s = summaryFor(path[i]);
        if (s) addRow(s);
      }
      if (middleEnd > middleStart) {
        middleFold = el("div", "tree-row tree-fold", null, { "data-role": "tree-fold" });
        const text = el("span", "tree-fold-text");
        const btn = el("button", "tree-more-btn", null, { type: "button", "data-role": "tree-fold-more" });
        btn.addEventListener("click", loadMiddlePage);
        middleFold.append(text, btn);
        middleFold._text = text;
        middleFold._btn = btn;
        addRow(middleFold);
      }
      const tailEls = [];
      for (let i = middleEnd; i < path.length; i++) {
        tailEls.push(mainRow(path[i]));
        const s = summaryFor(path[i]);
        if (s) tailEls.push(s);
      }
      if (tailEls.length) { addBatch(tailEls); tailAnchor = tailEls[0]; }
      syncMiddleFold();
      syncStats();
    };

    const loadFullPage = () => {
      const want = Math.min(TREE_PAGE, total - fullLoaded, Math.max(0, remaining()));
      if (want <= 0) return syncStats();
      const nodes = [];
      for (let i = 0; i < want; i++) {
        const rec = index.nodes.get(index.order[fullLoaded + i]);
        const r = treeRowElement(rec, { isLeaf: rec.id === leafRecord?.id });
        rowsById.set(rec.id, r);
        nodes.push(r);
      }
      addBatch(nodes);
      fullLoaded += want;
      syncStats();
    };

    const buildFullView = () => {
      mode = "full";
      branchOnlyOn = false;
      syncBranchToggle();
      setSelected(null);
      clearRows();
      loadFullPage();
    };

    const loadBranchOnlyPage = () => {
      const want = Math.min(TREE_PAGE, branchList.length - branchLoaded, Math.max(0, remaining()));
      if (want <= 0) return syncStats();
      const nodes = [];
      for (let i = 0; i < want; i++) {
        const rec = branchList[branchLoaded + i];
        const r = treeRowElement(rec, { isLeaf: rec.id === leafRecord?.id });
        if (rec.childIds.length > 1) r.dataset.branchPoint = "true";
        rowsById.set(rec.id, r);
        nodes.push(r);
      }
      addBatch(nodes);
      branchLoaded += want;
      syncStats();
    };

    const buildBranchOnlyView = () => {
      mode = "branch";
      branchOnlyOn = true;
      branchList = index.order.map((id) => index.nodes.get(id)).filter((r) => isUserRec(r) || r.childIds.length > 1 || r.id === leafRecord?.id);
      branchIdSet = new Set(branchList.map((r) => r.id));
      const keep = selectedId;
      branchLoaded = 0;
      clearRows();
      loadBranchOnlyPage();
      syncBranchToggle();
      setSelected(keep && branchIdSet.has(keep) ? keep : null);
    };

    const moveSelection = (delta) => {
      const rows = [...listEl.querySelectorAll(":scope > .tree-row.tree-node")];
      if (!rows.length) return;
      const cur = rows.findIndex((r) => r.dataset.entryId === selectedId);
      const next = cur < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, cur + delta));
      const row = rows[next];
      setSelected(row.dataset.entryId);
      row.scrollIntoView({ block: "nearest" });
      row.focus({ preventScroll: true });
    };

    const continueFrom = (id) => {
      const rec = index.nodes.get(id);
      if (!rec || !isUserRec(rec)) return false;
      void forkAt(id);
      return true;
    };

    btnContinue.addEventListener("click", () => continueFrom(selectedId));
    btnCopy.addEventListener("click", async () => {
      if (!selectedRecord) return;
      const ok = await copyText(entryTextOf(selectedRecord.entry).trim() || entryLabel(selectedRecord.entry));
      toast(ok ? "已复制消息" : "复制失败：浏览器拒绝了剪贴板访问", ok ? "info" : "warning");
    });
    btnGoto.addEventListener("click", () => locateEntryInLog(selectedId, mainIds, 3000));
    btnBranchOnly.addEventListener("click", () => (branchOnlyOn ? buildMainView() : buildBranchOnlyView()));
    btnSearchFocus.addEventListener("click", () => { searchInput.focus(); searchInput.select(); });

    const ignoreRowClick = (ev) => ev.target.closest?.("button, [data-role=tree-branch-summary], .tree-more, .tree-fold");
    listEl.addEventListener("click", (ev) => {
      if (ignoreRowClick(ev)) return;
      const row = ev.target.closest?.(".tree-node");
      if (!row || !listEl.contains(row)) return;
      setSelected(row.dataset.entryId, { focus: true });
      locateEntryInLog(row.dataset.entryId, mainIds, 3000);
    });
    listEl.addEventListener("dblclick", (ev) => {
      if (ignoreRowClick(ev)) return;
      const row = ev.target.closest?.(".tree-node");
      if (!row || !listEl.contains(row)) return;
      setSelected(row.dataset.entryId);
      locateEntryInLog(row.dataset.entryId, mainIds, 3000);
    });
    listEl.addEventListener("keydown", (ev) => {
      if (ev.target === searchInput || ev.target.closest?.("[data-role=tree-branch-summary], .tree-more, .tree-fold")) return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.key === "j" || ev.key === "ArrowDown") { ev.preventDefault(); moveSelection(1); }
      else if (ev.key === "k" || ev.key === "ArrowUp") { ev.preventDefault(); moveSelection(-1); }
      else if (ev.key === "Enter") { ev.preventDefault(); locateEntryInLog(selectedId, mainIds, 3000); }
      else if (ev.key === "f") { ev.preventDefault(); continueFrom(selectedId); }
      else if (ev.key === "/") { ev.preventDefault(); searchInput.focus(); searchInput.select(); }
    });

    const reveal = (id) => {
      const rec = index.nodes.get(id);
      if (!rec) return false;
      if (mode === "branch" && !branchIdSet.has(id)) buildMainView();
      let guard = 0;
      if (mode === "branch") {
        while (!rowsById.has(id) && branchLoaded < branchList.length && remaining() > 0 && guard++ < 200) loadBranchOnlyPage();
      } else if (mode === "full") {
        while (!rowsById.has(id) && fullLoaded < total && remaining() > 0 && guard++ < 200) loadFullPage();
      } else if (mainIds.has(id)) {
        const idx = pathIndex.get(id);
        while (!rowsById.has(id) && idx >= middleStart + middleLoaded && middleLoaded < middleEnd - middleStart && remaining() > 0 && guard++ < 200) loadMiddlePage();
      } else {
        let anc = rec;
        while (anc && !mainIds.has(anc.id)) anc = anc.parentId ? index.nodes.get(anc.parentId) : null;
        if (!anc) return false;
        const aIdx = pathIndex.get(anc.id) ?? -1;
        while (!rowsById.has(anc.id) && aIdx >= middleStart + middleLoaded && middleLoaded < middleEnd - middleStart && remaining() > 0 && guard++ < 200) loadMiddlePage();
        const sumEl = listEl.querySelector(`[data-branch-of="${CSS.escape(anc.id)}"]`);
        if (!sumEl) return false;
        if (sumEl.getAttribute("aria-expanded") !== "true") sumEl.click();
        const st = branchStates.get(anc.id);
        guard = 0;
        while (st && !rowsById.has(id) && st.loaded < st.records.length && remaining() > 0 && guard++ < 200) loadBranchPage(anc, st);
      }
      const node = rowsById.get(id);
      if (!node) return false;
      node.scrollIntoView({ block: "center" });
      node.classList.add("is-search-hit");
      setTimeout(() => node.classList.remove("is-search-hit"), 1200);
      return true;
    };

    let matches = [], matchIndex = 0, searchTimer = 0;
    const renderSearchCount = () => {
      const text = matches.length ? `${matchIndex + 1} / ${matches.length} 命中` : searchInput.value.trim() ? "没找到" : "";
      searchCount.dataset.text = text;
      searchCount.textContent = text;
    };
    const runSearch = (revealFirst) => {
      const q = searchInput.value.trim().toLowerCase();
      if (!q) { matches = []; matchIndex = 0; return renderSearchCount(); }
      matches = index.order.filter((id) => index.nodes.get(id).text.includes(q)).slice(0, 200);
      matchIndex = 0;
      if (revealFirst && matches.length) reveal(matches[0]);
      renderSearchCount();
    };
    searchInput.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(true), 180); });
    searchInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") { searchInput.value = ""; runSearch(false); return; }
      if (ev.key === "Enter" || ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        runSearch(false);
        if (!matches.length) return;
        matchIndex = ev.key === "ArrowUp" ? (matchIndex - 1 + matches.length) % matches.length
          : ev.key === "ArrowDown" ? (matchIndex + 1) % matches.length
          : Math.min(matchIndex + 1, matches.length - 1);
        reveal(matches[matchIndex]);
        renderSearchCount();
      }
    });

    btnLocate.addEventListener("click", () => { if (leafRecord) reveal(leafRecord.id); });
    btnExpandAll.addEventListener("click", () => { if (mode !== "full") buildFullView(); else loadFullPage(); syncStats(); });
    btnCollapseAll.addEventListener("click", () => {
      searchInput.value = ""; matches = []; matchIndex = 0; searchCount.dataset.text = ""; renderSearchCount(); buildMainView();
    });

    buildMainView();
    if (leafRecord) {
      const leafEl = rowsById.get(leafRecord.id);
      if (leafEl) requestAnimationFrame(() => leafEl.scrollIntoView({ block: "center" }));
    }
  }

  function renderFilteredTree(tree, leafId, mode) {
    const index = buildSessionTreeIndex(tree);
    const total = index.order.length;
    const records = index.order.map((id) => index.nodes.get(id));
    const kept = records.filter((r) => {
      if (r?.entry?.type !== "message") return false;
      const role = r.entry.message?.role;
      return mode === "user" ? role === "user" : role === "user" || role === "assistant";
    });
    const label = mode === "user" ? "仅我的消息" : "完整对话";
    const wrap = el("div", "tree tree-flat tree-filtered", null, { "data-role": "tree", "data-tree-mode": mode, "data-leaf-id": leafId || "" });
    const toolbar = el("div", "tree-toolbar", null, { "data-role": "tree-toolbar" });
    const stats = el("span", "tree-stats", `${label} ${kept.length} / ${total} 节点`, { "data-role": "tree-stats" });
    const expand = el("button", "tree-tool", "展开更多（分页）", { type: "button", "data-role": "tree-expand" });
    toolbar.append(stats, expand);
    const searchRow = el("div", "tree-search");
    const search = el("input", "tree-search-input", null, { type: "search", placeholder: "搜索轮次 / 内容…", "data-role": "tree-search" });
    const count = el("span", "tree-search-count", null, { "data-role": "tree-search-count" });
    searchRow.append(search, count);
    const listBox = el("div", "tree-filter-rows", null, { "data-role": "tree-filter-rows" });
    wrap.append(toolbar, searchRow, listBox);

    const turnOf = new Map();
    const turnInfo = new Map();
    let turn = 0, current = null;
    for (const r of records) {
      const role = r.entry?.type === "message" ? r.entry.message?.role : null;
      if (role === "user") { turn += 1; current = { tools: 0, lastAssistant: null }; turnInfo.set(r.id, current); turnOf.set(r.id, turn); }
      else if (current) {
        if (role === "tool" || role === "toolResult") current.tools += 1;
        else if (role === "assistant") current.lastAssistant = r.entry?.timestamp || current.lastAssistant;
      }
    }

    const perPage = 100;
    let shown = 0, filtered = kept;
    const makeRow = (rec) => {
      const isUser = rec.entry?.message?.role === "user";
      const row = el("div", `tree-row tree-node t-row ${isUser ? "t-row-user" : "t-row-ai"}`, null, {
        "data-entry-id": rec.id, "data-depth": "0", "data-role": "tree-node",
        "data-role-kind": isUser ? "user" : "assistant", tabIndex: -1, role: "option",
        "aria-selected": "false", "aria-current": "false",
      });
      const info = turnInfo.get(rec.id);
      const n = turnOf.get(rec.id);
      const full = treeCopyText(rec.entry).replace(/\s+/g, " ");
      const bits = [];
      if (info) {
        if (info.tools) bits.push(`${info.tools} 工具`);
        if (info.lastAssistant && rec.entry?.timestamp) {
          const ms = Date.parse(info.lastAssistant) - Date.parse(rec.entry.timestamp);
          if (Number.isFinite(ms) && ms > 0) bits.push(`${Math.max(1, Math.round(ms / 1000))}s`);
        }
      }
      if (rec.childIds.length > 1) bits.push("含分支");
      row.append(
        el("span", "t-rail", null, { "aria-hidden": "true" }),
        el("span", "t-no mono", isUser && n ? `#${n}` : ""),
        el("span", "t-badge", isUser ? "我" : "AI"),
        el("span", "t-text", full.slice(0, 160), { title: full }),
        el("span", "t-time mono", rec.entry?.timestamp ? treeClock(rec.entry.timestamp) : ""),
        el("span", "t-meta mono", bits.join(" · ")),
      );
      const acts = el("span", "t-acts");
      if (isUser) {
        const fork = el("button", "tree-fork", "fork", { type: "button", "data-fork-entry": rec.id, title: "从此处分叉" });
        fork.addEventListener("click", (ev) => { ev.stopPropagation(); void forkAt(rec.id); });
        acts.appendChild(fork);
      }
      const copy = el("button", "t-act", "复制", { type: "button", "data-role": "tree-copy-node", title: "复制节点文本" });
      copy.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const ok = await copyText(treeCopyText(rec.entry));
        toast(ok ? "已复制消息" : "复制失败：浏览器拒绝了剪贴板访问", ok ? "info" : "warning");
      });
      acts.appendChild(copy);
      row.appendChild(acts);
      row.addEventListener("click", () => {
        for (const old of listBox.querySelectorAll(".tree-row.is-selected")) {
          old.classList.remove("is-selected");
          old.setAttribute("aria-selected", "false");
          old.setAttribute("aria-current", "false");
        }
        row.classList.add("is-selected");
        row.setAttribute("aria-selected", "true");
        row.setAttribute("aria-current", "true");
        locateEntryInLog(rec.id, null, 1200);
      });
      return row;
    };

    const renderRows = (reset = false) => {
      if (reset) { listBox.replaceChildren(); shown = 0; }
      const end = Math.min(filtered.length, shown + perPage);
      const frag = document.createDocumentFragment();
      for (let i = shown; i < end; i++) frag.appendChild(makeRow(filtered[i]));
      listBox.appendChild(frag);
      shown = end;
      expand.hidden = shown >= filtered.length;
      expand.textContent = `展开更多（剩余 ${Math.max(0, filtered.length - shown)}）`;
      stats.textContent = `${label} ${filtered.length} / ${total} 节点 · 显示 ${shown}`;
      if (!filtered.length) listBox.appendChild(el("p", "panel-note tree-empty", mode === "user" ? "这个会话还没有提问" : "这个会话还没有对话"));
    };

    expand.addEventListener("click", () => renderRows(false));
    search.addEventListener("input", () => {
      const q = search.value.trim().toLowerCase();
      if (!q) { filtered = kept; count.textContent = ""; }
      else {
        filtered = kept.filter((r) => `${turnOf.get(r.id) ? `#${turnOf.get(r.id)}` : ""} ${r.text}`.toLowerCase().includes(q));
        count.textContent = `${filtered.length} 命中`;
      }
      renderRows(true);
    });

    renderRows(true);
    panelBody.appendChild(wrap);
    const leaf = kept[kept.length - 1];
    if (leaf) requestAnimationFrame(() => listBox.querySelector(`[data-entry-id="${CSS.escape(leaf.id)}"]`)?.scrollIntoView({ block: "center" }));
  }

  function renderTreePanel() {
    if (!treePanelCache) return;
    const { data, mode } = treePanelCache;
    panelBody.replaceChildren();
    if (data.projectName) setPanelProj(data.projectName, data.cwd);
    const bar = el("div", "tree-modes", null, { role: "tablist", "data-role": "tree-modes" });
    for (const [key, label, title] of TREE_MODES) {
      const btn = el("button", "tree-mode", label, {
        type: "button", "data-tree-mode": key, role: "tab", title,
        "aria-selected": mode === key ? "true" : "false",
      });
      btn.addEventListener("click", () => {
        if (!treePanelCache || treePanelCache.mode === key) return;
        treePanelCache.mode = key;
        renderTreePanel();
      });
      bar.appendChild(btn);
    }
    panelBody.appendChild(bar);
    if (mode === "all") renderTreeView(data.tree, data.leafId);
    else renderFilteredTree(data.tree, data.leafId, mode);
  }

  async function openTree() {
    openPanel("会话树", { actionLabel: "克隆当前会话", onAction: cloneSession });
    panelBody.classList.add("is-tree");
    markPanelOpen("tree");
    try {
      const data = await panelJson("/api/session/tree");
      treePanelCache = { data, mode: treePanelCache?.mode || "user" };
      renderTreePanel();
    } catch (err) {
      panelBody.classList.remove("is-tree");
      panelBody.replaceChildren(panelErrorBox(err, "读取会话树失败", () => openTree()));
    }
  }

  // ---- 文件面板 + 单槽预览 ----
  function ensureFileLayout() {
    if (filePanelState && filePanelState.wrap.parentNode === panelBody) return filePanelState;
    const wrap = el("div", "files-wrap", null, { "data-role": "files-wrap" });
    const listBox = el("div", "file-list", null, { "data-role": "file-list" });
    const previewBox = el("section", "preview", null, { "data-role": "file-preview", hidden: true });
    wrap.append(listBox, previewBox);
    panelBody.replaceChildren(wrap);
    panelBody.classList.add("is-files");
    filePanelState = { wrap, listBox, previewBox, activePath: null };
    return filePanelState;
  }

  function closeFilePreview() {
    if (!filePanelState) return false;
    filePanelState.previewBox.hidden = true;
    filePanelState.previewBox.replaceChildren();
    filePanelState.activePath = null;
    for (const row of filePanelState.listBox.querySelectorAll('[data-role="file-item"]')) {
      row.classList.remove("is-active");
      row.setAttribute("aria-selected", "false");
    }
    return true;
  }

  const filePreviewVisible = () => !!filePanelState && !filePanelState.previewBox.hidden;

  async function openFiles(dirPath = "") {
    openPanel(dirPath ? `文件 · /${dirPath}` : "文件", {});
    markPanelOpen("files");
    const layout = ensureFileLayout();
    layout.listBox.replaceChildren();
    closeFilePreview();
    try {
      const data = await panelJson(`/api/files?path=${encodeURIComponent(dirPath)}`);
      fileCwd = data.path || "";
      layout.listBox.dataset.path = fileCwd;
      if (data.projectName) setPanelProj(data.projectName, data.cwd);
      if (fileCwd) {
        const up = el("button", "file-row", ".. （上一级）", { type: "button", "data-role": "file-up" });
        up.addEventListener("click", () => void openFiles(pathDirname(fileCwd)));
        layout.listBox.appendChild(up);
      }
      for (const entry of data.entries ?? []) {
        const row = el("button", "file-row", null, {
          type: "button",
          "data-role": entry.type === "dir" ? "file-dir" : "file-item",
          "data-path": entry.path,
          "aria-selected": "false",
        });
        const ico = el("span", "file-ico");
        ico.appendChild(xIcon(entry.type === "dir" ? "folder" : "file", { size: 14 }));
        row.append(ico, el("span", "file-name", entry.name), el("span", "file-size mono", entry.type !== "dir" && entry.size != null ? fmtBytes(entry.size) : ""));
        row.addEventListener("click", () => void (entry.type === "dir" ? openFiles(entry.path) : previewFile(entry.path)));
        layout.listBox.appendChild(row);
      }
      if (!(data.entries ?? []).length && !fileCwd) layout.listBox.appendChild(el("p", "panel-note", "这个目录没有文件"));
    } catch (err) {
      layout.listBox.appendChild(el("div", "panel-error", panelErrorText(err, "读取目录失败")));
    }
  }

  async function previewFile(filePath) {
    const layout = ensureFileLayout();
    const box = layout.previewBox;
    const makeClose = () => {
      const btn = el("button", "pv-close", null, {
        type: "button", "data-role": "preview-close", "data-action": "close-preview",
        "aria-label": "关闭预览", title: "关闭预览（Esc）",
      });
      btn.replaceChildren(xIcon("close", { size: 14 }));
      btn.addEventListener("click", () => closeFilePreview());
      return btn;
    };
    try {
      const data = await panelJson(`/api/file?path=${encodeURIComponent(filePath)}`);
      box.replaceChildren();
      box.dataset.mime = data.mime;
      box.dataset.path = filePath;
      box.hidden = false;

      const head = el("header", "preview-head");
      const ico = el("span", "file-ico");
      ico.appendChild(xIcon("file", { size: 14 }));
      head.append(
        ico,
        el("span", "pv-path mono", filePath, { "data-role": "preview-path", title: filePath }),
        el("span", "pv-dims mono", `${fmtBytes(data.size)} · ${data.mime}`, { "data-role": "preview-dims" }),
        el("span", "grow"),
        makeClose(),
      );
      box.appendChild(head);

      const mime = String(data.mime || "");
      if (mime.startsWith("image/")) {
        box.appendChild(el("img", "msg-image", null, { "data-role": "preview-image", src: `data:${mime};base64,${data.content}` }));
      } else if (mime.startsWith("text/markdown")) {
        const md = el("div", "text-block preview-markdown");
        md.appendChild(renderMarkdown(data.content));
        box.appendChild(md);
      } else if (mime.startsWith("text/") || mime.includes("json")) {
        box.appendChild(el("pre", "preview-code", data.content, { "data-role": "preview-code" }));
      } else {
        box.appendChild(el("div", "panel-error", `不支持预览（${mime} / 二进制或过大文件）`));
      }

      layout.activePath = filePath;
      for (const row of layout.listBox.querySelectorAll('[data-role="file-item"]')) {
        const on = row.dataset.path === filePath;
        row.classList.toggle("is-active", on);
        row.setAttribute("aria-selected", on ? "true" : "false");
      }
      box.scrollTop = 0;
      const code = box.querySelector(".preview-code");
      if (code) code.scrollTop = 0;
      return true;
    } catch (err) {
      box.hidden = false;
      box.replaceChildren();
      const head = el("header", "preview-head");
      head.append(makeClose());
      box.append(head, panelErrorBox(err, "预览失败", () => previewFile(filePath)));
      return false;
    }
  }

  async function openPlanSource(rel, abs) {
    if (!panelBody) return false;
    try {
      openPanel("文件", {});
      panelBody.appendChild(el("div", "panel-note", abs ? `计划源文件：${abs}` : `计划源文件：${rel}`));
      return await previewFile(rel);
    } catch { return false; }
  }

  async function openPathInPanel(target) {
    const raw = String(target || "").trim();
    if (!raw) return false;
    const rel = relativeInside(getActiveColumn()?.cwd, raw);
    const wanted = (rel ?? raw).replace(/\\/g, "/");
    try {
      openPanel("文件", {});
      const dir = pathDirname(wanted);
      if (dir) await openFiles(dir);
      return (await previewFile(wanted)) === true;
    } catch { return false; }
  }

  async function openFileLink(filePath, col = null) {
    const raw = String(filePath || "").trim();
    if (!raw) return false;
    const targetCol = col || getActiveColumn();
    const rel = relativeInside(targetCol?.cwd, raw);
    if (rel !== null) {
      if (targetCol && targetCol !== getActiveColumn()) setActive(targetCol);
      const cleanRel = rel.replace(/\/+$/, "");
      openPanel("文件", {});
      if (cleanRel === "" || /[\\/]$/.test(raw)) { await openFiles(cleanRel); return true; }
      await openFiles(pathDirname(cleanRel));
      return (await previewFile(cleanRel)) === true;
    }
    const copied = await copyText(raw);
    toast(copied ? `工作区外路径，已复制：${raw}` : `工作区外路径，复制失败：${raw}`, copied ? "info" : "error");
    return copied;
  }

  // ---- Git Diff & 本轮改动 ----
  function renderDiff(box, data) {
    const cwd = data.cwd || box.dataset.cwd || "";
    box.dataset.cwd = cwd;
    if (data.available === false) {
      return void box.appendChild(el("div", "panel-error", `当前目录不是 git 仓库：${cwd}（可以用「工作区」切到项目目录）`, { "data-role": "git-diff-unavailable" }));
    }
    const status = Array.isArray(data.status) ? data.status : [];
    const stat = String(data.stat || "");
    const patch = String(data.patch || "");
    if (!status.length && !stat.trim() && !patch.trim()) {
      return void box.appendChild(el("div", "preview-head", "工作区干净，没有未提交改动", { "data-role": "git-diff-clean" }));
    }
    if (status.length) {
      const listBox = el("div", "file-list", null, { "data-role": "git-diff-status" });
      for (const row of status) {
        listBox.appendChild(el("div", "tree-label", `${row.code} ${row.path}`, {
          "data-role": "git-status-row", "data-code": row.code, "data-path": row.path,
        }));
      }
      box.appendChild(listBox);
    }
    if (stat.trim()) box.appendChild(el("pre", "preview-code", stat, { "data-role": "git-diff-stat" }));
    if (data.truncated) box.appendChild(el("div", "preview-head", "patch 已截断（>2MiB）", { "data-role": "git-diff-truncated" }));
    if (patch.trim()) box.appendChild(el("pre", "preview-code", patch, { "data-role": "git-diff-patch" }));
  }

  async function fillWorkspaceDiff(box, requestCwd) {
    box.replaceChildren(el("div", "preview-head", "读取中…", { "data-role": "git-diff-loading" }));
    try {
      const data = await panelJson(`/api/git/diff${requestCwd ? `?cwd=${encodeURIComponent(requestCwd)}` : ""}`);
      box.replaceChildren();
      renderDiff(box, data);
    } catch (err) {
      box.replaceChildren();
      const e = panelErrorBox(err, "读取 Git diff 失败", () => fillWorkspaceDiff(box, requestCwd));
      e.dataset.role = "git-diff-error";
      box.appendChild(e);
    }
  }

  async function openDiff() {
    const requestCwd = getActiveColumn()?.cwd || "";
    const shownCwd = requestCwd || getWorkspaceRoot();
    openPanel(`Git diff · ${pathBase(shownCwd) || "工作区"}`, { actionLabel: "刷新", onAction: () => void openDiff() });
    markPanelOpen("diff");
    const box = el("div", "", null, { "data-role": "git-diff", "data-cwd": shownCwd });
    panelBody.appendChild(box);
    await fillWorkspaceDiff(box, requestCwd);
  }

  async function fetchTurnChanges() {
    const sessionId = currentSessionId() || changesPanel.sessionId || "";
    changesPanel.sessionId = sessionId || null;
    const turn = getActiveColumn()?.lastTurn ?? null;
    changesPanel.turn = turn;
    const params = new URLSearchParams();
    if (sessionId) params.set("session", sessionId);
    if (Number.isInteger(turn) && turn > 0) params.set("turn", String(turn));
    const qs = params.toString();
    return panelJson(`/api/turn-changes${qs ? `?${qs}` : ""}`);
  }

  function renderInlineDiff(slot, file) {
    const diff = String(file.diff || "");
    if (!diff.trim()) {
      return void slot.appendChild(el("div", "preview-head", file.note ? `没有 diff 文本（${file.note}）` : "没有可显示的 diff（内容未变化或前后内容未保存）", { "data-role": "change-diff-empty" }));
    }
    const allLines = diff.replace(/\r\n/g, "\n").split("\n");
    const MAX = 2000;
    slot.appendChild(el("pre", "preview-code change-diff", allLines.length > MAX ? allLines.slice(0, MAX).join("\n") : diff, { "data-role": "change-diff" }));
    if (allLines.length > MAX || file.diffTruncated) {
      slot.appendChild(el("div", "preview-head", `diff 过长：仅显示前 ${MAX} 行（共 ${allLines.length} 行）`, { "data-role": "change-diff-truncated" }));
    }
  }

  function renderChangeRow(file) {
    const row = el("div", "change-item", null, { "data-role": "change-item", "data-path": file.path, "data-kind": file.kind });
    const head = el("button", "change-row", null, { type: "button", "data-role": "change-row", "data-path": file.path, "data-kind": file.kind });
    const summary = el("span", "change-lines", null, { "data-role": "change-lines" });
    if (file.additions == null && file.deletions == null) summary.textContent = file.note ? `— ${file.note}` : "—";
    else summary.append(el("span", "add", file.additions != null ? `+${file.additions}` : ""), el("span", "del", file.deletions != null ? `−${file.deletions}` : ""));
    head.append(
      el("span", "change-kind", file.kind, { "data-kind": file.kind, "data-role": "change-kind", title: KIND_LABELS[file.kind] || String(file.kind || "?") }),
      el("span", "change-path", file.path, { "data-role": "change-path", title: file.path }),
      summary,
    );
    const slot = el("div", "change-diff-slot", null, { hidden: true });
    head.addEventListener("click", () => {
      const open = head.dataset.open === "1";
      head.dataset.open = open ? "0" : "1";
      slot.hidden = open;
      if (!open && !slot.dataset.rendered) { slot.dataset.rendered = "1"; renderInlineDiff(slot, file); }
    });
    row.append(head, slot);
    return row;
  }

  async function renderTurnChanges(body) {
    const loading = el("div", "changes-summary", "读取中…", { "data-role": "changes-summary" });
    body.appendChild(loading);
    let data;
    try { data = await fetchTurnChanges(); }
    catch (err) {
      loading.remove();
      const e = panelErrorBox(err, "读取本轮改动失败", () => void setChangesMode("turn"));
      e.dataset.role = "changes-error";
      return void body.appendChild(e);
    }
    loading.remove();
    const files = Array.isArray(data.files) ? data.files : [];
    changesPanel.signature = `${data.turn}|${files.map((f) => `${f.path}:${f.kind}:${f.additions}:${f.deletions}`).join("|")}`;
    body.appendChild(el("div", "changes-summary",
      files.length === 0
        ? (data.turn == null ? "本轮改动：没有记录" : `本轮（第 ${data.turn} 轮）：没有文件改动`)
        : `第 ${data.turn ?? "?"} 轮 · ${files.length} 个文件${data.truncated ? "（部分只记路径）" : ""}`,
      { "data-role": "changes-summary", "data-turn": data.turn == null ? "" : String(data.turn) },
    ));
    if (!files.length) return void body.appendChild(el("div", "changes-empty", "这一轮没有文件改动", { "data-role": "change-empty" }));
    const listBox = el("div", "change-list", null, { "data-role": "change-list" });
    for (const file of files) listBox.appendChild(renderChangeRow(file));
    body.appendChild(listBox);
    if (data.truncated) {
      body.appendChild(el("div", "changes-note", "本轮文件过多或过大：超出上限的文件只记录路径，不保存前后内容（无法生成 diff）。", { "data-role": "changes-truncated" }));
    }
  }

  async function setChangesMode(mode) {
    if (!changesPanel.body) return;
    changesPanel.mode = mode;
    for (const btn of document.querySelectorAll('[data-role="changes-tab"]')) {
      const on = btn.dataset.mode === mode;
      btn.dataset.active = on ? "1" : "0";
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }
    changesPanel.body.replaceChildren();
    if (mode === "workspace") {
      const box = el("div", "", null, { "data-role": "git-diff" });
      changesPanel.body.appendChild(box);
      return fillWorkspaceDiff(box, getActiveColumn()?.cwd || "");
    }
    await renderTurnChanges(changesPanel.body);
  }

  async function openChanges() {
    const col = getActiveColumn();
    const cwdBase = col?.cwd ? pathBase(col.cwd) : "";
    changesPanel.mode = "turn";
    changesPanel.sessionId = currentSessionId();
    changesPanel.signature = "";
    openPanel(`本轮改动${cwdBase ? ` · ${cwdBase}` : ""}`, {
      actionLabel: "刷新",
      onAction: () => { changesPanel.signature = ""; void (changesPanel.open ? setChangesMode(changesPanel.mode) : openDiff()); },
    });
    markPanelOpen("changes");
    changesPanel.open = true;

    const wrap = el("div", "changes-wrap", null, { "data-role": "changes-panel" });
    const tabs = el("div", "changes-tabs", null, { role: "tablist" });
    for (const [m, label] of [["turn", "本轮"], ["workspace", "工作区"]]) {
      const btn = el("button", "changes-tab", label, { type: "button", "data-role": "changes-tab", "data-mode": m, role: "tab" });
      btn.addEventListener("click", () => void setChangesMode(m));
      tabs.appendChild(btn);
    }
    const body = el("div", "changes-body", null, { "data-role": "changes-body" });
    wrap.append(tabs, body);
    panelBody.appendChild(wrap);
    changesPanel.body = body;
    await setChangesMode("turn");
  }

  async function refreshTurnPanelIfOpen() {
    if (!changesPanel.open || changesPanel.mode !== "turn" || !changesPanel.body) return;
    let data;
    try { data = await fetchTurnChanges(); } catch { return; }
    const files = Array.isArray(data.files) ? data.files : [];
    const sig = `${data.turn}|${files.map((f) => `${f.path}:${f.kind}:${f.additions}:${f.deletions}`).join("|")}`;
    if (sig === changesPanel.signature) return;
    changesPanel.body.replaceChildren();
    changesPanel.signature = "";
    await renderTurnChanges(changesPanel.body);
  }

  panelClose?.addEventListener("click", closePanel);
  $("open-tree")?.addEventListener("click", () => void openTree());
  $("open-files")?.addEventListener("click", () => void openFiles(""));
  $("mb-files")?.addEventListener("click", () => void openFiles(""));
  $("open-diff")?.addEventListener("click", () => void openDiff());
  $("changes")?.addEventListener("click", () => void openChanges());

  return {
    openTree,
    openFiles,
    openDiff,
    openChanges,
    openPlanSource,
    openPathInPanel,
    openFileLink,
    forkAt,
    cloneSession,
    closePanel,
    isOpen: () => !panelEl.hidden,
    handleEscape: () => {
      if (panelEl.hidden) return false;
      if (filePreviewVisible()) closeFilePreview();
      else closePanel();
      return true;
    },
    maybeRefreshForActiveColumn,
    refreshTurnPanelIfOpen,
  };
}
