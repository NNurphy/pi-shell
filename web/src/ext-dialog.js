// pi-shell · #76a/#76b 扩展交互卡 v2（select / confirm / input / editor + 队列）
//
// 设计依据：docs/design/v1.8-interaction-upgrade.md §2.3 + §3；
//          原型 docs/prototype/v18/interactions.html?scene=ext（视觉以原型为准）
//
// 为什么不是「把 #modal 做漂亮点」——旧实现（main.js showExtDialog，76b 已删除）四宗罪：
//   1) `.modal-options{display:flex}` → 选项横排、框宽固定 560px、无 max-height → 一多就顶出屏幕；
//   2) 长选项 `height:32px` 不换行 → 横向被裁；
//   3) `#modal` 是**全局单例** + `extDialogResolve` 单槽 → 两个请求同时到会 replaceChildren 互相覆盖，
//      前一个请求永远不回执（pi 侧只能等超时）；
//   4) 遮罩居中 → 答题时看不到会话上下文。
//
// 本模块的三条设计原则（对应设计 §2.3.2）：
//   · 归属：容器是**每列一份**（列模板克隆），卡片贴在那一列 composer 上方，不设遮罩；
//   · 选项是数据不是按钮：单选列表 + 过滤 + 键盘，2 到 200 项都要能用；
//   · 一次只答一个，其余排队：绝不覆盖；活动卡关掉后自动出队下一张。
//
// 硬约束：
//   · 正文/选项一律 textContent（禁 innerHTML）；
//   · 不引新色值（只用 tokens.css 变量）；
//   · 回执只经 onRespond(id, payload)：{value} | {confirmed} | {cancelled:true}，
//     沿用既有 POST /api/ext-ui-response，**不改桥协议**。
//
// #76b 追加（设计 §2.3.3 变体表）：editor（等宽 + 行号 + Tab 两空格 + Ctrl+Enter 提交）、
//   timeout 倒计时环（到期只收起 + 提示，**不发回执**：判据仍由 pi 侧兜底）、
//   `--ext-h`（卡片实际占高，写 documentElement，供 .toast-stack 整体上移，避免 toast 盖住按钮）。

const FILTER_OVER = 6; // 选项数 > 6 才出现过滤框（≤6 全平铺）
const DANGER_RE = /kill|delete|rm |rmdir|drop|allow|删除|覆盖|清空|危险/i;
const MAX_SEQ = 9; // 1–9 显示数字序号，可直选；其余显示「·」

// ---------------- --ext-h（toast 避让的锚点） ----------------
// 所有列的 ext-stack 都登记进来，取值 = 各非空栈的实际高度**最大值**（卡片高度可变：选项/正文/编辑器）。
// 为什么取最大值而不是「活动列的值」：活动列随时可能切换，而这里拿不到列切换事件；
// 取最大值只会让 toast 稍微高一点，永远不会压住卡片按钮（B 段要求的硬判据）。
const EXT_ROOTS = new Set();
let extHFrame = 0;

function paintExtH() {
  let max = 0;
  for (const root of EXT_ROOTS) {
    if (!root.isConnected) {
      EXT_ROOTS.delete(root); // 列被关掉：栈已下线，不再参与
      continue;
    }
    if (!root.children.length) continue;
    const h = root.getBoundingClientRect().height;
    if (h > max) max = h;
  }
  const style = document.documentElement.style;
  const value = `${Math.max(0, Math.round(max))}px`;
  if (style.getPropertyValue("--ext-h") !== value) style.setProperty("--ext-h", value);
}

/** 下一帧统一写一次（入队/出队/尺寸变化都会走到；一帧内多次调用只写一次） */
function scheduleExtH() {
  if (extHFrame) return;
  extHFrame = requestAnimationFrame(() => {
    extHFrame = 0;
    paintExtH();
  });
}

/** 来源徽标：pi 的 extension_ui_request 没有固定扩展名字段 → 有就用，没有就 `extension` */
function sourceOf(req) {
  for (const key of ["extension", "extensionName", "source", "plugin", "extensionId"]) {
    const value = req?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "extension";
}

function make(tag, className = "", text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}

/**
 * 每列一个交互卡栈。
 * @param {object} opts
 * @param {HTMLElement} opts.root 该列的 `.ext-stack` 容器（插在 composer 上方）
 * @param {(id:string, payload:object) => void} opts.onRespond 回执（外壳按本列 clientId POST）
 * @param {(() => void) | null} [opts.restoreFocus] 关闭后把焦点还给该列 composer
 * @param {(() => boolean)} [opts.isActive] 本列是否活动列（false = 显示卡片但**不抢别列焦点**）
 * @param {((text:string, kind?:string) => void) | null} [opts.notify] toast 出口（timeout 到期提示用）
 * @returns {{ push(req:object): boolean, close(id:string, payload:object): boolean, debug(): object }}
 */
export function createExtStack({ root, onRespond, restoreFocus = null, isActive = () => true, notify = null } = {}) {
  if (!root) throw new Error("createExtStack: 缺少 root（.ext-stack）");

  const queue = [];
  let active = null; // { req, card, stopCountdown }
  const activeColumn = () => {
    try {
      return isActive() !== false;
    } catch {
      return true;
    }
  };

  // --ext-h：本栈高度变化（卡片入队/出队/内部尺寸变化）→ 重写锚点
  EXT_ROOTS.add(root);
  if (typeof ResizeObserver === "function") new ResizeObserver(() => scheduleExtH()).observe(root);
  scheduleExtH();

  // ---------------- 队列展示 ----------------

  /** foot 左侧：有排队就报数，否则「Esc 取消」 */
  function paintFootLeft() {
    if (!active) return;
    const left = active.card.querySelector(".ext-card__queue");
    if (!left) return;
    const n = queue.length;
    if (n > 0) {
      left.textContent = `还有 ${n} 个待处理`;
      left.dataset.queue = "true";
    } else {
      left.textContent = "Esc 取消";
      delete left.dataset.queue;
    }
  }

  // ---------------- 回执 / 出队 ----------------

  function fire(req, payload) {
    try {
      onRespond?.(req.id, payload);
    } catch {
      /* 回执失败由外壳提示（不能因为一次网络失败把卡片卡死） */
    }
  }

  /** 关掉活动卡 → 回执 → 出队下一张（有就渲染） */
  function finish(payload) {
    if (!active) return false;
    const { req, card, stopCountdown } = active;
    const hadFocus = card.contains(document.activeElement) || document.activeElement === document.body;
    active = null;
    try {
      stopCountdown?.();
    } catch {}
    card.remove();
    root.dataset.activeId = "";
    scheduleExtH();
    fire(req, payload);
    const next = queue.shift();
    if (next) open(next);
    else if (hadFocus && activeColumn() && restoreFocus) {
      try {
        restoreFocus();
      } catch {}
    }
    return true;
  }

  function cancel() {
    finish({ cancelled: true });
  }

  /**
   * timeout 到期：**只收起卡片 + 提示**，不发回执 ——
   * pi 侧的 timeout 判据是唯一裁决（前端多回一条 cancelled 会与它抢同一 id）。
   */
  function dismiss(reason) {
    if (!active) return false;
    const { card, stopCountdown } = active;
    active = null;
    try {
      stopCountdown?.();
    } catch {}
    card.remove();
    root.dataset.activeId = "";
    scheduleExtH();
    const next = queue.shift();
    if (next) open(next);
    try {
      notify?.(reason || "扩展提问已超时，已自动收起（由 pi 侧判定作废）", "warning");
    } catch {}
    return true;
  }

  // ---------------- 卡片骨架 ----------------

  function buildShell(req) {
    const card = make("div", "ext-card");
    card.dataset.method = String(req.method || "");
    card.dataset.id = String(req.id || "");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "false");
    if (req.title) card.setAttribute("aria-label", String(req.title));
    card.tabIndex = -1;

    const head = make("div", "ext-card__head");
    const flag = make("span", "ext-flag", "⚑ 需要你的选择");
    const src = make("span", "ext-src", sourceOf(req));
    const grow = make("span", "grow");
    // 倒计时环：只有 req.timeout 存在才渲染（没有就不留空壳，避免 hidden 与 display 打架）
    const timer = Number.isFinite(Number(req.timeout)) && Number(req.timeout) > 0 ? make("span", "ext-timer") : null;
    if (timer) {
      timer.append(make("span", "ext-ring"), make("span", "ext-timer__text"));
      timer.dataset.role = "timer";
    }
    const x = make("button", "ext-card__x", "×");
    x.type = "button";
    x.setAttribute("aria-label", "取消（Esc）");
    x.title = "取消（Esc）";
    x.addEventListener("click", cancel);
    head.append(flag, src, grow);
    if (timer) head.append(timer);
    head.append(x);
    card.append(head);

    const title = typeof req.title === "string" ? req.title.trim() : "";
    if (title) {
      const titleEl = make("div", "ext-card__title", title);
      card.append(titleEl);
    }

    // foot 由 open() 最后 append（正文/选项/输入区都在它上面）
    const foot = make("div", "ext-card__foot");
    const left = make("span", "ext-card__queue", "Esc 取消");
    const footGrow = make("span", "grow");
    const btnCancel = make("button", "ext-btn", "取消");
    btnCancel.type = "button";
    btnCancel.dataset.role = "cancel";
    btnCancel.addEventListener("click", cancel);
    foot.append(left, footGrow, btnCancel);

    return { card, foot, left, btnCancel, timer };
  }

  /** 倒计时环 + 「N 秒后自动取消」；到期调 dismiss（不收卡片回执，交给 pi 侧判定） */
  function startCountdown(req, shell) {
    const total = Math.max(1, Number(req.timeout));
    const timer = shell.timer;
    if (!timer) return null;
    const ring = timer.querySelector(".ext-ring");
    const label = timer.querySelector(".ext-timer__text");
    const t0 = Date.now();
    let handle = 0;
    const tick = () => {
      const left = Math.max(0, total - (Date.now() - t0));
      if (ring) ring.style.setProperty("--turn", `${(left / total).toFixed(3)}turn`);
      if (label) label.textContent = `${Math.ceil(left / 1000)} 秒后自动取消`;
      if (left <= 0) {
        stop();
        if (active?.card === shell.card) dismiss();
      }
    };
    const stop = () => {
      if (handle) clearInterval(handle);
      handle = 0;
    };
    tick();
    handle = setInterval(tick, 100);
    return stop;
  }

  /** 说明/正文（confirm 的 message 走这里）：多行保真 + 40vh 内部滚动；空则整段不渲染 */
  function appendBody(card, text) {
    const raw = typeof text === "string" ? text : "";
    if (!raw.trim()) return null;
    const body = make("div", "ext-card__body", raw);
    card.append(body);
    return body;
  }

  /** 主按钮：select/input 用 accent 渐变；危险 confirm 用 danger 变体 + 文案「允许」 */
  function addPrimary(foot, label, danger, onClick) {
    const btn = make("button", `ext-btn ext-btn--primary${danger ? " ext-btn--danger" : ""}`, label);
    btn.type = "button";
    btn.dataset.role = "confirm";
    btn.dataset.variant = danger ? "danger" : "primary";
    btn.addEventListener("click", onClick);
    foot.append(btn);
    return btn;
  }

  // ---------------- select ----------------

  function buildSelect(req, shell) {
    const { card, foot } = shell;
    const options = (Array.isArray(req.options) ? req.options : []).map((option) =>
      typeof option === "string" ? option : String(option ?? ""),
    );
    const filtered = options.length > FILTER_OVER;
    let matched = options.slice();
    let sel = 0;

    const filterRow = filtered ? make("div", "ext-card__filter") : null;
    let filterInput = null;
    const hint = make("span", "ext-hint", "");
    if (filterRow) {
      filterInput = document.createElement("input");
      filterInput.type = "text";
      filterInput.className = "ext-filter-input";
      filterInput.placeholder = "过滤（支持中文 / 关键词）…";
      filterInput.setAttribute("aria-label", "过滤选项");
      filterRow.append(filterInput, hint);
      card.append(filterRow);
    }

    const list = make("div", "ext-opts");
    list.setAttribute("role", "listbox");
    card.append(list);

    function paintHint() {
      hint.textContent = `${matched.length} 项 · ↑↓ 选择 · Enter 确认 · 1-9 直选`;
    }

    function paintRows() {
      list.replaceChildren();
      matched.forEach((label, index) => {
        const row = make("button", "ext-opt");
        row.type = "button";
        row.setAttribute("role", "option");
        row.dataset.index = String(index);
        row.setAttribute("aria-selected", String(index === sel));
        row.append(make("span", "no", index < MAX_SEQ ? String(index + 1) : "·"), make("span", "lb", label));
        row.addEventListener("mouseover", () => select(index, { scroll: false }));
        row.addEventListener("click", () => submitAt(index));
        list.append(row);
      });
      paintHint();
    }

    function paintSelection() {
      const rows = list.querySelectorAll(".ext-opt");
      rows.forEach((row, index) => row.setAttribute("aria-selected", String(index === sel)));
    }

    function select(index, { scroll = true } = {}) {
      if (!matched.length) return;
      sel = Math.max(0, Math.min(matched.length - 1, index));
      paintSelection();
      if (scroll) list.querySelectorAll(".ext-opt")[sel]?.scrollIntoView({ block: "nearest" });
    }

    function submitAt(index) {
      const value = matched[index];
      if (value === undefined) return;
      sel = index;
      finish({ value });
    }

    paintRows();
    addPrimary(foot, "确认", false, () => submitAt(sel));

    // 键盘：焦点在过滤框时数字键用于输入，不截获
    card.addEventListener("keydown", (ev) => {
      if (active?.card !== card) return;
      const inFilter = !!filterInput && ev.target === filterInput;
      const step = (delta) => {
        ev.preventDefault();
        ev.stopPropagation();
        select(sel + delta);
      };
      switch (ev.key) {
        case "ArrowDown":
          return step(1);
        case "ArrowUp":
          return step(-1);
        case "Home":
          ev.preventDefault();
          ev.stopPropagation();
          return select(0);
        case "End":
          ev.preventDefault();
          ev.stopPropagation();
          return select(matched.length - 1);
        case "PageDown":
          ev.preventDefault();
          ev.stopPropagation();
          return select(sel + 10);
        case "PageUp":
          ev.preventDefault();
          ev.stopPropagation();
          return select(sel - 10);
        case "Escape":
          ev.preventDefault();
          ev.stopPropagation();
          return cancel();
        case "Enter":
          if (ev.target instanceof HTMLElement && ev.target.dataset.role) return; // 取消/确认按钮走原生点击
          ev.preventDefault();
          ev.stopPropagation();
          return submitAt(sel);
        default:
          break;
      }
      if (!inFilter && /^[1-9]$/.test(ev.key) && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        const index = Number(ev.key) - 1;
        if (index < matched.length) {
          ev.preventDefault();
          ev.stopPropagation();
          submitAt(index);
        }
      }
    });

    function applyFilter() {
      const query = String(filterInput?.value ?? "").trim().toLowerCase();
      matched = query ? options.filter((option) => option.toLowerCase().includes(query)) : options.slice();
      sel = 0;
      list.scrollTop = 0;
      paintRows();
    }
    filterInput?.addEventListener("input", applyFilter);

    // 打开即聚焦：过滤框优先，否则第一个选项
    const focusTarget = filterInput || list.querySelector(".ext-opt") || card;
    return { focusTarget };
  }

  // ---------------- confirm ----------------

  function buildConfirm(req, shell) {
    const { card, foot } = shell;
    appendBody(card, req.message);

    const text = `${req.title || ""}\n${req.message || ""}`;
    const danger = DANGER_RE.test(text);
    addPrimary(foot, danger ? "允许" : "确定", danger, () => finish({ confirmed: true }));

    card.addEventListener("keydown", (ev) => {
      if (active?.card !== card) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      } else if (ev.key === "Enter") {
        if (ev.target instanceof HTMLElement && ev.target.dataset.role === "cancel") return; // 原生点击
        ev.preventDefault();
        ev.stopPropagation();
        finish({ confirmed: true });
      }
    });

    return { focusTarget: foot.querySelector("[data-role=confirm]") || card };
  }

  // ---------------- input ----------------

  function buildInput(req, shell) {
    const { card, foot } = shell;
    const row = make("div", "ext-card__input");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "ext-input";
    input.value = typeof req.prefill === "string" ? req.prefill : "";
    if (typeof req.placeholder === "string") input.placeholder = req.placeholder;
    input.setAttribute("aria-label", req.title ? String(req.title) : "输入");
    row.append(input);
    card.append(row);

    const submit = () => finish({ value: input.value });
    addPrimary(foot, "确认", false, submit);

    card.addEventListener("keydown", (ev) => {
      if (active?.card !== card) return;
      if (ev.key === "Enter") {
        if (ev.target instanceof HTMLElement && ev.target.dataset.role === "cancel") return;
        ev.preventDefault();
        ev.stopPropagation();
        submit();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      }
    });

    return { focusTarget: input, selectAll: true };
  }

  // ---------------- editor ----------------

  /**
   * 设计 §2.3.3 `editor` 行：等宽 + 行号 gutter（跟随滚动同步）+ 高度 min(45vh,520px) 内部滚动；
   * Tab 插入两个空格（不移动焦点）/ Ctrl+Enter 提交 / Esc 取消；底部提示行带实时行数。
   * 行号与正文同一 font/line-height + 同一个 padding-top，textarea 关掉折行（wrap=off）
   * —— 折行会让「第 N 行」与 gutter 的 N 错位，宁可横向滚动也不假行号。
   */
  function buildEditor(req, shell) {
    const { card, foot } = shell;
    const wrap = make("div", "ext-editor");
    const gutter = make("div", "ext-editor__gutter");
    gutter.setAttribute("aria-hidden", "true");
    const ta = document.createElement("textarea");
    ta.className = "ext-editor__ta";
    ta.wrap = "off";
    ta.spellcheck = false;
    ta.setAttribute("aria-label", req.title ? String(req.title) : "编辑器");
    if (typeof req.placeholder === "string") ta.placeholder = req.placeholder;
    ta.value = typeof req.prefill === "string" ? req.prefill : "";
    wrap.append(gutter, ta);
    card.append(wrap);

    const note = make("div", "ext-editor__note");
    card.append(note);

    const lineCount = () => ta.value.split("\n").length;

    function paintGutter() {
      const n = lineCount();
      if (gutter.dataset.lines !== String(n)) {
        gutter.dataset.lines = String(n);
        const parts = [];
        for (let i = 1; i <= n; i++) parts.push(String(i));
        gutter.textContent = parts.join("\n");
      }
      gutter.scrollTop = ta.scrollTop;
    }

    function paintNote() {
      note.textContent = `Ctrl+Enter 提交 · Tab 两个空格 · Esc 取消 · 行数 ${lineCount()}`;
    }

    /** Tab = 插入两个空格（不移动焦点、不当制表符跳到下一个控件） */
    function insertSpaces() {
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? start;
      const next = `${ta.value.slice(0, start)}  ${ta.value.slice(end)}`;
      ta.value = next;
      const caret = start + 2;
      try {
        ta.setSelectionRange(caret, caret);
      } catch {}
      paintGutter();
      paintNote();
    }

    paintGutter();
    paintNote();

    ta.addEventListener("input", () => {
      paintGutter();
      paintNote();
    });
    ta.addEventListener("scroll", () => {
      gutter.scrollTop = ta.scrollTop;
    });
    ta.addEventListener("keydown", (ev) => {
      if (active?.card !== card) return;
      if (ev.isComposing || ev.keyCode === 229) return; // IME 组字中不拦键
      if (ev.key === "Tab") {
        ev.preventDefault();
        ev.stopPropagation();
        insertSpaces();
        return;
      }
      if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        ev.stopPropagation();
        finish({ value: ta.value });
      }
    });

    card.addEventListener("keydown", (ev) => {
      if (active?.card !== card) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      }
    });

    addPrimary(foot, "提交", false, () => finish({ value: ta.value }));
    return { focusTarget: ta };
  }

  // ---------------- 打开一张卡 ----------------

  function open(req) {
    const shell = buildShell(req);
    const method = req.method;

    let extras = { focusTarget: null, selectAll: false };
    if (method === "select") {
      // select 的 title 已经渲染；正文只有扩展显式给了才出现
      appendBody(shell.card, req.body);
      extras = buildSelect(req, shell);
    } else if (method === "confirm") {
      extras = buildConfirm(req, shell);
    } else if (method === "input") {
      appendBody(shell.card, req.body);
      extras = buildInput(req, shell);
    } else if (method === "editor") {
      appendBody(shell.card, req.body);
      extras = buildEditor(req, shell);
    } else {
      // 兜底（未知方法）：单行输入，行为同 input（宁可让用户能答，也不静默丢弃请求）
      appendBody(shell.card, req.body);
      extras = buildInput(req, shell);
    }

    shell.card.append(shell.foot); // 顺序：head → title → body/选项/输入 → foot
    active = { req, card: shell.card, stopCountdown: startCountdown(req, shell) };
    root.append(shell.card);
    root.dataset.activeId = String(req.id ?? "");
    paintFootLeft();
    scheduleExtH();

    // 标题最多 3 行：超出折叠为「展开」
    const titleEl = shell.card.querySelector(".ext-card__title");
    if (titleEl && titleEl.scrollHeight > titleEl.clientHeight + 1) {
      const more = make("button", "ext-card__more", "展开");
      more.type = "button";
      more.addEventListener("click", () => {
        titleEl.classList.add("is-open");
        more.remove();
      });
      titleEl.after(more);
    }

    // 焦点：只有「本列是活动列」才接管（否则会抢走别列正在输入的焦点）。
    // 非活动列照样把卡片渲染在自己的列里，用户切回来点一下即可操作。
    if (activeColumn()) {
      const target = extras.focusTarget || shell.card;
      try {
        target.focus({ preventScroll: false });
        if (extras.selectAll && typeof target.select === "function") target.select();
      } catch {}
    }
    return shell.card;
  }

  // ---------------- 对外 API ----------------

  return {
    /** 入队/直接显示；返回 true = 立刻显示（当前无活动卡） */
    push(req) {
      if (!req || typeof req !== "object") return false;
      if (active) {
        queue.push(req);
        paintFootLeft();
        scheduleExtH();
        return false;
      }
      open(req);
      return true;
    },

    /** 按 id 关闭：活动卡 → 回执 + 出队下一张；排队卡 → 直接从队列摘掉并回执 */
    close(id, payload = { cancelled: true }) {
      const key = String(id ?? "");
      if (active && String(active.req.id ?? "") === key) return finish(payload);
      const index = queue.findIndex((item) => String(item.id ?? "") === key);
      if (index < 0) return false;
      const [req] = queue.splice(index, 1);
      paintFootLeft();
      scheduleExtH();
      fire(req, payload);
      return true;
    },

    /** 只读状态（证据脚本/排障用） */
    debug() {
      return {
        activeId: active ? (active.req.id ?? null) : null,
        method: active ? (active.req.method ?? null) : null,
        queued: queue.map((item) => item.id ?? null),
        queuedCount: queue.length,
        children: root.children.length,
      };
    },
  };
}
