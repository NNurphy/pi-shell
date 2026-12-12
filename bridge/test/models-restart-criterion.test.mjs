// #72 单测：模型表重载「是否需要重启引擎」的判据
//
// 现象（2026-12-12，models-config-ui 第 3 步偶发失败）：只删一个凭据 key、点 ⟳，
// 前端弹「模型表已更新（本列引擎已自动重启）」并**中断用户当前回合**。
// 根因：旧判据 `prev && catalogChanged && prev.signature === signature → true` —— pi 自己会
// 改写 models-store.json（凭据增删也会触发），于是「文件变了但引擎表没变」被当成「引擎拿着旧表」。
//
// 新口径（Murphy 已定，不要推翻）：
//   重启只由**真实缺口**触发 —— 配置里声明（declaredProviders）且已配置（providers）的 provider，
//   在引擎返回的模型表里一个模型都没有时，才重启去加载新 provider。
//   文件指纹变化只用来失效配置缓存 / 记快照，**不单独**构成重启理由。
//
// 被测的是 bridge/src/models-api.mjs 的 needsEngineRestart（纯函数，无端口、不起桥）。
import test from "node:test";
import assert from "node:assert/strict";
import { needsEngineRestart, noteModelsSnapshot, modelsSignature } from "../src/models-api.mjs";

/** 造 cfg：providers 含别名（已配置集合），declaredProviders 为目录声明键 */
function cfgOf({ providers = [], declared = [], files = {} } = {}) {
  return {
    providers: new Set(providers),
    configuredProviders: new Set(providers),
    declaredProviders: new Set(declared),
    files: { "models.json": "m1:100", "models-store.json": "s1:200", "auth.json": "a1:300", ...files },
    stamp: "stamp",
  };
}

/** 造引擎：只带「上次快照」，判据本身不再读它（T1 用它证明这一点） */
function engineWithSnapshot({ signature, files }) {
  return { id: "c1", extra: { modelsSnapshot: { signature, files } } };
}

const TABLE_DEEPSEEK = [
  { provider: "deepseek", id: "deepseek-chat" },
  { provider: "deepseek", id: "deepseek-reasoner" },
];

// T1：catalog 文件指纹变了 + 模型表 signature 与上次完全一致 → 不重启
// （这是旧口径误判重启的那一条：pi 改写 models-store.json 时就会这样）
test("T1 catalog 文件变但引擎表已覆盖所有已配置声明 provider → 不重启", () => {
  const before = { "models.json": "m1:100", "models-store.json": "s1:200", "auth.json": "a1:300" };
  const engine = engineWithSnapshot({ signature: modelsSignature(TABLE_DEEPSEEK), files: before });
  // 文件指纹变了（pi 自己把 models-store.json 改写了），引擎表没变
  const cfg = cfgOf({
    providers: ["deepseek"],
    declared: ["deepseek"],
    files: { "models-store.json": "s9:999" },
  });
  assert.equal(needsEngineRestart(engine, TABLE_DEEPSEEK, cfg), false);
});

// T2：已配置且声明过的 provider 在引擎表里一个模型都没有 → 必须重启（保留的缺口分支）
test("T2 已配置+声明的 provider 在引擎表缺失 → 重启", () => {
  const engine = engineWithSnapshot({ signature: modelsSignature(TABLE_DEEPSEEK), files: cfgOf().files });
  const cfg = cfgOf({ providers: ["deepseek", "localrelay"], declared: ["deepseek", "localrelay"] });
  assert.equal(needsEngineRestart(engine, TABLE_DEEPSEEK, cfg), true);
});

// T3：文件没变、provider 都在 → 不重启
test("T3 无变化（文件同、provider 齐）→ 不重启", () => {
  const files = cfgOf().files;
  const engine = engineWithSnapshot({ signature: modelsSignature(TABLE_DEEPSEEK), files });
  const cfg = cfgOf({ providers: ["deepseek"], declared: ["deepseek"], files });
  assert.equal(needsEngineRestart(engine, TABLE_DEEPSEEK, cfg), false);
});

// T4：新增 provider 且引擎表里已经有它 → 不重启（新 provider 已被引擎认到）
test("T4 新增 provider 但引擎表已有 → 不重启", () => {
  const engine = engineWithSnapshot({ signature: "old", files: cfgOf().files });
  const table = [...TABLE_DEEPSEEK, { provider: "localrelay", id: "relay-gpt" }];
  const cfg = cfgOf({ providers: ["deepseek", "localrelay"], declared: ["deepseek", "localrelay"] });
  assert.equal(needsEngineRestart(engine, table, cfg), false);
});

// T5（守卫）：声明过但**没配置**的 provider 缺表不算缺口（桥侧过滤后用户看不到这些模型）
test("T5 声明但未配置的 provider 缺失 → 不重启", () => {
  const engine = engineWithSnapshot({ signature: modelsSignature(TABLE_DEEPSEEK), files: cfgOf().files });
  const cfg = cfgOf({ providers: ["deepseek"], declared: ["deepseek", "anthropic"] });
  assert.equal(needsEngineRestart(engine, TABLE_DEEPSEEK, cfg), false);
});

// 快照口径不变（#72 只动判据，不动记录：signature + files 两个字段照旧）
test("T6 noteModelsSnapshot 记录口径不变（signature + files）", () => {
  const engine = { id: "c1", extra: {} };
  const cfg = cfgOf({ providers: ["deepseek"], declared: ["deepseek"] });
  const snapshot = noteModelsSnapshot(engine, TABLE_DEEPSEEK, cfg);
  assert.deepEqual(snapshot, {
    signature: "deepseek/deepseek-chat,deepseek/deepseek-reasoner",
    files: cfg.files,
  });
  assert.equal(engine.extra.modelsSnapshot, snapshot);
  assert.notEqual(snapshot.files, cfg.files, "files 必须是副本，不能共享引用");
});

// 空表 + 未配置任何 provider → 不重启（没有任何缺口要补）
test("T7 空表且无已配置 provider → 不重启", () => {
  const engine = engineWithSnapshot({ signature: "", files: cfgOf().files });
  assert.equal(needsEngineRestart(engine, [], cfgOf()), false);
});
