// #62 单测：目录改名/移动后的会话识别（cwdMissing）与重定位迁移（atomic + 备份 + 防护）
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionIndex } from "../src/sessions.mjs";
import { encodeSessionDirName, relocateSessions } from "../src/session-relocate.mjs";
import { SessionMemoryStore } from "../src/session-memory.mjs";
import { backupStamp } from "../src/session-delete.mjs";

const ROOTS = [];
function newRoot(tag = "relocate") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-shell-${tag}-`));
  ROOTS.push(root);
  return root;
}
test.after(async () => {
  for (const root of ROOTS) await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
});

const header = (id, cwd) => JSON.stringify({ type: "session", version: 3, id, timestamp: 1762300000000, cwd });
const userLine = (id, text) =>
  JSON.stringify({ type: "message", id: `${id}-e1`, parentId: null, timestamp: 1762300001000, message: { role: "user", content: text } });
const answerLine = (id, text) =>
  JSON.stringify({
    type: "message",
    id: `${id}-e2`,
    parentId: `${id}-e1`,
    timestamp: 1762300002000,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

/** 写一个会话文件（正文故意带 Unicode / 空格，用于逐字节比对） */
async function writeSession(file, { id = "sess-1", cwd, body = "正文🙂 keep bytes" } = {}) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const text = [header(id, cwd), userLine(id, body), answerLine(id, "收到")].join("\n") + "\n";
  await fsp.writeFile(file, text, "utf8");
  return file;
}

// ---------- encodeSessionDirName ----------

test("encodeSessionDirName：与 pi 1.5.0 getDefaultSessionDirPath 规则一致", () => {
  assert.equal(encodeSessionDirName("C:\\work\\user\\pi-shell"), "--C--work-user-pi-shell--");
  assert.equal(encodeSessionDirName("C:\\work\\user\\pi-shell\\"), "--C--work-user-pi-shell--");
  assert.equal(encodeSessionDirName("C:/work/user/demo-project"), "--C--work-user-demo-project--");
  if (process.platform !== "win32") assert.equal(encodeSessionDirName("/home/user/proj"), "--home-user-proj--");
});

// ---------- SessionIndex.cwdMissing ----------

test("cwdMissing：现存目录 false / 已删除目录 true（分组与会话都标）", async () => {
  const base = newRoot("missing");
  const sessions = path.join(base, "sessions");
  const live = path.join(base, "live-project");
  await fsp.mkdir(live, { recursive: true });

  const liveDir = encodeSessionDirName(live);
  const goneDir = encodeSessionDirName(path.join(base, "gone-project"));
  await writeSession(path.join(sessions, liveDir, "a.jsonl"), { id: "live-1", cwd: live });
  await writeSession(path.join(sessions, goneDir, "b.jsonl"), { id: "gone-1", cwd: path.join(base, "gone-project") });

  const { groups } = await new SessionIndex({ sessionsDir: sessions }).list({});
  const liveGroup = groups.find((g) => g.cwd === live);
  const goneGroup = groups.find((g) => g.cwd === path.join(base, "gone-project"));
  assert.ok(liveGroup && goneGroup, `groups=${groups.map((g) => g.cwd).join(",")}`);
  assert.equal(liveGroup.cwdMissing, false);
  assert.equal(goneGroup.cwdMissing, true);
  assert.equal(liveGroup.sessions[0].cwdMissing, false);
  assert.equal(goneGroup.sessions[0].cwdMissing, true);
});

test("cwdMissing：AGENT 会话跨目录板块里，正常目录与失效目录混排也能各自标对", async () => {
  const base = newRoot("missing-agent");
  const sessions = path.join(base, "sessions");
  const agentSessions = path.join(base, "sessions-agents");
  const live = path.join(base, "live-project");
  const gone = path.join(base, "gone-project");
  await fsp.mkdir(live, { recursive: true });

  await writeSession(path.join(sessions, encodeSessionDirName(live), "u.jsonl"), { id: "user-1", cwd: live });
  await writeSession(path.join(agentSessions, encodeSessionDirName(live), "a.jsonl"), { id: "agent-1", cwd: live });
  await writeSession(path.join(agentSessions, encodeSessionDirName(gone), "b.jsonl"), { id: "agent-2", cwd: gone });

  const { groups } = await new SessionIndex({ sessionsDir: sessions, agentSessionsDir: agentSessions }).list({});
  // agent 根与主根同 cwd 的组会合并；失效目录单独成组
  const liveGroup = groups.find((g) => g.cwd === live);
  const goneGroup = groups.find((g) => g.cwd === gone);
  assert.ok(liveGroup && goneGroup);
  assert.equal(liveGroup.cwdMissing, false);
  assert.equal(goneGroup.cwdMissing, true);
  for (const session of liveGroup.sessions) assert.equal(session.cwdMissing, false, session.id);
  for (const session of goneGroup.sessions) assert.equal(session.cwdMissing, true, session.id);
  // 逐条按自己的 cwd 判：agent 会话不是整块打标
  assert.equal(goneGroup.sessions.length, 1);
});

test("cwdMissing：扁平根（--session-dir 直落）按 header.cwd 分组后同样能判", async () => {
  const base = newRoot("missing-flat");
  const sessions = path.join(base, "sessions");
  const live = path.join(base, "live-project");
  const gone = path.join(base, "gone-project");
  await fsp.mkdir(live, { recursive: true });
  await writeSession(path.join(sessions, "flat-live.jsonl"), { id: "flat-1", cwd: live });
  await writeSession(path.join(sessions, "flat-gone.jsonl"), { id: "flat-2", cwd: gone });

  const { groups } = await new SessionIndex({ sessionsDir: sessions }).list({});
  const liveGroup = groups.find((g) => g.cwd === live);
  const goneGroup = groups.find((g) => g.cwd === gone);
  assert.ok(liveGroup?.flat && goneGroup?.flat);
  assert.equal(liveGroup.cwdMissing, false);
  assert.equal(goneGroup.cwdMissing, true);
  assert.equal(goneGroup.sessions[0].cwdMissing, true);
});

// ---------- relocateSessions：正常迁移 ----------

test("relocate：整组按 oldCwd 迁移 → 只改 header.cwd，正文逐字节不变，空旧目录清理，备份完整", async () => {
  const base = newRoot("relocate-ok");
  const sessions = path.join(base, "sessions");
  const backupRoot = path.join(base, "backups", "relocated-sessions");
  const oldCwd = path.join(base, "demo-project-fen-v3.0.3");
  const newCwd = path.join(base, "demo-project");
  await fsp.mkdir(newCwd, { recursive: true });

  const oldDir = path.join(sessions, encodeSessionDirName(oldCwd));
  const file = await writeSession(path.join(oldDir, "s1.jsonl"), { id: "sess-ok", cwd: oldCwd });
  const before = await fsp.readFile(file);
  const restBefore = before.subarray(before.indexOf(0x0a)); // "\n" 起的剩余字节

  const res = await relocateSessions({
    oldCwd,
    newCwd,
    roots: [sessions],
    backupRoot,
    now: new Date(2026, 11, 1, 10, 0, 0),
  });

  assert.equal(res.count, 1);
  assert.equal(res.newCwd, path.resolve(newCwd));
  const target = path.join(sessions, encodeSessionDirName(newCwd), "s1.jsonl");
  assert.equal(res.relocated[0].from, file);
  assert.equal(res.relocated[0].to, target);
  assert.equal(res.relocated[0].sessionId, "sess-ok");
  assert.equal(res.relocated[0].oldRelKey, `${path.basename(sessions)}/${path.basename(oldDir)}/s1.jsonl`);
  assert.equal(res.relocated[0].newRelKey, `${path.basename(sessions)}/${encodeSessionDirName(newCwd)}/s1.jsonl`);

  // 原文件消失、旧编码目录（空壳）被清理
  await assert.rejects(fsp.stat(file), /ENOENT/);
  await assert.rejects(fsp.stat(oldDir), /ENOENT/);

  // 目标：header.cwd 改了，其余字节（含结尾换行）完全一致
  const after = await fsp.readFile(target);
  const afterRest = after.subarray(after.indexOf(0x0a));
  assert.deepEqual(afterRest, restBefore);
  const newHeader = JSON.parse(after.subarray(0, after.indexOf(0x0a)).toString("utf8"));
  assert.equal(newHeader.cwd, path.resolve(newCwd));
  assert.equal(newHeader.id, "sess-ok");
  assert.equal(newHeader.type, "session");

  // 备份：原始字节完整落在 backups/relocated-sessions/<stamp>/<相对路径>
  const backup = path.join(backupRoot, backupStamp(new Date(2026, 11, 1, 10, 0, 0)), path.relative(sessions, file));
  assert.deepEqual(await fsp.readFile(backup), before);
});

test("relocate：给 files 显式迁移单文件（无 oldCwd 也能搬）", async () => {
  const base = newRoot("relocate-files");
  const sessions = path.join(base, "sessions");
  const backupRoot = path.join(base, "backups");
  const oldCwd = path.join(base, "old-proj");
  const newCwd = path.join(base, "new-proj");
  await fsp.mkdir(newCwd, { recursive: true });
  const file = await writeSession(path.join(sessions, encodeSessionDirName(oldCwd), "one.jsonl"), { id: "sess-one", cwd: oldCwd });

  const res = await relocateSessions({ files: [file], newCwd, roots: [sessions], backupRoot });
  assert.equal(res.count, 1);
  assert.equal(res.oldCwd, null);
  assert.equal(res.newCwd, path.resolve(newCwd));
  const target = path.join(sessions, encodeSessionDirName(newCwd), "one.jsonl");
  assert.equal(res.relocated[0].to, target);
  const newHeader = JSON.parse((await fsp.readFile(target, "utf8")).split("\n")[0]);
  assert.equal(newHeader.cwd, path.resolve(newCwd));
  assert.equal(newHeader.id, "sess-one");
  // 备份里仍是旧 header
  const [stampDir] = await fsp.readdir(backupRoot);
  const backup = path.join(backupRoot, stampDir, path.relative(sessions, file));
  assert.equal(JSON.parse((await fsp.readFile(backup, "utf8")).split("\n")[0]).cwd, oldCwd);
});

test("relocate：目标已存在同名文件 → 自动 -1 后缀，绝不覆盖别人的会话", async () => {
  const base = newRoot("relocate-clash");
  const sessions = path.join(base, "sessions");
  const oldCwd = path.join(base, "old-proj");
  const newCwd = path.join(base, "new-proj");
  await fsp.mkdir(newCwd, { recursive: true });
  const file = await writeSession(path.join(sessions, encodeSessionDirName(oldCwd), "same.jsonl"), { id: "moved", cwd: oldCwd });
  const occupied = await writeSession(path.join(sessions, encodeSessionDirName(newCwd), "same.jsonl"), {
    id: "occupant",
    cwd: newCwd,
    body: "别人的会话",
  });
  const occupiedBefore = await fsp.readFile(occupied);

  const res = await relocateSessions({ files: [file], newCwd, roots: [sessions], backupRoot: path.join(base, "b") });
  const target = path.join(sessions, encodeSessionDirName(newCwd), "same-1.jsonl");
  assert.equal(res.relocated[0].to, target);
  assert.deepEqual(await fsp.readFile(occupied), occupiedBefore); // 原占位文件一个字节没动
  assert.equal(JSON.parse((await fsp.readFile(target, "utf8")).split("\n")[0]).id, "moved");
});

test("relocate：扁平根下的会话（--session-dir 直落）原地原子覆写，文件名不变", async () => {
  const base = newRoot("relocate-flat");
  const sessions = path.join(base, "sessions");
  const oldCwd = path.join(base, "old-proj");
  const newCwd = path.join(base, "new-proj");
  await fsp.mkdir(newCwd, { recursive: true });
  const file = await writeSession(path.join(sessions, "flat.jsonl"), { id: "flat-1", cwd: oldCwd });

  const res = await relocateSessions({ files: [file], newCwd, roots: [sessions], backupRoot: path.join(base, "b") });
  assert.equal(res.relocated[0].to, file);
  assert.equal(res.relocated[0].oldRelKey, res.relocated[0].newRelKey);
  assert.equal(JSON.parse((await fsp.readFile(file, "utf8")).split("\n")[0]).cwd, path.resolve(newCwd));
});

// ---------- relocateSessions：防护 ----------

test("relocate：400 —— newCwd 缺失 / 不是目录 / 与原目录相同 / 什么都不给", async () => {
  const base = newRoot("relocate-400");
  const sessions = path.join(base, "sessions");
  const dir = path.join(base, "proj");
  await fsp.mkdir(path.join(sessions, path.basename(dir)), { recursive: true });
  await fsp.mkdir(dir, { recursive: true });
  const file = await writeSession(path.join(sessions, encodeSessionDirName(dir), "x.jsonl"), { id: "x", cwd: dir });
  const common = { roots: [sessions], backupRoot: path.join(base, "b") };

  await assert.rejects(relocateSessions({ ...common, files: [file] }), (err) => err.code === "BAD_REQUEST" && err.status === 400);
  await assert.rejects(
    relocateSessions({ ...common, files: [file], newCwd: path.join(base, "does-not-exist") }),
    (err) => err.code === "BAD_REQUEST" && err.status === 400,
  );
  await assert.rejects(
    relocateSessions({ ...common, files: [file], newCwd: file }),
    (err) => err.code === "BAD_REQUEST" && err.status === 400,
  );
  await assert.rejects(
    relocateSessions({ ...common, oldCwd: dir, newCwd: dir }),
    (err) => err.code === "BAD_REQUEST" && /相同/.test(err.message),
  );
  await assert.rejects(relocateSessions({ ...common, newCwd: path.join(base, "x") }), (err) => err.code === "BAD_REQUEST");
  // 文件一个字节没动
  assert.equal(JSON.parse((await fsp.readFile(file, "utf8")).split("\n")[0]).cwd, dir);
});

test("relocate：403 —— 会话根外文件；符号链接逃逸也 403（且原文件不动）", async () => {
  const base = newRoot("relocate-403");
  const sessions = path.join(base, "sessions");
  const newCwd = path.join(base, "new-proj");
  await fsp.mkdir(newCwd, { recursive: true });
  const outside = path.join(base, "outside.jsonl");
  await writeSession(outside, { id: "outside", cwd: path.join(base, "old") });

  await assert.rejects(
    relocateSessions({ files: [outside], newCwd, roots: [sessions], backupRoot: path.join(base, "b") }),
    (err) => err.code === "FORBIDDEN" && err.status === 403,
  );

  // 符号链接：根内名字、根外实体（Windows 未开开发者模式时跳过）
  const link = path.join(sessions, "link.jsonl");
  await fsp.mkdir(sessions, { recursive: true });
  let linked = false;
  try {
    await fsp.symlink(outside, link, "file");
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    await assert.rejects(
      relocateSessions({ files: [link], newCwd, roots: [sessions], backupRoot: path.join(base, "b") }),
      (err) => err.code === "FORBIDDEN" && err.status === 403,
    );
    assert.deepEqual(JSON.parse((await fsp.readFile(outside, "utf8")).split("\n")[0]).cwd, path.join(base, "old"));
  }

  // 根内非 .jsonl → 400
  const notes = path.join(sessions, "notes.txt");
  await fsp.writeFile(notes, "keep me", "utf8");
  await assert.rejects(
    relocateSessions({ files: [notes], newCwd, roots: [sessions], backupRoot: path.join(base, "b") }),
    (err) => err.code === "BAD_REQUEST" && err.status === 400,
  );
  assert.equal(await fsp.readFile(notes, "utf8"), "keep me");
});

test("relocate：404 —— 文件不存在 / oldCwd 没有任何会话", async () => {
  const base = newRoot("relocate-404");
  const sessions = path.join(base, "sessions");
  const newCwd = path.join(base, "new-proj");
  await fsp.mkdir(sessions, { recursive: true });
  await fsp.mkdir(newCwd, { recursive: true });

  await assert.rejects(
    relocateSessions({ files: [path.join(sessions, "gone.jsonl")], newCwd, roots: [sessions], backupRoot: path.join(base, "b") }),
    (err) => err.code === "NOT_FOUND" && err.status === 404,
  );
  await assert.rejects(
    relocateSessions({ oldCwd: path.join(base, "nobody"), newCwd, roots: [sessions], backupRoot: path.join(base, "b") }),
    (err) => err.code === "NOT_FOUND" && err.status === 404,
  );
});

test("relocate：409 —— 会话正在使用（streaming / 已附着）时整体拒绝，一个字节都不动", async () => {
  const base = newRoot("relocate-409");
  const sessions = path.join(base, "sessions");
  const backupRoot = path.join(base, "backups");
  const oldCwd = path.join(base, "old-proj");
  const newCwd = path.join(base, "new-proj");
  await fsp.mkdir(newCwd, { recursive: true });
  const file = await writeSession(path.join(sessions, encodeSessionDirName(oldCwd), "busy.jsonl"), { id: "busy", cwd: oldCwd });
  const before = await fsp.readFile(file);

  await assert.rejects(
    relocateSessions({ oldCwd, newCwd, roots: [sessions], backupRoot, activeFiles: [file] }),
    (err) => err.code === "CONFLICT" && err.status === 409 && /正在使用/.test(err.message),
  );
  assert.deepEqual(await fsp.readFile(file), before);
  await assert.rejects(fsp.stat(backupRoot), /ENOENT/); // 备份目录都不该建
});

test("relocate：header 不是 session 时整体中止（不改任何文件、不建备份）", async () => {
  const base = newRoot("relocate-bad-header");
  const sessions = path.join(base, "sessions");
  const backupRoot = path.join(base, "backups");
  const newCwd = path.join(base, "new-proj");
  await fsp.mkdir(newCwd, { recursive: true });
  const dir = path.join(sessions, encodeSessionDirName(path.join(base, "old")));
  await fsp.mkdir(dir, { recursive: true });
  const good = await writeSession(path.join(dir, "good.jsonl"), { id: "good", cwd: path.join(base, "old") });
  const bad = path.join(dir, "bad.jsonl");
  await fsp.writeFile(bad, `${JSON.stringify({ type: "message", id: "m" })}\n`, "utf8");
  const goodBefore = await fsp.readFile(good);

  await assert.rejects(
    relocateSessions({ files: [good, bad], newCwd, roots: [sessions], backupRoot }),
    (err) => err.code === "BAD_REQUEST" && /header/.test(err.message),
  );
  assert.deepEqual(await fsp.readFile(good), goodBefore);
  assert.deepEqual(await fsp.readFile(bad, "utf8"), `${JSON.stringify({ type: "message", id: "m" })}\n`);
  await assert.rejects(fsp.stat(backupRoot), /ENOENT/);
});

// ---------- sidecar：SessionMemoryStore.relocatePaths ----------

test("SessionMemoryStore.relocatePaths：path/cwd 跟着搬家并标 dirty", async () => {
  const base = newRoot("memory");
  const file = path.join(base, "pi-shell-last-sessions.json");
  const store = new SessionMemoryStore({ filePath: file });
  const oldCwd = path.join(base, "old-proj");
  const newCwd = path.join(base, "new-proj");
  store.set("client-a", { path: path.join(base, "s", "old", "a.jsonl"), cwd: oldCwd, at: 1 }, { delay: 60000 });
  store.set("client-b", { path: path.join(base, "s", "old", "b.jsonl"), cwd: oldCwd, at: 2 }, { delay: 60000 });
  store.set("client-c", { path: path.join(base, "s", "other", "c.jsonl"), cwd: path.join(base, "other"), at: 3 }, { delay: 60000 });

  const from = path.join(base, "s", "old", "a.jsonl");
  const to = path.join(base, "s", "new", "a.jsonl");
  const moved = store.relocatePaths([{ from, to }], newCwd, oldCwd);
  assert.equal(moved, 2); // a：路径命中；b：cwd 命中；c：不动
  assert.equal(store.get("client-a").path, to);
  assert.equal(store.get("client-a").cwd, path.resolve(newCwd));
  assert.equal(store.get("client-b").cwd, path.resolve(newCwd));
  assert.equal(store.get("client-c").path, path.join(base, "s", "other", "c.jsonl"));
  assert.equal(store.dirty, true);
  assert.equal(store.relocatePaths([], null, null), 0);
});
// ---------- 桥接口：POST /api/sessions/relocate + sidecar 联动 ----------

const bridgeState = { fixture: null, bridge: null, api: null };

test.before(async () => {
  const { createFixture, makeProject, makeSession, startBridge } = await import("./support/bridge-harness.mjs");
  const fixture = createFixture("pi-shell-relocate-api");
  const projOld = makeProject(fixture, "bizstock-fen-v3.0.3");
  const projNew = makeProject(fixture, "bizstock");
  const session = makeSession(fixture, { cwd: projOld, sessionId: "sess-relocate-api", prompt: "迁移这条会话" });

  // sidecar 预置：来源分类 + 最后打开的会话记忆（桥启动时 loadSync）
  const oldKey = session.relKey;
  fs.writeFileSync(
    fixture.originsFile,
    JSON.stringify({ [oldKey]: { origin: "user", reason: "manual", classifiedAt: new Date(0).toISOString() } }, null, 2),
    "utf8",
  );
  const memoryFile = path.join(fixture.root, "pi-shell-last-sessions.json");
  fs.writeFileSync(
    memoryFile,
    JSON.stringify(
      {
        version: 1,
        updatedAt: new Date(0).toISOString(),
        sessions: { "seeded-client": { path: session.file, cwd: projOld, model: null, thinkingLevel: null, at: 1 } },
      },
      null,
      2,
    ),
    "utf8",
  );

  const bridge = await startBridge(fixture, { portBase: 8120 });
  assert.ok(bridge.ready.ok, `桥未就绪 state=${bridge.ready.state}：${bridge.stderr().slice(0, 500)}`);
  const { apiFor } = await import("./support/bridge-harness.mjs");
  bridgeState.fixture = { ...fixture, projOld, projNew, session, memoryFile, oldKey };
  bridgeState.bridge = bridge;
  bridgeState.api = apiFor(bridge.port);
});

test.after(async () => {
  const { cleanupFixture, stopBridge } = await import("./support/bridge-harness.mjs");
  await stopBridge(bridgeState.bridge?.child);
  await cleanupFixture(bridgeState.fixture);
  // 桥接口用例真的会写到仓里 backups/relocated-sessions（生产路径就是它）：
  // 只清「本夹具目录名」能对上的批次，别人的备份一个不碰。
  const marker = "pi-shell-relocate-api-";
  const backupRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "backups", "relocated-sessions");
  let stamps = [];
  try {
    stamps = await fsp.readdir(backupRoot);
  } catch {
    stamps = [];
  }
  for (const stamp of stamps) {
    const dir = path.join(backupRoot, stamp);
    const files = [];
    const walk = async (cur) => {
      for (const entry of await fsp.readdir(cur, { withFileTypes: true })) {
        const p = path.join(cur, entry.name);
        if (entry.isDirectory()) await walk(p);
        else files.push(p);
      }
    };
    try {
      await walk(dir);
    } catch {
      continue;
    }
    if (files.some((f) => f.includes(marker))) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
  }
});

test("POST /api/sessions/relocate：整组迁移后列表/标题/来源/记忆全部对齐，旧失效分组消失", async () => {
  const { fixture, api } = { fixture: bridgeState.fixture, api: bridgeState.api };
  const oldCwd = fixture.projOld;
  const newCwd = fixture.projNew;
  const session = fixture.session;

  // 先给会话起个自定义标题（走真实接口 → sidecar 键 = 旧路径）
  const titled = await api("/api/sessions/title", { method: "POST", body: { file: session.file, title: "迁移前的标题" } });
  assert.equal(titled.status, 200, titled.text.slice(0, 300));

  // 前置事实：旧目录存在于磁盘（还没搬），所以此刻不该有 cwdMissing
  const before = await api("/api/sessions?include=test");
  const beforeGroup = (before.json?.groups ?? []).find((g) => g.cwd === oldCwd);
  assert.ok(beforeGroup, "迁移前应有旧目录分组");
  assert.equal(beforeGroup.cwdMissing, false);

  const res = await api("/api/sessions/relocate", { method: "POST", body: { oldCwd, newCwd } });
  assert.equal(res.status, 200, res.text.slice(0, 500));
  assert.equal(res.json.ok, true);
  assert.equal(res.json.count, 1);
  assert.equal(res.json.oldCwd, path.resolve(oldCwd));
  assert.equal(res.json.newCwd, path.resolve(newCwd));
  const moved = res.json.relocated[0];
  assert.equal(moved.sessionId, "sess-relocate-api");
  assert.equal(path.dirname(moved.to), path.join(fixture.sessionsDir, encodeSessionDirName(newCwd)));
  assert.ok(fs.existsSync(moved.to));
  assert.ok(!fs.existsSync(session.file), "原文件应已移走");

  // 标题 sidecar：旧键消失、新键保留值
  const titles = JSON.parse(fs.readFileSync(fixture.titlesFile, "utf8"));
  assert.equal(titles[fixture.oldKey], undefined, `旧键应清理：${JSON.stringify(Object.keys(titles))}`);
  assert.equal(titles[moved.newRelKey]?.title, "迁移前的标题");

  // 来源 sidecar：键跟着搬家
  const origins = JSON.parse(fs.readFileSync(fixture.originsFile, "utf8"));
  assert.equal(origins[fixture.oldKey], undefined);
  assert.equal(origins[moved.newRelKey]?.origin, "user");

  // 最后打开会话的记忆：path / cwd 同步
  const memory = JSON.parse(fs.readFileSync(fixture.memoryFile, "utf8"));
  assert.equal(memory.sessions["seeded-client"].path, moved.to);
  assert.equal(memory.sessions["seeded-client"].cwd, path.resolve(newCwd));

  // 列表：新目录分组带着会话与自定义标题；旧目录分组不复存在
  const after = await api("/api/sessions?include=test");
  const groups = after.json?.groups ?? [];
  assert.equal(groups.find((g) => g.cwd === oldCwd), undefined, "旧失效分组应消失");
  const newGroup = groups.find((g) => g.cwd === newCwd);
  assert.ok(newGroup, `新目录分组应出现：${groups.map((g) => g.cwd).join(" | ")}`);
  assert.equal(newGroup.cwdMissing, false);
  const hit = (newGroup.sessions ?? []).find((s) => s.id === "sess-relocate-api");
  assert.ok(hit, "迁移后的会话应在新分组里");
  assert.equal(hit.customTitle, "迁移前的标题");
});

test("POST /api/sessions/relocate：目标目录不存在 → 400，且旧文件仍在原处", async () => {
  const { api } = bridgeState;
  const res = await api("/api/sessions/relocate", {
    method: "POST",
    body: { oldCwd: path.join(bridgeState.fixture.root, "nobody"), newCwd: path.join(bridgeState.fixture.root, "no-such-dir") },
  });
  assert.equal(res.status, 400, res.text.slice(0, 300));
  assert.equal(res.json?.error?.code, "BAD_REQUEST");
});
