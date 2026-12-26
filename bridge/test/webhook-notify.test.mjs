// Webhook push notifications unit + HTTP integration tests (privacy-safe: uses localhost mock server & synthetic hostnames only)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_NOTIFY_CONFIG,
  WebhookNotifier,
  buildSessionDeepLink,
  detectProvider,
  formatDuration,
  formatWebhookPayload,
  redactUrl,
  resolveNotifyConfigFile,
  validateNotifyConfig,
} from "../src/webhook-notify.mjs";

import {
  apiFor,
  cleanupFixture,
  createFixture,
  startBridge,
  stopBridge,
} from "./support/bridge-harness.mjs";

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}/hook`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

test("detectProvider: detects supported providers strictly by hostname", () => {
  assert.equal(detectProvider("https://qyapi.weixin.qq.com/hook"), "wecom");
  assert.equal(detectProvider("https://open.feishu.cn/hook"), "feishu");
  assert.equal(detectProvider("https://open.larksuite.com/hook"), "feishu");
  assert.equal(detectProvider("https://oapi.dingtalk.com/hook"), "dingtalk");
  assert.equal(detectProvider("https://api.day.app/test-key"), "bark");
  assert.equal(detectProvider("https://example.com/custom-hook"), "generic");
  assert.equal(detectProvider("http://127.0.0.1:8080/hook"), "generic");
  assert.equal(detectProvider("not-a-url"), "generic");
  assert.equal(detectProvider(""), "generic");
});

test("redactUrl: strips path tokens, query strings, credentials, and fragments", () => {
  assert.equal(redactUrl("https://qyapi.weixin.qq.com/path/secret-token?key=abc123#frag"), "https://qyapi.weixin.qq.com/…");
  assert.equal(redactUrl("http://user:pass@127.0.0.1:9000/hook?token=xyz"), "http://127.0.0.1:9000/…");
  assert.equal(redactUrl(""), "");
  assert.equal(redactUrl("ftp://example.com/x"), "[invalid-url]");
});

test("buildSessionDeepLink: handles trailing slash, subpaths, and URI encoding", () => {
  assert.equal(
    buildSessionDeepLink("https://my-host.example.test", { sessionPath: "/a/b/sess 1.jsonl", sessionId: "s1" }),
    "https://my-host.example.test/?session=%2Fa%2Fb%2Fsess%201.jsonl",
  );
  assert.equal(
    buildSessionDeepLink("https://my-host.example.test///", { sessionId: "abc-123" }),
    "https://my-host.example.test/?session=abc-123",
  );
  assert.equal(
    buildSessionDeepLink("https://my-host.example.test/app/", "direct-id"),
    "https://my-host.example.test/app/?session=direct-id",
  );
  assert.equal(buildSessionDeepLink("", { sessionId: "abc" }), "");
  assert.equal(buildSessionDeepLink("not-a-url", { sessionId: "abc" }), "");
  assert.equal(buildSessionDeepLink("https://my-host.example.test", {}), "");
});

test("validateNotifyConfig: validates URLs, flags, provider, and numeric bounds", () => {
  assert.equal(validateNotifyConfig({ enabled: false, webhookUrl: "" }).ok, true);
  assert.equal(validateNotifyConfig({ enabled: true, webhookUrl: "" }).ok, false);
  assert.equal(validateNotifyConfig({ enabled: true, webhookUrl: "ftp://example.com/hook" }).ok, false);
  assert.equal(validateNotifyConfig({ enabled: true, webhookUrl: "not-url" }).ok, false);
  assert.equal(validateNotifyConfig({ enabled: false, publicBaseUrl: "javascript:alert(1)" }).ok, false);
  assert.equal(validateNotifyConfig({ provider: "unknown" }).ok, false);
  assert.equal(validateNotifyConfig({ minDurationSec: -1 }).ok, false);
  assert.equal(validateNotifyConfig({ cooldownSec: Number.NaN }).ok, false);
  assert.equal(validateNotifyConfig({ events: { turnComplete: "yes" } }).ok, false);

  const merged = validateNotifyConfig({
    enabled: true,
    webhookUrl: "http://127.0.0.1:9999/hook",
    publicBaseUrl: "https://my-host.example.test",
    events: { error: false },
    minDurationSec: 5,
    cooldownSec: 20,
  }, DEFAULT_NOTIFY_CONFIG);
  assert.equal(merged.ok, true);
  assert.deepEqual(merged.config, {
    enabled: true,
    provider: "auto",
    webhookUrl: "http://127.0.0.1:9999/hook",
    publicBaseUrl: "https://my-host.example.test",
    events: { turnComplete: true, needsInput: true, error: false },
    minDurationSec: 5,
    cooldownSec: 20,
  });
});

test("formatWebhookPayload: formats all 5 providers cleanly", () => {
  const sample = {
    event: "turnComplete",
    title: "任务完成",
    summary: "已修复全部测试",
    sessionId: "sess-123456",
    sessionTitle: "重构通知模块",
    project: "demo-app",
    durationMs: 75000,
    deepLink: "https://my-host.example.test/?session=sess-123456",
    timestamp: "2026-01-01T00:00:00.000Z",
  };
  assert.equal(formatDuration(75000), "1m 15s");
  assert.equal(formatDuration(9000), "9s");

  const wecom = formatWebhookPayload("wecom", sample);
  assert.equal(wecom.msgtype, "markdown");
  assert.match(wecom.markdown.content, /\*\*任务完成\*\*/);
  assert.match(wecom.markdown.content, /\[打开会话\]\(https:\/\/my-host\.example\.test\/\?session=sess-123456\)/);

  const feishu = formatWebhookPayload("feishu", sample);
  assert.equal(feishu.msg_type, "text");
  assert.match(feishu.content.text, /任务完成/);
  assert.ok(feishu.content.text.split("\n").includes(sample.deepLink));

  const dingtalk = formatWebhookPayload("dingtalk", sample);
  assert.equal(dingtalk.msgtype, "markdown");
  assert.equal(dingtalk.markdown.title, "任务完成");
  assert.match(dingtalk.markdown.text, /\[打开会话\]\(https:\/\/my-host\.example\.test\/\?session=sess-123456\)/);

  const bark = formatWebhookPayload("bark", sample);
  assert.equal(bark.title, "任务完成");
  assert.equal(bark.group, "pi-shell");
  assert.equal(bark.url, sample.deepLink);
  assert.match(bark.body, /已修复全部测试/);

  const generic = formatWebhookPayload("generic", sample);
  assert.equal(generic.source, "pi-shell");
  assert.equal(generic.event, "turnComplete");
  assert.equal(generic.url, sample.deepLink);
  assert.equal(generic.project, "demo-app");
  assert.equal(generic.durationMs, 75000);
});

test("resolveNotifyConfigFile: respects PI_SHELL_NOTIFY_CONFIG override", () => {
  const custom = resolveNotifyConfigFile({ env: { PI_SHELL_NOTIFY_CONFIG: "/tmp/custom-notify.json" }, agentDir: "/tmp/agent" });
  assert.equal(custom, path.resolve("/tmp/custom-notify.json"));
  const fallback = resolveNotifyConfigFile({ env: {}, agentDir: "/tmp/agent" });
  assert.equal(fallback, path.join(path.resolve("/tmp/agent"), "pi-shell-notifications.json"));
});

test("WebhookNotifier: persistence, minDurationSec, cooldownSec, delivery & log redaction", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-notify-unit-"));
  const configFile = path.join(dir, "notify.json");
  const received = [];
  const logs = [];
  let fakeNow = 100000;

  const mock = await startMockServer(async (req, res) => {
    const raw = await readBody(req);
    received.push({ method: req.method, url: req.url, body: JSON.parse(raw) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    const secretUrl = `${mock.url}?token=super-secret-value`;
    const notifier = new WebhookNotifier({
      filePath: configFile,
      log: (level, event, fields) => logs.push({ level, event, fields }),
      now: () => fakeNow,
    }).loadSync();

    await notifier.setConfig({
      enabled: true,
      webhookUrl: secretUrl,
      publicBaseUrl: "https://my-host.example.test",
      minDurationSec: 10,
      cooldownSec: 15,
    });

    // Reload from disk verifies atomic persistence
    const reloaded = new WebhookNotifier({ filePath: configFile }).loadSync();
    assert.equal(reloaded.getConfig().enabled, true);
    assert.equal(reloaded.getConfig().webhookUrl, secretUrl);

    // Filtered out by minDurationSec
    const shortRes = await notifier.notify({ event: "turnComplete", engineId: "e1", durationMs: 5000, sessionId: "s1" });
    assert.equal(shortRes.skipped, true);
    assert.equal(shortRes.reason, "below_min_duration");
    assert.equal(received.length, 0);

    // Delivered cleanly when duration >= minDurationSec
    const sent = await notifier.notify({ event: "turnComplete", engineId: "e1", durationMs: 12000, sessionId: "s1", project: "demo" });
    assert.equal(sent.ok, true);
    assert.equal(sent.status, 200);
    assert.equal(sent.provider, "generic");
    assert.equal(received.length, 1);
    assert.equal(received[0].body.url, "https://my-host.example.test/?session=s1");

    // Throttled by per-engine+event cooldown
    fakeNow += 5000;
    const cooled = await notifier.notify({ event: "turnComplete", engineId: "e1", durationMs: 20000, sessionId: "s1" });
    assert.equal(cooled.skipped, true);
    assert.equal(cooled.reason, "cooldown");

    // Different event or different engine is NOT blocked by e1:turnComplete cooldown
    const otherEngine = await notifier.notify({ event: "turnComplete", engineId: "e2", durationMs: 20000, sessionId: "s2" });
    assert.equal(otherEngine.ok, true);
    const otherEvent = await notifier.notify({ event: "needsInput", engineId: "e1", title: "Confirm", summary: "Proceed?" });
    assert.equal(otherEvent.ok, true);

    // After cooldown expires, allowed again
    fakeNow += 11000;
    const afterCooldown = await notifier.notify({ event: "turnComplete", engineId: "e1", durationMs: 20000, sessionId: "s1" });
    assert.equal(afterCooldown.ok, true);

    // Ensure secret token never appears in any log entry
    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes("super-secret-value"), false, "webhook token must never be logged");
    assert.ok(serializedLogs.includes("/…"), "logs must use redacted URL form");
  } finally {
    await mock.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("WebhookNotifier: handles HTTP error status and timeout gracefully without throwing", async () => {
  const errMock = await startMockServer((_req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("boom");
  });
  const slowMock = await startMockServer(() => {
    // intentionally never respond
  });
  try {
    const notifier = new WebhookNotifier({ timeoutMs: 120 });
    await notifier.setConfig({ enabled: true, webhookUrl: errMock.url, minDurationSec: 0, cooldownSec: 0 });
    const failed = await notifier.notify({ event: "error", title: "err" });
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 500);
    assert.match(failed.error, /HTTP 500/);
    assert.equal(notifier.getLastDelivery().ok, false);

    await notifier.setConfig({ webhookUrl: slowMock.url });
    const timedOut = await notifier.notify({ event: "error", title: "slow" });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, null);
    assert.match(timedOut.error, /超时/);
  } finally {
    await errMock.close();
    await slowMock.close();
  }
});

test("Bridge HTTP API: GET/POST /api/notifications/config and POST /api/notifications/test", async () => {
  const fixture = createFixture("pi-shell-notify-http");
  const notifyFile = path.join(fixture.root, "pi-shell-notifications.json");
  const received = [];
  const mock = await startMockServer(async (req, res) => {
    const raw = await readBody(req);
    received.push(JSON.parse(raw));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const bridge = await startBridge(fixture, {
    portBase: 8240,
    env: { PI_SHELL_NOTIFY_CONFIG: notifyFile },
  });
  const api = apiFor(bridge.port);

  try {
    assert.ok(bridge.ready.ok, `bridge not ready: ${bridge.stderr()}`);

    const initial = await api("/api/notifications/config");
    assert.equal(initial.status, 200);
    assert.equal(initial.json.config.enabled, false);
    assert.equal(initial.json.lastDelivery, null);

    // Invalid config returns 400
    const bad = await api("/api/notifications/config", { method: "POST", body: { enabled: true, webhookUrl: "" } });
    assert.equal(bad.status, 400);

    // Test override works even BEFORE saving config
    const testOverride = await api("/api/notifications/test", {
      method: "POST",
      body: { webhookUrl: mock.url, publicBaseUrl: "https://my-host.example.test" },
    });
    assert.equal(testOverride.status, 200);
    assert.equal(testOverride.json.ok, true);
    assert.equal(testOverride.json.provider, "generic");
    assert.equal(received.length, 1);
    assert.equal(received[0].event, "test");

    // Save config persists to PI_SHELL_NOTIFY_CONFIG
    const saved = await api("/api/notifications/config", {
      method: "POST",
      body: { enabled: true, webhookUrl: mock.url, minDurationSec: 0, cooldownSec: 0 },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.config.enabled, true);
    assert.equal(fs.existsSync(notifyFile), true);

    // GET reflects saved config + lastDelivery
    const after = await api("/api/notifications/config");
    assert.equal(after.status, 200);
    assert.equal(after.json.config.enabled, true);
    assert.equal(after.json.lastDelivery?.ok, true);

    // Test with empty body uses saved config
    const testSaved = await api("/api/notifications/test", { method: "POST", body: {} });
    assert.equal(testSaved.status, 200);
    assert.equal(testSaved.json.ok, true);
    assert.equal(received.length, 2);
  } finally {
    await stopBridge(bridge.child);
    await mock.close();
    await cleanupFixture(fixture);
  }
});
