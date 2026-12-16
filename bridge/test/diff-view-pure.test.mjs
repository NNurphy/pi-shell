// v2.1 单测：前端 diff-view.js 的 unified diff 解析与未跟踪新文件合并（零 DOM）
import test from "node:test";
import assert from "node:assert/strict";
import { parseUnifiedPatch, buildDiffEntries } from "../../web/src/diff-view.js";

const SAMPLE_PATCH = [
  "diff --git a/src/app.js b/src/app.js",
  "index 1111111..2222222 100644",
  "--- a/src/app.js",
  "+++ b/src/app.js",
  "@@ -10,3 +10,4 @@ function boot() {",
  "   const a = 1;",
  "-  const b = 2;",
  "+  const b = 3;",
  "+  const c = 4;",
  "diff --git a/old.txt b/old.txt",
  "deleted file mode 100644",
  "index 3333333..0000000",
  "--- a/old.txt",
  "+++ /dev/null",
  "@@ -1,1 +0,0 @@",
  "-goodbye",
].join("\n");

test("parseUnifiedPatch：正确拆出文件、增删统计与双栏行号", () => {
  const files = parseUnifiedPatch(SAMPLE_PATCH);
  assert.equal(files.length, 2);

  assert.equal(files[0].path, "src/app.js");
  assert.equal(files[0].kind, "M");
  assert.equal(files[0].additions, 2);
  assert.equal(files[0].deletions, 1);
  assert.deepEqual(
    files[0].rows.map((r) => [r.type, r.oldNo, r.newNo, r.sig, r.text]),
    [
      ["hunk", "…", "…", "", "@@ -10,3 +10,4 @@ function boot() {"],
      ["ctx", 10, 10, " ", "  const a = 1;"],
      ["del", 11, "", "−", "  const b = 2;"],
      ["add", "", 11, "+", "  const b = 3;"],
      ["add", "", 12, "+", "  const c = 4;"],
    ],
  );

  assert.equal(files[1].path, "old.txt");
  assert.equal(files[1].kind, "D");
  assert.equal(files[1].deletions, 1);
});

test("buildDiffEntries：合并 untracked 新文件正文预览、二进制与超限占位", () => {
  const entries = buildDiffEntries({
    patch: SAMPLE_PATCH,
    untracked: [
      { path: "new.js", content: "const x = 1;\nexport default x;", bytes: 30, binary: false, truncated: false },
      { path: "img.png", content: null, bytes: 1200, binary: true, truncated: false },
      { path: "huge.log", content: null, bytes: 999999, binary: false, truncated: true },
    ],
    status: [
      { code: " M", path: "src/app.js" },
      { code: " D", path: "old.txt" },
      { code: "??", path: "new.js" },
      { code: "??", path: "img.png" },
      { code: "??", path: "huge.log" },
    ],
  });

  assert.equal(entries.length, 5);
  const newFile = entries.find((e) => e.path === "new.js");
  assert.equal(newFile.kind, "U");
  assert.equal(newFile.additions, 2);
  assert.equal(newFile.rows[1].newNo, 1);
  assert.equal(newFile.rows[2].text, "export default x;");

  const binFile = entries.find((e) => e.path === "img.png");
  assert.equal(binFile.kind, "U");
  assert.match(binFile.rows[0].text, /二进制新文件/);

  const hugeFile = entries.find((e) => e.path === "huge.log");
  assert.match(hugeFile.rows[0].text, /已跳过全文预览/);
});
