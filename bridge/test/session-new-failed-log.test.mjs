// #74 单测：POST /api/session/new 失败必须留结构化日志（session_new_failed）
//
// 为什么：前端「点新建会话没反应」时，桥侧以前**一条痕迹都没有**（只有成功时的
// session_created）。400/403/409/503 全在用户机器上发生过，但事后无法归因。
// 本套件用真桥 + 假 pi（不 spawn 真 pi、不碰真实会话目录），只验：
//   1) 400 目录不存在 → 响应非 2xx，日志出现 session_new_failed，字段含 client/cwd/code/status/ms；
//   2) 成功路径不写 session_new_failed（保持现状，不噪声）；
//   3) 合法目录 → 200（对照组，证明日志不是无差别打印）。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { apiFor, cleanupFixture, createFixture, makeProject, startBridge, stopBridge } from "./support/bridge-harness.mjs";

const FIXTURES = [];

test.after(async () => {
  for (const fixture of FIXTURES.splice(0)) await cleanupFixture(fixture);
});

function logText(fixture) {
  try {
    return fs.readFileSync(fixture.logFile, "utf8");
  } catch {
    return "";
  }
}

function failedLines(text) {
  return text.split(/\r?\n/).filter((line) => line.includes("session_new_failed"));
}

test("session_new_failed：400 目录不存在 → 非 2xx + 结构化日志（client/cwd/code/status/ms）", async () => {
  const fixture = createFixture("pi-shell-new-failed");
  FIXTURES.push(fixture);
  const projectDir = makeProject(fixture, "proj-a");
  const bridge = await startBridge(fixture, { portBase: 8350, initialCwd: projectDir });
  try {
    assert.equal(bridge.ready.ok, true, `桥未就绪：${bridge.stderr()}`);
    const api = apiFor(bridge.port);
    const missing = path.join(fixture.root, "definitely-not-a-dir");
    const res = await api("/api/session/new", { method: "POST", body: { cwd: missing }, client: "col-test" });
    assert.ok(res.status >= 400 && res.status < 500, `期望 4xx，实际 ${res.status} ${res.text}`);
    assert.equal(res.json?.error?.code, "BAD_REQUEST");

    const lines = failedLines(logText(fixture));
    assert.equal(lines.length, 1, `session_new_failed 应恰好 1 条，实际 ${lines.length}`);
    const line = lines[0];
    assert.match(line, /\|warn\|session_new_failed\|/);
    assert.match(line, /code=BAD_REQUEST/);
    assert.match(line, /status=400/);
    assert.match(line, /client=col-test/);
    assert.match(line, /cwd=/);
    assert.match(line, /ms=\d+/);
    // 不得把请求体/正文写进日志（诊断只要元数据）
    assert.doesNotMatch(line, /definitely-not-a-dir/, "目录原文（用户输入）不进日志，只要 cwd 字段值");
  } finally {
    await stopBridge(bridge.child);
  }
});

test("成功路径不写 session_new_failed（合法目录 → 200）", async () => {
  const fixture = createFixture("pi-shell-new-ok");
  FIXTURES.push(fixture);
  const projectDir = makeProject(fixture, "proj-b");
  const bridge = await startBridge(fixture, { portBase: 8370, initialCwd: projectDir });
  try {
    assert.equal(bridge.ready.ok, true, `桥未就绪：${bridge.stderr()}`);
    const api = apiFor(bridge.port);
    const res = await api("/api/session/new", { method: "POST", body: { cwd: projectDir }, client: "col-ok" });
    assert.equal(res.status, 200, `期望 200，实际 ${res.status} ${res.text}`);
    assert.equal(res.json?.ok === true || typeof res.json?.cwd === "string", true);
    assert.equal(failedLines(logText(fixture)).length, 0, "成功路径不许写 session_new_failed");
    assert.match(logText(fixture), /session_created/, "成功路径仍保留 session_created");
  } finally {
    await stopBridge(bridge.child);
  }
});
