// Per-column extension interaction stack v2 (select / confirm / input / editor + queue + timeout + --ext-h).
import { el as make } from "./dom.js";

const FILTER_OVER = 6;
const DANGER_RE = /kill|delete|rm |rmdir|drop|allow|删除|覆盖|清空|危险/i;
const MAX_SEQ = 9;
const EXT_ROOTS = new Set();
let extHFrame = 0;

function paintExtH() {
  let max = 0;
  for (const root of EXT_ROOTS) {
    if (!root.isConnected) { EXT_ROOTS.delete(root); continue; }
    if (!root.children.length) continue;
    const h = root.getBoundingClientRect().height;
    if (h > max) max = h;
  }
  const style = document.documentElement.style;
  const value = `${Math.max(0, Math.round(max))}px`;
  if (style.getPropertyValue("--ext-h") !== value) style.setProperty("--ext-h", value);
}

const scheduleExtH = () => { if (!extHFrame) extHFrame = requestAnimationFrame(() => { extHFrame = 0; paintExtH(); }); };

function sourceOf(req) {
  for (const k of ["extension", "extensionName", "source", "plugin", "extensionId"]) {
    if (typeof req?.[k] === "string" && req[k].trim()) return req[k].trim();
  }
  return "extension";
}

export function createExtStack({ root, onRespond, restoreFocus = null, isActive = () => true, notify = null } = {}) {
  if (!root) throw new Error("createExtStack: 缺少 root（.ext-stack）");

  const queue = [];
  let active = null;
  const activeColumn = () => { try { return isActive() !== false; } catch { return true; } };

  EXT_ROOTS.add(root);
  if (typeof ResizeObserver === "function") new ResizeObserver(scheduleExtH).observe(root);
  scheduleExtH();

  function paintFootLeft() {
    const left = active?.card.querySelector(".ext-card__queue");
    if (!left) return;
    if (queue.length > 0) { left.textContent = `还有 ${queue.length} 个待处理`; left.dataset.queue = "true"; }
    else { left.textContent = "Esc 取消"; delete left.dataset.queue; }
  }

  const fire = (req, payload) => { try { onRespond?.(req.id, payload); } catch {} };

  function teardownActive() {
    const cur = active;
    active = null;
    try { cur.stopCountdown?.(); } catch {}
    cur.card.remove();
    root.dataset.activeId = "";
    scheduleExtH();
    return cur;
  }

  function finish(payload) {
    if (!active) return false;
    const hadFocus = active.card.contains(document.activeElement) || document.activeElement === document.body;
    const { req } = teardownActive();
    fire(req, payload);
    const next = queue.shift();
    if (next) open(next);
    else if (hadFocus && activeColumn() && restoreFocus) { try { restoreFocus(); } catch {} }
    return true;
  }

  const cancel = () => finish({ cancelled: true });

  function dismiss(reason) {
    if (!active) return false;
    teardownActive();
    const next = queue.shift();
    if (next) open(next);
    try { notify?.(reason || "扩展提问已超时，已自动收起（由 pi 侧判定作废）", "warning"); } catch {}
    return true;
  }

  function buildShell(req) {
    const card = make("div", "ext-card", null, {
      role: "dialog", "aria-modal": "false", "aria-label": req.title ? String(req.title) : undefined, tabIndex: -1,
      dataset: { method: String(req.method || ""), id: String(req.id || "") },
    });
    const head = make("div", "ext-card__head");
    const timer = Number.isFinite(Number(req.timeout)) && Number(req.timeout) > 0 ? make("span", "ext-timer", null, { dataset: { role: "timer" } }) : null;
    if (timer) timer.append(make("span", "ext-ring"), make("span", "ext-timer__text"));
    const x = make("button", "ext-card__x", "×", { type: "button", "aria-label": "取消（Esc）", title: "取消（Esc）" });
    x.addEventListener("click", cancel);
    head.append(make("span", "ext-flag", "⚑ 需要你的选择"), make("span", "ext-src", sourceOf(req)), make("span", "grow"));
    if (timer) head.append(timer);
    head.append(x);
    card.append(head);
    const title = typeof req.title === "string" ? req.title.trim() : "";
    if (title) card.append(make("div", "ext-card__title", title));

    const foot = make("div", "ext-card__foot");
    const btnCancel = make("button", "ext-btn", "取消", { type: "button", dataset: { role: "cancel" } });
    btnCancel.addEventListener("click", cancel);
    foot.append(make("span", "ext-card__queue", "Esc 取消"), make("span", "grow"), btnCancel);
    return { card, foot, timer };
  }

  function startCountdown(req, shell) {
    if (!shell.timer) return null;
    const total = Math.max(1, Number(req.timeout));
    const ring = shell.timer.querySelector(".ext-ring");
    const label = shell.timer.querySelector(".ext-timer__text");
    const t0 = Date.now();
    let handle = 0;
    const stop = () => { if (handle) { clearInterval(handle); handle = 0; } };
    const tick = () => {
      const left = Math.max(0, total - (Date.now() - t0));
      if (left <= 0) { stop(); if (active?.card === shell.card) dismiss(); return; }
      if (document.hidden) return;
      if (ring) ring.style.setProperty("--turn", `${(left / total).toFixed(3)}turn`);
      if (label) label.textContent = `${Math.ceil(left / 1000)} 秒后自动取消`;
    };
    tick();
    handle = setInterval(tick, 200);
    return stop;
  }

  function appendBody(card, text) {
    const raw = typeof text === "string" ? text : "";
    if (raw.trim()) card.append(make("div", "ext-card__body", raw));
  }

  function addPrimary(foot, label, danger, onClick) {
    const btn = make("button", `ext-btn ext-btn--primary${danger ? " ext-btn--danger" : ""}`, label, {
      type: "button", dataset: { role: "confirm", variant: danger ? "danger" : "primary" },
    });
    btn.addEventListener("click", onClick);
    foot.append(btn);
    return btn;
  }

  function bindSimpleKeys(card, onEnter) {
    card.addEventListener("keydown", (ev) => {
      if (active?.card !== card) return;
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cancel(); }
      else if (ev.key === "Enter" && onEnter && !(ev.target instanceof HTMLElement && ev.target.dataset.role === "cancel")) {
        ev.preventDefault(); ev.stopPropagation(); onEnter();
      }
    });
  }

  function buildSelect(req, { card, foot }) {
    const options = (Array.isArray(req.options) ? req.options : []).map((o) => (typeof o === "string" ? o : String(o ?? "")));
    let matched = options.slice();
    let sel = 0;
    let filterInput = null;
    const hint = make("span", "ext-hint", "");
    if (options.length > FILTER_OVER) {
      const row = make("div", "ext-card__filter");
      filterInput = make("input", "ext-filter-input", null, { type: "text", placeholder: "过滤（支持中文 / 关键词）…", "aria-label": "过滤选项" });
      row.append(filterInput, hint);
      card.append(row);
    }
    const list = make("div", "ext-opts", null, { role: "listbox" });
    card.append(list);

    function paintRows() {
      list.replaceChildren();
      matched.forEach((label, index) => {
        const row = make("button", "ext-opt", null, { type: "button", role: "option", "aria-selected": String(index === sel), dataset: { index } });
        row.append(make("span", "no", index < MAX_SEQ ? String(index + 1) : "·"), make("span", "lb", label));
        row.addEventListener("mouseover", () => select(index, { scroll: false }));
        row.addEventListener("click", () => submitAt(index));
        list.append(row);
      });
      hint.textContent = `${matched.length} 项 · ↑↓ 选择 · Enter 确认 · 1-9 直选`;
    }

    function select(index, { scroll = true } = {}) {
      if (!matched.length) return;
      sel = Math.max(0, Math.min(matched.length - 1, index));
      const rows = list.querySelectorAll(".ext-opt");
      rows.forEach((row, i) => row.setAttribute("aria-selected", String(i === sel)));
      if (scroll) rows[sel]?.scrollIntoView({ block: "nearest" });
    }

    function submitAt(index) {
      if (matched[index] !== undefined) { sel = index; finish({ value: matched[index] }); }
    }

    paintRows();
    addPrimary(foot, "确认", false, () => submitAt(sel));

    card.addEventListener("keydown", (ev) => {
      if (active?.card !== card) return;
      const nav = { ArrowDown: sel + 1, ArrowUp: sel - 1, Home: 0, End: matched.length - 1, PageDown: sel + 10, PageUp: sel - 10 };
      if (ev.key in nav) { ev.preventDefault(); ev.stopPropagation(); return select(nav[ev.key]); }
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); return cancel(); }
      if (ev.key === "Enter") {
        if (ev.target instanceof HTMLElement && ev.target.dataset.role) return;
        ev.preventDefault(); ev.stopPropagation(); return submitAt(sel);
      }
      if ((!filterInput || ev.target !== filterInput) && /^[1-9]$/.test(ev.key) && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        const idx = Number(ev.key) - 1;
        if (idx < matched.length) { ev.preventDefault(); ev.stopPropagation(); submitAt(idx); }
      }
    });

    filterInput?.addEventListener("input", () => {
      const q = String(filterInput.value ?? "").trim().toLowerCase();
      matched = q ? options.filter((o) => o.toLowerCase().includes(q)) : options.slice();
      sel = 0;
      list.scrollTop = 0;
      paintRows();
    });
    return { focusTarget: filterInput || list.querySelector(".ext-opt") || card };
  }

  function buildConfirm(req, { card, foot }) {
    appendBody(card, req.message);
    const danger = DANGER_RE.test(`${req.title || ""}\n${req.message || ""}`);
    const ok = () => finish({ confirmed: true });
    const btn = addPrimary(foot, danger ? "允许" : "确定", danger, ok);
    bindSimpleKeys(card, ok);
    return { focusTarget: btn || card };
  }

  function buildInput(req, { card, foot }) {
    const row = make("div", "ext-card__input");
    const input = make("input", "ext-input", null, {
      type: "text", value: typeof req.prefill === "string" ? req.prefill : "",
      placeholder: typeof req.placeholder === "string" ? req.placeholder : undefined,
      "aria-label": req.title ? String(req.title) : "输入",
    });
    row.append(input);
    card.append(row);
    const submit = () => finish({ value: input.value });
    addPrimary(foot, "确认", false, submit);
    bindSimpleKeys(card, submit);
    return { focusTarget: input, selectAll: true };
  }

  function buildEditor(req, { card, foot }) {
    const wrap = make("div", "ext-editor");
    const gutter = make("div", "ext-editor__gutter", null, { "aria-hidden": "true" });
    const ta = make("textarea", "ext-editor__ta", null, {
      wrap: "off", spellcheck: false, "aria-label": req.title ? String(req.title) : "编辑器",
      placeholder: typeof req.placeholder === "string" ? req.placeholder : undefined,
      value: typeof req.prefill === "string" ? req.prefill : "",
    });
    wrap.append(gutter, ta);
    const note = make("div", "ext-editor__note");
    card.append(wrap, note);

    const paint = () => {
      const n = ta.value.split("\n").length;
      if (gutter.dataset.lines !== String(n)) {
        gutter.dataset.lines = String(n);
        gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n");
      }
      gutter.scrollTop = ta.scrollTop;
      note.textContent = `Ctrl+Enter 提交 · Tab 两个空格 · Esc 取消 · 行数 ${n}`;
    };
    paint();

    ta.addEventListener("input", paint);
    ta.addEventListener("scroll", () => { gutter.scrollTop = ta.scrollTop; });
    ta.addEventListener("keydown", (ev) => {
      if (active?.card !== card || ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Tab") {
        ev.preventDefault(); ev.stopPropagation();
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? start;
        ta.value = `${ta.value.slice(0, start)}  ${ta.value.slice(end)}`;
        try { ta.setSelectionRange(start + 2, start + 2); } catch {}
        paint();
      } else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault(); ev.stopPropagation(); finish({ value: ta.value });
      }
    });
    bindSimpleKeys(card, null);
    addPrimary(foot, "提交", false, () => finish({ value: ta.value }));
    return { focusTarget: ta };
  }

  function open(req) {
    const shell = buildShell(req);
    let extras;
    if (req.method === "confirm") extras = buildConfirm(req, shell);
    else {
      appendBody(shell.card, req.body);
      extras = req.method === "select" ? buildSelect(req, shell) : req.method === "editor" ? buildEditor(req, shell) : buildInput(req, shell);
    }
    shell.card.append(shell.foot);
    active = { req, card: shell.card, stopCountdown: startCountdown(req, shell) };
    root.append(shell.card);
    root.dataset.activeId = String(req.id ?? "");
    paintFootLeft();
    scheduleExtH();

    const titleEl = shell.card.querySelector(".ext-card__title");
    if (titleEl && titleEl.scrollHeight > titleEl.clientHeight + 1) {
      const more = make("button", "ext-card__more", "展开", { type: "button" });
      more.addEventListener("click", () => { titleEl.classList.add("is-open"); more.remove(); });
      titleEl.after(more);
    }
    if (activeColumn()) {
      const target = extras.focusTarget || shell.card;
      try {
        target.focus({ preventScroll: false });
        if (extras.selectAll && typeof target.select === "function") target.select();
      } catch {}
    }
    return shell.card;
  }

  return {
    push(req) {
      if (!req || typeof req !== "object") return false;
      if (active) { queue.push(req); paintFootLeft(); scheduleExtH(); return false; }
      open(req);
      return true;
    },
    close(id, payload = { cancelled: true }) {
      const key = String(id ?? "");
      if (active && String(active.req.id ?? "") === key) return finish(payload);
      const idx = queue.findIndex((item) => String(item.id ?? "") === key);
      if (idx < 0) return false;
      const [req] = queue.splice(idx, 1);
      paintFootLeft();
      scheduleExtH();
      fire(req, payload);
      return true;
    },
    debug: () => ({
      activeId: active ? (active.req.id ?? null) : null,
      method: active ? (active.req.method ?? null) : null,
      queued: queue.map((item) => item.id ?? null),
      queuedCount: queue.length,
      children: root.children.length,
    }),
  };
}
