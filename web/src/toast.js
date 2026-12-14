// pi-shell · #75 通知浮层 v2（toast stack）
//
// 修三个既有事实（docs/design/v1.8-interaction-upgrade.md §2.2）：
//   1) 旧 `.toast` 固定在 right/bottom:16px —— 正好压在 composer 的发送按钮上；
//   2) 只有 4s 自动消失，没有任何关闭手段（无 ×、点它没反应、Esc 不响应）；
//   3) 单行渲染（textContent 里的 \n 不生效）→ 扩展 notify 的多行文本被压成一行。
//
// 设计要点（全部是可验收的行为，不是视觉偏好）：
//   · 容器 `#toast-stack` 锚在 composer 之上（`--composer-h` 由 ResizeObserver 写入，兜底 96px），
//     容器 `pointer-events:none`，条目 `pointer-events:auto` —— 位置是根治、穿透是兜底，两条都要。
//   · 三路关闭：×（按钮）/ 点卡片任意处 / Esc（由外壳的 Esc 分层链调用 closeTop()）。
//   · 计时 info 4.5s / warning 6s / error 8s，悬停暂停（error 悬停不暂停，到点自动关）+ 底部进度条。
//   · 合并：同 kind + 同文本在 1.5s 内重复 → 不新增条目，改 ×N 徽标并重置计时。
//   · 队列：同屏最多 3 条，其余 FIFO 排队，关一条补一条。
//   · 兼容层：`#toast`（mirror）保留「最新一条」的 hidden / dataset.kind / textContent 语义，
//     视觉上裁成 1px —— 既有证据脚本（m1c-ext-reconnect / models-config-ui / startup-recovery…）
//     用 `document.getElementById('toast').hidden/.textContent` 做断言，不能打断。
//
// 硬约束：消息正文一律 DOM API / textContent（禁 innerHTML）；不引新色值（只用 tokens.css 变量）。

const DURATION = { info: 4500, warning: 6000, error: 8000 };
const MAX_VISIBLE = 3; // 同屏最多 3 条
const MERGE_WINDOW_MS = 1500; // 同文案合并窗口
const TICK_MS = 100; // 计时精度（进度条与自动关闭共用）
const DEFAULT_COMPOSER_H = 96; // 拿不到 composer 时的兜底（与 CSS var 缺省值一致）

/** 剩余时间对应的进度条宽度（0–100） */
function barPercent(rec) {
  if (!(rec.total > 0)) return 0;
  return Math.max(0, Math.min(100, (rec.remaining / rec.total) * 100));
}

/** 剪贴板：先走 navigator.clipboard，被拒/不可用时回退 execCommand（与既有复制路径同口径） */
export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 落到回退 */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.root   `#toast-stack` 容器
 * @param {HTMLElement} [opts.mirror] 兼容层 `#toast`（保留 hidden / dataset.kind / textContent 语义）
 * @param {() => HTMLElement|null} [opts.composerOf] 返回「活动列的 composer」元素（用于 --composer-h）
 * @returns {{ show(text:string, kind?:string, opts?:object): object|null, closeTop(): boolean, clear(): void, destroy(): void, debug(): object }}
 */
export function createToaster({ root, mirror = null, composerOf = () => null } = {}) {
  if (!root) throw new Error("createToaster: 缺少 root（#toast-stack）");

  /** 可见条目：items[0] = 视觉最上一条（鼠标最远），末位 = 最新一条（贴 composer） */
  const items = [];
  /** 排队条目（FIFO） */
  const queue = [];
  /** kind + \0 + text → 条目（可见或排队中）；关闭即删 → 关闭后 200ms 内不会与旧条目合并 */
  const byKey = new Map();

  let ticker = null;
  let seq = 0;
  let destroyed = false;

  // ---------- --composer-h（锚点） ----------
  // 依赖 composer 自己的盒高 + 它在视口底部占的位；用 innerHeight - rect.top 而不是 offsetHeight，
  // 这样 safe-area / padding 变化、移动端地址栏伸缩都自动跟上。
  let observer = null;
  let observedEl = null;
  let lastH = -1;
  let measureRaf = 0;

  function setComposerH(h) {
    const value = Math.max(0, Math.round(h)) || DEFAULT_COMPOSER_H;
    if (Math.abs(value - lastH) < 1) return; // 抖动 < 1px 不重写（避免列切换反复触发）
    lastH = value;
    document.documentElement.style.setProperty("--composer-h", `${value}px`);
  }

  function measureComposer() {
    const el = observedEl;
    if (!el || !el.isConnected) {
      setComposerH(DEFAULT_COMPOSER_H);
      return;
    }
    const rect = el.getBoundingClientRect();
    // rect.top 为 0 说明还没布局完（刚克隆的列）→ 用兜底值，等下一轮 tick / RO 再算
    if (rect.height <= 0 && rect.top <= 0) {
      setComposerH(DEFAULT_COMPOSER_H);
      return;
    }
    setComposerH(window.innerHeight - rect.top);
  }

  function scheduleMeasure() {
    if (measureRaf) return;
    measureRaf = requestAnimationFrame(() => {
      measureRaf = 0;
      measureComposer();
    });
  }

  /** 活动列可能换了（切列 / 开抽屉）→ 重新绑定 ResizeObserver 到新的 composer */
  function observeComposer() {
    let el = null;
    try {
      el = composerOf?.() ?? null;
    } catch {
      el = null; // 调用方还在模块求值早期（列容器 TDZ）→ 按「拿不到」处理，下一轮再试
    }
    if (el === observedEl) {
      measureComposer();
      return;
    }
    observedEl = el;
    observer?.disconnect();
    observer = null;
    if (!el) {
      setComposerH(DEFAULT_COMPOSER_H);
      return;
    }
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => scheduleMeasure());
      observer.observe(el);
    }
    measureComposer();
  }

  window.addEventListener("resize", scheduleMeasure);
  window.visualViewport?.addEventListener("resize", scheduleMeasure);

  // ---------- 渲染 ----------

  function makeHead(rec) {
    const head = document.createElement("div");
    head.className = "toast-item__head";
    if (rec.title) {
      const ttl = document.createElement("span");
      ttl.className = "toast-item__title";
      ttl.textContent = rec.title;
      head.append(ttl);
    }
    if (rec.count > 1) {
      const badge = document.createElement("span");
      badge.className = "toast-item__badge";
      badge.textContent = `×${rec.count}`;
      head.append(badge);
      rec.badge = badge;
    }
    return head;
  }

  /** 合并计数 / 标题变化时增量更新卡片（不重建 DOM，避免闪烁与丢失展开状态） */
  function paintHead(rec) {
    if (!rec.el) return;
    const existing = rec.el.querySelector(".toast-item__head");
    if (!rec.title && rec.count <= 1) {
      existing?.remove();
      return;
    }
    if (!existing) {
      const head = makeHead(rec);
      rec.el.querySelector(".toast-item__body")?.before(head);
      return;
    }
    let badge = existing.querySelector(".toast-item__badge");
    if (rec.count > 1) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "toast-item__badge";
        existing.append(badge);
      }
      badge.textContent = `×${rec.count}`;
      rec.badge = badge;
    } else {
      badge?.remove();
      rec.badge = null;
      if (!rec.title) existing.remove();
    }
  }

  function paintBar(rec) {
    if (rec.bar) rec.bar.style.width = `${barPercent(rec)}%`;
  }

  function makeActions(rec) {
    const acts = document.createElement("div");
    acts.className = "toast-item__acts";

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "toast-act";
    copy.dataset.act = "copy";
    copy.textContent = "复制";
    copy.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const ok = await copyText(rec.text);
      copy.textContent = ok ? "已复制" : "复制失败";
      setTimeout(() => {
        copy.textContent = "复制";
      }, 1500);
    });
    acts.append(copy);

    if (rec.onLog) {
      const log = document.createElement("button");
      log.type = "button";
      log.className = "toast-act";
      log.dataset.act = "log";
      log.textContent = "打开日志";
      log.addEventListener("click", (ev) => {
        ev.stopPropagation();
        try {
          rec.onLog();
        } catch (err) {
          console.error(err);
        }
      });
      acts.append(log);
    }
    return acts;
  }

  function mount(rec) {
    const el = document.createElement("div");
    el.className = "toast-item";
    el.dataset.kind = rec.kind;
    el.dataset.toastId = String(rec.id);
    el.setAttribute("role", rec.kind === "error" ? "alert" : "status");

    const close = document.createElement("button");
    close.type = "button";
    close.className = "toast-item__close";
    close.setAttribute("aria-label", "关闭通知");
    close.title = "关闭（点卡片任意处 / Esc）";
    close.textContent = "×";
    close.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeItem(rec, "close-btn");
    });

    const body = document.createElement("div");
    body.className = "toast-item__body";
    body.textContent = rec.text; // pre-wrap 生效：\n 原样保留

    const more = document.createElement("button");
    more.type = "button";
    more.className = "toast-item__more";
    more.textContent = "展开全部 ▾";
    more.hidden = true;
    more.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const open = body.classList.toggle("is-open");
      more.textContent = open ? "收起 ▴" : "展开全部 ▾";
    });

    const bar = document.createElement("div");
    bar.className = "toast-item__bar";
    bar.style.width = `${barPercent(rec)}%`;

    // 点卡片任意处 = 关掉这条（复制/展开/打开日志按钮已 stopPropagation）
    el.addEventListener("click", () => closeItem(rec, "card-click"));
    // 悬停暂停：error 不暂停（到点自动关，需要留住就点开复制/点掉）
    el.addEventListener("mouseenter", () => {
      if (rec.kind === "error") return;
      rec.paused = true;
      rec.bar?.classList.add("is-paused");
    });
    el.addEventListener("mouseleave", () => {
      rec.paused = false;
      rec.lastAt = performance.now();
      rec.bar?.classList.remove("is-paused");
    });

    el.append(close);
    if (rec.title) el.append(makeHead(rec));
    el.append(body);
    el.append(more);
    if (rec.kind === "error") el.append(makeActions(rec));
    el.append(bar);

    rec.el = el;
    rec.body = body;
    rec.more = more;
    rec.bar = bar;
    root.append(el);

    // 布局后才能判断是否被 line-clamp 裁掉（4 行以上才给「展开全部」）
    if (body.scrollHeight > body.clientHeight + 2) more.hidden = false;
  }

  // ---------- 计时 / 关闭 / 队列 ----------

  function tick() {
    observeComposer(); // 列切换 / 抽屉打开后重算锚点（100ms 粒度足够，且不会重建 DOM）
    const now = performance.now();
    for (const rec of items.slice()) {
      if (rec.closed) continue;
      if (rec.paused) {
        rec.lastAt = now;
        continue;
      }
      rec.remaining -= now - rec.lastAt;
      rec.lastAt = now;
      paintBar(rec);
      if (rec.remaining <= 0) closeItem(rec, "timeout");
    }
  }

  function startTicker() {
    if (ticker || destroyed) return;
    ticker = setInterval(tick, TICK_MS);
  }

  function stopTickerIfIdle() {
    if (items.length > 0 || !ticker) return;
    clearInterval(ticker);
    ticker = null;
  }

  function syncMirror() {
    if (!mirror) return;
    const newest = items.length ? items[items.length - 1] : null;
    if (!newest) {
      // 没有可见条目：保留最后一次文本（既有脚本会读 textContent 做断言），只把 hidden 置真
      mirror.hidden = true;
      return;
    }
    mirror.hidden = false;
    mirror.dataset.kind = newest.kind;
    mirror.textContent = newest.text;
  }

  function pump() {
    while (items.length < MAX_VISIBLE && queue.length) {
      const rec = queue.shift();
      if (rec.closed) continue;
      mount(rec);
      items.push(rec);
    }
    startTicker();
    stopTickerIfIdle();
    syncMirror();
  }

  function closeItem(rec, reason) {
    if (!rec || rec.closed) return false;
    rec.closed = true;
    rec.closeReason = reason;
    const at = items.indexOf(rec);
    if (at >= 0) items.splice(at, 1);
    const qt = queue.indexOf(rec);
    if (qt >= 0) queue.splice(qt, 1);
    // 关闭即解绑：200ms 内同文案再来 = 新条目（不再累加已关掉的 ×N）
    if (byKey.get(rec.key) === rec) byKey.delete(rec.key);
    rec.el?.remove();
    rec.el = null;
    rec.body = null;
    rec.more = null;
    rec.bar = null;
    pump();
    return true;
  }

  /** Esc：关视觉最上一条（外壳的 Esc 分层链负责「没有别的模态吃掉 Esc」） */
  function closeTop() {
    const top = items[0] ?? null;
    if (!top) return false;
    return closeItem(top, "escape");
  }

  // ---------- 对外 ----------

  function show(text, kind = "info", opts = {}) {
    if (destroyed) return null;
    const body = String(text ?? "");
    if (!body.trim()) return null;
    const k = Object.prototype.hasOwnProperty.call(DURATION, kind) ? kind : "info";
    const key = `${k}\u0000${body}`;
    const now = performance.now();
    const existing = byKey.get(key);

    // 合并：同 kind + 同文本，1.5s 内重复 → ×N + 重置计时，不新增条目
    if (existing && !existing.closed && now - existing.mergeAt <= MERGE_WINDOW_MS) {
      existing.count += 1;
      existing.mergeAt = now;
      existing.remaining = existing.total;
      existing.lastAt = now;
      paintHead(existing);
      paintBar(existing);
      syncMirror();
      return existing;
    }

    const total = Number(opts?.duration) > 0 ? Number(opts.duration) : DURATION[k];
    const rec = {
      id: ++seq,
      key,
      kind: k,
      text: body,
      title: opts?.title ? String(opts.title) : "",
      onLog: typeof opts?.onLog === "function" ? opts.onLog : null,
      count: 1,
      total,
      remaining: total,
      lastAt: now,
      mergeAt: now,
      paused: false,
      closed: false,
      el: null,
      body: null,
      more: null,
      bar: null,
      badge: null,
    };
    byKey.set(key, rec);
    queue.push(rec);
    observeComposer();
    pump();
    return rec;
  }

  function clear() {
    for (const rec of [...items, ...queue]) {
      rec.closed = true;
      rec.el?.remove();
      rec.el = null;
      if (byKey.get(rec.key) === rec) byKey.delete(rec.key);
    }
    items.length = 0;
    queue.length = 0;
    if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
    syncMirror();
  }

  function destroy() {
    if (destroyed) return;
    clear();
    destroyed = true;
    observer?.disconnect();
    observer = null;
    window.removeEventListener("resize", scheduleMeasure);
    window.visualViewport?.removeEventListener("resize", scheduleMeasure);
    if (measureRaf) cancelAnimationFrame(measureRaf);
    measureRaf = 0;
  }

  function debug() {
    return {
      visible: items.length,
      queued: queue.length,
      composerH: lastH,
      items: items.map((r) => ({ kind: r.kind, count: r.count, remaining: Math.round(r.remaining), total: r.total, paused: r.paused })),
      mirror: mirror ? { hidden: mirror.hidden, kind: mirror.dataset.kind ?? null, text: mirror.textContent } : null,
    };
  }

  // 预热：等本次模块求值结束再量（调用方的列容器可能还在 TDZ 里，不能在这里同步调 composerOf）
  requestAnimationFrame(() => {
    if (!destroyed) observeComposer();
  });

  return { show, closeTop, clear, destroy, debug };
}
