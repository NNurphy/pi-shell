// #81 单测：模型清单只读磁盘（引擎只打 loaded 标，⟳ 永不重启）
//
// maintainer 决定（2026-12-12）：「模型表永不重启，也没问题」——正确形态是
// 「我读到了，我还切了这个模型，真的要用了（如果这时候确实需要重启）再重启」。
//
// 被测：
//   · bridge/src/models-config.mjs 的 listDiskModels（磁盘是真源）
//   · bridge/src/models-api.mjs 的 respondModels / reloadModels（判定与编排的唯一实现）
//
// 覆盖（对应任务卡 C1–C5）：
//   C1 只输出有凭据的 provider；loaded 默认 false；缺字段容错
//   C2 引擎 not-ready → 200 + 磁盘清单 + 全 loaded:false；引擎 ready 且有 2 个 → 这 2 个 loaded:true
//   C3 ⟳ 的重启桩计数 = 0（核心断言）+ added/removed 计数正确
//   C4 凭据过滤不回归（无 auth 的 provider 不出现）
//   C5 响应里不含任何 key 明文
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { diskModelFiles, invalidateModelsConfig, listDiskModels, readConfiguredProviders } from "../src/models-config.mjs";
import { markLoaded, reloadModels, respondModels } from "../src/models-api.mjs";

const SECRET_DEEPSEEK = "s" + "k-fake-disk-deepseek-0123456789abcdef";
const SECRET_ENV_ONLY = "s" + "k-fake-disk-envonly-00aa11bb22cc33dd";
const SECRET_RE = /s[k]-[A-Za-z0-9-]{6,}/;

/** 临时 agent 目录：只写本用例需要的文件 */
function newAgentDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-models-disk-"));
}

function writeJson(dir, file, value) {
  fs.writeFileSync(path.join(dir, file), JSON.stringify(value, null, 2));
}

/** 磁盘夹具：store 里有 deepseek(2) + openai(1) + fake(1，故意缺字段)，models.json 里有 relay(1) */
function writeDiskFixture(dir, { extraStore = {} } = {}) {
  writeJson(dir, "models-store.json", {
    deepseek: {
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek V4.1 Flash",
          provider: "deepseek",
          reasoning: true,
          thinkingLevelMap: { low: "low", high: "high" },
          contextWindow: 1000000,
          maxTokens: 384000,
        },
        { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", provider: "deepseek", reasoning: true },
      ],
      lastModified: 1,
      checkedAt: 2,
    },
    openai: { models: [{ id: "chat-latest", name: "Chat Latest", provider: "openai" }] },
    // 缺 name / reasoning / contextWindow：容错路径（name 回落到 id、reasoning 默认 false）
    fake: { models: [{ id: "model-bare" }] },
    ...extraStore,
  });
  writeJson(dir, "models.json", {
    providers: { relay: { baseUrl: "http://127.0.0.1:8317/v1", api: "openai-completions", models: [{ id: "relay-a", name: "Relay A" }] } },
  });
  // A 口径：只认文件里的凭据（不读环境变量）
  writeJson(dir, "auth.json", { deepseek: { type: "api_key", key: SECRET_DEEPSEEK } });
}

/** 假引擎：state / 模型表可控（不 spawn 真进程） */
function fakeEngine({ state = "idle", models = [] } = {}) {
  const rpc = {
    state,
    models,
    _pending: new Map(),
    _openUiRequests: new Map(),
    snapshot: () => ({ pid: 4242, state: rpc.state }),
    request: async (type) => {
      if (type !== "get_available_models") throw new Error(`unexpected command: ${type}`);
      return { models: rpc.models };
    },
  };
  return { id: "c1", owner: "c1", rpc, extra: {}, state };
}

const collect = () => {
  const sent = [];
  return { sent, send: (status, body) => sent.push({ status, body }) };
};

const diskOf = (dir, includeUnconfigured) => () => ({
  models: listDiskModels({ agentDir: dir, includeUnconfigured }),
  files: diskModelFiles({ agentDir: dir }),
});

const noRetry = { retryDelays: [], sleep: async () => {} };

// ---------- C1 ----------

test("C1 listDiskModels：只输出有凭据的 provider（loaded 默认 false + 缺字段容错）", () => {
  const dir = newAgentDir();
  writeDiskFixture(dir);
  invalidateModelsConfig();

  const all = listDiskModels({ agentDir: dir, includeUnconfigured: true });
  assert.deepEqual([...new Set(all.map((m) => m.provider))].sort(), ["deepseek", "fake", "openai", "relay"]);
  assert.equal(all.length, 5, "store 4 条 + models.json 1 条");
  assert.ok(all.every((m) => m.loaded === false), "loaded 默认 false（只有引擎表能打 true）");

  const usable = listDiskModels({ agentDir: dir });
  assert.deepEqual([...new Set(usable.map((m) => m.provider))], ["deepseek"], "只留有凭据的 provider");
  assert.deepEqual(usable.map((m) => m.id), ["deepseek-flash", "deepseek-v4-pro"]);

  const flash = usable.find((m) => m.id === "deepseek-flash");
  assert.equal(flash.name, "DeepSeek V4.1 Flash");
  assert.equal(flash.reasoning, true);
  assert.equal(flash.contextWindow, 1000000);
  assert.equal(flash.maxTokens, 384000);
  assert.deepEqual(flash.thinkingLevelMap, { low: "low", high: "high" });

  // 缺字段容错：name 回落 id、reasoning 默认 false、可选字段不出现
  const bare = all.find((m) => m.id === "model-bare");
  assert.equal(bare.name, "model-bare");
  assert.equal(bare.reasoning, false);
  assert.equal("contextWindow" in bare, false);
  assert.equal("thinkingLevelMap" in bare, false);
});

test("C1b 文件缺失 / 解析失败 → 空数组 + warn（不抛，端点照常 200）", async () => {
  const empty = newAgentDir();
  invalidateModelsConfig();
  assert.deepEqual(listDiskModels({ agentDir: empty }), []);
  assert.deepEqual(diskModelFiles({ agentDir: empty }), []);

  const broken = newAgentDir();
  fs.writeFileSync(path.join(broken, "models-store.json"), "{ 这不是 JSON");
  writeJson(broken, "auth.json", { deepseek: { type: "api_key", key: SECRET_DEEPSEEK } });
  invalidateModelsConfig();
  const events = [];
  assert.deepEqual(listDiskModels({ agentDir: broken, log: (level, event, fields) => events.push({ level, event, fields }) }), []);
  assert.ok(events.some((e) => e.event === "models_store_unreadable"), "坏 JSON 要打 warn models_store_unreadable");

  // 端点：磁盘空 + 引擎就绪 → 仍然 200（warming=true，前端退避重试）
  const engine = fakeEngine({ state: "idle", models: [{ provider: "deepseek", id: "deepseek-flash" }] });
  const { sent, send } = collect();
  const body = await respondModels(engine, { listDisk: diskOf(empty, true), fetchModels: (t) => t.rpc.request("get_available_models"), send, ...noRetry });
  assert.equal(sent[0].status, 200);
  assert.deepEqual(body.models, []);
  assert.equal(body.warming, true);
});

// ---------- C2 ----------

test("C2 引擎 not-ready → /api/models 200 + 磁盘清单 + 全部 loaded:false（sources.engine=not-ready）", async () => {
  const dir = newAgentDir();
  writeDiskFixture(dir);
  invalidateModelsConfig();

  for (const state of ["not_started", "starting", "crashed", "failed", "stopping"]) {
    const engine = fakeEngine({ state, models: [{ provider: "deepseek", id: "deepseek-flash" }] });
    const { sent, send } = collect();
    const body = await respondModels(engine, {
      listDisk: diskOf(dir, false),
      fetchModels: (t) => t.rpc.request("get_available_models"),
      send,
      ...noRetry,
    });
    assert.equal(sent[0].status, 200, `${state} 必须 200`);
    assert.equal(sent[0].body, body);
    assert.equal(body.models.length, 2, "磁盘清单照常给（不看引擎状态）");
    assert.ok(body.models.every((m) => m.loaded === false), `${state}：全部 loaded:false`);
    assert.equal(body.stale, true);
    assert.equal(body.engineState, state);
    assert.equal(body.starting, state === "starting");
    assert.deepEqual(body.sources, { disk: ["models-store.json", "models.json"], engine: "not-ready" });
  }

  // 引擎为 null（桥刚起 / 该列还没有引擎）→ 同样 200 + 磁盘清单
  const { sent, send } = collect();
  const body = await respondModels(null, { listDisk: diskOf(dir, false), send, ...noRetry });
  assert.equal(sent[0].status, 200);
  assert.equal(body.models.length, 2);
  assert.equal(body.engineState, "not_started");
  assert.deepEqual(body.sources.engine, "not-ready");
});

test("C2b 引擎 ready 且表里有 2 个 → 这 2 个 loaded:true，其余 loaded:false（清单不缩水）", async () => {
  const dir = newAgentDir();
  writeDiskFixture(dir, {
    extraStore: {
      // 同一个 provider 再多一个磁盘模型，引擎表里没有它 → loaded:false
      anthropic: { models: [{ id: "claude-fable-5", name: "Claude Fable 5", provider: "anthropic" }] },
    },
  });
  writeJson(dir, "auth.json", {
    deepseek: { type: "api_key", key: SECRET_DEEPSEEK },
    anthropic: { type: "api_key", key: "s" + "k-fake-disk-anthropic-0123456789" },
  });
  invalidateModelsConfig();

  const engine = fakeEngine({
    state: "idle",
    models: [
      { provider: "deepseek", id: "deepseek-flash", name: "DeepSeek V4.1 Flash" },
      { provider: "deepseek", id: "deepseek-v4-pro" },
    ],
  });
  const { sent, send } = collect();
  const body = await respondModels(engine, {
    listDisk: diskOf(dir, false),
    fetchModels: (t) => t.rpc.request("get_available_models"),
    send,
    ...noRetry,
  });
  assert.equal(sent[0].status, 200);
  assert.deepEqual(body.models.map((m) => `${m.id}:${m.loaded}`), [
    "deepseek-flash:true",
    "deepseek-v4-pro:true",
    "claude-fable-5:false",
  ]);
  assert.equal(body.stale, false, "引擎就绪 → loaded 标可信");
  assert.deepEqual(body.sources.engine, "ok");
  assert.equal(body.configuredCount, 3);
});

test("C2c 引擎取表抛错 / 返回空表 → 全部 loaded:false，仍然 200", async () => {
  const dir = newAgentDir();
  writeDiskFixture(dir);
  invalidateModelsConfig();

  const engine = fakeEngine({ state: "idle" });
  const boom = collect();
  const failed = await respondModels(engine, {
    listDisk: diskOf(dir, false),
    fetchModels: async () => {
      throw Object.assign(new Error("rpc timeout"), { code: "TIMEOUT" });
    },
    send: boom.send,
    ...noRetry,
  });
  assert.equal(boom.sent[0].status, 200);
  assert.equal(failed.models.length, 2);
  assert.ok(failed.models.every((m) => !m.loaded));
  assert.equal(failed.sources.engine, "not-ready");

  const empty = collect();
  const emptyBody = await respondModels(fakeEngine({ state: "idle", models: [] }), {
    listDisk: diskOf(dir, false),
    fetchModels: (t) => t.rpc.request("get_available_models"),
    send: empty.send,
    ...noRetry,
  });
  assert.equal(empty.sent[0].status, 200);
  assert.equal(emptyBody.models.length, 2);
  assert.ok(emptyBody.models.every((m) => !m.loaded));
});

// ---------- C3 ----------

test("C3 ⟳（/api/models/reload）重启桩计数 = 0（核心）+ added/removed 计数正确", async () => {
  const dir = newAgentDir();
  writeDiskFixture(dir);
  invalidateModelsConfig();

  const restartCalls = { n: 0 };
  const engine = fakeEngine({ state: "idle", models: [{ provider: "deepseek", id: "deepseek-flash" }] });
  // 故意把一个 restartEngine 塞进 deps：编排里没有这条依赖 → 必须一次都不被调用
  const deps = {
    listDisk: diskOf(dir, false),
    fetchModels: (t) => t.rpc.request("get_available_models"),
    readConfig: () => ({ providers: readConfiguredProviders({ agentDir: dir }), declaredProviders: new Set(["deepseek"]) }),
    restartEngine: () => {
      restartCalls.n += 1;
    },
    log: () => {},
  };

  const first = await reloadModels(engine, deps);
  assert.equal(restartCalls.n, 0, "⟳ 绝不重启引擎");
  assert.equal(first.engine, "ok");
  assert.equal(first.added, 2, "第一次重读：磁盘 2 个全是新增");
  assert.equal(first.removed, 0);
  assert.equal(first.needsEngineRestart, false, "provider 在引擎表里 → 纯判定 false");
  assert.deepEqual(first.models.map((m) => `${m.id}:${m.loaded}`), ["deepseek-flash:true", "deepseek-v4-pro:false"]);

  // 第二次：磁盘没变 → added/removed 都为 0（不重复计数）
  const second = await reloadModels(engine, deps);
  assert.equal(restartCalls.n, 0);
  assert.equal(second.added, 0);
  assert.equal(second.removed, 0);

  // 磁盘删掉一个 deepseek 模型 + 加一个新模型 → removed=1 / added=1
  writeDiskFixture(dir, {});
  const store = JSON.parse(fs.readFileSync(path.join(dir, "models-store.json"), "utf8"));
  store.deepseek.models = [{ id: "deepseek-flash", name: "DeepSeek V4.1 Flash", provider: "deepseek" }];
  store.deepseek.models.push({ id: "deepseek-v5", name: "DeepSeek V5", provider: "deepseek" });
  writeJson(dir, "models-store.json", store);
  invalidateModelsConfig();
  const third = await reloadModels(engine, deps);
  assert.equal(restartCalls.n, 0, "磁盘变化也绝不重启");
  assert.equal(third.added, 1);
  assert.equal(third.removed, 1);
  assert.deepEqual(third.models.map((m) => m.id), ["deepseek-flash", "deepseek-v5"]);
});

test("C3b ⟳ 在引擎 not-ready 时也照常重读磁盘（engine=not-ready，不 5xx、不重启）", async () => {
  const dir = newAgentDir();
  writeDiskFixture(dir);
  invalidateModelsConfig();

  const restartCalls = { n: 0 };
  const engine = fakeEngine({ state: "starting", models: [] });
  const out = await reloadModels(engine, {
    listDisk: diskOf(dir, false),
    fetchModels: (t) => t.rpc.request("get_available_models"),
    readConfig: () => ({ providers: new Set(["deepseek"]), declaredProviders: new Set(["deepseek"]) }),
    restartEngine: () => {
      restartCalls.n += 1;
    },
    log: () => {},
  });
  assert.equal(restartCalls.n, 0);
  assert.equal(out.engine, "not-ready");
  assert.equal(out.stale, true);
  assert.equal(out.models.length, 2);
  assert.ok(out.models.every((m) => !m.loaded));
});

// ---------- C4 ----------

test("C4 凭据过滤不回归：没有 auth 的 provider 不出现（环境变量也不算凭据）", async () => {
  const dir = newAgentDir();
  writeDiskFixture(dir);
  invalidateModelsConfig();

  const prevOpenai = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = SECRET_ENV_ONLY; // A 口径：环境变量不参与判定
  try {
    const { sent, send } = collect();
    const body = await respondModels(fakeEngine({ state: "idle", models: [] }), {
      listDisk: diskOf(dir, false),
      fetchModels: (t) => t.rpc.request("get_available_models"),
      send,
      ...noRetry,
    });
    assert.equal(sent[0].status, 200);
    assert.ok(body.models.every((m) => m.provider === "deepseek"), "openai/fake/relay 没有凭据 → 不出现");
    assert.deepEqual(body.models.map((m) => m.id), ["deepseek-flash", "deepseek-v4-pro"]);
  } finally {
    if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenai;
  }

  // ?all=1：全量下发，但每项都带 configured（未配置的 false）——排障口径不回归
  const { sent, send } = collect();
  const allBody = await respondModels(fakeEngine({ state: "idle", models: [] }), {
    all: true,
    listDisk: diskOf(dir, true),
    fetchModels: (t) => t.rpc.request("get_available_models"),
    send,
    ...noRetry,
  });
  assert.equal(allBody.all, true);
  assert.equal(allBody.models.length, 5);
  assert.deepEqual(
    [...new Set(allBody.models.filter((m) => m.configured).map((m) => m.provider))],
    ["deepseek"],
  );
});

// ---------- C5 ----------

test("C5 响应里不含任何 key 明文（auth.json / credentials.env 两路）", async () => {
  const dir = newAgentDir();
  writeDiskFixture(dir);
  fs.writeFileSync(path.join(dir, "credentials.env"), `KIMI_API_KEY=${SECRET_ENV_ONLY}\n`);
  invalidateModelsConfig();

  const { sent, send } = collect();
  const engine = fakeEngine({ state: "idle", models: [{ provider: "deepseek", id: "deepseek-flash" }] });
  const body = await respondModels(engine, {
    all: true,
    listDisk: diskOf(dir, true),
    fetchModels: (t) => t.rpc.request("get_available_models"),
    send,
    ...noRetry,
  });
  const out = await reloadModels(engine, {
    listDisk: diskOf(dir, true),
    fetchModels: (t) => t.rpc.request("get_available_models"),
    readConfig: () => ({ providers: readConfiguredProviders({ agentDir: dir }), declaredProviders: new Set() }),
    log: () => {},
  });
  const reloadBody = {
    ...out,
    models: out.models,
  };

  const text = JSON.stringify({ body, reloadBody });
  assert.equal(text.includes(SECRET_DEEPSEEK), false, "deepseek key 明文泄露");
  assert.equal(text.includes(SECRET_ENV_ONLY), false, "credentials.env key 明文泄露");
  assert.equal(SECRET_RE.test(text), false, "响应里出现 sk- 形式明文");
});

test("辅助：markLoaded 只打标不删项（引擎表里没有也留在清单里）", () => {
  const disk = [
    { provider: "deepseek", id: "a", configured: true, loaded: false },
    { provider: "deepseek", id: "b", configured: true, loaded: false },
  ];
  const out = markLoaded(disk, [{ provider: "deepseek", id: "b" }]);
  assert.deepEqual(out.map((m) => `${m.id}:${m.loaded}`), ["a:false", "b:true"]);
  assert.equal(disk[1].loaded, false, "不修改入参");
});
