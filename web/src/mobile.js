// Mobile UX enhancements: visualViewport guard, fullscreen draft sheet, quick head sheet, swipe-to-close drawer.
import { el } from "./dom.js";
import { xIcon } from "./icons.js";

const KB_RATIO = 0.78;
const HINT_MIN_LINES = 4;
const HINT_MIN_CHARS = 120;
const SWIPE_CLOSE_DX = -56;
const SWIPE_DOMINANCE = 1.3;
const MOBILE_COMPOSER_PLACEHOLDER = "输入消息（点 ⤢ 全屏编辑）";

function formatDraftCount(value) {
  const text = String(value ?? "");
  const lines = text ? text.split(/\r?\n/).length : 1;
  return `${text.length}字 · ${lines}行`;
}

function mirrorSelectOptions(src, dest) {
  if (!src || !dest) return;
  const frag = document.createDocumentFragment();
  for (const child of src.children) {
    if (child.tagName === "OPTGROUP") {
      const grp = document.createElement("optgroup");
      grp.label = child.label || "";
      for (const opt of child.children) {
        if (opt.tagName !== "OPTION") continue;
        const o = document.createElement("option");
        o.value = opt.value;
        o.textContent = opt.textContent || "";
        o.disabled = opt.disabled;
        grp.appendChild(o);
      }
      frag.appendChild(grp);
    } else if (child.tagName === "OPTION") {
      const o = document.createElement("option");
      o.value = child.value;
      o.textContent = child.textContent || "";
      o.disabled = child.disabled;
      frag.appendChild(o);
    }
  }
  dest.replaceChildren(frag);
  if (src.value && [...dest.options].some((o) => o.value === src.value)) {
    dest.value = src.value;
  } else if (src.selectedIndex < 0) {
    dest.selectedIndex = -1;
  }
}

export function initMobile(ctx = {}) {
  const {
    isMobileLayout = () => window.matchMedia("(max-width: 768px)").matches,
    getActiveColumn = () => null,
    openNewSession = () => {},
    openSettings = () => {},
    setSidebarOpen = () => {},
    sidebarOpen = () => document.body.dataset.sidebar === "open",
    els = {},
    refreshModels = () => {},
    openWorkspace = () => {},
  } = ctx;

  // ---- 1. VisualViewport soft-keyboard guard & mobile placeholder sync ----
  const syncPlaceholders = () => {
    const mobile = Boolean(isMobileLayout());
    for (const ta of document.querySelectorAll('[data-role="composer-input"]')) {
      if (ta.dataset.desktopPlaceholder === undefined) {
        ta.dataset.desktopPlaceholder = ta.getAttribute("placeholder") || "";
      }
      ta.dataset.mobilePlaceholder = MOBILE_COMPOSER_PLACEHOLDER;
      const want = mobile ? MOBILE_COMPOSER_PLACEHOLDER : ta.dataset.desktopPlaceholder;
      if (ta.getAttribute("placeholder") !== want) {
        ta.setAttribute("placeholder", want);
      }
    }
  };
  const syncViewport = () => {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    const t = vv ? vv.offsetTop : 0;
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--vvh", `${Math.max(120, Math.round(h))}px`);
    rootStyle.setProperty("--vvt", `${Math.max(0, Math.round(t))}px`);
    const kbOpen = Boolean(isMobileLayout() && vv && vv.height < window.innerHeight * KB_RATIO);
    document.body.classList.toggle("is-kb-open", kbOpen);
    syncPlaceholders();
  };
  syncViewport();
  window.visualViewport?.addEventListener("resize", syncViewport);
  window.visualViewport?.addEventListener("scroll", syncViewport);
  window.addEventListener("resize", syncViewport);

  // ---- 2. Fullscreen Draft Sheet ----
  const draftSheet = el("section", "mobile-draft-sheet", null, {
    id: "mobile-draft-sheet",
    dataset: { role: "mobile-draft-sheet" },
    role: "dialog",
    "aria-modal": "true",
    "aria-label": "全屏草稿纸",
    hidden: true,
  });

  const draftHead = el("header", "draft-head");
  const collapseBtn = el("button", "draft-btn draft-collapse", null, {
    type: "button",
    dataset: { role: "draft-collapse" },
    "aria-label": "收起草稿纸",
  });
  collapseBtn.append(xIcon("collapse", { size: 15 }), el("span", "", "收起"));

  const countEl = el("span", "draft-count mono", "0字 · 1行", {
    dataset: { role: "draft-count" },
    "aria-live": "polite",
  });

  const peekToggle = el("button", "draft-btn draft-peek-toggle", "上文速览", {
    type: "button",
    dataset: { role: "draft-peek-toggle" },
    "aria-pressed": "false",
  });

  const sendBtn = el("button", "draft-btn draft-send btn-primary", "发送", {
    type: "button",
    dataset: { role: "draft-send" },
  });

  draftHead.append(collapseBtn, countEl, peekToggle, sendBtn);

  const peekDrawer = el("div", "draft-peek", null, {
    dataset: { role: "draft-peek" },
    hidden: true,
  });
  const peekLabel = el("div", "draft-peek-label", "AI 最新回复速览");
  const peekBody = el("div", "draft-peek-body", "", {
    dataset: { role: "draft-peek-body" },
  });
  peekDrawer.append(peekLabel, peekBody);

  const draftTextarea = el("textarea", "draft-textarea", null, {
    dataset: { role: "draft-textarea" },
    placeholder: "在这里从容编辑长指令或语音转写稿…",
    "aria-label": "全屏草稿编辑区",
  });

  const draftFoot = el("footer", "draft-foot");
  const makeFootBtn = (role, iconName, label) => {
    const btn = el("button", "draft-foot-btn", null, {
      type: "button",
      dataset: { role },
    });
    if (iconName) btn.appendChild(xIcon(iconName, { size: 14 }));
    btn.appendChild(el("span", "", label));
    return btn;
  };
  const slashBtn = makeFootBtn("draft-slash", "slash", "命令");
  const imageBtn = makeFootBtn("draft-image", "image", "图片");
  const fileBtn = makeFootBtn("draft-file", "paperclip", "文件");
  const clearBtn = makeFootBtn("draft-clear", "trash", "清空");
  draftFoot.append(slashBtn, imageBtn, fileBtn, el("span", "draft-foot-grow"), clearBtn);

  draftSheet.append(draftHead, peekDrawer, draftTextarea, draftFoot);
  document.body.appendChild(draftSheet);

  let draftOpen = false;
  let peekOpen = false;

  const updateDraftCount = () => {
    countEl.textContent = formatDraftCount(draftTextarea.value);
  };

  const setPeekOpen = (next) => {
    peekOpen = Boolean(next);
    peekDrawer.hidden = !peekOpen;
    peekToggle.setAttribute("aria-pressed", peekOpen ? "true" : "false");
    peekToggle.classList.toggle("is-active", peekOpen);
    if (peekOpen) {
      const col = getActiveColumn();
      const latest = col?.getLatestAssistantText?.() || "";
      peekBody.textContent = latest || "当前会话尚无 AI 回复";
      peekBody.scrollTop = 0;
    }
  };

  const syncAutoHint = (ta) => {
    const card = ta?.closest?.(".composer-card") || document.querySelector(".column.is-active .composer-card");
    if (!card) return;
    let hint = card.querySelector('[data-role="draft-auto-hint"]');
    if (!hint) {
      hint = el("button", "mb-draft-hint", "⤢ 全屏编辑", {
        type: "button",
        dataset: { role: "draft-auto-hint" },
        "aria-label": "打开全屏草稿纸编辑",
        hidden: true,
      });
      card.insertBefore(hint, card.firstChild);
    }
    const text = String(ta?.value ?? getActiveColumn()?.getDraftValue?.() ?? "");
    const lines = text ? text.split(/\r?\n/).length : 1;
    const shouldShow = Boolean(
      isMobileLayout() && !draftOpen && (lines >= HINT_MIN_LINES || text.length >= HINT_MIN_CHARS),
    );
    hint.hidden = !shouldShow;
  };

  const openDraftSheet = () => {
    if (draftOpen) return true;
    closeHeadSheet();
    const col = getActiveColumn();
    draftTextarea.value = col?.getDraftValue?.() ?? "";
    updateDraftCount();
    setPeekOpen(false);
    draftOpen = true;
    draftSheet.hidden = false;
    syncViewport();
    syncAutoHint(col?.el?.input);
    requestAnimationFrame(() => {
      draftTextarea.focus();
      const len = draftTextarea.value.length;
      try { draftTextarea.setSelectionRange(len, len); } catch {}
    });
    return true;
  };

  const closeDraftSheet = ({ focusComposer = false } = {}) => {
    if (!draftOpen && draftSheet.hidden) return false;
    draftOpen = false;
    draftSheet.hidden = true;
    setPeekOpen(false);
    const col = getActiveColumn();
    syncAutoHint(col?.el?.input);
    if (focusComposer) col?.focus?.();
    return true;
  };

  collapseBtn.addEventListener("click", () => closeDraftSheet());
  peekToggle.addEventListener("click", () => setPeekOpen(!peekOpen));

  draftTextarea.addEventListener("input", () => {
    updateDraftCount();
    getActiveColumn()?.setDraftValue?.(draftTextarea.value);
  });

  sendBtn.addEventListener("click", () => {
    const col = getActiveColumn();
    col?.setDraftValue?.(draftTextarea.value);
    closeDraftSheet();
    col?.submitComposer?.();
  });

  slashBtn.addEventListener("click", () => {
    const col = getActiveColumn();
    closeDraftSheet();
    col?.openSlashPalette?.();
  });

  imageBtn.addEventListener("click", () => {
    getActiveColumn()?.triggerImageAttach?.();
  });

  fileBtn.addEventListener("click", () => {
    getActiveColumn()?.triggerFileAttach?.();
  });

  clearBtn.addEventListener("click", () => {
    draftTextarea.value = "";
    updateDraftCount();
    getActiveColumn()?.setDraftValue?.("");
    draftTextarea.focus();
  });

  // Delegated triggers for expand button and auto-hint pill
  document.addEventListener("click", (ev) => {
    const target = ev.target;
    if (target?.closest?.('[data-role="composer-expand"], [data-role="draft-auto-hint"]')) {
      ev.preventDefault();
      openDraftSheet();
    }
  });

  // Track composer input for auto-hint pill
  document.addEventListener("input", (ev) => {
    const ta = ev.target;
    if (ta?.matches?.('[data-role="composer-input"]')) {
      syncAutoHint(ta);
    }
  });
  window.addEventListener("resize", () => {
    const col = getActiveColumn();
    syncAutoHint(col?.el?.input);
    if (!isMobileLayout() && headOpen) closeHeadSheet();
  });

  // ---- 3. Mobile Topbar #mb-head Quick Sheet ----
  const headScrim = el("div", "mobile-head-scrim", null, {
    id: "mobile-head-scrim",
    dataset: { role: "mobile-head-scrim" },
    hidden: true,
  });
  const headSheet = el("section", "mobile-head-sheet", null, {
    id: "mobile-head-sheet",
    dataset: { role: "mobile-head-sheet" },
    role: "dialog",
    "aria-modal": "true",
    "aria-label": "会话快捷菜单",
    hidden: true,
  });

  const hsHeader = el("header", "mhs-head");
  const hsTitleWrap = el("div", "mhs-title-wrap");
  const hsTitle = el("div", "mhs-title", "新会话");
  const hsPath = el("div", "mhs-path mono", "—");
  hsTitleWrap.append(hsTitle, hsPath);
  const hsClose = el("button", "mhs-close", "×", {
    type: "button",
    dataset: { role: "mhs-close" },
    "aria-label": "关闭快捷菜单",
  });
  hsHeader.append(hsTitleWrap, hsClose);

  const hsBody = el("div", "mhs-body");

  const modelField = el("div", "mhs-field");
  const modelLabel = el("label", "mhs-label", "模型");
  const modelRow = el("div", "mhs-select-row");
  const hsModel = el("select", "mhs-select", null, { "aria-label": "切换模型" });
  modelLabel.htmlFor = "mhs-model-select";
  hsModel.id = "mhs-model-select";
  const hsModelRefresh = el("button", "mhs-icon-btn", null, {
    type: "button",
    "aria-label": "刷新模型列表",
    title: "刷新模型列表",
  });
  hsModelRefresh.appendChild(xIcon("refresh", { size: 15 }));
  modelRow.append(hsModel, hsModelRefresh);
  modelField.append(modelLabel, modelRow);

  const thinkField = el("div", "mhs-field");
  const thinkLabel = el("label", "mhs-label", "思考级别");
  const hsThinking = el("select", "mhs-select", null, { "aria-label": "切换思考级别" });
  thinkLabel.htmlFor = "mhs-thinking-select";
  hsThinking.id = "mhs-thinking-select";
  thinkField.append(thinkLabel, hsThinking);

  const hsGrid = el("div", "mhs-grid");
  const makeTile = (role, iconName, label, onClick) => {
    const btn = el("button", "mhs-tile", null, {
      type: "button",
      dataset: { role },
    });
    btn.append(xIcon(iconName, { size: 15 }), el("span", "", label));
    btn.addEventListener("click", () => {
      closeHeadSheet();
      onClick();
    });
    return btn;
  };
  hsGrid.append(
    makeTile("mhs-new-session", "plus", "新建会话", () => void openNewSession()),
    makeTile("mhs-workspace", "panel-right", "工作区", () => void openWorkspace()),
    makeTile("mhs-notify", "bell", "推送设置", () => void openSettings("notify")),
    makeTile("mhs-pwa", "smartphone", "手机 / PWA", () => void openSettings("pwa")),
  );

  hsBody.append(modelField, thinkField, hsGrid);
  headSheet.append(hsHeader, hsBody);
  document.body.append(headScrim, headSheet);

  let headOpen = false;

  const syncHeadSheetContent = () => {
    const col = getActiveColumn();
    hsTitle.textContent = (els.mbTitle?.textContent || col?.title || "新会话").trim() || "新会话";
    const fullPath = col?.cwd || els.wsPath?.title || els.wsPath?.textContent || "—";
    hsPath.textContent = String(fullPath || "—").trim() || "—";
    hsPath.title = hsPath.textContent;
    mirrorSelectOptions(els.model, hsModel);
    mirrorSelectOptions(els.thinking, hsThinking);
  };

  const openHeadSheet = () => {
    if (!isMobileLayout()) return false;
    closeDraftSheet();
    syncHeadSheetContent();
    headOpen = true;
    headScrim.hidden = false;
    headSheet.hidden = false;
    mbHead?.setAttribute("aria-expanded", "true");
    return true;
  };

  const closeHeadSheet = () => {
    if (!headOpen && headSheet.hidden) return false;
    headOpen = false;
    headScrim.hidden = true;
    headSheet.hidden = true;
    mbHead?.setAttribute("aria-expanded", "false");
    return true;
  };

  const mbHead = document.getElementById("mb-head");
  if (mbHead) {
    mbHead.setAttribute("role", "button");
    mbHead.setAttribute("tabindex", "0");
    mbHead.setAttribute("aria-label", "会话快捷菜单");
    mbHead.setAttribute("aria-expanded", "false");
    mbHead.addEventListener("click", () => {
      if (!isMobileLayout()) return;
      if (headOpen) closeHeadSheet();
      else openHeadSheet();
    });
    mbHead.addEventListener("keydown", (ev) => {
      if (!isMobileLayout()) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        if (headOpen) closeHeadSheet();
        else openHeadSheet();
      }
    });
  }

  hsClose.addEventListener("click", closeHeadSheet);
  headScrim.addEventListener("click", closeHeadSheet);

  hsModel.addEventListener("change", () => {
    if (!els.model) return;
    els.model.value = hsModel.value;
    els.model.dispatchEvent(new Event("change", { bubbles: true }));
  });

  hsModelRefresh.addEventListener("click", () => {
    if (typeof refreshModels === "function") refreshModels();
    else els.reloadModels?.click();
    setTimeout(() => {
      if (headOpen) mirrorSelectOptions(els.model, hsModel);
    }, 350);
  });

  hsThinking.addEventListener("change", () => {
    if (!els.thinking) return;
    els.thinking.value = hsThinking.value;
    els.thinking.dispatchEvent(new Event("change", { bubbles: true }));
  });

  // Escape closes draft sheet / head sheet before global abort/drawer handler
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (headOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      closeHeadSheet();
      return;
    }
    if (draftOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      closeDraftSheet();
    }
  }, true);

  // ---- 4. Sidebar Drawer Touch Swipe-Left to Close ----
  let touchStartX = 0;
  let touchStartY = 0;
  let trackingSwipe = false;

  const onTouchStart = (ev) => {
    if (!sidebarOpen() || !ev.touches || ev.touches.length !== 1) {
      trackingSwipe = false;
      return;
    }
    touchStartX = ev.touches[0].clientX;
    touchStartY = ev.touches[0].clientY;
    trackingSwipe = true;
  };
  const onTouchEnd = (ev) => {
    if (!trackingSwipe || !sidebarOpen()) {
      trackingSwipe = false;
      return;
    }
    trackingSwipe = false;
    const t = ev.changedTouches?.[0];
    if (!t) return;
    const dx = t.clientX - touchStartX;
    const dy = t.clientY - touchStartY;
    if (dx < SWIPE_CLOSE_DX && Math.abs(dx) > Math.abs(dy) * SWIPE_DOMINANCE) {
      setSidebarOpen(false);
    }
  };
  const sidebarEl = document.querySelector(".sidebar");
  const scrimEl = els.sidebarScrim || document.getElementById("sidebar-scrim");
  sidebarEl?.addEventListener("touchstart", onTouchStart, { passive: true });
  sidebarEl?.addEventListener("touchend", onTouchEnd, { passive: true });
  scrimEl?.addEventListener("touchstart", onTouchStart, { passive: true });
  scrimEl?.addEventListener("touchend", onTouchEnd, { passive: true });

  const api = {
    openDraftSheet,
    closeDraftSheet,
    isDraftSheetOpen: () => draftOpen,
    openHeadSheet,
    closeHeadSheet,
    isHeadSheetOpen: () => headOpen,
  };
  window.__piShellMobile = api;
  return api;
}
