import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  parseModelFallbackStderr,
  readExpectedSessionModel,
  switchAndVerifySession,
} from "../src/session-model-guard.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-shell-model-guard-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("parseModelFallbackStderr: 解析回退告警并忽略无关 stderr", () => {
  assert.deepEqual(
    parseModelFallbackStderr("Warning: Could not restore model custom-a/model-x. Using default-b/model-y\n"),
    {
      from: "custom-a/model-x",
      to: "default-b/model-y",
      raw: "Warning: Could not restore model custom-a/model-x. Using default-b/model-y",
    },
  );
  assert.equal(parseModelFallbackStderr("Normal startup log\nAnother line"), null);
  assert.equal(parseModelFallbackStderr(""), null);
});

test("readExpectedSessionModel: JSONL 顺序解析、virtual 跳过、坏行容错", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "s1.jsonl");
    const lines = [
      JSON.stringify({ type: "session", id: "s1", cwd: dir }),
      "{broken-json-line",
      JSON.stringify({ type: "model_change", provider: "prov-a", modelId: "m-1" }),
      JSON.stringify({ type: "message", message: { role: "assistant", provider: "prov-a", model: "m-1" } }),
      JSON.stringify({ type: "message", virtual: true, message: { role: "assistant", provider: "prov-virt", model: "m-virt" } }),
      JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
      JSON.stringify({ type: "model_change", provider: "prov-b", modelId: "m-2" }),
    ];
    await fs.writeFile(file, `${lines.join("\n")}\n`, "utf8");

    const res = await readExpectedSessionModel(file, null);
    assert.deepEqual(res.model, { provider: "prov-b", id: "m-2", name: null });
    assert.equal(res.thinkingLevel, "high");
    assert.equal(res.source, "jsonl");

    // 最新非 virtual assistant 在 model_change 之后时，取最新有效 assistant
    const file2 = path.join(dir, "s2.jsonl");
    await fs.writeFile(
      file2,
      [
        JSON.stringify({ type: "session", id: "s2", cwd: dir }),
        JSON.stringify({ type: "model_change", provider: "prov-a", modelId: "m-1" }),
        JSON.stringify({ type: "message", message: { role: "assistant", provider: "prov-c", model: "m-3" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", virtual: true, provider: "prov-v", model: "m-v" } }),
      ].join("\n"),
      "utf8",
    );
    const res2 = await readExpectedSessionModel(file2, null);
    assert.deepEqual(res2.model, { provider: "prov-c", id: "m-3", name: null });
    assert.equal(res2.source, "jsonl");
  });
});

test("readExpectedSessionModel: session-memory 同路径优先，不同路径不误用", async () => {
  await withTempDir(async (dir) => {
    const fileA = path.join(dir, "a.jsonl");
    const fileB = path.join(dir, "b.jsonl");
    await fs.writeFile(
      fileA,
      [
        JSON.stringify({ type: "session", id: "a", cwd: dir }),
        JSON.stringify({ type: "model_change", provider: "jsonl-prov", modelId: "jsonl-m" }),
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      fileB,
      [
        JSON.stringify({ type: "session", id: "b", cwd: dir }),
        JSON.stringify({ type: "model_change", provider: "jsonl-b", modelId: "m-b" }),
      ].join("\n"),
      "utf8",
    );

    const memory = {
      path: fileA,
      model: { provider: "mem-prov", id: "mem-m", name: "Memory Model" },
      thinkingLevel: "medium",
    };

    const hitA = await readExpectedSessionModel(fileA, memory);
    assert.equal(hitA.source, "memory");
    assert.deepEqual(hitA.model, { provider: "mem-prov", id: "mem-m", name: "Memory Model" });
    assert.equal(hitA.thinkingLevel, "medium");

    const hitB = await readExpectedSessionModel(fileB, memory);
    assert.equal(hitB.source, "jsonl");
    assert.deepEqual(hitB.model, { provider: "jsonl-b", id: "m-b", name: null });
    assert.equal(hitB.thinkingLevel, null);
  });
});

test("readExpectedSessionModel: 超出 tailBytes 时自动流式扫描回溯", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "large.jsonl");
    const head = [
      JSON.stringify({ type: "session", id: "large", cwd: dir }),
      JSON.stringify({ type: "model_change", provider: "early-prov", modelId: "early-model" }),
    ];
    const filler = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({ type: "message", message: { role: "user", content: `msg-${i}-${"x".repeat(120)}` } }),
    );
    await fs.writeFile(file, [...head, ...filler].join("\n"), "utf8");

    const res = await readExpectedSessionModel(file, null, { tailBytes: 512 });
    assert.equal(res.source, "jsonl");
    assert.deepEqual(res.model, { provider: "early-prov", id: "early-model", name: null });
  });
});

function makeFakeEngine({ sessionFile, initialModel, setModelBehavior }) {
  let currentModel = initialModel;
  const calls = [];
  const broadcasts = [];
  const logs = [];
  const noted = [];
  let setModelAttempts = 0;

  const engine = {
    id: "eng-1",
    extra: { cwd: path.dirname(sessionFile), claim: null },
    rpc: {
      noteGetState() {},
      async request(method, params) {
        calls.push({ method, params });
        if (method === "switch_session") return { cancelled: false };
        if (method === "get_state") {
          return { sessionFile, sessionId: "sid-1", model: currentModel, thinkingLevel: "medium" };
        }
        if (method === "set_model") {
          setModelAttempts += 1;
          const outcome = await setModelBehavior(setModelAttempts, params);
          if (outcome?.error) throw new Error(outcome.error);
          if (outcome?.model) currentModel = outcome.model;
          return outcome?.model ?? currentModel;
        }
        return {};
      },
    },
  };

  return {
    engine,
    calls,
    broadcasts,
    logs,
    noted,
    opts: {
      readSessionCwd: async () => path.dirname(sessionFile),
      applySessionCwd: (_e, cwd) => cwd,
      readAttachLeafId: async () => ({ leafId: "leaf-1", entries: 3 }),
      noteSessionForEngine: (_e, state, cwd, extra) => noted.push({ state, cwd, extra }),
      broadcast: (_e, frame) => broadcasts.push(frame),
      log: (level, event, fields) => logs.push({ level, event, fields }),
      retryDelayMs: 5,
    },
  };
}

test("switchAndVerifySession: 模型一致时直接广播 session_attached 且不调用 set_model", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "ok.jsonl");
    await fs.writeFile(file, JSON.stringify({ type: "model_change", provider: "p1", modelId: "m1" }), "utf8");
    const fx = makeFakeEngine({
      sessionFile: file,
      initialModel: { provider: "p1", id: "m1" },
      setModelBehavior: () => ({}),
    });

    const res = await switchAndVerifySession({ engine: fx.engine, clientId: "c1", sessionFile: file, reason: "attach", ...fx.opts });
    assert.equal(res.ok, true);
    assert.equal(res.modelFallback, false);
    assert.equal(fx.calls.some((c) => c.method === "set_model"), false);
    assert.equal(fx.broadcasts.length, 1);
    assert.equal(fx.broadcasts[0].type, "session_attached");
    assert.equal(fx.noted[0].extra.preserveModel, false);
  });
});

test("switchAndVerifySession: 不一致 → 首次 set_model 成功", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "recover1.jsonl");
    await fs.writeFile(file, JSON.stringify({ type: "model_change", provider: "want-p", modelId: "want-m" }), "utf8");
    const fx = makeFakeEngine({
      sessionFile: file,
      initialModel: { provider: "fallback-p", id: "fallback-m" },
      setModelBehavior: () => ({ model: { provider: "want-p", id: "want-m" } }),
    });

    const res = await switchAndVerifySession({ engine: fx.engine, clientId: "c1", sessionFile: file, reason: "engine-restore", restored: true, ...fx.opts });
    assert.equal(res.ok, true);
    assert.equal(res.modelFallback, false);
    assert.equal(fx.engine.extra.modelFallback, null);
    assert.equal(fx.calls.filter((c) => c.method === "set_model").length, 1);
    assert.equal(fx.broadcasts.some((b) => b.type === "session_model_fallback"), false);
    const attached = fx.broadcasts.find((b) => b.type === "session_attached");
    assert.equal(attached.restored, true);
    assert.deepEqual(attached.model, { provider: "want-p", id: "want-m" });
    assert.equal(fx.noted[0].extra.preserveModel, false);
  });
});

test("switchAndVerifySession: 首次 set_model 失败 → 短退避重试成功", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "recover2.jsonl");
    await fs.writeFile(file, JSON.stringify({ type: "model_change", provider: "want-p", modelId: "want-m" }), "utf8");
    const fx = makeFakeEngine({
      sessionFile: file,
      initialModel: { provider: "fallback-p", id: "fallback-m" },
      setModelBehavior: (attempt) => (attempt === 1 ? { error: "catalog loading" } : { model: { provider: "want-p", id: "want-m" } }),
    });

    const res = await switchAndVerifySession({ engine: fx.engine, clientId: "c1", sessionFile: file, reason: "attach", ...fx.opts });
    assert.equal(res.ok, true);
    assert.equal(res.modelFallback, false);
    assert.equal(fx.calls.filter((c) => c.method === "set_model").length, 2);
    assert.equal(fx.broadcasts.some((b) => b.type === "session_model_fallback"), false);
    assert.equal(fx.noted[0].extra.preserveModel, false);
  });
});

test("switchAndVerifySession: 两次都失败 → 广播 session_model_fallback 且不覆写原期望模型", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "fallback.jsonl");
    await fs.writeFile(file, JSON.stringify({ type: "model_change", provider: "want-p", modelId: "want-m" }), "utf8");
    const fx = makeFakeEngine({
      sessionFile: file,
      initialModel: { provider: "fallback-p", id: "fallback-m" },
      setModelBehavior: () => ({ error: "model unavailable" }),
    });

    const res = await switchAndVerifySession({ engine: fx.engine, clientId: "c1", sessionFile: file, reason: "engine-restore", restored: true, ...fx.opts });
    assert.equal(res.ok, true);
    assert.equal(res.modelFallback, true);
    assert.equal(fx.calls.filter((c) => c.method === "set_model").length, 2);

    const fb = fx.broadcasts.find((b) => b.type === "session_model_fallback");
    assert.ok(fb, "必须广播 session_model_fallback");
    assert.deepEqual(fb.expected, { provider: "want-p", id: "want-m", name: null });
    assert.deepEqual(fb.actual, { provider: "fallback-p", id: "fallback-m", name: null });
    assert.equal(fb.reason, "engine-restore");

    const attached = fx.broadcasts.find((b) => b.type === "session_attached");
    assert.equal(attached.modelFallback, true);

    assert.equal(fx.noted[0].extra.preserveModel, true, "回退失败时禁止覆写 session-memory 中的原期望模型");
    assert.deepEqual(fx.noted[0].extra.expectedModel, { provider: "want-p", id: "want-m", name: null });
    assert.ok(fx.engine.extra.modelFallback, "回退失败时应置位 engine.extra.modelFallback");
    assert.deepEqual(fx.engine.extra.modelFallback.expected, { provider: "want-p", id: "want-m", name: null });
    assert.deepEqual(fx.engine.extra.modelFallback.actual, { provider: "fallback-p", id: "fallback-m", name: null });
  });
});
