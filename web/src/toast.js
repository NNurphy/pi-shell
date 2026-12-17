// Toast stack v2 (#75) + v2.1.1 dock/jump avoidance: composer/dock-anchored, 3-way close, merge ×N, max 3 visible + FIFO queue, #toast mirror.
import { copyText, el as mk } from "./dom.js";

export { copyText };

const DURATION = { info: 4500, warning: 6000, error: 8000 };
const MAX_VISIBLE = 3;
const MERGE_WINDOW_MS = 1500;
const TICK_MS = 100;
const DEFAULT_COMPOSER_H = 96;
const barPercent = (rec) => (rec.total > 0 ? Math.max(0, Math.min(100, (rec.remaining / rec.total) * 100)) : 0);

export function createToaster({ root, mirror = null, composerOf = () => null, dockBoundaryOf = () => null, jumpZoneOf = () => null } = {}) {
  if (!root) throw new Error("createToaster: 缺少 root（#toast-stack）");

  const items = [];
  const queue = [];
  const byKey = new Map();
  let ticker = null;
  let seq = 0;
  let destroyed = false;
  let observer = null;
  let observedComposer = null;
  let observedDock = null;
  let stackObserver = null;
  let lastH = -1;
  let lastDockH = -1;
  let lastJumpOffset = -1;
  let measureRaf = 0;

  function setComposerH(h) {
    const value = Math.max(0, Math.round(h)) || DEFAULT_COMPOSER_H;
    if (Math.abs(value - lastH) < 1) return;
    lastH = value;
    document.documentElement.style.setProperty("--composer-h", `${value}px`);
  }

  function setDockH(h) {
    const value = Math.max(0, Math.round(h)) || DEFAULT_COMPOSER_H;
    if (Math.abs(value - lastDockH) < 1) return;
    lastDockH = value;
    document.documentElement.style.setProperty("--dock-h", `${value}px`);
  }

  function setJumpOffset(px) {
    const value = Math.max(0, Math.round(px));
    if (value === lastJumpOffset) return;
    lastJumpOffset = value;
    document.documentElement.style.setProperty("--jump-toast-offset", `${value}px`);
  }

  function syncJumpOffset() {
    if (!items.length || !root.isConnected) return setJumpOffset(0);
    const stackRect = root.getBoundingClientRect();
    if (stackRect.height <= 0) return setJumpOffset(0);
    const zone = (() => { try { return jumpZoneOf?.() ?? null; } catch { return null; } })();
    const logRect = zone?.logWrap?.isConnected ? zone.logWrap.getBoundingClientRect() : null;
    if (!logRect || logRect.width <= 0) return setJumpOffset(window.innerWidth <= 768 ? stackRect.height + 10 : 0);
    const jumpW = zone?.jump?.isConnected && zone.jump.offsetWidth > 0 ? zone.jump.offsetWidth : 116;
    const center = logRect.left + logRect.width / 2;
    const bandLeft = center - jumpW / 2 - 10;
    const bandRight = center + jumpW / 2 + 10;
    const overlapsX = stackRect.left <= bandRight && stackRect.right >= bandLeft;
    setJumpOffset(overlapsX ? stackRect.height + 10 : 0);
  }

  function measureComposer() {
    let compH = DEFAULT_COMPOSER_H;
    if (observedComposer?.isConnected) {
      const rect = observedComposer.getBoundingClientRect();
      compH = rect.height <= 0 && rect.top <= 0 ? DEFAULT_COMPOSER_H : window.innerHeight - rect.top;
    }
    setComposerH(compH);

    let dockH = compH;
    if (observedDock?.isConnected) {
      const dockRect = observedDock.getBoundingClientRect();
      if (dockRect.bottom > 0) dockH = Math.max(compH, window.innerHeight - dockRect.bottom);
    }
    setDockH(dockH);
    syncJumpOffset();
  }

  const scheduleMeasure = () => {
    if (!measureRaf) measureRaf = requestAnimationFrame(() => { measureRaf = 0; measureComposer(); });
  };

  function observeLayoutTargets() {
    let nextComposer = null;
    let nextDock = null;
    try { nextComposer = composerOf?.() ?? null; } catch {}
    try { nextDock = dockBoundaryOf?.() ?? null; } catch {}
    if (nextComposer === observedComposer && nextDock === observedDock) return measureComposer();
    observedComposer = nextComposer;
    observedDock = nextDock;
    observer?.disconnect();
    observer = null;
    if (typeof ResizeObserver === "function" && (nextComposer || nextDock)) {
      observer = new ResizeObserver(scheduleMeasure);
      if (nextComposer) observer.observe(nextComposer);
      if (nextDock && nextDock !== nextComposer) observer.observe(nextDock);
    }
    measureComposer();
  }

  if (typeof ResizeObserver === "function") {
    stackObserver = new ResizeObserver(syncJumpOffset);
    stackObserver.observe(root);
  }
  window.addEventListener("resize", scheduleMeasure);
  window.visualViewport?.addEventListener("resize", scheduleMeasure);

  function makeHead(rec) {
    const head = mk("div", "toast-item__head");
    if (rec.title) head.append(mk("span", "toast-item__title", rec.title));
    if (rec.count > 1) { rec.badge = mk("span", "toast-item__badge", `×${rec.count}`); head.append(rec.badge); }
    return head;
  }

  function paintHead(rec) {
    if (!rec.el) return;
    const existing = rec.el.querySelector(".toast-item__head");
    if (!rec.title && rec.count <= 1) return existing?.remove();
    if (!existing) return rec.el.querySelector(".toast-item__body")?.before(makeHead(rec));
    let badge = existing.querySelector(".toast-item__badge");
    if (rec.count > 1) {
      if (!badge) { badge = mk("span", "toast-item__badge"); existing.append(badge); }
      badge.textContent = `×${rec.count}`;
      rec.badge = badge;
    } else {
      badge?.remove();
      rec.badge = null;
      if (!rec.title) existing.remove();
    }
  }

  const paintBar = (rec) => { if (rec.bar) rec.bar.style.width = `${barPercent(rec)}%`; };

  function makeActions(rec) {
    const acts = mk("div", "toast-item__acts");
    const copy = mk("button", "toast-act", "复制", { type: "button", dataset: { act: "copy" } });
    copy.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      copy.textContent = (await copyText(rec.text)) ? "已复制" : "复制失败";
      setTimeout(() => { copy.textContent = "复制"; }, 1500);
    });
    acts.append(copy);
    if (rec.onLog) {
      const log = mk("button", "toast-act", "打开日志", { type: "button", dataset: { act: "log" } });
      log.addEventListener("click", (ev) => { ev.stopPropagation(); try { rec.onLog(); } catch (err) { console.error(err); } });
      acts.append(log);
    }
    return acts;
  }

  function mount(rec) {
    const node = mk("div", "toast-item", null, { role: rec.kind === "error" ? "alert" : "status", dataset: { kind: rec.kind, toastId: rec.id } });
    const close = mk("button", "toast-item__close", "×", { type: "button", "aria-label": "关闭通知", title: "关闭（点卡片任意处 / Esc）" });
    close.addEventListener("click", (ev) => { ev.stopPropagation(); closeItem(rec, "close-btn"); });
    const body = mk("div", "toast-item__body", rec.text);
    const more = mk("button", "toast-item__more", "展开全部 ▾", { type: "button", hidden: true });
    more.addEventListener("click", (ev) => { ev.stopPropagation(); more.textContent = body.classList.toggle("is-open") ? "收起 ▴" : "展开全部 ▾"; });
    const bar = mk("div", "toast-item__bar");
    bar.style.width = `${barPercent(rec)}%`;

    node.addEventListener("click", () => closeItem(rec, "card-click"));
    node.addEventListener("mouseenter", () => { if (rec.kind !== "error") { rec.paused = true; rec.bar?.classList.add("is-paused"); } });
    node.addEventListener("mouseleave", () => { rec.paused = false; rec.lastAt = performance.now(); rec.bar?.classList.remove("is-paused"); });

    node.append(close);
    if (rec.title) node.append(makeHead(rec));
    node.append(body, more);
    if (rec.kind === "error") node.append(makeActions(rec));
    node.append(bar);
    Object.assign(rec, { el: node, body, more, bar });
    root.append(node);
    if (body.scrollHeight > body.clientHeight + 2) more.hidden = false;
  }

  function tick() {
    const now = performance.now();
    for (const rec of items.slice()) {
      if (rec.closed) continue;
      if (rec.paused) { rec.lastAt = now; continue; }
      rec.remaining -= now - rec.lastAt;
      rec.lastAt = now;
      paintBar(rec);
      if (rec.remaining <= 0) closeItem(rec, "timeout");
    }
  }

  function syncMirror() {
    if (!mirror) return;
    const newest = items[items.length - 1] ?? null;
    if (!newest) { mirror.hidden = true; return; }
    mirror.hidden = false;
    mirror.dataset.kind = newest.kind;
    mirror.textContent = newest.text;
  }

  function pump() {
    while (items.length < MAX_VISIBLE && queue.length) {
      const rec = queue.shift();
      if (!rec.closed) { mount(rec); items.push(rec); }
    }
    if (!ticker && !destroyed && items.length > 0) ticker = setInterval(tick, TICK_MS);
    if (items.length === 0 && ticker) { clearInterval(ticker); ticker = null; }
    syncMirror();
    syncJumpOffset();
  }

  function closeItem(rec, reason) {
    if (!rec || rec.closed) return false;
    rec.closed = true;
    rec.closeReason = reason;
    const at = items.indexOf(rec);
    if (at >= 0) items.splice(at, 1);
    const qt = queue.indexOf(rec);
    if (qt >= 0) queue.splice(qt, 1);
    if (byKey.get(rec.key) === rec) byKey.delete(rec.key);
    rec.el?.remove();
    rec.el = rec.body = rec.more = rec.bar = null;
    pump();
    return true;
  }

  function show(text, kind = "info", opts = {}) {
    if (destroyed) return null;
    const body = String(text ?? "");
    if (!body.trim()) return null;
    const k = Object.prototype.hasOwnProperty.call(DURATION, kind) ? kind : "info";
    const key = `${k}\u0000${body}`;
    const now = performance.now();
    const existing = byKey.get(key);
    if (existing && !existing.closed && now - existing.mergeAt <= MERGE_WINDOW_MS) {
      existing.count += 1;
      existing.mergeAt = existing.lastAt = now;
      existing.remaining = existing.total;
      paintHead(existing);
      paintBar(existing);
      syncMirror();
      return existing;
    }
    const total = Number(opts?.duration) > 0 ? Number(opts.duration) : DURATION[k];
    const rec = {
      id: ++seq, key, kind: k, text: body, title: opts?.title ? String(opts.title) : "",
      onLog: typeof opts?.onLog === "function" ? opts.onLog : null,
      count: 1, total, remaining: total, lastAt: now, mergeAt: now,
      paused: false, closed: false, el: null, body: null, more: null, bar: null, badge: null,
    };
    byKey.set(key, rec);
    queue.push(rec);
    observeLayoutTargets();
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
    items.length = queue.length = 0;
    if (ticker) { clearInterval(ticker); ticker = null; }
    syncMirror();
    setJumpOffset(0);
  }

  function destroy() {
    if (destroyed) return;
    clear();
    destroyed = true;
    observer?.disconnect();
    observer = null;
    stackObserver?.disconnect();
    stackObserver = null;
    window.removeEventListener("resize", scheduleMeasure);
    window.visualViewport?.removeEventListener("resize", scheduleMeasure);
    if (measureRaf) cancelAnimationFrame(measureRaf);
    measureRaf = 0;
  }

  requestAnimationFrame(() => { if (!destroyed) observeLayoutTargets(); });

  return {
    show,
    refreshLayout: () => { if (!destroyed) observeLayoutTargets(); },
    closeTop: () => (items[0] ? closeItem(items[0], "escape") : false),
    clear,
    destroy,
    debug: () => ({
      visible: items.length,
      queued: queue.length,
      composerH: lastH,
      dockH: lastDockH,
      jumpOffset: lastJumpOffset,
      items: items.map((r) => ({ kind: r.kind, count: r.count, remaining: Math.round(r.remaining), total: r.total, paused: r.paused })),
      mirror: mirror ? { hidden: mirror.hidden, kind: mirror.dataset.kind ?? null, text: mirror.textContent } : null,
    }),
  };
}
