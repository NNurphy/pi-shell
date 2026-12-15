// pi-shell · A1/#50/#62/#74：双轨项目/目录选择弹窗（最近项目 ↔ 内置浏览器 / 系统窗口 / 重定位）
import { $, copyText, el, readStorage, writeStorage } from "./dom.js";
import { xIcon } from "./icons.js";

const RECENT_DIRS_KEY = "pi-shell.recentDirs";
const RECENT_DIRS_MAX = 5;

const normDir = (p) => String(p || "").trim().replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();

function readRecentDirs() {
  try {
    const raw = readStorage(RECENT_DIRS_KEY, "");
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string" && p.trim()).slice(0, RECENT_DIRS_MAX) : [];
  } catch {
    return [];
  }
}

function rememberDir(dir) {
  const clean = String(dir || "").trim();
  if (!clean) return;
  const key = normDir(clean);
  const next = [clean, ...readRecentDirs().filter((p) => normDir(p) !== key)].slice(0, RECENT_DIRS_MAX);
  writeStorage(RECENT_DIRS_KEY, JSON.stringify(next));
}

function parentDir(dir) {
  const clean = String(dir || "").trim().replace(/[/\\]+$/, "");
  if (!clean) return "";
  const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
  if (idx < 0) return "";
  const parent = clean.slice(0, idx);
  if (!parent) return "";
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
}

function pickerErrorText(err) {
  const s = err?.status;
  if (s === 400) return "目录不存在或不是目录";
  if (s === 403) return "没有权限访问该目录";
  if (s === 409) return "正在运行中：请先中止再新建会话";
  if (s === 503) return "pi 引擎启动中（约 2 秒），点这里重试";
  return String(err?.message || err || "操作失败");
}

export function createProjectPicker({
  list,
  getColumns,
  getActiveColumn,
  getBaseClientId,
  postJson,
  toast,
  showNotice,
  shortWorkspace,
}) {
  const pickerEl = $("project-picker");
  let state = null;

  function candidatesOf({ exclude = [] } = {}) {
    const skip = new Set(exclude.filter((p) => typeof p === "string" && p.trim()).map(normDir));
    const seen = new Map();
    const touch = (cwd, at) => {
      if (typeof cwd !== "string" || !cwd.trim()) return;
      const key = normDir(cwd);
      if (skip.has(key)) return;
      const prev = seen.get(key);
      if (!prev) seen.set(key, { cwd, at: at || 0 });
      else if ((at || 0) > prev.at) { prev.cwd = cwd; prev.at = at || 0; }
    };
    for (const group of list.model.groups ?? []) {
      if (group.cwdMissing === true) continue;
      const at = (group.sessions ?? []).reduce((m, s) => Math.max(m, Date.parse(s.updatedAt) || 0), 0);
      touch(group.cwd, at);
    }
    for (const s of list.model.agentSessions ?? []) {
      if (s.cwdMissing !== true) touch(s.cwd, Date.parse(s.updatedAt) || 0);
    }
    const fromSessions = [...seen.values()].sort((a, b) => b.at - a.at).map((x) => x.cwd);
    const recents = readRecentDirs().filter((cwd) => !skip.has(normDir(cwd)));
    const recentKeys = new Set(recents.map(normDir));
    return [...recents, ...fromSessions.filter((cwd) => !recentKeys.has(normDir(cwd)))];
  }

  function setError(text, { diag = "" } = {}) {
    const box = $("pkErr");
    if (!box) return;
    const label = $("pkErrText");
    if (label) label.textContent = text || "";
    const diagEl = $("pkErrDiag");
    if (diagEl) { diagEl.textContent = diag || ""; diagEl.hidden = !diag; }
    box.hidden = !text;
    if (state) state.errorDiag = diag || "";
  }

  function errorDiag(err, cwd) {
    const client = state?.col?.clientId ?? getBaseClientId();
    const code = err?.code || err?.status || "UNKNOWN";
    return `code=${code} cwd=${cwd || "?"} client=${client || "?"} status=${err?.status ?? "?"}`;
  }

  function reportFailure(err, cwd) {
    const action = state?.mode === "relocate" ? "迁移失败" : "新建会话失败";
    const text = pickerErrorText(err);
    const diag = errorDiag(err, cwd);
    const showDiag = ![400, 403, 409, 503].includes(err?.status);
    setError(text, { diag: showDiag ? diag : "" });
    if (state) state.errorDiag = showDiag ? diag : `${text}\n${diag}`;
    toast(`${action}：${text}`, "error");
    const main = $("pkConfirm");
    if (main) main.disabled = false;
    const sys = $("pkSystem");
    if (sys) sys.disabled = false;
    syncFooter();
    main?.focus?.();
  }

  function syncFooter() {
    if (!state) return;
    const main = $("pkConfirm");
    const browse = state.view === "browse";
    if (main) {
      main.textContent = state.mode === "relocate" ? "迁移到此目录" : browse ? "在此目录新建" : "新建会话";
      main.disabled = browse ? !state.browsePath : !state.selectedCwd;
    }
    const sys = $("pkSystem");
    if (sys) sys.hidden = !state.nativeAvailable;
  }

  function showView(view) {
    if (!state) return;
    state.view = view;
    $("pkViewRecent").hidden = view !== "recent";
    $("pkViewBrowse").hidden = view !== "browse";
    syncFooter();
  }

  function selectRow(row) {
    if (!state || !row) return;
    state.selectedCwd = row.dataset.cwd || "";
    for (const r of $("pkRecent").querySelectorAll('[data-role="picker-dir"]')) {
      const on = r === row;
      r.classList.toggle("is-selected", on);
      r.setAttribute("aria-selected", on ? "true" : "false");
    }
    if (state.selectedCwd) setError("");
    syncFooter();
  }

  function renderRecent(st) {
    const box = $("pkRecent");
    box.replaceChildren();
    const recent = new Set(readRecentDirs().map(normDir));
    const current = String(st.col?.cwd || "");
    for (const dir of st.candidates) {
      const row = el("button", "pk-recent-row", null, {
        type: "button",
        "data-role": "picker-dir",
        "data-cwd": dir,
        role: "option",
        "aria-selected": "false",
        title: dir,
      });
      const ico = el("span", "pk-ico");
      ico.appendChild(xIcon("folder", { size: 16 }));
      const body = el("span", "pk-row-body");
      body.append(el("span", "pk-recent-name", shortWorkspace(dir) || dir), el("span", "pk-recent-path", dir));
      const tagText = current && normDir(current) === normDir(dir) ? "当前" : recent.has(normDir(dir)) ? "最近" : "";
      row.append(ico, body, el("span", "pk-tag", tagText));
      row.addEventListener("click", () => selectRow(row));
      row.addEventListener("dblclick", () => void submit(dir));
      box.appendChild(row);
    }
    if (!st.candidates.length) box.appendChild(el("p", "pk-empty", "还没有用过任何项目目录，浏览其他目录即可开始。"));
    const preferred = [...box.querySelectorAll('[data-role="picker-dir"]')].find(
      (r) => normDir(r.dataset.cwd) === normDir(st.selectedCwd),
    );
    if (preferred) selectRow(preferred);
    else syncFooter();
  }

  function renderBrowse(st) {
    const data = st.browse;
    if (!data) return;
    st.browsePath = data.path || "";
    st.nativeAvailable = !!data.nativePickerAvailable;

    const crumbs = $("pkCrumbs");
    crumbs.replaceChildren();
    for (const [idx, crumb] of (data.crumbs || []).entries()) {
      if (idx) crumbs.appendChild(el("span", "crumb-sep", "›"));
      const btn = el("button", "crumb", crumb.label, { type: "button", title: crumb.path, "data-path": crumb.path });
      btn.addEventListener("click", () => void loadDirs(crumb.path));
      crumbs.appendChild(btn);
    }
    $("pkPath").value = data.path || "";
    $("pkUp").disabled = !data.parent;

    const locs = $("pkLocs");
    locs.replaceChildren();
    for (const loc of data.locations || []) {
      const btn = el("button", "pk-loc", loc.label, {
        type: "button", "data-role": "pk-loc", "data-path": loc.path || "", title: loc.path || "",
      });
      btn.classList.toggle("is-active", normDir(loc.path) === normDir(data.path));
      btn.addEventListener("click", () => void loadDirs(loc.path));
      locs.appendChild(btn);
    }

    const dirs = $("pkDirs");
    dirs.replaceChildren();
    for (const dir of data.dirs || []) {
      const row = el("button", "pk-dir", null, {
        type: "button", "data-role": "pk-dir", "data-path": dir.path, role: "option",
        disabled: dir.accessible === false, title: dir.path,
      });
      row.classList.toggle("is-disabled", dir.accessible === false);
      const ico = el("span", "pk-ico");
      ico.appendChild(xIcon("folder", { size: 16 }));
      row.append(ico, el("span", "pk-dir-name", dir.name), el("span", "pk-dir-tail", dir.accessible === false ? "无权限" : "›"));
      row.addEventListener("click", () => void loadDirs(dir.path));
      dirs.appendChild(row);
    }
    if (!(data.dirs || []).length) dirs.appendChild(el("p", "pk-empty pk-empty-center", "无子文件夹"));
    showView("browse");
  }

  async function loadDirs(dir) {
    const st = state;
    if (!st) return false;
    const seq = ++st.dirSeq;
    try {
      const res = await fetch(`/api/fs/dirs?path=${encodeURIComponent(dir || "")}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data?.error?.message || `HTTP ${res.status}`), { code: data?.error?.code || String(res.status) });
      if (!state || state !== st || seq !== st.dirSeq) return false;
      st.browse = data;
      st.editing = false;
      $("pkPath").hidden = true;
      $("pkCrumbs").hidden = false;
      setError("");
      renderBrowse(st);
      return true;
    } catch (err) {
      if (!state || state !== st || seq !== st.dirSeq) return false;
      setError(`无法打开：${err.message}`);
      return false;
    }
  }

  function enterEdit() {
    if (!state || state.view !== "browse") return;
    state.editing = true;
    $("pkCrumbs").hidden = true;
    const input = $("pkPath");
    input.hidden = false;
    input.value = state.browse?.path || "";
    input.focus();
    input.select();
  }

  function exitEdit() {
    if (!state || !state.editing) return;
    state.editing = false;
    $("pkPath").hidden = true;
    $("pkCrumbs").hidden = false;
    setError("");
  }

  async function commitEdit() {
    const st = state;
    if (!st || !st.editing) return;
    const value = $("pkPath").value.trim().replace(/^"(.*)"$/, "$1");
    if (!value) { setError("请填写目录路径"); $("pkPath").focus(); return; }
    const ok = await loadDirs(value);
    if (!ok && state === st) $("pkPath").focus();
  }

  function applyMode(st) {
    const relocate = st.mode === "relocate";
    const hint = $("pkHint");
    const recentTitle = $("pkTitle");
    const browseTitle = document.querySelector("#pkViewBrowse .pk-title");
    if (recentTitle) recentTitle.textContent = relocate ? "重定位项目目录" : "新建会话";
    if (browseTitle) browseTitle.textContent = relocate ? "重定位项目目录" : "选择目录";
    if (hint) {
      hint.hidden = !relocate;
      hint.textContent = relocate ? `原目录已移动或删除：${st.oldCwd || "(未知)"}` : "";
    }
    pickerEl?.classList.toggle("is-relocate", relocate);
  }

  async function locateAncestor(st, fromDir) {
    let dir = String(fromDir || "").trim();
    for (let depth = 0; dir && depth < 32; depth += 1) {
      if (!state || state !== st) return false;
      if ((await loadDirs(dir)) && state === st) {
        st.userOpenedBrowse = true;
        showView("browse");
        return true;
      }
      dir = parentDir(dir);
    }
    return false;
  }

  function pickProjectDir(col, opts = {}) {
    if (!pickerEl || state) return Promise.resolve(false);
    const relocate = opts.mode === "relocate";
    const oldCwd = relocate ? String(opts.oldCwd || "").trim() : "";
    const candidates = candidatesOf({ exclude: oldCwd ? [oldCwd] : [] });
    const current = relocate ? "" : String(col?.cwd || "").trim();
    if (current && !candidates.some((d) => normDir(d) === normDir(current))) candidates.unshift(current);
    const st = {
      resolve: null, col, mode: relocate ? "relocate" : "create", oldCwd: oldCwd || null,
      sessionPath: relocate && typeof opts.sessionPath === "string" && opts.sessionPath ? opts.sessionPath : null,
      view: "recent", candidates, selectedCwd: current || candidates[0] || "",
      browse: null, browsePath: "", editing: false, userOpenedBrowse: false,
      nativeAvailable: false, dirSeq: 0, errorDiag: "",
    };
    state = st;
    setError("");
    $("pkPath").hidden = true;
    $("pkCrumbs").hidden = false;
    applyMode(st);
    renderRecent(st);
    showView("recent");
    pickerEl.hidden = false;
    $("pkRecent").querySelector('[data-role="picker-dir"]')?.focus();
    const probeDir = relocate ? oldCwd || st.browsePath : st.selectedCwd || "";
    if (relocate && probeDir) {
      void locateAncestor(st, probeDir).catch(() => {});
    } else {
      void loadDirs(st.selectedCwd || "")
        .then(() => { if (state === st && st.view === "browse" && !st.userOpenedBrowse) showView("recent"); })
        .catch(() => {});
    }
    return new Promise((resolve) => { st.resolve = resolve; });
  }

  function close(ok) {
    if (!state) return;
    const { resolve, col } = state;
    state = null;
    pickerEl.hidden = true;
    for (const id of ["pkRecent", "pkDirs", "pkLocs", "pkCrumbs"]) $(id)?.replaceChildren();
    $("pkPath").value = "";
    $("pkPath").hidden = true;
    $("pkCrumbs").hidden = false;
    $("pkSystem").hidden = true;
    $("pkConfirm").disabled = false;
    setError("");
    col?.focus?.();
    resolve(ok);
  }

  function handleEscape() {
    if (!state) return false;
    if (state.view === "browse" && state.editing) { exitEdit(); return true; }
    if (state.view === "browse") { showView("recent"); return true; }
    close(false);
    return true;
  }

  async function createInDir(cwd) {
    const st = state;
    if (!st) return;
    const clean = String(cwd || "").trim().replace(/^"(.*)"$/, "$1");
    if (!clean) return setError(st.view === "browse" ? "请先选择目录" : "请选择项目目录");
    $("pkConfirm").disabled = true;
    $("pkSystem").disabled = true;
    try {
      const data = await st.col.createSession(clean);
      rememberDir(data?.cwd || clean);
      close(true);
    } catch (err) {
      reportFailure(err, clean);
    }
  }

  async function relocateInto(cwd) {
    const st = state;
    if (!st) return;
    const clean = String(cwd || "").trim().replace(/^"(.*)"$/, "$1");
    if (!clean) return setError(st.view === "browse" ? "请先选择目录" : "请选择目标目录");
    $("pkConfirm").disabled = true;
    $("pkSystem").disabled = true;
    const body = st.oldCwd ? { oldCwd: st.oldCwd, newCwd: clean } : { files: [st.sessionPath], newCwd: clean };
    try {
      const data = await postJson("/api/sessions/relocate", body);
      rememberDir(data?.newCwd || clean);
      close(true);
      for (const moved of data?.relocated ?? []) {
        for (const col of getColumns()) {
          if (!col.sessionPath || normDir(col.sessionPath) !== normDir(moved.from)) continue;
          const title = col.title;
          col.sessionPath = moved.to;
          col.cwd = data.newCwd;
          void col.openSession({ path: moved.to, cwd: data.newCwd, title });
        }
      }
      await list.load();
      const group = (list.model.groups ?? []).find((g) => normDir(g.cwd) === normDir(data?.newCwd || clean));
      if (group) { list.model.expanded.add(group.dir); list.relayout(); }
      toast(`已迁移 ${data?.count ?? 0} 条会话到 ${data?.newCwd || clean}`);
    } catch (err) {
      reportFailure(err, clean);
    }
  }

  async function submit(overrideCwd) {
    if (!state) return;
    const run = state.mode === "relocate" ? relocateInto : createInDir;
    if (overrideCwd) return run(overrideCwd);
    if (state.view === "browse") {
      if (state.editing) {
        const value = $("pkPath").value.trim().replace(/^"(.*)"$/, "$1");
        if (!value) return setError("请填写目录路径");
        return run(value);
      }
      return run(state.browsePath);
    }
    return run(state.selectedCwd);
  }

  async function requestRelocate({ oldCwd = null, sessionPath = null, col = null } = {}) {
    const old = typeof oldCwd === "string" ? oldCwd.trim() : "";
    const file = typeof sessionPath === "string" ? sessionPath.trim() : "";
    if (!old && !file) { showNotice("重定位失败：没有可迁移的会话", true); return false; }
    return pickProjectDir(col ?? getActiveColumn(), { mode: "relocate", oldCwd: old || null, sessionPath: file || null });
  }

  async function pickViaSystemDialog() {
    const st = state;
    if (!st) return;
    const initialDir = st.browsePath || st.selectedCwd || "";
    const sys = $("pkSystem");
    if (sys) sys.disabled = true;
    try {
      const res = await fetch("/api/fs/pick-dir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initialDir }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data?.error?.message || `HTTP ${res.status}`), { code: data?.error?.code || String(res.status) });
      if (data.cancelled) return;
      rememberDir(data.path);
      if (st.mode === "relocate") await relocateInto(data.path);
      else await createInDir(data.path);
    } catch (err) {
      reportFailure(err, initialDir || st.browsePath || "");
    } finally {
      if (sys) sys.disabled = false;
    }
  }

  // 事件绑定
  pickerEl?.addEventListener("pointerdown", (ev) => { if (ev.target === pickerEl) close(false); });
  for (const btn of document.querySelectorAll("[data-pk-close]")) btn.addEventListener("click", () => close(false));
  $("pkBrowse")?.addEventListener("click", () => {
    if (!state) return;
    state.userOpenedBrowse = true;
    showView("browse");
    void loadDirs(state.selectedCwd || state.browsePath || "");
  });
  $("pkBack")?.addEventListener("click", () => showView("recent"));
  $("pkUp")?.addEventListener("click", () => { if (state?.browse?.parent) void loadDirs(state.browse.parent); });
  $("pkEdit")?.addEventListener("click", () => (state?.editing ? exitEdit() : enterEdit()));
  $("pkPath")?.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") { ev.preventDefault(); void commitEdit(); }
    else if (ev.key === "Escape") { ev.preventDefault(); exitEdit(); }
  });
  $("pkPath")?.addEventListener("blur", () => { if (state?.editing) exitEdit(); });
  $("pkCancel")?.addEventListener("click", () => close(false));
  $("pkConfirm")?.addEventListener("click", () => void submit());
  $("pkSystem")?.addEventListener("click", () => void pickViaSystemDialog());
  $("pkErrRetry")?.addEventListener("click", () => {
    if (!state) return;
    setError("");
    syncFooter();
    void submit();
  });
  $("pkErrCopy")?.addEventListener("click", async () => {
    const text = state?.errorDiag || $("pkErrText")?.textContent || "";
    if (!text) return;
    const ok = await copyText(text);
    toast(ok ? "诊断信息已复制" : "复制失败：请手动选中错误文本", ok ? "info" : "error");
  });

  return {
    pickProjectDir,
    requestRelocate,
    isOpen: () => !!state,
    handleEscape,
    close,
  };
}
