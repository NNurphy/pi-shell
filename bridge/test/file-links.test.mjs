// #88 file:/// 链接解析、短标签生成与 Markdown 渲染单测（无网络、无端口）
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileLinkDisplayLabel, parseFileUri, renderInline, renderMarkdown } from "../../web/src/markdown.js";

function withFakeDom(fn) {
  const prev = globalThis.document;
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      childNodes: [],
      _text: "",
      get textContent() {
        if (this.childNodes.length === 0) return this._text;
        return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
      },
      set textContent(v) {
        this._text = String(v ?? "");
        this.childNodes = [];
      },
      appendChild(child) {
        this.childNodes.push(child);
        return child;
      },
    };
    return node;
  };
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, nodeValue: String(text), textContent: String(text) }),
    createDocumentFragment: () => makeNode("#fragment"),
  };
  try {
    return fn();
  } finally {
    globalThis.document = prev;
  }
}

function findAll(node, pred, out = []) {
  if (pred(node)) out.push(node);
  for (const c of node.childNodes || []) findAll(c, pred, out);
  return out;
}

test("parseFileUri：Windows 盘符 + %20 / 中文还原 + 行号锚点", () => {
  const p = parseFileUri("file:///C:/Users/demo/My%20Docs/%E7%AC%94%E8%AE%B0%20v1.md#L12-L24");
  assert.ok(p);
  assert.equal(p.localPath, "C:\\Users\\demo\\My Docs\\笔记 v1.md");
  assert.equal(p.shortLabel, "笔记 v1.md#L12-L24");
  assert.equal(p.fragment, "#L12-L24");

  const encodedColon = parseFileUri("file:///c%3A/repo/foo%20bar.txt");
  assert.equal(encodedColon?.localPath, "c:\\repo\\foo bar.txt");
  assert.equal(encodedColon?.shortLabel, "foo bar.txt");

  const localhostWin = parseFileUri("file://localhost/D:/work/a%20b/test.js");
  assert.equal(localhostWin?.localPath, "D:\\work\\a b\\test.js");
  assert.equal(localhostWin?.shortLabel, "test.js");
});

test("parseFileUri：POSIX 路径与目录路径", () => {
  const posix = parseFileUri("file:///home/alice/my%20repo/README.md");
  assert.equal(posix?.localPath, "/home/alice/my repo/README.md");
  assert.equal(posix?.shortLabel, "README.md");

  const dir = parseFileUri("file:///C:/Users/demo/my%20dir/");
  assert.equal(dir?.localPath, "C:\\Users\\demo\\my dir\\");
  assert.equal(dir?.shortLabel, "my dir/");
});

test("parseFileUri：拒绝非本机 host 与非 file 协议，异常 % 序列安全降级", () => {
  assert.equal(parseFileUri("file://evil.com/share/a.txt"), null);
  assert.equal(parseFileUri("javascript:alert(1)"), null);
  assert.equal(parseFileUri("https://example.com/a.md"), null);

  const malformed = parseFileUri("file:///C:/repo/100%ZZ.md");
  assert.equal(malformed?.localPath, "C:\\repo\\100%ZZ.md");
  assert.equal(malformed?.shortLabel, "100%ZZ.md");
});

test("fileLinkDisplayLabel：自定义短标签保留，原始 URI 或完整路径收成短标签", () => {
  const parsed = parseFileUri("file:///C:/Users/demo/My%20Docs/notes%201.md#L5");
  assert.equal(fileLinkDisplayLabel("设计说明", parsed), "设计说明");
  assert.equal(fileLinkDisplayLabel("notes%201.md", parsed), "notes 1.md");
  assert.equal(fileLinkDisplayLabel("100%完成", parsed), "100%完成");
  assert.equal(fileLinkDisplayLabel("file:///C:/Users/demo/My%20Docs/notes%201.md", parsed), "notes 1.md#L5");
  assert.equal(fileLinkDisplayLabel("C:/Users/demo/My%20Docs/notes%201.md", parsed), "notes 1.md#L5");
});

test("renderMarkdown：渲染 [label](file:///)、<file:///>、裸 file:///，保留行内 code 与拒绝不安全协议", () => {
  withFakeDom(() => {
    const md = [
      "看 [短标签](file:///C:/ws/sub%20dir/a%201.md#L10) 与 [file:///D:/ext/b%202.md](file:///D:/ext/b%202.md)。",
      "裸链接：file:///D:/ext/c%203.md，还有 <file:///D:/ext/d%204.md>。",
      "代码 `file:///D:/ext/code%20only.md` 与 [坏链接](javascript:alert(1))。",
    ].join("\n\n");
    const frag = renderMarkdown(md);
    const links = findAll(frag, (n) => n.tagName === "A");
    assert.equal(links.length, 4);

    assert.equal(links[0].textContent, "短标签");
    assert.equal(links[0].dataset.filePath, "C:\\ws\\sub dir\\a 1.md");
    assert.equal(links[0].title, "C:\\ws\\sub dir\\a 1.md");
    assert.ok(links[0].className.includes("md-file-link"));

    assert.equal(links[1].textContent, "b 2.md");
    assert.equal(links[1].dataset.filePath, "D:\\ext\\b 2.md");

    assert.equal(links[2].textContent, "c 3.md");
    assert.equal(links[2].dataset.filePath, "D:\\ext\\c 3.md");

    assert.equal(links[3].textContent, "d 4.md");
    assert.equal(links[3].dataset.filePath, "D:\\ext\\d 4.md");

    // 行内 code 不被拆成链接；javascript: 仍保持纯文本
    const codes = findAll(frag, (n) => n.tagName === "CODE");
    assert.equal(codes.length, 1);
    assert.equal(codes[0].textContent, "file:///D:/ext/code%20only.md");
    assert.ok(frag.textContent.includes("[坏链接](javascript:alert(1))"));
  });
});

test("renderInline：裸链接不吞掉末尾中英文标点", () => {
  withFakeDom(() => {
    const p = globalThis.document.createElement("p");
    renderInline("见 file:///C:/ws/my%20file.md。", p);
    const links = findAll(p, (n) => n.tagName === "A");
    assert.equal(links.length, 1);
    assert.equal(links[0].textContent, "my file.md");
    assert.equal(links[0].dataset.filePath, "C:\\ws\\my file.md");
    assert.equal(p.textContent, "见 my file.md。");
  });
});
