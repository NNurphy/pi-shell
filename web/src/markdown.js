// Minimal Markdown → DOM renderer (DOM API + textContent only; never innerHTML).
import { el, samePath } from "./dom.js";

const SAFE_HREF = /^(https?:\/\/|#|\/|\.\/|\.\.\/)/i;
const RE_CODE = /`([^`]+)`/y;
const RE_LINK = /\[([^\]]+)\]\(([^)\s]+)\)/y;
const RE_AUTO_FILE = /<(file:\/\/(?:localhost)?\/[^>\s]+)>/iy;
const RE_BARE_FILE = /(file:\/\/(?:localhost)?\/[^\s<>()"'`，。；：！？、（）《》「」『』【】]+)/iy;
const RE_BOLD = /\*\*([^*]+)\*\*/y;
const RE_EM = /\*([^*]+)\*/y;
const RE_SPECIAL = /[`[*<fF]/g;

function safeDecode(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

export function parseFileUri(uri) {
  const raw = String(uri ?? "").trim();
  const m = /^file:\/\/(?:localhost)?(\/[^\s<>()"'`]*)/i.exec(raw);
  if (!m) return null;
  let rest = m[1];
  let fragment = "";
  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) { fragment = safeDecode(rest.slice(hashIdx)); rest = rest.slice(0, hashIdx); }
  const qIdx = rest.indexOf("?");
  if (qIdx >= 0) rest = rest.slice(0, qIdx);
  const decodedPath = safeDecode(rest);
  if (!decodedPath || decodedPath === "/") return null;
  const win = /^\/([A-Za-z]:)(?:\/(.*))?$/.exec(decodedPath);
  const localPath = win ? `${win[1]}\\${(win[2] || "").replace(/\//g, "\\")}` : decodedPath;
  const parts = localPath.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  const base = parts.length ? parts[parts.length - 1] : localPath;
  const lineTag = /^#L\d+(?:-L?\d+)?$/i.test(fragment) ? fragment : "";
  const shortName = decodedPath.endsWith("/") && base && !base.endsWith("/") ? `${base}/` : base || localPath;
  return { href: raw, localPath, shortLabel: `${shortName}${lineTag}`, fragment };
}

export function fileLinkDisplayLabel(label, parsed) {
  const raw = String(label ?? "").trim();
  if (!raw || /^file:\/\//i.test(raw)) return parsed.shortLabel;
  const decoded = safeDecode(raw);
  return samePath(decoded, parsed.localPath) ? parsed.shortLabel : decoded;
}

function makeFileLink(displayText, parsed) {
  const dataset = parsed.fragment ? { filePath: parsed.localPath, fileFragment: parsed.fragment } : { filePath: parsed.localPath };
  return el("a", "md-link md-file-link", displayText, { href: parsed.href, title: parsed.localPath, rel: "noreferrer noopener", dataset });
}

const execAt = (re, src, idx) => ((re.lastIndex = idx), re.exec(src));

/** Single-pass inline scanner with plain-text buffering (O(N), one TextNode per plain span). */
export function renderInline(text, parent) {
  const src = String(text ?? "");
  let i = 0;
  let plainFrom = 0;
  const flush = (to) => { if (to > plainFrom) parent.appendChild(document.createTextNode(src.slice(plainFrom, to))); };
  const emit = (node, at, len) => { flush(at); parent.appendChild(node); i = plainFrom = at + len; };
  while (i < src.length) {
    RE_SPECIAL.lastIndex = i;
    const hit = RE_SPECIAL.exec(src);
    if (!hit) break;
    i = hit.index;
    const ch = src[i];
    let m;
    if (ch === "`" && (m = execAt(RE_CODE, src, i))) {
      emit(el("code", "md-code", m[1]), i, m[0].length);
    } else if (ch === "[" && (m = execAt(RE_LINK, src, i))) {
      const [, label, href] = m;
      const file = SAFE_HREF.test(href) ? null : parseFileUri(href);
      if (SAFE_HREF.test(href)) emit(el("a", "md-link", label, { href, rel: "noreferrer noopener" }), i, m[0].length);
      else if (file) emit(makeFileLink(fileLinkDisplayLabel(label, file), file), i, m[0].length);
      else i += m[0].length;
    } else if (ch === "<" && (m = execAt(RE_AUTO_FILE, src, i))) {
      const file = parseFileUri(m[1]);
      if (file) emit(makeFileLink(file.shortLabel, file), i, m[0].length);
      else i += 1;
    } else if ((ch === "f" || ch === "F") && (m = execAt(RE_BARE_FILE, src, i))) {
      const cleanUrl = m[1].replace(/[.,;:!?]+$/, "");
      const file = parseFileUri(cleanUrl);
      if (file) emit(makeFileLink(file.shortLabel, file), i, cleanUrl.length);
      else i += 1;
    } else if (ch === "*" && (m = execAt(RE_BOLD, src, i))) {
      emit(el("strong", "md-bold", m[1]), i, m[0].length);
    } else if (ch === "*" && (m = execAt(RE_EM, src, i))) {
      emit(el("em", "md-em", m[1]), i, m[0].length);
    } else {
      i += 1;
    }
  }
  flush(src.length);
  return parent;
}

const isTableSep = (line) => /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes("-");
const splitRow = (line) => line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((s) => s.trim());
const isBlockStart = (line) => /^(?:```|#{1,6}\s+|>\s?|[-*]\s+|\d+\.\s+)/.test(line);

export function renderMarkdown(markdown) {
  const frag = document.createDocumentFragment();
  const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```(\w*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] || "";
      const body = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++]);
      i += 1;
      const wrap = el("div", "code-block", null, { dataset: { role: "code-block" } });
      if (lang) wrap.appendChild(el("div", "code-lang", lang, { dataset: { role: "code-lang" } }));
      const pre = el("pre", "code-pre");
      pre.appendChild(el("code", "code-body", body.join("\n"), lang ? { dataset: { lang } } : null));
      wrap.appendChild(pre);
      frag.appendChild(wrap);
    } else if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const table = el("table", "md-table", null, { dataset: { role: "table" } });
      const thead = el("thead");
      const htr = el("tr");
      for (const cell of splitRow(line)) htr.appendChild(el("th", null, cell));
      thead.appendChild(htr);
      table.appendChild(thead);
      i += 2;
      const tbody = el("tbody");
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const tr = el("tr");
        for (const cell of splitRow(lines[i++])) tr.appendChild(renderInline(cell, el("td")));
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      frag.appendChild(table);
    } else if (/^(#{1,6})\s+(.*)$/.test(line)) {
      const [, hashes, rest] = /^(#{1,6})\s+(.*)$/.exec(line);
      const level = Math.min(hashes.length, 6);
      frag.appendChild(renderInline(rest, el(`h${level}`, `md-h${level}`, null, { dataset: { role: "heading" } })));
      i += 1;
    } else if (/^>\s?/.test(line)) {
      const quote = el("blockquote", "md-quote", null, { dataset: { role: "blockquote" } });
      const inner = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) inner.push(lines[i++].replace(/^>\s?/, ""));
      for (const n of [...renderMarkdown(inner.join("\n")).childNodes]) quote.appendChild(n);
      frag.appendChild(quote);
    } else if (/^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      const ordered = /^\d+\.\s+/.test(line);
      const list = el(ordered ? "ol" : "ul", ordered ? "md-ol" : "md-ul", null, { dataset: { role: ordered ? "ol" : "ul" } });
      const re = ordered ? /^\d+\.\s+/ : /^[-*]\s+/;
      while (i < lines.length && re.test(lines[i])) list.appendChild(renderInline(lines[i++].replace(re, ""), el("li")));
      frag.appendChild(list);
    } else if (!line.trim()) {
      i += 1;
    } else {
      const buf = [];
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) buf.push(lines[i++]);
      frag.appendChild(renderInline(buf.join("\n"), el("p", "md-p")));
    }
  }
  return frag;
}
