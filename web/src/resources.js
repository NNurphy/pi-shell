// pi-shell · N1-b：「资源」面板（⋯ → 资源）
import { $, el } from "./dom.js";
import {
  cleanableRows, engineDisplayTitle, engineStatusLabel, fetchEngineStats,
  fmtMb, fmtSpan, projectShortName, releaseEngineRows, sortEngineRows,
} from "./engines-ui.js";

const fmtIdle = (sec) => {
  const n = Number(sec);
  return Number.isFinite(n) && n >= 0 ? `${Math.round(n)}s` : "—";
};

export function createResourcesPanel({ getColumns, getActive, confirm, toast, refreshHealth }) {
  const panel = $("resources-panel");
  const listEl = $("resources-list");
  const subEl = $("resources-sub");
  const summaryEl = $("resources-summary");
  const statusEl = $("resources-status");
  const closeBtn = $("resources-close");
  const refreshBtn = $("resources-refresh");
  const keepBtn = $("resources-keep-active");
  const cleanBtn = $("resources-clean-detached");
  const openBtn = $("open-resources");
  const state = { open: false, rows: [], stats: null, busy: false };

  const localColumn = (client) => (getColumns() || []).find((col) => col.clientId === client) || null;
  const setStatus = (text, kind = "info") => {
    if (!statusEl) return;
    statusEl.textContent = text || "";
    statusEl.dataset.kind = kind;
    statusEl.hidden = !text;
  };

  function paintCleanButton() {
    if (!cleanBtn) return;
    const count = cleanableRows(state.rows).length;
    cleanBtn.textContent = `清理已关标签页（${count}）`;
    cleanBtn.dataset.count = String(count);
    cleanBtn.disabled = state.busy || count === 0;
  }

  function setBusy(busy) {
    state.busy = busy;
    for (const btn of [keepBtn, refreshBtn, cleanBtn]) if (btn) btn.disabled = busy;
    for (const tr of listEl?.querySelectorAll("tr[data-client]") ?? []) {
      const row = state.rows.find((item) => item.client === tr.dataset.client);
      const release = tr.querySelector(".res-release");
      const mcpOff = tr.querySelector(".res-mcp-off");
      if (release) release.disabled = busy;
      if (mcpOff) mcpOff.disabled = busy || !(row?.mcp?.length > 0);
    }
    paintCleanButton();
  }

  function paintSummary() {
    const total = Math.round((state.stats?.totalRssMB ?? 0) * 10) / 10;
    const count = state.stats?.count ?? state.rows.length;
    const max = state.stats?.max ?? "—";
    if (summaryEl) summaryEl.textContent = `共 ${count} 个引擎 · 合计 ${fmtMb(total)} · 上限 ${max}`;
    if (subEl) {
      const full = Number(count) >= Number(max);
      subEl.dataset.full = full ? "1" : "";
      subEl.textContent = full
        ? `引擎 ${count}/${max} · 关掉不用的列可释放（点行内「释放」）`
        : "RSS 为整棵进程树（pi + MCP 子进程），服务端 5s 缓存。";
    }
  }

  function paintRows() {
    if (!listEl) return;
    listEl.replaceChildren();
    const table = el("table", "resources-table");
    const hr = el("tr");
    for (const label of ["标题", "模型", "状态", "MCP", "内存", "空闲", "操作"]) hr.appendChild(el("th", "", label));
    const thead = el("thead");
    thead.appendChild(hr);
    const tbody = el("tbody");
    const active = getActive();
    const locals = (getColumns() || []).map((col) => col.clientId).filter(Boolean);

    for (const row of sortEngineRows(state.rows, { localClients: locals })) {
      const tr = el("tr", "", null, { "data-client": row.client });
      if (active && row.client === active.clientId) tr.dataset.current = "1";
      const col = localColumn(row.client);
      const titleCell = el("td", "res-title", engineDisplayTitle(row, col), row.isCustomTitle ? { "data-custom": "1" } : null);
      const meta = [];
      const proj = projectShortName(row.cwd);
      if (proj !== "—") meta.push(proj);
      meta.push(engineStatusLabel(row, { localClients: locals, activeClient: active?.clientId ?? null }));
      const span = fmtSpan(row.ageSec);
      if (span) meta.push(`已占用 ${span}`);
      if (Number(row.recycleCount) > 0) meta.push(`回收 ${row.recycleCount} 次`);
      if (meta.length) titleCell.appendChild(el("span", "res-title-sub", meta.join(" · "), row.cwd ? { title: String(row.cwd) } : null));

      const rss = el("td", "res-rss", fmtMb(row.rssMB), {
        title: row.piPid ? `pi pid ${row.piPid}（含 MCP 子进程整棵树）` : "进程未启动",
      });
      const ops = el("td", "res-ops");
      const release = el("button", "res-btn res-release", "释放", { type: "button", title: "关掉这个引擎（会话文件保留，重新打开会话可恢复）" });
      release.addEventListener("click", () => releaseClient(row.client));
      const mcpOff = el("button", "res-btn res-mcp-off", "关 MCP", {
        type: "button",
        title: row.mcp?.length ? "重启该引擎并清空 MCP（会话不变）" : "该引擎未启用 MCP",
      });
      mcpOff.disabled = state.busy || !(row.mcp?.length > 0);
      mcpOff.addEventListener("click", () => closeMcp(row.client));
      ops.append(release, mcpOff);

      tr.append(
        titleCell,
        el("td", "res-model", col?.model || "—"),
        el("td", "res-state", row.state || "—"),
        el("td", "res-mcp", row.mcp?.length ? row.mcp.join(" + ") : "—"),
        rss,
        el("td", "res-idle", fmtIdle(row.idleSec)),
        ops,
      );
      tbody.appendChild(tr);
    }
    table.append(thead, tbody);
    listEl.appendChild(table);
    if (!state.rows.length) listEl.appendChild(el("p", "resources-empty", "当前没有运行中的引擎。"));
  }

  async function loadStats() {
    const data = await fetchEngineStats();
    state.stats = data;
    state.rows = Array.isArray(data.engines) ? data.engines : [];
    paintRows();
    paintSummary();
    paintCleanButton();
    return data;
  }

  async function refresh() {
    if (state.busy) return;
    setBusy(true);
    setStatus("");
    try { await loadStats(); }
    catch (err) { setStatus(`读取资源失败：${err.message}`, "error"); }
    finally { setBusy(false); }
  }

  async function runBusy(statusText, fn, errPrefix, errToast) {
    if (state.busy) return;
    setBusy(true);
    setStatus(statusText);
    try {
      await fn();
    } catch (err) {
      setStatus(`${errPrefix}：${err.message}`, "error");
      toast(errToast, "error");
    } finally {
      setBusy(false);
      refreshHealth?.();
      await refresh();
    }
  }

  const releaseClient = (client) => runBusy("正在释放引擎…", async () => {
    const row = state.rows.find((item) => item.client === client) || { client };
    await releaseEngineRows([row], { getColumns, confirm, toast, refreshHealth });
    setStatus("");
  }, "释放失败", "释放引擎失败");

  const cleanDetached = () => {
    const targets = cleanableRows(sortEngineRows(state.rows, { localClients: (getColumns() || []).map((c) => c.clientId) }));
    if (!targets.length) return;
    return runBusy(`正在清理 ${targets.length} 个已关标签页的引擎…`, async () => {
      const done = await releaseEngineRows(targets, { getColumns, confirm, toast, refreshHealth });
      setStatus(done ? `已清理 ${done} 个已关标签页的引擎` : "");
    }, "清理失败", "清理已关标签页失败");
  };

  const closeMcp = (client) => runBusy("正在关闭 MCP（重启该引擎，会话不变）…", async () => {
    const res = await fetch("/api/engine/restart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client, mcp: [], persist: false }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    const col = localColumn(client);
    if (col) { col.mcp = []; col.manualRetry?.(); }
    setStatus("");
    toast("已关闭该引擎的 MCP（会话不变）（本项目记忆不变）", "info");
  }, "关闭 MCP 失败", "关闭 MCP 失败");

  async function keepOnlyActive() {
    if (state.busy) return;
    const active = getActive();
    if (!active) return;
    const others = state.rows.filter((row) => row.client !== active.clientId);
    if (!others.length) return toast("已经只有当前列在运行", "info");
    const ok = await confirm(`释放其它 ${others.length} 个引擎，只保留当前列（会话文件都保留，可重新打开恢复）。继续？`, {
      title: "只留当前列", confirmText: "释放其它", cancelText: "取消",
    });
    if (!ok) return;
    await runBusy("正在释放其它引擎…", async () => {
      const done = await releaseEngineRows(others, { getColumns, confirm, toast, refreshHealth });
      setStatus("");
      toast(`已释放 ${done} 个引擎，只保留当前列`, "info");
    }, "释放失败", "只留当前列失败");
  }

  async function open() {
    if (!panel) return;
    state.open = true;
    panel.hidden = false;
    if (subEl) subEl.textContent = "";
    await refresh();
  }
  function close() {
    state.open = false;
    if (panel) panel.hidden = true;
    setStatus("");
  }

  openBtn?.addEventListener("click", () => open());
  closeBtn?.addEventListener("click", () => close());
  refreshBtn?.addEventListener("click", () => refresh());
  keepBtn?.addEventListener("click", () => keepOnlyActive());
  cleanBtn?.addEventListener("click", () => cleanDetached());
  panel?.addEventListener("pointerdown", (ev) => { if (ev.target === panel) close(); });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.open && (!$("modal") || $("modal").hidden)) close();
  });

  return { open, close, refresh, get state() { return state; } };
}
