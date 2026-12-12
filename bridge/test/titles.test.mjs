// #49 会话自定义标题单测
//
// 覆盖（任务卡 v17-backend §1）：
//   1) TitleStore 单元：增 / 改 / 清空恢复默认 / 原子写 / 重启重载 / 120 字上限 / 损坏 JSON 安全降级
//   2) 键口径：与 origins/sessions 的 sidecar 键一致（统一 '/'、去 './'、Windows 大小写无关）
//   3) 桥接口：POST|PATCH /api/sessions/title 的 200 / 400 / 403 / 404；GET /api/sessions 的
//      customTitle / defaultTitle / title 三字段；删除会话后 sidecar 记录被清理
//   4) 重命名不依赖「会话是否已附着引擎」（未打开的会话也能改名）

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { TitleStore, TITLE_MAX_CHARS, normalizeKey, sessionKeyFor } from "../src/titles.mjs";
import {
  apiFor,
  cleanupFixture,
  createFixture,
  makeProject,
  makeSession,
  startBridge,
  stopBridge,
} from "./support/bridge-harness.mjs";

const TMP = [];
async function tmpDir(name) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `pi-shell-titles-${name}-`));
  TMP.push(dir);
  return dir;
}

test.after(async () => {
  for (const dir of TMP.splice(0)) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
});

// ---------- 单元：键口径 ----------

test("normalizeKey / sessionKeyFor：统一 '/'、去 './'、带根名前缀、Windows 大小写无关", () => {
  assert.equal(normalizeKey(".\\sessions\\cwd-a\\s1.jsonl"), "sessions/cwd-a/s1.jsonl");
  const roots = [{ root: path.resolve("/tmp/x/sessions"), prefix: "sessions" }];
  const key = sessionKeyFor(path.resolve("/tmp/x/sessions/cwd-a/s1.jsonl"), roots);
  assert.equal(key, "sessions/cwd-a/s1.jsonl");
  if (process.platform === "win32") {
    const upper = sessionKeyFor(path.resolve("/tmp/X/SESSIONS/cwd-a/S1.jsonl"), roots);
    assert.equal(upper, "sessions/cwd-a/S1.jsonl", "Windows 盘符/目录大小写不影响命中");
  }
  // 不在任何根下 → 归一后的绝对路径（调用方应先做白名单校验）
  assert.equal(sessionKeyFor(path.resolve("/other/s1.jsonl"), roots), normalizeKey(path.resolve("/other/s1.jsonl")));
});

// ---------- 单元：TitleStore ----------

test("TitleStore：增 / 改 / 清空恢复默认 / 删除 / all", async () => {
  const dir = await tmpDir("crud");
  const filePath = path.join(dir, "sessions-titles.json");
  const logs = [];
  const store = new TitleStore({ filePath, log: (level, event) => logs.push([level, event]) }).loadSync();

  assert.equal(store.get("sessions/cwd-a/s1.jsonl"), null, "未命名 → null");
  assert.equal(store.set("sessions/cwd-a/s1.jsonl", "  我的会话  "), true);
  assert.equal(store.get("sessions/cwd-a/s1.jsonl"), "我的会话", "trim 后存储");
  assert.equal(store.set("sessions/cwd-a/s1.jsonl", "我的会话"), false, "内容未变 → 不落盘");
  assert.equal(store.set("sessions/cwd-a/s1.jsonl", "改名了"), true);
  assert.equal(store.get("./sessions/cwd-a/s1.jsonl"), "改名了", "键归一后仍命中（前导 ./）");
  assert.equal(store.set("sessions/cwd-a/s1.jsonl", "   "), true, "空串 = 删除记录（恢复默认）");
  assert.equal(store.get("sessions/cwd-a/s1.jsonl"), null);
  assert.equal(store.delete("sessions/cwd-a/s1.jsonl"), false, "已不存在 → 删除返回 false");

  store.set("sessions/cwd-a/s2.jsonl", "第二个");
  assert.deepEqual(Object.keys(store.all()), ["sessions/cwd-a/s2.jsonl"]);
  assert.equal(logs.length, 0, "正常路径不产生 warn");
});

test("TitleStore：120 字上限（超出抛 BAD_REQUEST，正好 120 通过）", async () => {
  const dir = await tmpDir("limit");
  const store = new TitleStore({ filePath: path.join(dir, "t.json") }).loadSync();
  assert.equal(TITLE_MAX_CHARS, 120);
  assert.equal(store.set("sessions/a.jsonl", "x".repeat(120)), true);
  assert.equal(store.get("sessions/a.jsonl").length, 120);
  assert.throws(() => store.set("sessions/b.jsonl", "x".repeat(121)), (err) => err.code === "BAD_REQUEST");
  assert.throws(() => store.set("sessions/c.jsonl", 123), (err) => err.code === "BAD_REQUEST");
});

test("TitleStore：原子写（无 .tmp 残留、JSON 合法）+ 重启重载 + 损坏 JSON 安全降级", async () => {
  const dir = await tmpDir("atomic");
  const filePath = path.join(dir, "sessions-titles.json");
  const store = new TitleStore({ filePath }).loadSync();
  store.set("sessions/cwd-a/s1.jsonl", "原子写");
  await store.flush();

  const text = await fsp.readFile(filePath, "utf8");
  const doc = JSON.parse(text);
  assert.equal(doc["sessions/cwd-a/s1.jsonl"].title, "原子写");
  assert.match(doc["sessions/cwd-a/s1.jsonl"].updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(
    (await fsp.readdir(dir)).filter((name) => name.includes(".tmp")),
    [],
    "原子写不留下临时文件",
  );

  // 重启重载：新实例从磁盘读回
  const reloaded = new TitleStore({ filePath }).loadSync();
  assert.equal(reloaded.get("sessions/cwd-a/s1.jsonl"), "原子写");
  assert.equal(reloaded.size, 1);
  // reload() 从磁盘覆盖内存
  const store2 = new TitleStore({ filePath }).loadSync();
  store2.set("sessions/cwd-a/s9.jsonl", "临时");
  assert.equal(store2.size, 2);
  store2.reload();
  assert.equal(store2.size, 1, "reload 丢掉未落盘的修改（以磁盘为准）");

  // 损坏 JSON → 空表 + warn，不抛
  await fsp.writeFile(filePath, "{ 这不是 JSON", "utf8");
  const warnings = [];
  const broken = new TitleStore({ filePath, log: (level, event) => warnings.push([level, event]) }).loadSync();
  assert.equal(broken.size, 0);
  assert.equal(broken.get("sessions/cwd-a/s1.jsonl"), null);
  assert.deepEqual(warnings, [["warn", "titles_load_failed"]], "坏文件只告警一次");
  // 坏文件不删（人工可捞），但下一次写入会原子覆盖成合法 JSON
  broken.set("sessions/cwd-a/s2.jsonl", "修复后");
  await broken.flush();
  assert.equal(JSON.parse(await fsp.readFile(filePath, "utf8"))["sessions/cwd-a/s2.jsonl"].title, "修复后");
});

// ---------- 桥接口 ----------

let fixture = null;
let bridge = null;
let api = null;
let session = null;
let projA = null;

test.before(async () => {
  fixture = createFixture("pi-shell-titles");
  projA = makeProject(fixture, "proj-a");
  session = makeSession(fixture, { cwd: projA, sessionId: "sess-title", prompt: "帮我做标题功能" });
  bridge = await startBridge(fixture, { portBase: 8090 });
  assert.ok(bridge.ready.ok, `桥未就绪 state=${bridge.ready.state}：${bridge.stderr().slice(0, 500)}`);
  api = apiFor(bridge.port);
});

test.after(async () => {
  await stopBridge(bridge?.child);
  await cleanupFixture(fixture);
});

const listSessions = async () => {
  const res = await api("/api/sessions?include=test");
  assert.equal(res.status, 200, `GET /api/sessions 应 200：${res.text.slice(0, 300)}`);
  const sessions = (res.json?.groups ?? []).flatMap((group) => group.sessions ?? []);
  return sessions;
};

test("GET /api/sessions：customTitle=null 且 title 与自动摘要字节一致（零破坏旧字段）", async () => {
  const sessions = await listSessions();
  const hit = sessions.find((item) => item.id === "sess-title");
  assert.ok(hit, "夹具会话应出现在列表里");
  assert.equal(hit.customTitle, null);
  assert.equal(hit.defaultTitle, "帮我做标题功能");
  assert.equal(hit.title, "帮我做标题功能", "无自定义标题时 title 仍是自动摘要");
});

test("POST /api/sessions/title：设置 → 三字段正确；PATCH 清空恢复默认；越界/缺参/超长校验", async () => {
  // 1) 设置（会话未附着任何引擎也能生效）
  const set = await api("/api/sessions/title", { method: "POST", body: { file: session.file, title: "我的标题" } });
  assert.equal(set.status, 200, `设置标题应 200：${set.text.slice(0, 300)}`);
  assert.deepEqual(set.json, {
    ok: true,
    file: fs.realpathSync(session.file),
    customTitle: "我的标题",
    defaultTitle: "帮我做标题功能",
    title: "我的标题",
  });

  const listed = (await listSessions()).find((item) => item.id === "sess-title");
  assert.equal(listed.customTitle, "我的标题");
  assert.equal(listed.defaultTitle, "帮我做标题功能");
  assert.equal(listed.title, "我的标题", "有自定义标题时 title 优先显示自定义");

  // 2) sidecar 键与 SessionIndex 的 fileRelPath 同构
  const doc = JSON.parse(await fsp.readFile(fixture.titlesFile, "utf8"));
  assert.equal(doc[session.relKey]?.title, "我的标题", `sidecar 键应为 ${session.relKey}：${JSON.stringify(doc)}`);

  // 3) PATCH 空串 → 恢复默认
  const cleared = await api("/api/sessions/title", { method: "PATCH", body: { file: session.file, title: "   " } });
  assert.equal(cleared.status, 200, `清空标题应 200：${cleared.text.slice(0, 300)}`);
  assert.equal(cleared.json.customTitle, null);
  assert.equal(cleared.json.title, "帮我做标题功能");
  const afterClear = JSON.parse(await fsp.readFile(fixture.titlesFile, "utf8"));
  assert.equal(afterClear[session.relKey], undefined, "清空 = 删除记录（sidecar 不留空标题）");

  // 4) 超长 → 400
  const tooLong = await api("/api/sessions/title", { method: "POST", body: { file: session.file, title: "x".repeat(121) } });
  assert.equal(tooLong.status, 400, `超 120 字应 400：${tooLong.text.slice(0, 300)}`);
  assert.equal(tooLong.json?.error?.code, "BAD_REQUEST");

  // 5) 缺 file / 缺 title → 400
  assert.equal((await api("/api/sessions/title", { method: "POST", body: { title: "x" } })).status, 400);
  assert.equal((await api("/api/sessions/title", { method: "POST", body: { file: session.file } })).status, 400);

  // 6) 不存在的文件 → 404
  const missing = await api("/api/sessions/title", {
    method: "POST",
    body: { file: path.join(path.dirname(session.file), "nope.jsonl"), title: "x" },
  });
  assert.equal(missing.status, 404, `不存在应 404：${missing.text.slice(0, 300)}`);
  assert.equal(missing.json?.error?.code, "NOT_FOUND");

  // 7) 会话根之外 → 403（不许拿标题接口当任意文件探针）
  const outside = path.join(fixture.home, "outside.jsonl");
  await fsp.writeFile(outside, "{}\n", "utf8");
  const forbidden = await api("/api/sessions/title", { method: "POST", body: { file: outside, title: "x" } });
  assert.equal(forbidden.status, 403, `越界应 403：${forbidden.text.slice(0, 300)}`);
  assert.equal(forbidden.json?.error?.code, "FORBIDDEN");
});

test("删除会话 → 标题 sidecar 记录同步清理", async () => {
  const extra = makeSession(fixture, { cwd: projA, sessionId: "sess-del", prompt: "要删掉我" });
  const set = await api("/api/sessions/title", { method: "POST", body: { file: extra.file, title: "待删标题" } });
  assert.equal(set.status, 200);
  let doc = JSON.parse(await fsp.readFile(fixture.titlesFile, "utf8"));
  assert.equal(doc[extra.relKey]?.title, "待删标题");

  const del = await api(`/api/session?path=${encodeURIComponent(extra.file)}`, { method: "DELETE" });
  assert.equal(del.status, 200, `删除会话应 200：${del.text.slice(0, 300)}`);
  assert.equal(fs.existsSync(extra.file), false, "会话文件已被移走");

  doc = JSON.parse(await fsp.readFile(fixture.titlesFile, "utf8"));
  assert.equal(doc[extra.relKey], undefined, "删除会话后孤立的标题记录被清理");
});

test("重启桥后自定义标题仍在（sidecar 持久化 + loadSync 重载）", async () => {
  await api("/api/sessions/title", { method: "POST", body: { file: session.file, title: "跨重启标题" } });
  await stopBridge(bridge.child);
  bridge = await startBridge(fixture, { port: bridge.port });
  assert.ok(bridge.ready.ok, `重启后桥未就绪：${bridge.stderr().slice(0, 500)}`);
  api = apiFor(bridge.port);
  const hit = (await listSessions()).find((item) => item.id === "sess-title");
  assert.equal(hit?.customTitle, "跨重启标题");
  assert.equal(hit?.title, "跨重启标题");
});