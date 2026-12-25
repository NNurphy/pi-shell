// Entry → DOM renderer (DOM API + textContent only; lazy raw JSON / tool output population).
import { el, formatModelBadge } from "./dom.js";
import { renderMarkdown } from "./markdown.js";

const MAX_COLLAPSE = 2000;
const MAX_TOOL_META = 4000;
const MAX_DURATION_MS = 30 * 60 * 1000;
const ROLE_LABEL = { user: "我", assistant: "pi", system: "system" };
const collapseState = new Map();
const toolMeta = new Map();
const turnStart = new Map();

const collapseKey = (sid, eid, idx, kind) => `${sid}|${eid}|${idx}|${kind}`;
const metaKey = (sid, id) => `${sid}|${id}`;
const pad2 = (n) => String(n).padStart(2, "0");

function boundedSet(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

function toMs(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const parsed = Date.parse(String(raw ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

const entryTime = (entry) => toMs(entry?.message?.timestamp ?? entry?.timestamp);

export function fmtClockTime(rawTs, now = Date.now()) {
  const ts = toMs(rawTs);
  if (ts == null) return "";
  const d = new Date(ts);
  const n = new Date(toMs(now) ?? Date.now());
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return hm;
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return d.getFullYear() === n.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}-${md} ${hm}`;
}

export function fmtFullTime(rawTs) {
  const ts = toMs(rawTs);
  if (ts == null) return "";
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function seedToolMeta(sessionId, entries) {
  const calls = new Map();
  const results = new Map();
  for (const entry of entries ?? []) {
    const msg = entry?.message;
    if (!msg) continue;
    const ts = entryTime(entry);
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content) if (b?.type === "toolCall" && b.id && !calls.has(b.id)) calls.set(b.id, ts);
    } else if (msg.role === "toolResult" && msg.toolCallId) {
      results.set(msg.toolCallId, { ts, isError: msg.isError === true, durationMs: typeof msg.durationMs === "number" ? msg.durationMs : null });
    }
  }
  for (const [id, callTs] of calls) {
    const r = results.get(id);
    let durationMs = r?.durationMs ?? null;
    if (durationMs == null && r && callTs != null && r.ts != null && r.ts > callTs) {
      const delta = r.ts - callTs;
      durationMs = delta <= MAX_DURATION_MS ? delta : null;
    }
    boundedSet(toolMeta, metaKey(sessionId, id), { durationMs, approx: r?.durationMs == null, isError: r?.isError === true, hasResult: Boolean(r), paired: Boolean(r) }, MAX_TOOL_META);
  }
  for (const [id, r] of results) {
    if (!calls.has(id)) boundedSet(toolMeta, metaKey(sessionId, id), { durationMs: r.durationMs, approx: r.durationMs == null, isError: r.isError, hasResult: true, paired: false }, MAX_TOOL_META);
  }
  return toolMeta;
}

export function noteToolMeta(sessionId, entry) {
  const msg = entry?.message;
  if (msg?.role !== "toolResult" || !msg.toolCallId) return;
  const key = metaKey(sessionId, msg.toolCallId);
  const prev = toolMeta.get(key);
  boundedSet(toolMeta, key, {
    durationMs: typeof msg.durationMs === "number" ? msg.durationMs : (prev?.durationMs ?? null),
    approx: typeof msg.durationMs !== "number" && prev?.approx !== false,
    isError: msg.isError === true,
    hasResult: true,
    paired: prev?.paired ?? false,
  }, MAX_TOOL_META);
}

export const getToolMeta = (sessionId, toolCallId) => (toolCallId ? (toolMeta.get(metaKey(sessionId, toolCallId)) ?? null) : null);

export function fmtDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const total = Math.round(n / 1000);
  return `${Math.floor(total / 60)}m ${pad2(total % 60)}s`;
}

export function toolCommand(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["command", "cmd", "path", "file_path", "pattern", "query"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.replace(/\s+/g, " ").trim();
  }
  return Object.entries(args).map(([k, v]) => `${k}=${typeof v === "string" ? v.slice(0, 40) : JSON.stringify(v)}`).join(" ").slice(0, 120);
}

function noteTimestamp(sessionId, role, rawTs) {
  const ts = toMs(rawTs);
  if (ts == null) return "";
  if (role === "user") { turnStart.set(sessionId, ts); return ""; }
  if (role !== "assistant") return "";
  const start = turnStart.get(sessionId);
  turnStart.delete(sessionId);
  const delta = start && ts >= start ? ts - start : 0;
  return delta > 0 && delta <= MAX_DURATION_MS ? fmtDuration(delta) : "";
}

function btnSummary(label, meta, duration, { failed = false, durationTitle = "" } = {}) {
  const wrap = el("summary", "collapse-summary");
  wrap.appendChild(el("span", "collapse-label", label));
  if (meta) wrap.appendChild(el("span", "collapse-meta", meta));
  wrap.appendChild(el("span", "dur", duration || "", { dataset: { role: "tool-duration" }, title: durationTitle || undefined }));
  if (failed) {
    wrap.appendChild(el("span", "tool-fail", "失败", { dataset: { role: "tool-fail" } }));
    wrap.dataset.failed = "1";
  }
  return wrap;
}

function rawJsonSlot(value) {
  const node = el("pre", "raw-json", null, { dataset: { role: "raw-json" } });
  return { node, fill: () => { node.textContent = JSON.stringify(value, null, 2); } };
}

function collapsible({ kind, key, label, meta, duration, durationTitle = "", failed = false, attrs = null, defaultOpen = false, body, onOpen = null }) {
  const open = collapseState.has(key) ? collapseState.get(key) : defaultOpen;
  const details = el("details", `collapse collapse-${kind}`, null, { ...attrs, dataset: { collapse: kind, collapseKey: key, state: open ? "open" : "closed" } });
  details.open = open;
  let filled = false;
  const populate = () => { if (!filled && onOpen) { filled = true; onOpen(); } };
  if (open) populate();
  details.addEventListener("toggle", () => {
    boundedSet(collapseState, key, details.open, MAX_COLLAPSE);
    details.dataset.state = details.open ? "open" : "closed";
    if (details.open) populate();
  });
  details.appendChild(btnSummary(label, meta, duration, { failed, durationTitle }));
  const content = el("div", "collapse-body");
  content.appendChild(body);
  details.appendChild(content);
  return details;
}

const imageNode = (b) => el("img", "msg-image", null, { dataset: { role: "image" }, src: `data:${b.mimeType};base64,${b.data}`, alt: "会话图片" });

function textBlock(block) {
  const wrap = el("div", "text-block", null, { dataset: { role: "text-block" } });
  wrap.appendChild(renderMarkdown(block.text ?? ""));
  return wrap;
}

function toolCallBlock(block, ctx) {
  const raw = rawJsonSlot(block);
  const meta = getToolMeta(ctx.sessionId, block.id);
  const dur = block.durationMs != null ? fmtDuration(block.durationMs) : meta?.durationMs != null ? fmtDuration(meta.durationMs) : meta ? "—" : "";
  return collapsible({
    kind: "tool",
    key: collapseKey(ctx.sessionId, ctx.entryId, ctx.index, "tool"),
    label: block.name ?? "tool",
    meta: toolCommand(block.arguments ?? {}),
    duration: dur,
    durationTitle: meta?.approx ? "按条目时间戳近似（历史会话没有 durationMs）" : "",
    failed: Boolean(meta?.isError),
    attrs: { "data-tool-id": block.id ?? "", "data-pix-tool": "1", "data-tool-name": block.name ?? "tool" },
    body: raw.node,
    onOpen: raw.fill,
  });
}

function toolResultEntry(entry, ctx) {
  const msg = entry.message ?? {};
  const texts = (msg.content ?? []).filter((b) => b.type === "text").map((b) => b.text);
  const images = (msg.content ?? []).filter((b) => b.type === "image");
  const wrap = el("div", "tool-result");
  for (const img of images) wrap.appendChild(imageNode(img));
  const body = el("div");
  const outPre = texts.length ? el("pre", "tool-output", null, { dataset: { role: "tool-output" } }) : null;
  if (outPre) body.appendChild(outPre);
  const raw = rawJsonSlot(msg);
  body.appendChild(raw.node);
  noteToolMeta(ctx.sessionId, entry);
  const meta = getToolMeta(ctx.sessionId, msg.toolCallId);
  let duration = msg.durationMs != null ? fmtDuration(msg.durationMs) : meta?.durationMs != null ? fmtDuration(meta.durationMs) : "";
  let durationTitle = meta?.approx ? "按条目时间戳近似（历史会话没有 durationMs）" : "";
  if (meta?.paired === true) { duration = ""; durationTitle = "耗时显示在对应的工具调用行"; }
  else if (!duration) { duration = "—"; durationTitle = "无法从会话条目可靠推算耗时"; }
  wrap.appendChild(collapsible({
    kind: "toolResult",
    key: collapseKey(ctx.sessionId, ctx.entryId, ctx.index, "toolResult"),
    label: `结果 · ${msg.toolName ?? "tool"}`,
    meta: images.length ? `${images.length} 张图` : "",
    duration,
    durationTitle,
    failed: msg.isError === true,
    attrs: { "data-tool-result-id": msg.toolCallId ?? "", "data-pix-tool-result": "1" },
    body,
    onOpen: () => { if (outPre) outPre.textContent = texts.join("\n"); raw.fill(); },
  }));
  return wrap;
}

const messageHasText = (msg) =>
  (Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content ?? "") }]).some(
    (b) => b?.type === "text" && String(b.text ?? "").trim().length > 0,
  );

export function renderEntry(entry, sessionId) {
  if (entry?.type !== "message" || !entry.message) return null;
  const msg = entry.message;
  if (msg.role === "system" && !messageHasText(msg)) return null;
  const ctx = { sessionId, entryId: entry.id };
  const duration = noteTimestamp(sessionId, msg.role, entry.timestamp);
  const ts = entryTime(entry);
  const clock = ts == null ? "" : fmtClockTime(ts);
  const root = el("article", `entry entry-${msg.role}`, null, { dataset: { entryId: entry.id, role: msg.role } });

  if (msg.role === "toolResult") { root.appendChild(toolResultEntry(entry, ctx)); return root; }

  const head = el("div", "entry-head");
  head.appendChild(el("span", "who", ROLE_LABEL[msg.role] || msg.role));
  if (clock) head.appendChild(el("span", "entry-time", clock, { dataset: { role: "entry-time" }, title: fmtFullTime(ts) }));
  if (duration) {
    if (clock) head.appendChild(el("span", "sep", "·"));
    head.appendChild(el("span", "turn-dur", duration, { dataset: { role: "turn-duration" }, title: "本轮耗时（按条目时间戳推算）" }));
  }
  if (msg.role === "assistant") {
    const modelBadge = formatModelBadge(msg.provider, msg.model);
    if (modelBadge) {
      if (clock || duration) head.appendChild(el("span", "sep", "·"));
      head.appendChild(el("span", "entry-model", modelBadge.label, { dataset: { role: "entry-model" }, title: `模型：${modelBadge.full}` }));
    }
  }
  root.appendChild(head);

  const content = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content ?? "") }];
  content.forEach((block, index) => {
    const c = { ...ctx, index };
    if (block?.type === "text") root.appendChild(textBlock(block));
    else if (block?.type === "thinking") root.appendChild(collapsible({ kind: "thinking", key: collapseKey(c.sessionId, c.entryId, c.index, "thinking"), label: "思考", meta: block.redacted ? "已加密" : "", body: el("div", null, block.thinking ?? "") }));
    else if (block?.type === "toolCall") root.appendChild(toolCallBlock(block, c));
    else if (block?.type === "image") root.appendChild(imageNode(block));
  });

  if (msg.role === "system") {
    const raw = rawJsonSlot(msg);
    root.appendChild(collapsible({ kind: "system", key: collapseKey(sessionId, entry.id, 0, "system"), label: "system 原文", body: raw.node, onOpen: raw.fill }));
  }
  return root;
}

export function renderEntries(container, entries, { sessionId, leafId } = {}) {
  const frag = document.createDocumentFragment();
  let rendered = 0;
  for (const entry of entries ?? []) {
    const node = renderEntry(entry, sessionId);
    if (node) { frag.appendChild(node); rendered += 1; }
  }
  container.replaceChildren(frag);
  container.dataset.entries = String(rendered);
  container.dataset.leafId = leafId ?? "";
  return rendered;
}

export const getCollapseState = () => Object.fromEntries(collapseState);
