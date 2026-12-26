// 会话历史模型徽标与 ext-provider 模型 steer 禁用的纯函数单测（无网络、无端口）
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatModelBadge, isAgyModel } from "../../web/src/dom.js";

test("formatModelBadge：简化显示短模型名，保留完整 provider/modelId", () => {
  assert.deepEqual(formatModelBadge("ext-provider-acp", "gemini-helium"), {
    label: "gemini-helium",
    full: "ext-provider-acp/gemini-helium",
  });
  assert.deepEqual(formatModelBadge("deepseek", "deepseek-flash"), {
    label: "deepseek-flash",
    full: "deepseek/deepseek-flash",
  });
  assert.deepEqual(formatModelBadge(null, "openai/gpt-5"), {
    label: "gpt-5",
    full: "openai/gpt-5",
  });
  assert.deepEqual(formatModelBadge("custom-provider", ""), {
    label: "custom-provider",
    full: "custom-provider",
  });
  assert.equal(formatModelBadge("", ""), null);
});

test("isAgyModel：精准识别 ext-provider / ext-provider-acp，不误伤普通模型名", () => {
  assert.equal(isAgyModel("ext-provider-acp/gemini-helium"), true);
  assert.equal(isAgyModel({ provider: "ext-provider-acp", id: "gemini-helium" }), true);
  assert.equal(isAgyModel({ provider: "ext-provider", id: "claude-sonnet" }), true);
  assert.equal(isAgyModel({ api: "ext-provider-acp", provider: "custom", id: "m1" }), true);
  assert.equal(isAgyModel("deepseek/deepseek-flash"), false);
  assert.equal(isAgyModel({ provider: "openai", id: "my-strategy-model" }), false);
  assert.equal(isAgyModel(null), false);
});
