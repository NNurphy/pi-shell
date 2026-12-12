// #77c · POST /api/builtin/exec 的白名单动作（单测）
//
// 口径（任务卡 B）：
//   - **不真起 pi、不真登录**：`login` / `logout` 的 CLI 全部用一次性桩脚本（`.cjs`，写在临时目录），
//     通过 `PI_SHELL_PI_CLI` / `ctx.resolveCli` 注入；
//   - 文件写入一律在临时 `<agentDir>` 里做（真实 `~/.pi/agent` 一个字节都不碰）；
//   - 断言落在「磁盘上到底写了什么」上（设置读回、未涉及字段保留、备份内容、trust 合并），
//     以及「响应码/错误码/首行 message」上。
//
// 设计依据：docs/design/v1.8-interaction-upgrade.md §2.1.3 第 20/23/24/25 条 + 卡 A1–A4。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUILTIN_EXEC_NAMES,
  execBuiltin,
  loginState,
  resetBuiltinExecState,
  resolvePiCli,
} from "../src/builtin-exec.mjs";
import { canonicalCwd } from "../src/pi-config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

function mkTmp(t, prefix = "pi-shell-exec-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function mkAgentDir(t, settings = null) {
  const agentDir = mkTmp(t, "pi-shell-exec-agent-");
  if (settings) fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  return agentDir;
}

/** 登录桩：`writeAfterMs >= 0` → 到点写 auth.json；`< 0` → 什么都不写直接退出（用于超时） */
function loginStub(dir, writeAfterMs) {
  const file = path.join(dir, `login-${writeAfterMs}.cjs`);
  fs.writeFileSync(
    file,
    `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const delay = ${writeAfterMs};
if (delay < 0) {
  process.exit(0);
}
setTimeout(() => {
  try {
    fs.writeFileSync(
      path.join(process.env.PI_SHELL_AGENT_DIR, "auth.json"),
      JSON.stringify({ stub: { key: "fixture", at: Date.now() } }, null, 2),
      "utf8",
    );
  } catch {}
  process.exit(0);
}, delay);
`,
    "utf8",
  );
  return file;
}

/** 登出桩：指定退出码与 stderr（验证「message 只含首行」） */
function logoutStub(dir, exitCode, stderr = "") {
  const file = path.join(dir, `logout-${exitCode}-${stderr.length}.cjs`);
  fs.writeFileSync(
    file,
    `"use strict";
process.stdout.write("stdout ignored\\n");
${stderr ? `process.stderr.write(${JSON.stringify(stderr)});\n` : ""}process.exit(${exitCode});
`,
    "utf8",
  );
  return file;
}

const noCli = () => null;

/** gh 桩：`mode` 决定成功 / 失败 / 慢；调用次数写进 `<file>.calls`（证据/单测看「是否真的调了」） */
function ghStub(dir, name, { exitCode = 0, stdout = "https://gist.github.com/stub/abc123\n", stderr = "", delayMs = 0 } = {}) {
  const file = path.join(dir, `${name}.cjs`);
  fs.writeFileSync(
    file,
    `"use strict";
const fs = require("node:fs");
try { fs.appendFileSync(${JSON.stringify(`${file}.calls`)}, JSON.stringify(process.argv.slice(2)) + "\\n"); } catch {}
const run = () => {
${stdout ? `  process.stdout.write(${JSON.stringify(stdout)});\n` : ""}${stderr ? `  process.stderr.write(${JSON.stringify(stderr)});\n` : ""}  process.exit(${exitCode});
};
${delayMs > 0 ? `setTimeout(run, ${delayMs});` : "run();"}
`,
    "utf8",
  );
  return file;
}

function callCount(file) {
  try {
    return fs.readFileSync(`${file}.calls`, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// ---------------------------------------------------------------------------
// 1) login：缺 provider / CLI 缺失 / 单例 / 监听 / 超时
// ---------------------------------------------------------------------------

test("login：缺 provider → 400 PROVIDER_REQUIRED；provider 非法字符 → 400 BAD_VALUE", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);

  resetBuiltinExecState();
  const missing = await execBuiltin({ name: "login", agentDir, cwd, resolveCli: noCli });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.kind, "login");
  assert.equal(missing.body.code, "PROVIDER_REQUIRED");
  assert.match(missing.body.message, /pi auth login/);

  for (const bad of ["openai'; rm -rf /", "a b", "-x", "openai&calc"]) {
    const res = await execBuiltin({ name: "login", args: [bad], agentDir, cwd, resolveCli: noCli });
    assert.equal(res.status, 400, `provider=${bad} 应被拒`);
    assert.equal(res.body.code, "BAD_VALUE", `provider=${bad} 的错误码`);
  }
  assert.equal(loginState().active, false, "被拒的请求不应留下单例状态");
});

test("login：pi CLI 找不到（注入桩）→ 501 PI_CLI_MISSING + 可复制命令", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  resetBuiltinExecState();
  const res = await execBuiltin({ name: "login", args: ["openai"], agentDir, cwd, resolveCli: noCli });
  assert.equal(res.status, 501);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, "PI_CLI_MISSING");
  assert.equal(res.body.result.command, "pi auth login openai");
  assert.match(res.body.message, /where pi/);
  assert.equal(loginState().active, false);
});

test("login：单例（第二次 → 409 CONFLICT）+ 监听 auth.json（800ms 内 changed:true）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const stub = loginStub(cwd, 600);
  resetBuiltinExecState();

  const opts = {
    name: "login",
    args: ["stubprovider"],
    agentDir,
    cwd,
    env: { PI_SHELL_PI_CLI: stub },
    loginPollMs: 50,
    loginTimeoutMs: 8000,
  };
  const first = execBuiltin(opts);
  assert.equal(loginState().active, true, "第一次登录应占用单例");
  const second = await execBuiltin(opts);
  assert.equal(second.status, 409, "第二次必须 409");
  assert.equal(second.body.code, "CONFLICT");
  assert.equal(second.body.ok, false);

  const done = await first;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.ok, true);
  assert.equal(done.body.kind, "login");
  assert.equal(done.body.result.changed, true);
  assert.ok(done.body.result.ms >= 500, `应在桩写盘之后才回（ms=${done.body.result.ms}）`);
  assert.ok(done.body.result.ms < 5000, `应在 800ms 量级内察觉（ms=${done.body.result.ms}）`);
  assert.ok(fs.existsSync(path.join(agentDir, "auth.json")), "桩应写出 auth.json");
  assert.equal(loginState().active, false, "结束后单例应释放");
});

test("login：auth.json 一直不变 → AUTH_TIMEOUT（超时缩短到 1.5s）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const stub = loginStub(cwd, -1); // 直接退出，不改 auth.json
  resetBuiltinExecState();
  const res = await execBuiltin({
    name: "login",
    args: ["stubprovider"],
    agentDir,
    cwd,
    env: { PI_SHELL_PI_CLI: stub },
    loginPollMs: 50,
    loginTimeoutMs: 1500,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, "AUTH_TIMEOUT");
  assert.equal(res.body.result.changed, false);
  assert.ok(res.body.result.ms >= 1400, `ms=${res.body.result.ms}`);
  assert.equal(loginState().active, false);
});

// ---------------------------------------------------------------------------
// 2) logout：退出码即结果
// ---------------------------------------------------------------------------

test("logout：退出码 0 → ok；退出码 1 → AUTH_LOGOUT_FAILED 且 message 只含 stderr 首行", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  resetBuiltinExecState();

  const okStub = logoutStub(cwd, 0);
  const ok = await execBuiltin({
    name: "logout",
    args: ["stubprovider"],
    agentDir,
    cwd,
    env: { PI_SHELL_PI_CLI: okStub },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.kind, "logout");
  assert.equal(ok.body.result.exitCode, 0);

  const badStub = logoutStub(cwd, 1, 'Error: Unknown provider "ghost".\nStored credentials: none\n');
  const bad = await execBuiltin({
    name: "logout",
    args: ["ghost"],
    agentDir,
    cwd,
    env: { PI_SHELL_PI_CLI: badStub },
  });
  assert.equal(bad.status, 200);
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.code, "AUTH_LOGOUT_FAILED");
  assert.equal(bad.body.message, 'Error: Unknown provider "ghost".');
  assert.ok(!bad.body.message.includes("Stored credentials"), "message 只带首行");
  assert.equal(bad.body.result.exitCode, 1);
});

test("logout：缺 provider → 400 PROVIDER_REQUIRED（pi 1.9.1 没有「全部登出」）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  resetBuiltinExecState();
  const res = await execBuiltin({ name: "logout", agentDir, cwd, env: { PI_SHELL_PI_CLI: logoutStub(cwd, 0) } });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "PROVIDER_REQUIRED");
});

// ---------------------------------------------------------------------------
// 3) settings-set
// ---------------------------------------------------------------------------

const SETTINGS_FIXTURE = {
  $schema: "https://pi.dev/schemas/settings.schema.json",
  httpProxy: "http://127.0.0.1:7897",
  defaultProvider: "deepseek",
  defaultModel: "deepseek-chat",
  cacheWarming: "idle",
  compaction: { enabled: true, reserveTokens: 40000, keepRecentTokens: 20000 },
  lastChangelogVersion: "1.5.0",
};

test("settings-set：合法键写入 → 读回一致 + 未涉及字段全保留 + 备份生成 + needsRestart", async (t) => {
  const agentDir = mkAgentDir(t, SETTINGS_FIXTURE);
  const file = path.join(agentDir, "settings.json");

  const res = await execBuiltin({ name: "settings-set", args: ["cacheWarming", "streaming"], agentDir });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.result.changed, ["cacheWarming"]);
  assert.equal(res.body.result.needsRestart, true, "global settings 重启后生效要如实告知");
  assert.equal(res.body.result.note, "global-only", "cacheWarming 是 global only");
  assert.equal(res.body.result.file, file);

  const after = readJson(file);
  assert.equal(after.cacheWarming, "streaming", "写入应读回一致");
  assert.equal(after.httpProxy, SETTINGS_FIXTURE.httpProxy, "未涉及字段必须保留");
  assert.equal(after.defaultModel, SETTINGS_FIXTURE.defaultModel);
  assert.equal(after.defaultProvider, SETTINGS_FIXTURE.defaultProvider);
  assert.equal(after.$schema, SETTINGS_FIXTURE.$schema);
  assert.equal(after.lastChangelogVersion, SETTINGS_FIXTURE.lastChangelogVersion);
  assert.deepEqual(after.compaction, SETTINGS_FIXTURE.compaction, "compaction 其它字段不能丢");

  const backups = fs.readdirSync(path.join(agentDir, "backups")).filter((n) => n.startsWith("settings-"));
  assert.equal(backups.length, 1, `应生成 1 份备份（实际 ${backups.join(",")}）`);
  assert.deepEqual(readJson(path.join(agentDir, "backups", backups[0])), SETTINGS_FIXTURE, "备份必须是写前原文");
  assert.ok(!fs.readdirSync(agentDir).some((n) => n.includes(".tmp-")), "临时文件应已被 rename 掉");
});

test("settings-set：嵌套键 compaction.enabled 只改目标字段", async (t) => {
  const agentDir = mkAgentDir(t, SETTINGS_FIXTURE);
  const res = await execBuiltin({ name: "settings-set", args: ["compaction.enabled", "false"], agentDir });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.note, undefined, "非 global-only 键不带 note");
  const after = readJson(path.join(agentDir, "settings.json"));
  assert.equal(after.compaction.enabled, false);
  assert.equal(after.compaction.reserveTokens, 40000, "同层其它字段必须保留");
  assert.equal(after.compaction.keepRecentTokens, 20000);
});

test("settings-set：enabledModels 用 JSON 数组字符串写入，非法值 → 400 BAD_VALUE", async (t) => {
  const agentDir = mkAgentDir(t, SETTINGS_FIXTURE);
  const ok = await execBuiltin({
    name: "settings-set",
    args: ["enabledModels", '["deepseek/deepseek-chat","anthropic/claude"]'],
    agentDir,
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(readJson(path.join(agentDir, "settings.json")).enabledModels, [
    "deepseek/deepseek-chat",
    "anthropic/claude",
  ]);

  const cases = [
    ["cacheWarming", "always"],
    ["cacheWarming", '""'],
    ["defaultThinkingLevel", "maximal"],
    ["defaultModel", '""'],
    ["compaction.enabled", '"yes"'],
    ["enabledModels", '"not-an-array"'],
    ["enabledModels", '["a",3]'],
  ];
  for (const [key, value] of cases) {
    const bad = await execBuiltin({ name: "settings-set", args: [key, value], agentDir });
    assert.equal(bad.status, 400, `${key}=${value} 应 400`);
    assert.equal(bad.body.code, "BAD_VALUE", `${key}=${value} 的错误码`);
    assert.equal(bad.body.ok, false);
  }
  // 拒绝之后原文不能被改坏
  assert.equal(readJson(path.join(agentDir, "settings.json")).cacheWarming, SETTINGS_FIXTURE.cacheWarming);
});

test("settings-set：白名单外的键 → 400 BAD_REQUEST（httpProxy 等不许动）", async (t) => {
  const agentDir = mkAgentDir(t, SETTINGS_FIXTURE);
  for (const key of ["httpProxy", "theme", "sessionShareDestination", ""]) {
    const res = await execBuiltin({ name: "settings-set", args: [key, "x"], agentDir });
    assert.equal(res.status, 400, `键 ${key} 应被拒`);
    assert.equal(res.body.code, "BAD_REQUEST");
  }
  assert.deepEqual(readJson(path.join(agentDir, "settings.json")), SETTINGS_FIXTURE, "被拒后原文不动");
});

test("scoped-models-set：写 settings.enabledModels（等价 /scoped-models）", async (t) => {
  const agentDir = mkAgentDir(t, SETTINGS_FIXTURE);
  const res = await execBuiltin({ name: "scoped-models-set", args: ["deepseek/deepseek-chat", "openai/gpt-5"], agentDir });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.kind, "scoped-models-set");
  assert.deepEqual(readJson(path.join(agentDir, "settings.json")).enabledModels, [
    "deepseek/deepseek-chat",
    "openai/gpt-5",
  ]);
});

test("settings-set：settings.json 不是合法 JSON → 409 CONFLICT（不静默覆盖）", async (t) => {
  const agentDir = mkAgentDir(t);
  fs.writeFileSync(path.join(agentDir, "settings.json"), "{ not json", "utf8");
  const res = await execBuiltin({ name: "settings-set", args: ["cacheWarming", "idle"], agentDir });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "CONFLICT");
  assert.equal(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"), "{ not json", "原文必须原样保留");
});

// ---------------------------------------------------------------------------
// 4) trust
// ---------------------------------------------------------------------------

test("trust：首写 → trust.json 含当前 cwd（canonical）且值为布尔", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t, "pi-shell-exec-project-");
  const res = await execBuiltin({ name: "trust", agentDir, cwd });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.kind, "trust");
  assert.equal(res.body.result.decision, "always");
  assert.equal(res.body.result.needsRestart, true);
  const file = path.join(agentDir, "trust.json");
  assert.equal(res.body.result.file, file);
  const data = readJson(file);
  assert.deepEqual(Object.keys(data), [canonicalCwd(cwd)]);
  assert.equal(data[canonicalCwd(cwd)], true, "pi 只认 true/false/null，不能写字符串");
});

test("trust：合并写 → 既有其它目录记录保留（never 落 false）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t, "pi-shell-exec-project-");
  const legacy = { "C:\\legacy\\project": false, "D:\\another": true };
  fs.writeFileSync(path.join(agentDir, "trust.json"), `${JSON.stringify(legacy, null, 2)}\n`, "utf8");

  const res = await execBuiltin({ name: "trust", args: ["never"], agentDir, cwd });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.decision, "never");
  const data = readJson(path.join(agentDir, "trust.json"));
  assert.equal(data["C:\\legacy\\project"], false, "既有条目必须保留");
  assert.equal(data["D:\\another"], true);
  assert.equal(data[canonicalCwd(cwd)], false);
  // 二次写产生备份（写前原文）
  const backups = fs.readdirSync(path.join(agentDir, "backups")).filter((n) => n.startsWith("trust-"));
  assert.equal(backups.length, 1);
  assert.deepEqual(readJson(path.join(agentDir, "backups", backups[0])), legacy);
});

test("trust：非法 decision → 400 BAD_VALUE", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t, "pi-shell-exec-project-");
  for (const decision of ["maybe", "TRUE!", 42]) {
    const res = await execBuiltin({ name: "trust", args: [String(decision)], agentDir, cwd });
    assert.equal(res.status, 400, `decision=${decision} 应被拒`);
    assert.equal(res.body.code, "BAD_VALUE");
  }
  assert.ok(!fs.existsSync(path.join(agentDir, "trust.json")), "被拒的写入不应落盘");
});

// ---------------------------------------------------------------------------
// 5) 白名单
// ---------------------------------------------------------------------------

test("白名单外的 name → 400 BAD_REQUEST（llama / reload 走这里必须被拒）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  assert.deepEqual([...BUILTIN_EXEC_NAMES], [
    "login",
    "logout",
    "settings-set",
    "scoped-models-set",
    "trust",
    "changelog",
    "bug",
    "share",
  ]);
  for (const name of ["llama", "reload", "settings", "model", "exp", "LOGIN", "", undefined, null, 42]) {
    const res = await execBuiltin({ name, agentDir, cwd });
    assert.equal(res.status, 400, `name=${JSON.stringify(name)} 应 400`);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, "BAD_REQUEST");
  }
});

// ---------------------------------------------------------------------------
// 6) #77d · changelog / bug / share
// ---------------------------------------------------------------------------

/** 3 段 CHANGELOG（新→旧） */
function changelogFixture(dir, { lastSectionLines = 3 } = {}) {
  const file = path.join(dir, "CHANGELOG.md");
  const many = Array.from({ length: lastSectionLines }, (_, i) => `- old item ${i + 1}`).join("\n");
  fs.writeFileSync(
    file,
    [
      "# Changelog",
      "",
      "## [1.3.0] - 2026-03-03",
      "",
      "### New Features",
      "",
      "- three-feature-a",
      "- three-feature-b",
      "",
      "## [1.2.0] - 2026-02-02",
      "- two-feature",
      "",
      "## [1.1.0] - 2026-01-01",
      many,
      "",
    ].join("\n"),
    "utf8",
  );
  return file;
}

test("changelog：桩 CHANGELOG（3 段）→ 取 5 段时只回 3 段、顺序新→旧", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const file = changelogFixture(cwd);
  const res = await execBuiltin({ name: "changelog", args: ["5"], agentDir, cwd, changelogFile: file });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.kind, "changelog");
  assert.equal(res.body.result.file, file);
  const versions = res.body.result.sections.map((s) => s.version);
  assert.deepEqual(versions, ["1.3.0", "1.2.0", "1.1.0"], "顺序必须新→旧");
  assert.equal(res.body.result.sections[0].date, "2026-03-03");
  assert.ok(res.body.result.sections[0].lines.includes("- three-feature-a"), "段内条目要点整行保留");
  assert.equal(res.body.result.sections.every((s) => s.truncated === false), true);
});

test("changelog：单段 60 行 → 截断到 40 行且 truncated:true", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const file = changelogFixture(cwd, { lastSectionLines: 60 });
  const res = await execBuiltin({ name: "changelog", agentDir, cwd, changelogFile: file });
  assert.equal(res.status, 200);
  const last = res.body.result.sections[2];
  assert.equal(last.version, "1.1.0");
  assert.equal(last.truncated, true);
  assert.equal(last.lines.length, 40);
  // 默认 5 段：文件只有 3 段 → 不多饿
  assert.equal(res.body.result.sections.length, 3);
});

test("changelog：文件不存在 → 501 CHANGELOG_NOT_FOUND（不写盘、不猜路径）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const missing = path.join(cwd, "no-such-CHANGELOG.md");
  const res = await execBuiltin({ name: "changelog", agentDir, cwd, changelogFile: missing });
  assert.equal(res.status, 501);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, "CHANGELOG_NOT_FOUND");
  assert.deepEqual(res.body.result.candidates, [missing]);
  assert.equal(fs.existsSync(missing), false, "只读命令不得把文件写出来");
});

test("bug：报告落盘、五段齐全、fake key/token 被脱敏（redactions ≥ 2）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t, "pi-shell-bug-");
  const logDir = path.join(cwd, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, "bridge.log"),
    [
      "2026-01-01T00:00:00Z|info|start",
      `2026-01-01T00:00:01Z|warn|api_key=${"s" + "k-" + "A1b2C3d4E5f6G7h8"}`,
      "2026-01-01T00:00:02Z|info|token=supersecretvalue",
      "2026-01-01T00:00:03Z|info|Authorization: Bearer abcdef1234567890",
      "2026-01-01T00:00:04Z|info|tailline",
    ].join("\n") + "\n",
    "utf8",
  );
  fs.writeFileSync(path.join(logDir, "web.log"), "web-line-1\nweb-line-2\n", "utf8");
  const res = await execBuiltin({
    name: "bug",
    args: ["点", "发送", "没反应"],
    agentDir,
    cwd,
    logDir,
    client: "col-1",
    shellVersion: "1.7.4",
    piVersion: "1.9.1",
    health: { pid: 4321, state: "idle", starting: false, startingMs: 0, model: "fake/model-boot" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.kind, "bug");
  const { path: file, bytes, redactions, logs } = res.body.result;
  assert.match(path.basename(file), /^bug-\d{8}-\d{6}\.md$/);
  assert.equal(path.dirname(file), path.join(cwd, ".pi", "reports"));
  assert.ok(fs.existsSync(file), "报告文件必须真的存在");
  const text = fs.readFileSync(file, "utf8");
  assert.equal(fs.statSync(file).size, bytes);
  for (const head of ["# 问题描述", "## 环境", "## 引擎状态", "## 最近日志", "## 复现步骤"]) {
    assert.ok(text.includes(head), `报告缺段：${head}`);
  }
  assert.ok(text.includes("点 发送 没反应"), "描述来自 args.join(\" \")");
  assert.ok(text.includes("1.7.4") && text.includes("1.9.1") && text.includes("col-1"));
  assert.ok(text.includes("pid：4321") && text.includes("fake/model-boot"), "引擎状态同 /api/health 口径");
  assert.ok(redactions >= 2, `redactions 应 ≥ 2（实得 ${redactions}）`);
  assert.equal(/s[k]-A1b2C3d4E5f6G7h8/.test(text), false, "API-key 类 key 必须被抹掉");
  assert.equal(/supersecretvalue/.test(text), false, "token 值必须被抹掉");
  assert.equal(/abcdef1234567890/.test(text), false, "Bearer 值必须被抹掉");
  assert.ok(text.includes("***"));
  assert.ok(logs.includes("bridge.log") && logs.includes("web.log"), "bridge.log 与 web*.log 都要取尾部");
  assert.ok(text.includes("tailline"), "日志尾部原文（未脱敏部分）保留");
  assert.ok(text.includes("web-line-2"));
});

test("bug：超 256KB → 截断文件并标 truncated:true", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t, "pi-shell-bug-big-");
  const logDir = path.join(cwd, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const big = "x".repeat(7000);
  fs.writeFileSync(path.join(logDir, "bridge.log"), Array.from({ length: 60 }, () => big).join("\n") + "\n", "utf8");
  const res = await execBuiltin({ name: "bug", agentDir, cwd, logDir, shellVersion: "1.7.4", piVersion: "1.9.1" });
  assert.equal(res.status, 200);
  assert.equal(res.body.result.truncated, true);
  assert.equal(res.body.result.bytes, 256 * 1024);
  assert.equal(fs.statSync(res.body.result.path).size, 256 * 1024);
});

test("share：gh 缺失 → 501 GITHUB_CLI_MISSING + 安装提示", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const sessionFile = path.join(cwd, "s.jsonl");
  fs.writeFileSync(sessionFile, "{}\n", "utf8");
  const res = await execBuiltin({ name: "share", agentDir, cwd, sessionFile, confirm: true, ghCli: null });
  assert.equal(res.status, 501);
  assert.equal(res.body.code, "GITHUB_CLI_MISSING");
  assert.match(res.body.hint, /安装 GitHub CLI/);
  assert.ok(!fs.existsSync(path.join(cwd, "gh.cjs.calls")), "没装 gh 时不得发起任何外部调用");
});

test("share：没有 confirm:true → 400 CONFIRM_REQUIRED（带警告文案）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const sessionFile = path.join(cwd, "s.jsonl");
  fs.writeFileSync(sessionFile, "{}\n", "utf8");
  const stub = ghStub(cwd, "gh-ok");
  resetBuiltinExecState();
  const res = await execBuiltin({ name: "share", agentDir, cwd, sessionFile, ghCli: stub });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "CONFIRM_REQUIRED");
  assert.match(res.body.warning, /私有 gist/);
  assert.equal(callCount(stub), 0, "未确认时不得调用 gh");
});

test("share：空会话（没有 sessionFile）→ 409 NO_SESSION_FILE", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const stub = ghStub(cwd, "gh-ok");
  resetBuiltinExecState();
  for (const sessionFile of [null, path.join(cwd, "not-landed.jsonl")]) {
    const res = await execBuiltin({ name: "share", agentDir, cwd, sessionFile, confirm: true, ghCli: stub });
    assert.equal(res.status, 409, `sessionFile=${sessionFile}`);
    assert.equal(res.body.code, "NO_SESSION_FILE");
  }
  assert.equal(callCount(stub), 0, "空会话不得调用 gh");
});

test("share：桩 gh 成功 → 返回 gist url + private:true；--private 与文件路径确实传给了 gh", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const sessionFile = path.join(cwd, "sess.jsonl");
  fs.writeFileSync(sessionFile, '{"type":"message"}\n', "utf8");
  const stub = ghStub(cwd, "gh-ok");
  const events = [];
  resetBuiltinExecState();
  const res = await execBuiltin({
    name: "share",
    agentDir,
    cwd,
    sessionFile,
    sessionId: "abcdef12-3456",
    confirm: true,
    ghCli: stub,
    client: "col-1",
    log: (level, event, fields) => events.push({ level, event, fields }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.result.url, "https://gist.github.com/stub/abc123");
  assert.equal(res.body.result.private, true);
  assert.match(res.body.warning, /私有 gist/);
  const argv = JSON.parse(fs.readFileSync(`${stub}.calls`, "utf8").trim());
  assert.deepEqual(argv.slice(0, 4), ["gist", "create", "--private", sessionFile]);
  assert.deepEqual(argv.slice(4, 6), ["--desc", "pi-shell session abcdef12-3456"]);
  const created = events.find((e) => e.event === "share_created");
  assert.ok(created, "必须记 share_created");
  assert.equal(created.fields.urlHost, "gist.github.com");
  assert.equal(Object.values(created.fields).includes(res.body.result.url), false, "日志里不放完整 URL");
});

test("share：桩 gh 退出码 1 → 502 GH_FAILED，message 只含 stderr 首行", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const sessionFile = path.join(cwd, "sess.jsonl");
  fs.writeFileSync(sessionFile, "{}\n", "utf8");
  const stub = ghStub(cwd, "gh-bad", {
    exitCode: 1,
    stdout: "",
    stderr: "HTTP 401: Bad credentials\n  at second-line-should-not-appear\n",
  });
  resetBuiltinExecState();
  const res = await execBuiltin({ name: "share", agentDir, cwd, sessionFile, confirm: true, ghCli: stub });
  assert.equal(res.status, 502);
  assert.equal(res.body.code, "GH_FAILED");
  assert.equal(res.body.message, "HTTP 401: Bad credentials");
  assert.equal(res.body.result.exitCode, 1);
});

test("share：单例（同时两个上传 → 第二个 409，只调一次 gh）", async (t) => {
  const agentDir = mkAgentDir(t);
  const cwd = mkTmp(t);
  const sessionFile = path.join(cwd, "sess.jsonl");
  fs.writeFileSync(sessionFile, "{}\n", "utf8");
  const stub = ghStub(cwd, "gh-slow", { delayMs: 400 });
  resetBuiltinExecState();
  const opts = { name: "share", agentDir, cwd, sessionFile, confirm: true, ghCli: stub };
  const [a, b] = await Promise.all([execBuiltin(opts), execBuiltin(opts)]);
  const rows = [a, b].map((r) => ({ status: r.status, code: r.body.code }));
  assert.equal(rows.filter((r) => r.status === 200).length, 1, JSON.stringify(rows));
  assert.equal(rows.filter((r) => r.code === "CONFLICT").length, 1, JSON.stringify(rows));
  assert.equal(callCount(stub), 1, "第二个请求不得再起一个 gh");
  resetBuiltinExecState();
});

// ---------------------------------------------------------------------------
// 7) pi CLI 解析
test("resolvePiCli：PI_SHELL_PI_CLI 桩优先；.cjs/.mjs 走 node", () => {
  const cli = resolvePiCli({ agentDir: path.join(HERE, "no-such-agent"), env: { PI_SHELL_PI_CLI: "C:/tmp/stub.cjs" } });
  assert.equal(cli?.source, "PI_SHELL_PI_CLI");
  assert.equal(cli.viaNode, true);
  const exe = resolvePiCli({ agentDir: path.join(HERE, "no-such-agent"), env: { PI_SHELL_PI_CLI: "C:/tmp/fake-pi.exe" } });
  assert.equal(exe?.viaNode, false);
});
