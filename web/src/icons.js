// pi-shell · v1.7 统一内联 SVG 线性图标（docs/design/v1.7-workbench-design.md §2）
// 唯一出口：xIcon(name, {size}) → SVGElement（currentColor，16/20 两档）。
// 规则（§2.1）：viewBox 0 0 16 16 · fill=none · stroke=currentColor · stroke-width 1.6 ·
// round cap/join · aria-hidden · focusable=false。不引图标库、不用 emoji、不用单字。
// 例外（纯几何图形）：more/status-dot/stop/grip 用 fill=currentColor（清册明确允许）。

const NS = "http://www.w3.org/2000/svg";

/**
 * 清册（40 个符号）。值是 `d` 数组；`fill: true` 表示用实心（纯几何例外）。
 * x 复用 close、移动端 more 复用顶栏 more。
 */
const ICONS = {
  // ---- 顶栏 ----
  sidebar: { d: ["M3 3.5h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z", "M6.5 3.5v9"] },
  logo: { d: ["M3 4.2h10", "M6 4.2v8.1", "M10 4.2v8.1", "M6 12.3H3.6", "M10 12.3h2.4"], size: 20 },
  folder: { d: ["M2 4.5h4l1.2 1.5H14v6.5H2z"] },
  "chevron-down": { d: ["M4.5 6.5L8 10l3.5-3.5"] },
  "chevron-up": { d: ["M4.5 9.5L8 6l3.5 3.5"] },
  "chevron-right": { d: ["M6.5 4.5L10 8l-3.5 3.5"] },
  refresh: { d: ["M12.6 7.2a4.7 4.7 0 1 1-1.5-3", "M12.8 2.4v3.1h-3.1"] },
  columns: { d: ["M2.5 3.5h4.2v9H2.5z", "M9.3 3.5h4.2v9H9.3z"] },
  // #56：单列 = 一个整栏矩形（与双栏「左右两格」一眼可区分，不能复用 columns）
  "column-single": { d: ["M2.5 3.5h11v9h-11z"] },
  tree: { d: ["M4 2.5v11", "M4 5.5h3.6", "M4 11h3.6", "M7.6 4.2h4", "M7.6 9.7h4"] },
  file: { d: ["M4 2.5h5l3 3v8H4z", "M9 2.5v3h3"] },
  diff: { d: ["M3.5 5.5h9", "M3.5 10.5h9", "M5.5 3.5v4", "M10.5 8.5v4"] },
  more: { d: ["M3.4 8a1.35 1.35 0 1 0 2.7 0 1.35 1.35 0 1 0-2.7 0", "M6.65 8a1.35 1.35 0 1 0 2.7 0 1.35 1.35 0 1 0-2.7 0", "M9.9 8a1.35 1.35 0 1 0 2.7 0 1.35 1.35 0 1 0-2.7 0"], fill: true },
  "status-dot": { d: ["M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 1 0 0-5.6"], fill: true, size: 8 },

  // ---- 侧栏 ----
  search: { d: ["M7.2 3.2a4 4 0 1 0 0 8 4 4 0 1 0 0-8", "M10.2 10.2L13.4 13.4"] },
  plus: { d: ["M8 3.6v8.8", "M3.6 8h8.8"] },
  pencil: { d: ["M3 13l.6-2.6 6.9-6.9 2 2-6.9 6.9L3 13z", "M9.6 4.4l2 2"] },
  trash: { d: ["M3 4.5h10", "M6.4 4.5V3h3.2v1.5", "M4.6 4.5l.7 8.1h5.4l.7-8.1", "M6.8 6.8v3.6", "M9.2 6.8v3.6"] },
  message: { d: ["M3 3.5h10v7H7l-3.4 2.3v-2.3H3z"] },

  // ---- 树面板 ----
  filter: { d: ["M3.5 5.6h9", "M3.5 8h6.6", "M3.5 10.4h4.4"] },
  user: { d: ["M8 3.4a2.1 2.1 0 1 0 0 4.2 2.1 2.1 0 1 0 0-4.2", "M4 12.6a4 4 0 0 1 8 0"] },
  bot: { d: ["M4 5.6h8v6.2H4z", "M6.5 8v1.6", "M9.5 8v1.6", "M8 4.2V3"] },
  branch: { d: ["M5 13V4.6", "M5 8.4h3.4a2.6 2.6 0 0 0 2.6-2.6V4.6", "M9.4 6.2l1.6-1.6 1.6 1.6"] },
  locate: { d: ["M8 2.6v3", "M8 10.4v3", "M2.6 8h3", "M10.4 8h3", "M8 6.1a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 1 0 0-3.8"] },
  copy: { d: ["M5.5 5.5h7v7h-7z", "M3.5 10.5v-7h7"] },

  // ---- 文件面板 ----
  "folder-open": { d: ["M2 12.5V4.5h4l1.2 1.5H14v6.5z", "M2 12.5l2-4h11.4l-2 4z"] },
  "file-text": { d: ["M4 2.5h5l3 3v8H4z", "M9 2.5v3h3", "M6 8h4", "M6 10.4h4"] },
  "file-code": { d: ["M4 2.5h5l3 3v8H4z", "M9 2.5v3h3", "M6.8 8.4L5.4 9.8l1.4 1.4", "M9.2 8.4l1.4 1.4-1.4 1.4"] },
  close: { d: ["M4 4l8 8", "M12 4l-8 8"] },
  "arrow-up": { d: ["M8 12.5V3.5", "M4.5 7L8 3.5 11.5 7"] },

  // ---- 输入区 ----
  image: { d: ["M2.5 3.5h11v9h-11z", "M4.6 6.2a.9.9 0 1 0 1.8 0 .9.9 0 1 0-1.8 0", "M2.8 11l3.4-3.4 2.6 2.6 1.9-1.7 2.5 2.5"] },
  paperclip: { d: ["M10.6 4.9L5.4 10a2 2 0 0 0 2.8 2.8l5.1-5.1a3.1 3.1 0 0 0-4.4-4.4L3.7 8.5"] },
  slash: { d: ["M9.6 3.2L6.4 12.8", "M3.6 11.6h3"] },
  send: { d: ["M8 12.6V3.4", "M4.2 7.2L8 3.4l3.8 3.8"] },
  stop: { d: ["M5 5h6v6H5z"], fill: true },
  plan: { d: ["M3.4 4.6h9", "M3.4 8h9", "M3.4 11.4h6", "M1.8 4.6h.6", "M1.8 8h.6"] },

  // ---- #78 用户消息动作（重发 / 编辑） ----
  resend: { d: ["M3.2 8.4a4.8 4.8 0 0 1 8.2-3.4", "M11.6 2.6v2.6H9", "M12.8 7.6a4.8 4.8 0 0 1-8.2 3.4", "M4.4 13.4v-2.6H7"] },
  edit: { d: ["M3.2 13.2h9.6", "M10.9 3.1l2 2-6.6 6.6H4.3V9.7z"] },

  // ---- 移动端 ----
  menu: { d: ["M2.6 4.4h10.8", "M2.6 8h10.8", "M2.6 11.6h10.8"] },
  x: { d: ["M4 4l8 8", "M12 4l-8 8"] },
  grip: { d: ["M4.6 7.4h6.8v1.2H4.6z"], fill: true, size: 40 },
};

export const ICON_NAMES = Object.keys(ICONS);

/**
 * 生成一个图标 SVGElement。
 * @param {string} name 清册里的名字
 * @param {{size?:number, className?:string, title?:string}} [opts]
 * @returns {SVGElement}
 */
export function xIcon(name, opts = {}) {
  const spec = ICONS[name];
  if (!spec) {
    // 缺符号 = 未完成（清册即实现清单）；不静默画空格，留可见标记给证据脚本抓
    const miss = document.createElementNS(NS, "svg");
    miss.setAttribute("data-icon-missing", name);
    miss.setAttribute("width", "0");
    miss.setAttribute("height", "0");
    return miss;
  }
  const size = opts.size ?? spec.size ?? 16;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", spec.fill ? "currentColor" : "none");
  if (!spec.fill) {
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.6");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
  }
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("ico");
  if (opts.className) svg.classList.add(...String(opts.className).split(/\s+/).filter(Boolean));
  for (const d of spec.d) {
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  if (opts.title) {
    svg.removeAttribute("aria-hidden");
    svg.setAttribute("role", "img");
    const t = document.createElementNS(NS, "title");
    t.textContent = opts.title;
    svg.appendChild(t);
  }
  return svg;
}

/** 把 index.html 里 `<span class="ico" data-icon="name">` 占位水合成真 SVG（单一图标源） */
export function hydrateIcons(root = document) {
  for (const slot of root.querySelectorAll("[data-icon]")) {
    const name = slot.getAttribute("data-icon");
    if (!name || slot.dataset.iconReady === "1") continue;
    const size = Number(slot.getAttribute("data-icon-size") || 0) || undefined;
    slot.replaceChildren(xIcon(name, { size }));
    slot.dataset.iconReady = "1";
  }
}