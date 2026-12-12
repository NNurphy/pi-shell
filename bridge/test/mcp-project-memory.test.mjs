// #63 项目记忆（cwd → MCP 名单）sidecar：勾过的名单跨会话 / 刷新 / 引擎重建 / 桥重启保留。
// 单测覆盖：① 路径口径（PI_SHELL_MCP_PROJECTS_FILE > PI_SHELL_SESSIONS_DIR 旁 > agentDir）
// ② key 归一（Windows 大小写不敏感）③ 空名单（显式全关）可存可取 + 坏记录跳过
// ④ 去抖落盘 / flushSync 立即落盘（读回文件断言，无 .tmp 残留）
// ⑤ 损坏容错（非 JSON / 缺 projects）⑥ LRU 上限 ⑦ relocate（含目标较新 / 目标较旧）
// ⑧ resolveMcpServers 优先级 override > project（空数组也命中）> rule > default
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  McpProjectStore,
  MCP_PROJECTS_DEBOUNCE_MS,
  MCP_PROJECTS_FILE_NAME,
  MCP_PROJECTS_MAX,
  MCP_PROJECTS_VERSION,
  normalizeCwdKey,
  normalizeProjectRecord,
  resolveMcpProjectsFile,
} from "../src/mcp-project-memory.mjs";
import { emptyShellMcpConfig, resolveMcpServers } from "../src/mcp-config.mjs";

const ROOTS = [];
function newRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-mcp-projects-test-"));
  ROOTS.push(root);
  return root;
}
test.after(() => {
  for (const root of ROOTS) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
});

const SESSIONS_DIR = path.join("C:", "Users", "user", ".pi", "agent", "sessions");
const AGENT_DIR = path.join("C:", "Users", "user", ".pi", "agent");
const PROJ_A = path.join("C:", "Users", "user", "proj-a");
const PROJ_B = path.join("C:", "Users", "user", "proj-b");

test("路径口径：显式覆盖 > PI_SHELL_SESSIONS_DIR 旁 > agentDir", () => {
  const override = path.join(os.tmpdir(), "fixture-mcp-projects.json");
  assert.equal(
    resolveMcpProjectsFile({
      env: { PI_SHELL_MCP_PROJECTS_FILE: override, PI_SHELL_SESSIONS_DIR: SESSIONS_DIR },
      agentDir: AGENT_DIR,
      sessionsDir: SESSIONS_DIR,
    }),
    path.resolve(override),
  );
  // 测试隔离（PI_SHELL_SESSIONS_DIR）→ 与 last-sessions / origins 同口径：落在该目录旁
  assert.equal(
    resolveMcpProjectsFile({ env: {}, agentDir: AGENT_DIR, sessionsDir: SESSIONS_DIR }),
    path.join(path.dirname(SESSIONS_DIR), MCP_PROJECTS_FILE_NAME),
  );
  assert.equal(
    resolveMcpProjectsFile({ env: {}, agentDir: AGENT_DIR, sessionsDir: "" }),
    path.join(AGENT_DIR, MCP_PROJECTS_FILE_NAME),
  );
  // 环境变量里的空白值不算覆盖
  assert.equal(
    resolveMcpProjectsFile({ env: { PI_SHELL_MCP_PROJECTS_FILE: "   " }, agentDir: AGENT_DIR, sessionsDir: "" }),
    path.join(AGENT_DIR, MCP_PROJECTS_FILE_NAME),
  );
});

test("key 归一：绝对路径 + Windows 小写；空值 → \"\"", () => {
  const key = normalizeCwdKey(PROJ_A);
  if (process.platform === "win32") {
    assert.equal(key, path.resolve(PROJ_A).toLowerCase());
    // 大小写不同的同一目录 → 同一个 key（否则同一个项目会分裂成两条记忆）
    assert.equal(normalizeCwdKey("C:\\Users\\USER\\Proj-A"), normalizeCwdKey("c:/users/user/proj-a"));
  } else {
    assert.equal(normalizeCwdKey("/tmp/Proj-A"), path.resolve("/tmp/Proj-A"));
    assert.notEqual(normalizeCwdKey("/tmp/Proj-A"), normalizeCwdKey("/tmp/proj-a"));
  }
  assert.equal(normalizeCwdKey(""), "");
  assert.equal(normalizeCwdKey("   "), "");
  assert.equal(normalizeCwdKey(null), "");
  assert.equal(normalizeCwdKey(undefined), "");
});

test("记录校验：空数组合法（显式全关）；非法 server 名被过滤；坏记录 → null", () => {
  const empty = normalizeProjectRecord({ cwd: PROJ_A, servers: [], at: 1_700_000_000_000 });
  assert.deepEqual(empty, { cwd: path.resolve(PROJ_A), servers: [], at: 1_700_000_000_000 });

  const filtered = normalizeProjectRecord({
    cwd: PROJ_A,
    servers: ["codegraph", "bad name", "codegraph", "mcp-obsidian", 42, "中文"],
    at: "2026-12-08T00:00:00.000Z",
  });
  assert.deepEqual(filtered.servers, ["codegraph", "mcp-obsidian"]);
  assert.equal(filtered.at, Date.parse("2026-12-08T00:00:00.000Z"));

  assert.equal(normalizeProjectRecord(null), null);
  assert.equal(normalizeProjectRecord("C:\\proj"), null);
  assert.equal(normalizeProjectRecord({ servers: [] }), null, "缺 cwd");
  assert.equal(normalizeProjectRecord({ cwd: "  ", servers: [] }), null, "空白 cwd");
  assert.equal(normalizeProjectRecord({ cwd: PROJ_A }), null, "缺 servers");
  assert.equal(normalizeProjectRecord({ cwd: PROJ_A, servers: "codegraph" }), null, "servers 不是数组");
});

test("存取：空名单可存可取（与「没有记录」区分）；返回深拷贝；删除", async () => {
  const file = path.join(newRoot(), MCP_PROJECTS_FILE_NAME);
  const store = new McpProjectStore({ filePath: file });

  assert.equal(store.get(PROJ_A), null, "没有记录 → null（未记住）");
  assert.equal(store.has(PROJ_A), false);

  const written = store.set(PROJ_A, [], { delay: 0 });
  assert.deepEqual(written.servers, [], "空数组 = 显式全关，必须能存");
  const readBack = store.get(PROJ_A);
  assert.deepEqual(readBack.servers, []);
  assert.equal(store.has(PROJ_A), true);
  assert.equal(readBack.cwd, path.resolve(PROJ_A));

  // 深拷贝：调用方改返回的记录不污染 store
  readBack.servers.push("codegraph");
  assert.deepEqual(store.get(PROJ_A).servers, []);

  store.set(PROJ_A, ["codegraph", "mcp-obsidian"], { delay: 0 });
  assert.deepEqual(store.get(PROJ_A).servers, ["codegraph", "mcp-obsidian"]);
  await store.flush();
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(doc.version, MCP_PROJECTS_VERSION);
  assert.deepEqual(doc.projects[normalizeCwdKey(PROJ_A)].servers, ["codegraph", "mcp-obsidian"]);

  assert.equal(store.delete(PROJ_A, { delay: 0 }), true);
  assert.equal(store.delete(PROJ_A), false, "重复删除应返回 false");
  assert.equal(store.has(PROJ_A), false);
  await store.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).projects, {});
});

test("落盘：结构 version/updatedAt/排序 key + 原子写无 .tmp 残留", async () => {
  const file = path.join(newRoot(), MCP_PROJECTS_FILE_NAME);
  const store = new McpProjectStore({ filePath: file });
  store.set(PROJ_B, ["mcp-obsidian"], { delay: 0 });
  store.set(PROJ_A, [], { delay: 0 });
  await store.flush();

  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(doc.version, MCP_PROJECTS_VERSION);
  assert.equal(Number.isFinite(Date.parse(doc.updatedAt)), true, `updatedAt 应为 ISO：${doc.updatedAt}`);
  const keys = Object.keys(doc.projects);
  assert.deepEqual(keys, [...keys].sort(), "key 应排序（便于 diff / 手改）");
  assert.equal(keys.length, 2);
  const recA = doc.projects[normalizeCwdKey(PROJ_A)];
  assert.equal(recA.cwd, path.resolve(PROJ_A));
  assert.deepEqual(recA.servers, []);
  assert.equal(typeof recA.at, "number");

  const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(leftovers, [], "原子写不应留下临时文件");
});

test("落盘：去抖（未到点不落盘）+ flushSync 立即落盘", async () => {
  const file = path.join(newRoot(), MCP_PROJECTS_FILE_NAME);
  const store = new McpProjectStore({ filePath: file });
  const now = Date.now();
  assert.equal(MCP_PROJECTS_DEBOUNCE_MS, 200);

  // 去抖窗口内不落盘：用远超窗口的 delay 验证（否则 CPU 争抢下 200ms 定时器可能先烧，测试自己就不可靠）
  store.set(PROJ_A, ["codegraph"], { delay: 5000 });
  assert.equal(store.dirty, true);
  assert.equal(fs.existsSync(file), false, "去抖窗口内不应立刻落盘");

  // 退出兜底路径：同步原子写一次，不等 200ms
  assert.equal(store.flushSync(), true);
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(doc.projects[normalizeCwdKey(PROJ_A)].servers, ["codegraph"]);
  assert.equal(store.dirty, false);
  assert.equal(store.flushSync(), false, "没有新改动 → false（不做多余写）");
  assert.ok(Date.now() - now >= 0);

  // 去抖定时器到点后也会落盘（异步路径）
  store.set(PROJ_B, [], { delay: 10 });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(after.projects[normalizeCwdKey(PROJ_B)].servers, []);
});

test("加载：从 sidecar 读回（含 ISO at / 坏记录跳过 / key 大小写归一）", () => {
  const root = newRoot();
  const file = path.join(root, MCP_PROJECTS_FILE_NAME);
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      version: 1,
      updatedAt: "2026-12-08T00:00:00.000Z",
      projects: {
        [normalizeCwdKey(PROJ_A)]: { cwd: PROJ_A, servers: ["codegraph"], at: 1_700_000_000_000 },
        [normalizeCwdKey(PROJ_B)]: { cwd: PROJ_B, servers: [], at: "2026-12-08T01:00:00.000Z" },
        "bad-shape": "just a string",
        "bad-servers": { cwd: PROJ_A, servers: "codegraph", at: 1 },
        "no-cwd": { servers: [], at: 1 },
      },
    })}\n`,
    "utf8",
  );
  const logs = [];
  const loaded = new McpProjectStore({ filePath: file, log: (level, event, fields) => logs.push({ level, event, fields }) }).loadSync();
  assert.equal(loaded.size, 2, "坏记录跳过，好记录保留（不整表报废）");
  assert.deepEqual(loaded.get(PROJ_A).servers, ["codegraph"]);
  assert.deepEqual(loaded.get(PROJ_B).servers, [], "空名单加载后仍是「已记住」");
  assert.equal(loaded.has(PROJ_B), true);
  assert.equal(loaded.get(PROJ_B).at, Date.parse("2026-12-08T01:00:00.000Z"));
  assert.equal(
    logs.some((entry) => entry.level === "info" && entry.event === "mcp_project_memory_loaded" && entry.fields.count === 2),
    true,
  );
  // 大小写不同的 cwd 命中同一条记忆
  assert.deepEqual(loaded.get("c:/users/user/proj-a".toUpperCase()).servers, ["codegraph"]);
});

test("损坏容错：非 JSON / 缺 projects / 文件不存在 → 空表，不抛", () => {
  const logs = [];
  const log = (level, event, fields) => logs.push({ level, event, fields });
  const root = newRoot();

  const broken = path.join(root, "broken.json");
  fs.writeFileSync(broken, "{ this is not json", "utf8");
  assert.equal(new McpProjectStore({ filePath: broken, log }).loadSync().size, 0);
  assert.equal(logs.some((e) => e.event === "mcp_project_memory_load_failed" && e.level === "warn"), true);

  logs.length = 0;
  const noProjects = path.join(root, "no-projects.json");
  fs.writeFileSync(noProjects, `${JSON.stringify({ version: 1 })}\n`, "utf8");
  assert.equal(new McpProjectStore({ filePath: noProjects, log }).loadSync().size, 0);
  assert.equal(logs.some((e) => e.event === "mcp_project_memory_load_failed"), true);

  // 文件不存在：静默空表（不是 warn 噪音）
  const missingLogs = [];
  const missing = new McpProjectStore({
    filePath: path.join(root, "nope.json"),
    log: (level, event) => missingLogs.push(event),
  }).loadSync();
  assert.equal(missing.size, 0);
  assert.deepEqual(missingLogs, []);
});

test("LRU 上限：超过 max 按 at 淘汰最旧，且淘汰结果落盘", async () => {
  const file = path.join(newRoot(), MCP_PROJECTS_FILE_NAME);
  const store = new McpProjectStore({ filePath: file, max: 3 });
  for (let i = 0; i < 5; i += 1) {
    store.set(path.join(os.tmpdir(), `proj-${i}`), [`srv-${i}`], { delay: 0 });
    await new Promise((resolve) => setTimeout(resolve, 2)); // 保证 at 递增（淘汰顺序确定）
  }
  assert.equal(store.size, 3);
  const kept = ["proj-0", "proj-1", "proj-2", "proj-3", "proj-4"].filter((name) => store.has(path.join(os.tmpdir(), name)));
  assert.deepEqual(kept, ["proj-2", "proj-3", "proj-4"]);
  await store.flush();
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(Object.keys(doc.projects).length, 3);

  // 生产上限就是 MCP_PROJECTS_MAX（更小的 max 只是测试便利）
  assert.equal(MCP_PROJECTS_MAX, 128);
});

test("relocate：key 跟着目录改名搬；目标已有条目时较新 at 胜", async () => {
  const file = path.join(newRoot(), MCP_PROJECTS_FILE_NAME);
  const store = new McpProjectStore({ filePath: file });
  store.set(PROJ_A, ["codegraph"], { delay: 0 });
  assert.equal(store.relocate(PROJ_A, PROJ_B), 1);
  assert.equal(store.has(PROJ_A), false);
  assert.deepEqual(store.get(PROJ_B).servers, ["codegraph"]);
  assert.equal(store.get(PROJ_B).cwd, path.resolve(PROJ_B), "cwd 字段跟着换");
  await store.flush();
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(doc.projects), [normalizeCwdKey(PROJ_B)]);

  // 没有源条目 → 0（不动目标）
  assert.equal(store.relocate(PROJ_A, PROJ_B), 0);

  // 目标已有条目：源较新 → 源胜
  const newer = new McpProjectStore({ filePath: "" });
  newer.records.set(normalizeCwdKey(PROJ_A), { cwd: path.resolve(PROJ_A), servers: ["src"], at: 2000 });
  newer.records.set(normalizeCwdKey(PROJ_B), { cwd: path.resolve(PROJ_B), servers: ["tgt"], at: 1000 });
  assert.equal(newer.relocate(PROJ_A, PROJ_B), 1);
  assert.deepEqual(newer.get(PROJ_B).servers, ["src"]);

  // 目标较新 → 目标胜（源被丢弃，不产生第三条）
  const older = new McpProjectStore({ filePath: "" });
  older.records.set(normalizeCwdKey(PROJ_A), { cwd: path.resolve(PROJ_A), servers: ["src"], at: 1000 });
  older.records.set(normalizeCwdKey(PROJ_B), { cwd: path.resolve(PROJ_B), servers: ["tgt"], at: 2000 });
  assert.equal(older.relocate(PROJ_A, PROJ_B), 1);
  assert.deepEqual(older.get(PROJ_B).servers, ["tgt"]);
  assert.equal(older.size, 1);

  // 同 key / 空值 → 0
  assert.equal(newer.relocate(PROJ_A, PROJ_A), 0);
  assert.equal(newer.relocate("", PROJ_A), 0);
});

test("resolveMcpServers 优先级：override > project（空数组命中）> rule > default", () => {
  const config = {
    default: ["mcp-obsidian"],
    rules: [{ cwd: "C:\\Users\\user\\proj-*", servers: ["codegraph"] }],
  };
  // override 最高
  assert.deepEqual(resolveMcpServers({ cwd: PROJ_A, config, override: [], project: ["codegraph"] }), {
    servers: [],
    source: "override",
  });
  // 项目记忆盖住 cwd 规则（含空数组 = 明确全关）
  assert.deepEqual(resolveMcpServers({ cwd: PROJ_A, config, project: ["codegraph"] }), {
    servers: ["codegraph"],
    source: "project",
  });
  assert.deepEqual(resolveMcpServers({ cwd: PROJ_A, config, project: [] }), { servers: [], source: "project" });
  // 没有项目记忆（null / 未传）→ 规则；规则不命中 → default
  assert.deepEqual(resolveMcpServers({ cwd: PROJ_A, config, project: null }), { servers: ["codegraph"], source: "rule" });
  assert.deepEqual(resolveMcpServers({ cwd: PROJ_A, config }), { servers: ["codegraph"], source: "rule" });
  assert.deepEqual(resolveMcpServers({ cwd: "C:\\Other", config }), { servers: ["mcp-obsidian"], source: "default" });
  assert.deepEqual(resolveMcpServers({ cwd: "C:\\Other", config, project: ["codegraph"] }), {
    servers: ["codegraph"],
    source: "project",
  });
  // 空配置 + 无记忆：与旧行为一致（不带 MCP）
  assert.deepEqual(resolveMcpServers({ cwd: "C:\\Other", config: emptyShellMcpConfig() }), { servers: [], source: "default" });
});