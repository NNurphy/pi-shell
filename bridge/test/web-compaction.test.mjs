import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createTranscript } from "../../web/src/stream.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const webSrcDir = path.join(repoRoot, "web", "src");

test("all web/src/*.js pass ES module syntax check", () => {
  const files = fs.readdirSync(webSrcDir).filter((f) => f.endsWith(".js")).sort();
  assert.ok(files.length > 0, "expected web/src/*.js files");
  for (const file of files) {
    const full = path.join(webSrcDir, file);
    const code = fs.readFileSync(full, "utf8");
    execFileSync(process.execPath, ["--input-type=module", "--check"], {
      input: code,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
});

test("createTranscript handles compaction_start and compaction_end (normal)", () => {
  const t = createTranscript();
  const s1 = t.apply({ type: "compaction_start", reason: "manual" });
  assert.equal(s1.changed.length, 1);
  assert.equal(s1.changed[0].kind, "notice");
  assert.equal(s1.changed[0].compacting, true);
  assert.equal(s1.changed[0].text, "正在手动压缩上下文…");
  assert.equal(typeof s1.changed[0].startedAt, "number");

  const s2 = t.apply({ type: "compaction_start", reason: "overflow" });
  assert.equal(t.items.length, 1, "should reuse active compacting notice item");
  assert.equal(s2.changed[0].text, "上下文溢出，正在自动压缩…");

  const e = t.apply({ type: "compaction_end", aborted: false });
  assert.equal(e.changed.length, 1);
  assert.equal(e.changed[0].compacting, false);
  assert.equal(e.changed[0].text, "上下文压缩完成");
  assert.equal(t.items.length, 1);
});

test("createTranscript handles compaction_end (aborted)", () => {
  const t = createTranscript();
  t.apply({ type: "compaction_start" });
  assert.equal(t.items[0].text, "正在自动压缩上下文…");

  const e = t.apply({ type: "compaction_end", aborted: true });
  assert.equal(e.changed.length, 1);
  assert.equal(e.changed[0].compacting, false);
  assert.equal(e.changed[0].text, "已中止上下文压缩");
});

test("createTranscript handles compaction_end (error)", () => {
  const t = createTranscript();
  t.apply({ type: "compaction_start", reason: "threshold" });
  assert.equal(t.items[0].text, "正在自动压缩上下文…");

  const e = t.apply({ type: "compaction_end", errorMessage: "磁盘已满" });
  assert.equal(e.changed.length, 1);
  assert.equal(e.changed[0].compacting, false);
  assert.equal(e.changed[0].text, "上下文压缩失败：磁盘已满");
});

test("column.js fixes Issue #7 bare extProvider identifier and wires compacting/abort", () => {
  const src = fs.readFileSync(path.join(webSrcDir, "column.js"), "utf8");
  assert.doesNotMatch(src, /\bconst\s+extProvider\b/, "column.js must not declare bare `const extProvider`");
  assert.match(src, /\bconst\s+noSteer\s*=\s*isAgyModel\(/);
  assert.match(src, /const\s+isBusyState\s*=\s*\(st\s*=\s*c\.state\)\s*=>\s*st\s*===\s*"streaming"\s*\|\|\s*st\s*===\s*"compacting"/);
  assert.match(src, /el\.abort\.disabled\s*=\s*!abortable/);
  assert.match(src, /el\.form\.dataset\.streaming\s*=\s*abortable\s*\?\s*"true"\s*:\s*"false"/);
  assert.match(src, /el\.form\.dataset\.compacting\s*=\s*compacting\s*\?\s*"true"\s*:\s*"false"/);
  assert.match(src, /data\?\.state\?\.isCompacting\s*\?\s*"compacting"/);
  assert.match(src, /frame\.type\s*===\s*"compaction_start"/);
  assert.match(src, /frame\.type\s*===\s*"compaction_end"/);
  assert.match(src, /COMPACTING/);
  assert.match(src, /已发送中止压缩请求/);
});

test("main.js and style.css handle compacting state", () => {
  const mainSrc = fs.readFileSync(path.join(webSrcDir, "main.js"), "utf8");
  assert.match(mainSrc, /compacting:\s*"正在压缩上下文"/);
  assert.match(mainSrc, /压缩中 \$\{fmtElapsed\(active\.streamStartedAt\)\}/);
  assert.match(mainSrc, /压缩中 \$\{fmtElapsed\(col\.streamStartedAt\)\}/);
  assert.match(mainSrc, /col\.state\s*===\s*"streaming"\s*\|\|\s*col\.state\s*===\s*"compacting"/);
  assert.match(mainSrc, /activeColumn\(\)\?\.state\s*!==\s*"streaming"\s*&&\s*activeColumn\(\)\?\.state\s*!==\s*"compacting"/);

  const cssSrc = fs.readFileSync(path.join(webSrcDir, "style.css"), "utf8");
  assert.match(cssSrc, /\.state\[data-state="compacting"\]\s*\{/);
  assert.match(cssSrc, /\.state\[data-state="compacting"\]::before\s*\{/);
});
