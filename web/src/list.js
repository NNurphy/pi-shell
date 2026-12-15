// pi-shell · 会话列表（分组可折叠 + 四字段 + 虚拟化 + 行内重命名）
import { el } from "./dom.js";
import { xIcon } from "./icons.js";

const BUFFER = 6;
const AGENT_SECTION = "__agent__";

function readRowHeights() {
  let styles = null;
  try { styles = getComputedStyle(document.documentElement); } catch {}
  const num = (name, fallback) => {
    const value = Number.parseFloat(styles?.getPropertyValue(name) || "");
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return { group: num("--row-group-h", 32), session: num("--row-session-h", 56) };
}

export function partitionGroups(groups) {
  const agentSessions = [];
  const rest = [];
  for (const group of groups ?? []) {
    const keep = [];
    for (const session of group.sessions ?? []) {
      if (session.origin === "agent") agentSessions.push(session);
      else keep.push(session);
    }
    if (keep.length) rest.push({ ...group, sessions: keep });
  }
  agentSessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { agentSessions, groups: rest };
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString()
    ? hm
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

export function createSessionList({ root, onOpen, onDelete, onRename, onRelocate, fetchJson }) {
  const warningsBar = el("div", "warnings", null, { "data-role": "warnings", hidden: true });
  const viewport = el("div", "list-viewport", null, { "data-role": "list-viewport" });
  const spacer = el("div", "list-spacer", null, { "data-role": "list-spacer" });
  const layer = el("div", "list-layer", null, { "data-role": "list-layer" });
  viewport.append(spacer, layer);
  const placeholder = el("div", "list-placeholder", null, { "data-role": "list-placeholder" });
  root.replaceChildren(warningsBar, placeholder, viewport);

  const model = {
    groups: [],
    agentSessions: [],
    warnings: [],
    expanded: new Set(),
    currentId: null,
    rows: [],
    totalHeight: 0,
    loading: false,
    error: null,
    lastLoadedAt: null,
  };

  function rebuildRows() {
    const rows = [];
    const H = readRowHeights();
    const pushGroup = (group) => {
      const open = model.expanded.has(group.dir);
      rows.push({ kind: "group", group, open, height: H.group });
      if (open) for (const session of group.sessions) rows.push({ kind: "session", group, session, height: H.session });
    };
    if (model.agentSessions.length) {
      pushGroup({ dir: AGENT_SECTION, cwd: "AGENT 会话", agent: true, sessions: model.agentSessions });
    }
    for (const group of model.groups) pushGroup(group);
    let top = 0;
    for (const row of rows) {
      row.top = top;
      top += row.height;
    }
    model.rows = rows;
    model.totalHeight = top;
    spacer.style.height = `${top}px`;
  }

  function groupRow(row) {
    const g = row.group;
    const node = el("div", "group-row", null, {
      "data-role": "group-row",
      "data-dir": g.dir,
      "data-open": row.open ? "true" : "false",
    });
    node.appendChild(el("span", "caret", row.open ? "▾" : "▸", { "data-role": "group-toggle" }));
    if (g.agent) {
      node.dataset.agent = "true";
      node.classList.add("agent-group");
      node.append(el("span", "group-cwd", "AGENT 会话"), el("span", "group-count", String(g.sessions.length)));
    } else {
      node.appendChild(el("span", "group-cwd", g.cwd || g.dir));
    }
    if (g.flat) node.appendChild(el("span", "badge", "flat", { title: "--session-dir 扁平目录（按 header.cwd 分组）" }));
    if (g.cwdMissing === true) {
      node.dataset.cwdMissing = "true";
      node.classList.add("cwd-missing");
      node.appendChild(el("span", "badge cwd-missing-badge", "目录缺失", {
        "data-role": "cwd-missing-badge",
        title: `项目目录已移动或删除：${g.cwd || g.dir}（点「重定位」把这里的会话迁到改名后的目录）`,
      }));
      if (onRelocate) {
        const relocate = el("button", "group-relocate", "重定位", {
          type: "button",
          "data-role": "group-relocate",
          title: `重定位：${g.cwd || g.dir}`,
        });
        relocate.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          onRelocate(g);
        });
        node.appendChild(relocate);
      }
    }
    if (!g.agent) node.appendChild(el("span", "group-count", String(g.sessions.length)));
    node.addEventListener("click", () => {
      if (model.expanded.has(g.dir)) model.expanded.delete(g.dir);
      else model.expanded.add(g.dir);
      rebuildRows();
      renderWindow();
    });
    return node;
  }

  function sessionRow(row) {
    const s = row.session;
    const isAgent = s.origin === "agent";
    const node = el("div", "session-row", null, {
      "data-role": "session-row",
      "data-path": s.path,
      "data-session-id": s.id,
      "data-attached": s.status === "attached" ? "true" : "false",
    });
    if (isAgent) node.dataset.origin = "agent";
    if (model.currentId && s.id === model.currentId) node.dataset.current = "true";

    node.appendChild(el("span", "dot", null, {
      "data-role": "attached-dot",
      title: s.status === "attached" ? "本壳正在使用" : "未在本壳打开",
    }));

    const main = el("div", "session-main");
    const titleLine = el("div", "session-title-line", null, { "data-editing": "false" });
    const title = el("div", "session-title", s.title || "(无标题)", {
      "data-field": "title",
      "data-role": "session-title",
      tabindex: "0",
      title: s.customTitle ? `${s.customTitle}（自定义标题）` : s.title || "(无标题)",
    });
    const titleInput = el("input", "s-title-input", null, {
      type: "text",
      maxlength: "120",
      hidden: true,
      "data-role": "session-title-input",
      "aria-label": "会话标题",
      placeholder: "留空则恢复为第一条提问",
    });
    titleLine.append(title, titleInput);

    let editing = false;
    let finished = false;
    const cancelEdit = () => {
      editing = false;
      titleInput.hidden = true;
      title.hidden = false;
      titleInput.value = "";
    };
    const beginEdit = (ev) => {
      if (ev) { ev.preventDefault(); ev.stopPropagation(); }
      if (editing || !onRename) return;
      editing = true;
      finished = false;
      titleInput.value = s.customTitle || s.title || "";
      title.hidden = true;
      titleInput.hidden = false;
      titleInput.disabled = false;
      titleInput.focus();
      titleInput.select();
    };
    const commitEdit = async () => {
      if (!editing || finished || !onRename) return;
      finished = true;
      const next = titleInput.value.trim().replace(/\s+/g, " ").slice(0, 120);
      if (next === String(s.customTitle || s.title || "").trim()) return cancelEdit();
      titleInput.disabled = true;
      try {
        const data = await onRename(s, next);
        s.customTitle = data?.customTitle ?? (next || null);
        if (typeof data?.defaultTitle === "string") s.defaultTitle = data.defaultTitle;
        s.title = data?.title ?? s.customTitle ?? s.defaultTitle ?? s.title;
        cancelEdit();
        renderWindow();
      } catch {
        titleInput.disabled = false;
        cancelEdit();
      }
    };
    title.addEventListener("dblclick", beginEdit);
    title.addEventListener("keydown", (ev) => {
      if (ev.key === "F2") beginEdit(ev);
      else if (ev.key === "Enter") onOpen?.(s);
    });
    titleInput.addEventListener("click", (ev) => ev.stopPropagation());
    titleInput.addEventListener("dblclick", (ev) => ev.stopPropagation());
    titleInput.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") { ev.preventDefault(); void commitEdit(); }
      else if (ev.key === "Escape") { ev.preventDefault(); finished = true; cancelEdit(); }
    });
    titleInput.addEventListener("focus", () => { titleLine.dataset.editing = "true"; });
    titleInput.addEventListener("blur", () => {
      titleLine.dataset.editing = "false";
      setTimeout(() => { if (editing && document.activeElement !== titleInput) void commitEdit(); }, 0);
    });

    if (isAgent) {
      titleLine.appendChild(el("span", "origin-badge", "AGENT", {
        "data-role": "origin-badge",
        title: "由 PI AI / 派出的开发 Agent 发起",
      }));
    }

    const actions = el("span", "session-actions", null, { "data-role": "session-actions" });
    if (onRename) {
      const rename = el("button", "session-rename", null, {
        type: "button",
        "data-action": "rename",
        "data-role": "session-rename",
        "aria-label": "重命名会话",
        title: "重命名（F2）",
      });
      rename.appendChild(xIcon("pencil", { size: 14 }));
      rename.addEventListener("pointerdown", (ev) => ev.preventDefault());
      rename.addEventListener("mousedown", (ev) => ev.preventDefault());
      rename.addEventListener("click", beginEdit);
      actions.appendChild(rename);
    }
    const del = el("button", "session-delete", null, {
      type: "button",
      "data-role": "session-delete",
      "aria-label": `删除会话：${s.title || "(无标题)"}`,
      title: `删除「${s.title || "(无标题)"}」（移到 backups/deleted-sessions，可从磁盘恢复）`,
    });
    del.appendChild(xIcon("trash", { size: 14 }));
    del.addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); onDelete?.(s); });
    actions.appendChild(del);
    titleLine.appendChild(actions);
    main.appendChild(titleLine);

    const cwdMissing = s.cwdMissing === true && s.status !== "attached";
    if (cwdMissing) {
      node.dataset.cwdMissing = "true";
      node.classList.add("cwd-missing");
    }
    const metaRow = el("div", "session-meta-row");
    metaRow.append(
      el("span", "session-time", fmtTime(s.updatedAt), { "data-field": "updatedAt" }),
      el("span", "sep", "·"),
      el("span", "session-phase", s.status === "attached" ? "本壳打开" : cwdMissing ? "目录缺失" : "未打开"),
    );
    main.append(metaRow, el("div", "session-snippet", s.lastSnippet || "(无摘要)", { "data-field": "lastSnippet" }));
    node.appendChild(main);
    node.addEventListener("click", () => onOpen?.(s));
    return node;
  }

  function renderWindow() {
    const top = viewport.scrollTop;
    const height = viewport.clientHeight || 600;
    const overscan = BUFFER * readRowHeights().session;
    const from = Math.max(0, top - overscan);
    const to = top + height + overscan;
    const nodes = model.rows
      .filter((r) => r.top + r.height >= from && r.top <= to)
      .map((row) => {
        const node = row.kind === "group" ? groupRow(row) : sessionRow(row);
        node.style.cssText = `position:absolute;top:${row.top}px;left:0;right:0;height:${row.height}px`;
        return node;
      });
    layer.replaceChildren(...nodes);
    viewport.dataset.rendered = String(nodes.length);
    viewport.dataset.total = String(model.rows.length);
  }

  function renderStates() {
    warningsBar.hidden = model.warnings.length === 0;
    warningsBar.textContent = model.warnings.length
      ? `⚠ ${model.warnings.length} 条提示：${model.warnings.slice(0, 2).map((w) => w.reason).join("；")}${model.warnings.length > 2 ? " …" : ""}`
      : "";
    placeholder.replaceChildren();
    viewport.hidden = false;
    if (model.loading) {
      placeholder.dataset.state = "loading";
      placeholder.textContent = "正在扫描会话…";
      placeholder.hidden = false;
    } else if (model.error) {
      placeholder.dataset.state = "error";
      const retry = el("button", "state-retry", "重试", { "data-role": "retry" });
      retry.addEventListener("click", () => load());
      placeholder.append(el("div", "state-text", `读取会话失败：${model.error}`), retry);
      placeholder.hidden = false;
    } else if (model.rows.length === 0) {
      placeholder.dataset.state = "empty";
      placeholder.textContent = "没有会话（空会话不落盘：先发一条消息才会出现在这里）";
      placeholder.hidden = false;
    } else {
      delete placeholder.dataset.state;
      placeholder.hidden = true;
    }
  }

  let query = "";
  let baseGroups = [];

  function filterLocally(q) {
    const needle = String(q || "").trim().toLowerCase();
    const source = baseGroups.length ? baseGroups : model.groups;
    const filtered = !needle
      ? source
      : source
          .map((g) => ({
            ...g,
            sessions: g.sessions.filter((s) =>
              [s.title, s.customTitle, s.defaultTitle, s.lastSnippet, s.cwd, g.cwd, s.path]
                .some((v) => String(v || "").toLowerCase().includes(needle)),
            ),
          }))
          .filter((g) => g.sessions.length > 0);
    const parts = partitionGroups(filtered);
    model.groups = parts.groups;
    model.agentSessions = parts.agentSessions;
    rebuildRows();
    renderStates();
    renderWindow();
    return model.rows.filter((r) => r.kind === "session").length;
  }

  async function load(nextQuery, { silent = false } = {}) {
    if (nextQuery !== undefined) query = nextQuery;
    const quiet = silent === true && model.rows.length > 0;
    if (quiet && root.querySelector(".s-title-input:not([hidden])")) return model;
    if (!quiet) {
      model.loading = true;
      model.error = null;
      renderStates();
    }
    try {
      const data = await fetchJson(`/api/sessions${query ? `?q=${encodeURIComponent(query)}` : ""}`);
      const parts = partitionGroups(data.groups ?? []);
      model.groups = parts.groups;
      model.agentSessions = parts.agentSessions;
      if (!query) baseGroups = data.groups ?? [];
      model.warnings = data.warnings ?? [];
      let attached = null;
      for (const g of data.groups ?? []) for (const s of g.sessions ?? []) if (s.status === "attached") attached = s.id;
      model.currentId = attached ?? model.currentId;
      model.loading = false;
      model.lastLoadedAt = Date.now();
      rebuildRows();
      renderStates();
      renderWindow();
    } catch (err) {
      model.loading = false;
      if (quiet) return model;
      model.error = err?.message || String(err);
      model.rows = [];
      model.totalHeight = 0;
      spacer.style.height = "0px";
      layer.replaceChildren();
      renderStates();
    }
    return model;
  }

  viewport.addEventListener("scroll", renderWindow);
  window.addEventListener("resize", renderWindow);

  return {
    model,
    load,
    setQuery: (q) => load(q),
    filterLocally,
    renderStates,
    renderWindow,
    setCurrent(sessionId) {
      model.currentId = sessionId;
      renderWindow();
    },
    scrollToCurrent() {
      if (!model.currentId) return false;
      const row = model.rows.find((r) => r.kind === "session" && String(r.session?.id) === String(model.currentId));
      if (!row) return false;
      viewport.scrollTop = Math.max(0, row.top - 8);
      renderWindow();
      return true;
    },
    updateTitle(sessionId, { title, customTitle, defaultTitle } = {}) {
      for (const pool of [model.agentSessions ?? [], ...(model.groups ?? []).map((g) => g.sessions ?? [])]) {
        const hit = pool.find((s) => String(s.id) === String(sessionId));
        if (!hit) continue;
        if (typeof customTitle !== "undefined") hit.customTitle = customTitle;
        if (typeof defaultTitle === "string") hit.defaultTitle = defaultTitle;
        if (typeof title === "string") hit.title = title;
        renderWindow();
        return hit;
      }
      return null;
    },
    relayout() {
      rebuildRows();
      renderWindow();
    },
    stateText: () => placeholder.dataset.state || (model.rows.length ? "rows" : "none"),
    rowSummary: () => ({ rows: model.rows.length, rendered: Number(viewport.dataset.rendered || 0), total: model.totalHeight }),
  };
}
