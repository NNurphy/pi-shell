// #51 多列面板彻底隔离单测（根治「pi-shell 会话点开树/文件却看到 b-quant 内容」）
//
// 场景：两列各自绑定不同项目的引擎（proj-a / proj-b），前端每列带自己的 X-Pi-Shell-Client。
// 判据：每个面板只读端点都必须**只**返回该列项目的真相；显式 client 未绑定时必须明确报错
//      （409 ENGINE_NOT_BOUND），**绝不静默回落到其他项目的首个引擎**。
//
// 端点覆盖：/api/files · /api/file · /api/git/diff · /api/plan · /api/turn-changes ·
//           /api/session/tree · /api/stats · /api/session/fork · /api/session/clone

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  apiFor,
  cleanupFixture,
  createFixture,
  makeProject,
  startBridge,
  stopBridge,
  waitFor,
} from "./support/bridge-harness.mjs";

let fixture = null;
let bridge = null;
let api = null;
let projA = null;
let projB = null;

const resolved = (p) => path.resolve(p);
const baseName = (p) => path.basename(resolved(p));

async function claim(client) {
  // /api/abort 是操作型端点：会认领/创建该列的引擎（不改 cwd）
  const res = await api("/api/abort", { method: "POST", client });
  assert.ok(res.status === 200 || res.status === 503, `认领 ${client} 失败：${res.status} ${res.text.slice(0, 200)}`);
  const ready = await waitFor(async () => {
    const health = await api("/api/health", { client });
    return { ok: health.json?.pi?.state === "idle", state: health.json?.pi?.state };
  }, { ms: 30000 });
  assert.ok(ready.ok, `${client} 未进入 idle（state=${ready.state}）`);
}

test.before(async () => {
  fixture = createFixture("pi-shell-panel");
  projA = makeProject(fixture, "proj-pi-shell", { git: true });
  projB = makeProject(fixture, "proj-b-quant");
  fs.writeFileSync(path.join(projA, "a-only.txt"), "A 项目专属内容\n", "utf8");
  fs.writeFileSync(path.join(projB, "b-only.txt"), "B 项目专属内容\n", "utf8");
  fs.writeFileSync(path.join(projA, "plan.md"), "# 计划 A\n\n只在 A 项目里\n", "utf8");
  fs.writeFileSync(path.join(projB, "plan.md"), "# 计划 B\n\n只在 B 项目里\n", "utf8");

  // INITIAL_CWD = proj-a；col-a 认领引导引擎（cwd 天然是 proj-a），col-b 显式切到 proj-b
  bridge = await startBridge(fixture, { portBase: 8130, initialCwd: projA });
  assert.ok(bridge.ready.ok, `桥未就绪 state=${bridge.ready.state}：${bridge.stderr().slice(0, 500)}`);
  api = apiFor(bridge.port);

  await claim("col-a");
  await claim("col-b");
  const switched = await api("/api/workspace", { method: "POST", client: "col-b", body: { cwd: projB } });
  assert.equal(switched.status, 200, `col-b 切工作区应 200：${switched.text.slice(0, 300)}`);
  assert.equal(resolved(switched.json?.cwd), resolved(projB));

  // 每一列的会话视图必须已经指向自己的项目（否则后面的断言没有意义）
  for (const [client, project] of [["col-a", projA], ["col-b", projB]]) {
    const view = await api("/api/session/view", { client });
    assert.equal(view.status, 200, `session/view ${client}：${view.text.slice(0, 200)}`);
    assert.equal(resolved(view.json?.cwd), resolved(project), `${client} 的引擎 cwd 应是自己的项目`);
  }
});

test.after(async () => {
  await stopBridge(bridge?.child);
  await cleanupFixture(fixture);
});

test("GET /api/files：每列只列自己项目的文件，且带 cwd/projectName 标识", async () => {
  const a = await api("/api/files", { client: "col-a" });
  assert.equal(a.status, 200, `col-a files：${a.text.slice(0, 300)}`);
  assert.equal(resolved(a.json?.cwd), resolved(projA));
  assert.equal(a.json?.projectName, "proj-pi-shell");
  const aNames = (a.json?.entries ?? []).map((e) => e.name);
  assert.ok(aNames.includes("a-only.txt"), `col-a 应看到 a-only.txt：${aNames}`);
  assert.equal(aNames.includes("b-only.txt"), false, `col-a 不得看到 B 项目文件：${aNames}`);

  const b = await api("/api/files", { client: "col-b" });
  assert.equal(b.status, 200, `col-b files：${b.text.slice(0, 300)}`);
  assert.equal(resolved(b.json?.cwd), resolved(projB));
  assert.equal(b.json?.projectName, "proj-b-quant");
  const bNames = (b.json?.entries ?? []).map((e) => e.name);
  assert.ok(bNames.includes("b-only.txt"), `col-b 应看到 b-only.txt：${bNames}`);
  assert.equal(bNames.includes("a-only.txt"), false, `col-b 不得看到 A 项目文件：${bNames}`);
});

test("GET /api/file：跨列读不到对方的文件（404），路径穿越仍 403", async () => {
  const own = await api("/api/file?path=a-only.txt", { client: "col-a" });
  assert.equal(own.status, 200, `col-a 读自己的文件应 200：${own.text.slice(0, 300)}`);
  assert.match(own.json?.content ?? "", /A 项目专属内容/);
  assert.equal(resolved(own.json?.cwd), resolved(projA));
  assert.equal(own.json?.projectName, "proj-pi-shell");

  const cross = await api("/api/file?path=a-only.txt", { client: "col-b" });
  assert.equal(cross.status, 404, `col-b 读 A 的文件必须 404，实际：${cross.status} ${cross.text.slice(0, 300)}`);
  assert.equal(cross.json?.error?.code, "NOT_FOUND");

  const escape = await api("/api/file?path=..%2fproj-pi-shell%2fa-only.txt", { client: "col-b" });
  assert.equal(escape.status, 403, `穿越到别的项目必须 403：${escape.text.slice(0, 300)}`);
  assert.equal(escape.json?.error?.code, "FORBIDDEN");
});

test("GET /api/git/diff：默认取本列的 cwd（col-b 不是 git 仓库，绝不返回 A 的 diff）", async () => {
  const a = await api("/api/git/diff", { client: "col-a" });
  assert.equal(a.status, 200, `col-a diff：${a.text.slice(0, 300)}`);
  assert.equal(resolved(a.json?.cwd), resolved(projA));
  assert.equal(a.json?.projectName, "proj-pi-shell");
  assert.equal(a.json?.available, true, "proj-a 是 git 仓库且 tracked.txt 有改动");
  assert.match(a.json?.stat ?? "", /tracked\.txt/);

  const b = await api("/api/git/diff", { client: "col-b" });
  assert.equal(b.status, 200, `col-b diff：${b.text.slice(0, 300)}`);
  assert.equal(resolved(b.json?.cwd), resolved(projB), "col-b 必须用自己项目的 cwd");
  assert.equal(b.json?.available, false, "proj-b 不是 git 仓库 → 不得返回 A 的 diff");
});

test("GET /api/plan：每列按自己的 cwd 解析计划文件", async () => {
  const a = await api("/api/plan?path=plan.md", { client: "col-a" });
  assert.equal(a.status, 200, `col-a plan：${a.text.slice(0, 300)}`);
  assert.equal(a.json?.exists, true);
  assert.equal(a.json?.title, "计划 A");
  assert.equal(resolved(a.json?.cwd), resolved(projA));

  const b = await api("/api/plan?path=plan.md", { client: "col-b" });
  assert.equal(b.status, 200, `col-b plan：${b.text.slice(0, 300)}`);
  assert.equal(b.json?.title, "计划 B");
  assert.equal(resolved(b.json?.cwd), resolved(projB));

  // 绝对路径跨列读不出来（白名单按各列 cwd）
  const cross = await api(`/api/plan?path=${encodeURIComponent(path.join(projA, "plan.md"))}`, { client: "col-b" });
  assert.equal(cross.status, 403, `col-b 读 A 的计划必须 403：${cross.text.slice(0, 300)}`);
  assert.equal(cross.json?.error?.code, "PLAN_PATH_FORBIDDEN");
});

test("GET /api/turn-changes：按本列 cwd 返回", async () => {
  const a = await api("/api/turn-changes", { client: "col-a" });
  assert.equal(a.status, 200, `col-a turn-changes：${a.text.slice(0, 300)}`);
  assert.equal(resolved(a.json?.cwd), resolved(projA));
  assert.equal(a.json?.projectName, "proj-pi-shell");

  const b = await api("/api/turn-changes", { client: "col-b" });
  assert.equal(b.status, 200, `col-b turn-changes：${b.text.slice(0, 300)}`);
  assert.equal(resolved(b.json?.cwd), resolved(projB));
  assert.equal(b.json?.projectName, "proj-b-quant");
});

test("GET /api/session/tree 与 GET /api/stats：每列拿到自己的树与统计（附 cwd/projectName）", async () => {
  const treeA = await api("/api/session/tree", { client: "col-a" });
  assert.equal(treeA.status, 200, `col-a tree：${treeA.text.slice(0, 300)}`);
  assert.equal(resolved(treeA.json?.cwd), resolved(projA));
  assert.equal(treeA.json?.projectName, "proj-pi-shell");
  assert.ok(Array.isArray(treeA.json?.tree) && treeA.json.tree.length > 0, "树的节点结构不变");

  const treeB = await api("/api/session/tree", { client: "col-b" });
  assert.equal(treeB.status, 200, `col-b tree：${treeB.text.slice(0, 300)}`);
  assert.equal(resolved(treeB.json?.cwd), resolved(projB));
  assert.equal(treeB.json?.projectName, "proj-b-quant");

  const statsA = await api("/api/stats", { client: "col-a" });
  assert.equal(statsA.status, 200, `col-a stats：${statsA.text.slice(0, 300)}`);
  assert.equal(resolved(statsA.json?.cwd), resolved(projA));
  assert.equal(statsA.json?.tokens?.input, 1, "stats 原字段保持透传");
  const statsB = await api("/api/stats", { client: "col-b" });
  assert.equal(resolved(statsB.json?.cwd), resolved(projB));
});

test("显式 client 未绑定引擎 → 409 ENGINE_NOT_BOUND（绝不静默回落其他项目）", async () => {
  const endpoints = [
    "/api/files",
    "/api/file?path=a-only.txt",
    "/api/git/diff",
    "/api/plan?path=plan.md",
    "/api/turn-changes",
    "/api/session/tree",
    "/api/stats",
  ];
  for (const endpoint of endpoints) {
    const res = await api(endpoint, { client: "col-ghost" });
    assert.equal(res.status, 409, `${endpoint} 应对未知 client 返回 409，实际 ${res.status}：${res.text.slice(0, 200)}`);
    assert.equal(res.json?.error?.code, "ENGINE_NOT_BOUND", `${endpoint} 错误码应为 ENGINE_NOT_BOUND`);
    assert.equal(res.json?.error?.message, "当前列未绑定活动引擎");
    assert.equal(res.json?.cwd, undefined, `${endpoint} 不得返回任何 cwd（否则就是串台）`);
  }
  for (const endpoint of ["/api/session/fork", "/api/session/clone"]) {
    const res = await api(endpoint, { method: "POST", client: "col-ghost", body: { entryId: "x" } });
    assert.equal(res.status, 409, `${endpoint} 应对未知 client 返回 409，实际 ${res.status}：${res.text.slice(0, 200)}`);
    assert.equal(res.json?.error?.code, "ENGINE_NOT_BOUND");
  }
  // 未绑定也不能因为「探测」而偷偷造引擎：请求后引擎数不变
  const health = await api("/api/health");
  const count = (health.json?.engines ?? []).length;
  assert.equal(count, 2, `不应为幽灵 client 新建引擎，实际引擎数 ${count}`);
});

test("未带 client（curl / 单列脚本）：仍按主引擎兼容旧行为", async () => {
  const res = await api("/api/files");
  assert.equal(res.status, 200, `无 client 应 200：${res.text.slice(0, 300)}`);
  assert.equal(resolved(res.json?.cwd), resolved(projA), "无 client → 主引擎（col-a 认领的引导引擎，cwd=proj-a）");
  assert.equal(res.json?.projectName, baseName(projA));
});

test("合法附带的 ?cwd= 仍可读（白名单含各列 cwd），但项目外目录 403", async () => {
  const ok = await api(`/api/git/diff?cwd=${encodeURIComponent(projA)}`, { client: "col-b" });
  assert.equal(ok.status, 200, `显式列出的引擎 cwd 应放行：${ok.text.slice(0, 300)}`);
  assert.equal(resolved(ok.json?.cwd), resolved(projA));
  const denied = await api(`/api/git/diff?cwd=${encodeURIComponent(fixture.home)}`, { client: "col-b" });
  assert.equal(denied.status, 403, `非项目目录应 403：${denied.text.slice(0, 300)}`);
});

test("夹具清理前确认没有残留的会话/标题 sidecar 污染真实目录", async () => {
  // 侧面证据：sidecar 都落在夹具根（PI_SHELL_TITLES_FILE / PI_SHELL_ORIGINS_FILE），
  // 真实 ~/.pi/agent 下不应出现本次测试的键。
  assert.equal(fs.existsSync(path.join(fixture.agentDir, "sessions-titles.json")), false);
  assert.equal(await fsp.stat(fixture.projects["proj-pi-shell"]).then(() => true), true);
});