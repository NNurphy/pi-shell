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

const MAX_MD_DEPTH = 8;
const RE_HR = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const RE_OL_ITEM = /^(\s*)(\d+)\.\s+(.*)$/;
const RE_UL_ITEM = /^(\s*)([-*+])\s+(.*)$/;
const RE_FENCE_OPEN = /^```(\w*)\s*$/;
const RE_FENCE_CLOSE = /^```\s*$/;

function measureIndent(line) {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 2;
    else break;
  }
  return n;
}

function stripIndent(line, count) {
  let removed = 0;
  let i = 0;
  while (i < line.length && removed < count) {
    const ch = line[i];
    if (ch === " ") { removed += 1; i += 1; }
    else if (ch === "\t") { removed += 2; i += 1; }
    else break;
  }
  return line.slice(i);
}

function matchListItem(line) {
  if (!line || RE_HR.test(line)) return null;
  const ol = RE_OL_ITEM.exec(line);
  if (ol) {
    const indent = measureIndent(ol[1]);
    if (indent > 3) return null;
    return { ordered: true, indent, startNum: Number.parseInt(ol[2], 10), text: ol[3] };
  }
  const ul = RE_UL_ITEM.exec(line);
  if (ul) {
    const indent = measureIndent(ul[1]);
    if (indent > 3) return null;
    return { ordered: false, indent, startNum: 1, text: ul[3] };
  }
  return null;
}

const isTableSep = (line) => /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes("-");
const splitRow = (line) => line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((s) => s.trim());
const isBlockStart = (line) => /^(?:```|#{1,6}\s+|>\s?)/.test(line) || Boolean(matchListItem(line));

function renderListItem(firstLine, contLines, li, depth) {
  let start = 0;
  while (start < contLines.length && !contLines[start].trim()) start += 1;
  let end = contLines.length;
  while (end > start && !contLines[end - 1].trim()) end -= 1;

  if (start >= end) {
    renderInline(firstLine, li);
    return;
  }

  const hasLeadingBlank = start > 0;
  const trimmed = contLines.slice(start, end);
  let minIndent = Infinity;
  for (const ln of trimmed) {
    if (ln.trim()) {
      const ind = measureIndent(ln);
      if (ind < minIndent) minIndent = ind;
    }
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;
  const dedented = trimmed.map((ln) => (ln.trim() ? stripIndent(ln, minIndent) : ""));
  const contText = dedented.join("\n");

  if (!firstLine.trim()) {
    for (const n of [..._renderMarkdown(contText, depth + 1).childNodes]) li.appendChild(n);
    return;
  }

  if (!hasLeadingBlank && matchListItem(dedented[0])) {
    renderInline(firstLine, li);
    for (const n of [..._renderMarkdown(contText, depth + 1).childNodes]) li.appendChild(n);
    return;
  }

  const combined = hasLeadingBlank ? `${firstLine}\n\n${contText}` : `${firstLine}\n${contText}`;
  for (const n of [..._renderMarkdown(combined, depth + 1).childNodes]) li.appendChild(n);
}

function _renderMarkdown(markdown, depth = 0) {
  const frag = document.createDocumentFragment();
  const normalized = String(markdown ?? "").replace(/\r\n/g, "\n");
  if (depth >= MAX_MD_DEPTH) {
    if (normalized.trim()) frag.appendChild(renderInline(normalized, el("p", "md-p")));
    return frag;
  }
  const lines = normalized.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = RE_FENCE_OPEN.exec(line);
    const listItem = fence ? null : matchListItem(line);
    if (fence) {
      const lang = fence[1] || "";
      const body = [];
      i += 1;
      while (i < lines.length && !RE_FENCE_CLOSE.test(lines[i])) body.push(lines[i++]);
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
      for (const n of [..._renderMarkdown(inner.join("\n"), depth + 1).childNodes]) quote.appendChild(n);
      frag.appendChild(quote);
    } else if (listItem) {
      const ordered = listItem.ordered;
      const listIndent = listItem.indent;
      const minChildIndent = listIndent + 2;
      const startNum = ordered && Number.isInteger(listItem.startNum) && listItem.startNum >= 0 ? listItem.startNum : 1;
      const list = el(ordered ? "ol" : "ul", ordered ? "md-ol" : "md-ul", null, {
        dataset: { role: ordered ? "ol" : "ul" },
        ...(ordered && startNum !== 1 ? { start: startNum } : {}),
      });
      if (ordered && startNum !== 1) list.start = startNum;

      let current = listItem;
      while (current) {
        i += 1;
        const contLines = [];
        let inFence = false;
        while (i < lines.length) {
          const ln = lines[i];
          if (inFence) {
            contLines.push(ln);
            if (RE_FENCE_CLOSE.test(ln.trimStart())) inFence = false;
            i += 1;
          } else if (!ln.trim()) {
            let j = i;
            while (j < lines.length && !lines[j].trim()) j += 1;
            if (j < lines.length && measureIndent(lines[j]) >= minChildIndent) {
              while (i < j) contLines.push(lines[i++]);
            } else {
              break;
            }
          } else if (measureIndent(ln) >= minChildIndent) {
            contLines.push(ln);
            if (RE_FENCE_OPEN.test(ln.trimStart())) inFence = true;
            i += 1;
          } else {
            break;
          }
        }

        const li = el("li");
        renderListItem(current.text, contLines, li, depth);
        list.appendChild(li);

        let j = i;
        while (j < lines.length && !lines[j].trim()) j += 1;
        const nextItem = j < lines.length ? matchListItem(lines[j]) : null;
        if (nextItem && nextItem.ordered === ordered && nextItem.indent < minChildIndent) {
          i = j;
          current = nextItem;
        } else {
          current = null;
        }
      }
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

export function renderMarkdown(markdown) {
  return _renderMarkdown(markdown, 0);
}
