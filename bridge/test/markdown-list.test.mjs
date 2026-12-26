// Markdown 有序/无序列表连续性、缩进子块、start 属性与递归安全单测（无网络、无端口）
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown } from "../../web/src/markdown.js";

function withFakeDom(fn, { withSetAttribute = false } = {}) {
  const prev = globalThis.document;
  const makeNode = (tag) => {
    const attrs = new Map();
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
    if (withSetAttribute) {
      node.setAttribute = (k, v) => attrs.set(k, String(v));
      node.getAttribute = (k) => (attrs.has(k) ? attrs.get(k) : null);
    }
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

const directTags = (node, tag) => node.childNodes.filter((c) => c.tagName === tag.toUpperCase());

function findAll(node, pred, out = []) {
  if (pred(node)) out.push(node);
  for (const c of node.childNodes || []) findAll(c, pred, out);
  return out;
}

test("紧凑有序列表：单个 <ol>、3 个紧凑 <li>、不强加 start", () => {
  withFakeDom(() => {
    const frag = renderMarkdown("1. a\n2. b\n3. c");
    const ols = directTags(frag, "ol");
    assert.equal(ols.length, 1);
    assert.equal(ols[0].className, "md-ol");
    assert.equal(ols[0].dataset.role, "ol");
    assert.equal(ols[0].start, undefined);

    const lis = directTags(ols[0], "li");
    assert.equal(lis.length, 3);
    assert.deepEqual(lis.map((li) => li.textContent), ["a", "b", "c"]);
    // 紧凑单行项不额外包 <p>
    assert.equal(directTags(lis[0], "p").length, 0);
  });
});

test("松散有序列表（项间有空行）：仍合并为单个 <ol>", () => {
  withFakeDom(() => {
    const frag = renderMarkdown("1. a\n\n2. b\n\n3. c");
    const ols = directTags(frag, "ol");
    assert.equal(ols.length, 1);
    const lis = directTags(ols[0], "li");
    assert.equal(lis.length, 3);
    assert.deepEqual(lis.map((li) => li.textContent), ["a", "b", "c"]);
  });
});

test("有序列表带缩进无序子项：单个 <ol> 含 3 个 <li>，各自嵌套 <ul>", () => {
  withFakeDom(() => {
    const md = [
      "1. **A**",
      "   - sub1",
      "   - sub2",
      "2. **B**",
      "   - sub3",
      "3. **C**",
      "   - sub4",
    ].join("\n");
    const frag = renderMarkdown(md);
    const ols = directTags(frag, "ol");
    assert.equal(ols.length, 1);
    const lis = directTags(ols[0], "li");
    assert.equal(lis.length, 3);

    // 每项首行紧凑内联，紧跟嵌套 <ul>
    const expected = [
      { title: "A", subs: ["sub1", "sub2"] },
      { title: "B", subs: ["sub3"] },
      { title: "C", subs: ["sub4"] },
    ];
    for (let idx = 0; idx < expected.length; idx++) {
      assert.equal(directTags(lis[idx], "p").length, 0);
      assert.equal(directTags(lis[idx], "strong")[0].textContent, expected[idx].title);
      const uls = directTags(lis[idx], "ul");
      assert.equal(uls.length, 1);
      assert.equal(uls[0].dataset.role, "ul");
      const subLis = directTags(uls[0], "li");
      assert.deepEqual(subLis.map((x) => x.textContent), expected[idx].subs);
    }
  });
});

test("有序列表嵌套有序子列表（含项间空行与 tab 缩进）", () => {
  withFakeDom(() => {
    const md = [
      "1. A",
      "   1. sub1",
      "   2. sub2",
      "",
      "2. B",
      "\t3. resume",
      "\t4. next",
    ].join("\n");
    const frag = renderMarkdown(md);
    const ols = directTags(frag, "ol");
    assert.equal(ols.length, 1);
    const lis = directTags(ols[0], "li");
    assert.equal(lis.length, 2);

    const subOl1 = directTags(lis[0], "ol")[0];
    assert.ok(subOl1);
    assert.equal(subOl1.start, undefined);
    assert.deepEqual(directTags(subOl1, "li").map((x) => x.textContent), ["sub1", "sub2"]);

    const subOl2 = directTags(lis[1], "ol")[0];
    assert.ok(subOl2);
    assert.equal(subOl2.start, 3);
    assert.deepEqual(directTags(subOl2, "li").map((x) => x.textContent), ["resume", "next"]);
  });
});

test("被段落或标题打断后续接的有序列表：第二段 <ol> 保留 start 属性", () => {
  withFakeDom(() => {
    const md = [
      "1. A",
      "",
      "Some paragraph",
      "",
      "2. B",
      "3. C",
      "",
      "### Heading",
      "",
      "4. D",
    ].join("\n");
    const frag = renderMarkdown(md);
    const ols = directTags(frag, "ol");
    assert.equal(ols.length, 3);
    assert.equal(ols[0].start, undefined);
    assert.equal(ols[1].start, 2);
    assert.equal(ols[1].getAttribute("start"), "2");
    assert.deepEqual(directTags(ols[1], "li").map((x) => x.textContent), ["B", "C"]);
    assert.equal(ols[2].start, 4);
    assert.equal(ols[2].getAttribute("start"), "4");
    assert.deepEqual(directTags(ols[2], "li").map((x) => x.textContent), ["D"]);
  }, { withSetAttribute: true });
});

test("有序列表项内包含缩进围栏代码块（含空行）", () => {
  withFakeDom(() => {
    const md = [
      "1. 运行测试：",
      "   ```js",
      "   const a = 1;",
      "",
      "   console.log(a);",
      "   ```",
      "2. 完成",
    ].join("\n");
    const frag = renderMarkdown(md);
    const ols = directTags(frag, "ol");
    assert.equal(ols.length, 1);
    const lis = directTags(ols[0], "li");
    assert.equal(lis.length, 2);

    const blocks = findAll(lis[0], (n) => n.dataset?.role === "code-block");
    assert.equal(blocks.length, 1);
    const code = findAll(blocks[0], (n) => n.tagName === "CODE")[0];
    assert.equal(code.dataset.lang, "js");
    assert.equal(code.textContent, "const a = 1;\n\nconsole.log(a);");
    assert.equal(lis[1].textContent, "完成");
  });
});

test("无序列表：支持 -/*/+, 空行连续性与嵌套子项", () => {
  withFakeDom(() => {
    const md = [
      "- one",
      "",
      "* two",
      "  + subA",
      "  + subB",
      "",
      "+ three",
    ].join("\n");
    const frag = renderMarkdown(md);
    const uls = directTags(frag, "ul");
    assert.equal(uls.length, 1);
    const lis = directTags(uls[0], "li");
    assert.equal(lis.length, 3);
    assert.equal(lis[0].textContent, "one");
    const subUl = directTags(lis[1], "ul")[0];
    assert.ok(subUl);
    assert.deepEqual(directTags(subUl, "li").map((x) => x.textContent), ["subA", "subB"]);
    assert.equal(lis[2].textContent, "three");
  });
});

test("列表项含多段续行与分隔线不被误判为列表", () => {
  withFakeDom(() => {
    const md = [
      "1. 第一段",
      "",
      "   第二段",
      "",
      "2. 另一项",
      "",
      "---",
      "",
      "***",
      "",
      "- - -",
    ].join("\n");
    const frag = renderMarkdown(md);
    const ols = directTags(frag, "ol");
    assert.equal(ols.length, 1);
    const lis = directTags(ols[0], "li");
    assert.equal(lis.length, 2);
    assert.deepEqual(directTags(lis[0], "p").map((p) => p.textContent), ["第一段", "第二段"]);
    assert.equal(directTags(frag, "ul").length, 0);
  });
});

test("同级有序与无序紧邻时不错误合并", () => {
  withFakeDom(() => {
    const frag = renderMarkdown("1. A\n2. B\n- X\n- Y");
    assert.equal(directTags(frag, "ol").length, 1);
    assert.equal(directTags(frag, "ul").length, 1);
    assert.equal(directTags(directTags(frag, "ol")[0], "li").length, 2);
    assert.equal(directTags(directTags(frag, "ul")[0], "li").length, 2);
  });
});

test("超深嵌套列表受递归上限保护，不爆栈", () => {
  withFakeDom(() => {
    const lines = [];
    for (let d = 0; d < 20; d++) lines.push(`${"  ".repeat(d)}- level ${d}`);
    const frag = renderMarkdown(lines.join("\n"));
    const allLis = findAll(frag, (n) => n.tagName === "LI");
    assert.ok(allLis.length >= 8);
    assert.ok(frag.textContent.includes("level 19"));
  });
});

test("列表中保留 start=0 起始编号且紧接段落会打断成列表", () => {
  withFakeDom(() => {
    const md = "Intro\n0. zero\n1. one";
    const frag = renderMarkdown(md);
    assert.equal(directTags(frag, "p")[0].textContent, "Intro");
    const ols = directTags(frag, "ol");
    assert.equal(ols.length, 1);
    assert.equal(ols[0].start, 0);
    assert.deepEqual(directTags(ols[0], "li").map((x) => x.textContent), ["zero", "one"]);
  });
});
