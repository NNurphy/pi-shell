// Dual-platform long-conversation quick turn navigator.
import { el } from "./dom.js";
import { xIcon } from "./icons.js";

const IDLE_FADE_MS = 2200;
const TOP_OFFSET_PX = 12;
const DETECT_LEAD_PX = 60;
const PREV_REWIND_PX = 40;
const SNIPPET_MAX = 48;

function prefersReducedMotion() {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch {
    return false;
  }
}

function topInside(node, container) {
  if (!node || !container) return 0;
  const nr = node.getBoundingClientRect();
  const cr = container.getBoundingClientRect();
  return Math.max(0, nr.top - cr.top + container.scrollTop);
}

function extractTurnSnippet(node) {
  const src = node.querySelector?.('.text-block, [data-role="text-block"], .msg-body') || node;
  const raw = String(src?.textContent || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return "（无文本）";
  const firstLine = raw.split("\n").map((s) => s.trim()).find(Boolean) || raw;
  const compact = firstLine.replace(/\s+/g, " ");
  return compact.length > SNIPPET_MAX ? `${compact.slice(0, SNIPPET_MAX)}…` : compact;
}

function extractTurnTime(node) {
  const t = node.querySelector?.('.entry-time, [data-role="entry-time"]');
  return String(t?.textContent || "").trim();
}

export function createTurnNav({ logWrap, logEl, onJumpBottom, onNavigate } = {}) {
  let turns = [];
  let current = 0;
  let visible = false;
  let menuOpen = false;
  let scrollRaf = 0;
  let idleTimer = 0;
  let destroyed = false;

  const rail = el("div", "turn-nav", null, {
    dataset: { role: "turn-nav" },
    role: "navigation",
    "aria-label": "轮次快速导航",
    hidden: true,
  });

  const prevBtn = el("button", "turn-nav-btn", null, {
    type: "button",
    dataset: { role: "turn-prev" },
    "aria-label": "上一轮",
    title: "上一轮 (Alt+↑)",
  });
  prevBtn.appendChild(xIcon("chevron-up", { size: 14 }));

  const counterBtn = el("button", "turn-nav-counter mono", "0/0", {
    type: "button",
    dataset: { role: "turn-counter" },
    "aria-label": "轮次目录",
    "aria-expanded": "false",
    title: "点击展开轮次目录",
  });

  const nextBtn = el("button", "turn-nav-btn", null, {
    type: "button",
    dataset: { role: "turn-next" },
    "aria-label": "下一轮",
    title: "下一轮 (Alt+↓)",
  });
  nextBtn.appendChild(xIcon("chevron-down", { size: 14 }));

  const bottomBtn = el("button", "turn-nav-btn", null, {
    type: "button",
    dataset: { role: "turn-bottom" },
    "aria-label": "回到底部",
    title: "回到底部",
  });
  bottomBtn.appendChild(xIcon("arrow-down", { size: 14 }));

  rail.append(prevBtn, counterBtn, nextBtn, bottomBtn);

  const menu = el("div", "turn-nav-menu", null, {
    dataset: { role: "turn-nav-menu" },
    role: "dialog",
    "aria-label": "对话轮次目录",
    hidden: true,
  });
  const menuHead = el("div", "turn-nav-menu-head");
  const menuTitle = el("span", "turn-nav-menu-title", "对话轮次（0）");
  const menuClose = el("button", "turn-nav-menu-close", "×", {
    type: "button",
    "aria-label": "关闭轮次目录",
    title: "关闭",
  });
  menuHead.append(menuTitle, menuClose);
  const menuList = el("div", "turn-nav-menu-list", null, { dataset: { role: "turn-nav-list" } });
  menu.append(menuHead, menuList);

  if (logWrap) {
    logWrap.append(rail, menu);
  }

  function wakeRail() {
    if (destroyed) return;
    rail.classList.add("is-active");
    clearTimeout(idleTimer);
    if (menuOpen) return;
    idleTimer = setTimeout(() => {
      if (!menuOpen && !destroyed) rail.classList.remove("is-active");
    }, IDLE_FADE_MS);
  }

  function scrollToTop(top) {
    if (!logEl) return;
    const clamped = Math.max(0, Math.round(top));
    if (prefersReducedMotion() || typeof logEl.scrollTo !== "function") {
      logEl.scrollTop = clamped;
    } else {
      logEl.scrollTo({ top: clamped, behavior: "smooth" });
    }
  }

  function syncCounter() {
    const total = turns.length;
    if (total === 0) {
      counterBtn.textContent = "0/0";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }
    const clamped = Math.max(0, Math.min(total - 1, current));
    current = clamped;
    counterBtn.textContent = `${clamped + 1}/${total}`;
    prevBtn.disabled = false;
    nextBtn.disabled = false;
  }

  function detectCurrentFromScroll() {
    if (!logEl || !turns.length) {
      current = 0;
      syncCounter();
      return;
    }
    const anchor = logEl.scrollTop + DETECT_LEAD_PX;
    let found = 0;
    for (let i = 0; i < turns.length; i += 1) {
      if (topInside(turns[i], logEl) <= anchor) found = i;
      else break;
    }
    current = Math.max(0, Math.min(turns.length - 1, found));
    syncCounter();
    if (menuOpen) syncMenuActive();
  }

  function syncMenuActive() {
    for (const item of menuList.querySelectorAll('[data-role="turn-nav-item"]')) {
      const idx = Number(item.dataset.turnIndex);
      const isCur = idx === current;
      item.classList.toggle("is-active", isCur);
      item.setAttribute("aria-current", isCur ? "true" : "false");
    }
  }

  function renderMenu() {
    menuTitle.textContent = `对话轮次（${turns.length}）`;
    const frag = document.createDocumentFragment();
    turns.forEach((node, idx) => {
      const time = extractTurnTime(node);
      const snippet = extractTurnSnippet(node);
      const btn = el("button", `turn-nav-item${idx === current ? " is-active" : ""}`, null, {
        type: "button",
        dataset: { role: "turn-nav-item", turnIndex: String(idx) },
        "aria-current": idx === current ? "true" : "false",
      });
      const meta = el("div", "turn-nav-item-meta");
      meta.appendChild(el("span", "turn-nav-item-no mono", `#${idx + 1}`));
      if (time) meta.appendChild(el("span", "turn-nav-item-time mono", time));
      const text = el("div", "turn-nav-item-text", snippet);
      btn.append(meta, text);
      btn.addEventListener("click", () => {
        jumpTo(idx);
        closeMenu();
      });
      frag.appendChild(btn);
    });
    menuList.replaceChildren(frag);
    const activeItem = menuList.querySelector(".turn-nav-item.is-active");
    if (activeItem) {
      requestAnimationFrame(() => activeItem.scrollIntoView?.({ block: "nearest" }));
    }
  }

  function openMenu() {
    if (!visible || !turns.length) return false;
    refresh();
    menuOpen = true;
    menu.hidden = false;
    counterBtn.setAttribute("aria-expanded", "true");
    clearTimeout(idleTimer);
    rail.classList.add("is-active");
    renderMenu();
    return true;
  }

  function closeMenu() {
    if (!menuOpen && menu.hidden) return false;
    menuOpen = false;
    menu.hidden = true;
    counterBtn.setAttribute("aria-expanded", "false");
    wakeRail();
    return true;
  }

  function refresh() {
    if (destroyed || !logEl) return getState();
    const nodes = [...logEl.querySelectorAll('[data-role="user"].entry, .entry.entry-user')];
    turns = nodes;
    visible = turns.length >= 2;
    rail.hidden = !visible;
    if (!visible) {
      current = 0;
      closeMenu();
      rail.classList.remove("is-active");
      syncCounter();
      return getState();
    }
    detectCurrentFromScroll();
    if (menuOpen) renderMenu();
    return getState();
  }

  function jumpTo(index) {
    if (!logEl || !turns.length) return false;
    const clamped = Math.max(0, Math.min(turns.length - 1, Number(index) || 0));
    const node = turns[clamped];
    if (!node || !node.isConnected) {
      refresh();
      return false;
    }
    current = clamped;
    syncCounter();
    if (menuOpen) syncMenuActive();
    wakeRail();
    const targetTop = Math.max(0, topInside(node, logEl) - TOP_OFFSET_PX);
    if (typeof onNavigate === "function") onNavigate(targetTop);
    scrollToTop(targetTop);
    return true;
  }

  function jumpBottom() {
    closeMenu();
    wakeRail();
    if (typeof onJumpBottom === "function") {
      onJumpBottom();
    } else if (logEl) {
      scrollToTop(logEl.scrollHeight);
    }
    if (turns.length) {
      current = turns.length - 1;
      syncCounter();
    }
  }

  function jumpPrev() {
    if (!logEl || !turns.length) return false;
    detectCurrentFromScroll();
    const curNode = turns[current];
    if (curNode) {
      const curTop = topInside(curNode, logEl);
      if (logEl.scrollTop - curTop > PREV_REWIND_PX) {
        return jumpTo(current);
      }
    }
    return jumpTo(Math.max(0, current - 1));
  }

  function jumpNext() {
    if (!logEl || !turns.length) return false;
    detectCurrentFromScroll();
    if (current >= turns.length - 1) {
      jumpBottom();
      return true;
    }
    return jumpTo(Math.min(turns.length - 1, current + 1));
  }

  function getState() {
    return { total: turns.length, current, visible };
  }

  const onScroll = () => {
    if (!visible) return;
    wakeRail();
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      detectCurrentFromScroll();
    });
  };

  const onDocPointerDown = (ev) => {
    if (!menuOpen) return;
    const t = ev.target;
    if (menu.contains(t) || rail.contains(t)) return;
    closeMenu();
  };

  const onDocKeyDown = (ev) => {
    if (ev.key === "Escape" && menuOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu();
    }
  };

  const onWake = () => wakeRail();

  prevBtn.addEventListener("click", () => jumpPrev());
  nextBtn.addEventListener("click", () => jumpNext());
  bottomBtn.addEventListener("click", () => jumpBottom());
  counterBtn.addEventListener("click", () => (menuOpen ? closeMenu() : openMenu()));
  menuClose.addEventListener("click", () => closeMenu());
  rail.addEventListener("pointerenter", onWake);
  rail.addEventListener("touchstart", onWake, { passive: true });
  logEl?.addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("pointerdown", onDocPointerDown);
  document.addEventListener("keydown", onDocKeyDown, true);

  function destroy() {
    destroyed = true;
    clearTimeout(idleTimer);
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    rail.removeEventListener("pointerenter", onWake);
    rail.removeEventListener("touchstart", onWake);
    logEl?.removeEventListener("scroll", onScroll);
    document.removeEventListener("pointerdown", onDocPointerDown);
    document.removeEventListener("keydown", onDocKeyDown, true);
    rail.remove();
    menu.remove();
  }

  return {
    refresh,
    jumpPrev,
    jumpNext,
    jumpTo,
    jumpBottom,
    openMenu,
    closeMenu,
    isMenuOpen: () => menuOpen,
    getState,
    destroy,
  };
}
