// pi-shell bridge · configurable webhook push notifications (zero-dependency, atomic JSON persistence)
import path from "node:path";
import { atomicWriteJson, readJsonSafe } from "./json-store.mjs";

export const NOTIFY_CONFIG_FILE_NAME = "pi-shell-notifications.json";
export const VALID_PROVIDERS = ["auto", "wecom", "feishu", "dingtalk", "bark", "generic"];
export const DEFAULT_NOTIFY_TIMEOUT_MS = 8000;
const MAX_DURATION_LIMIT_SEC = 86400;
const MAX_COOLDOWN_LIMIT_SEC = 86400;

export const DEFAULT_NOTIFY_CONFIG = Object.freeze({
  enabled: false,
  provider: "auto",
  webhookUrl: "",
  publicBaseUrl: "",
  events: Object.freeze({
    turnComplete: true,
    needsInput: true,
    error: true,
  }),
  minDurationSec: 10,
  cooldownSec: 15,
});

export function cloneNotifyConfig(cfg = DEFAULT_NOTIFY_CONFIG) {
  return {
    enabled: Boolean(cfg.enabled),
    provider: VALID_PROVIDERS.includes(cfg.provider) ? cfg.provider : "auto",
    webhookUrl: typeof cfg.webhookUrl === "string" ? cfg.webhookUrl : "",
    publicBaseUrl: typeof cfg.publicBaseUrl === "string" ? cfg.publicBaseUrl : "",
    events: {
      turnComplete: cfg.events?.turnComplete !== false,
      needsInput: cfg.events?.needsInput !== false,
      error: cfg.events?.error !== false,
    },
    minDurationSec: typeof cfg.minDurationSec === "number" && Number.isFinite(cfg.minDurationSec) ? cfg.minDurationSec : DEFAULT_NOTIFY_CONFIG.minDurationSec,
    cooldownSec: typeof cfg.cooldownSec === "number" && Number.isFinite(cfg.cooldownSec) ? cfg.cooldownSec : DEFAULT_NOTIFY_CONFIG.cooldownSec,
  };
}

export function resolveNotifyConfigFile({ env = process.env, agentDir } = {}) {
  const override = typeof env.PI_SHELL_NOTIFY_CONFIG === "string" ? env.PI_SHELL_NOTIFY_CONFIG.trim() : "";
  if (override) return path.resolve(override);
  return path.join(path.resolve(agentDir ?? "."), NOTIFY_CONFIG_FILE_NAME);
}

function parseHttpUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function redactUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const parsed = parseHttpUrl(raw);
  if (!parsed) return "[invalid-url]";
  return `${parsed.protocol}//${parsed.host}/…`;
}

export function detectProvider(url) {
  const parsed = parseHttpUrl(url);
  if (!parsed) return "generic";
  const host = parsed.hostname.toLowerCase();
  if (host === "qyapi.weixin.qq.com") return "wecom";
  if (host === "open.feishu.cn" || host === "open.larksuite.com") return "feishu";
  if (host === "oapi.dingtalk.com") return "dingtalk";
  if (host === "api.day.app") return "bark";
  return "generic";
}

export function resolveProvider(provider, webhookUrl) {
  if (provider && provider !== "auto" && VALID_PROVIDERS.includes(provider)) return provider;
  return detectProvider(webhookUrl);
}

export function validateNotifyConfig(input, base = DEFAULT_NOTIFY_CONFIG) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "配置必须是 JSON 对象" };
  }
  const prev = cloneNotifyConfig(base);
  const enabled = input.enabled !== undefined ? input.enabled : prev.enabled;
  if (typeof enabled !== "boolean") return { ok: false, error: "enabled 必须是布尔值" };

  const provider = input.provider !== undefined ? String(input.provider).trim().toLowerCase() : prev.provider;
  if (!VALID_PROVIDERS.includes(provider)) {
    return { ok: false, error: `不支持的 provider：${provider}（可选：${VALID_PROVIDERS.join(", ")}）` };
  }

  const webhookUrlRaw = input.webhookUrl !== undefined ? input.webhookUrl : prev.webhookUrl;
  if (typeof webhookUrlRaw !== "string") return { ok: false, error: "webhookUrl 必须是字符串" };
  const webhookUrl = webhookUrlRaw.trim();
  if (webhookUrl && !parseHttpUrl(webhookUrl)) {
    return { ok: false, error: "webhookUrl 必须是合法的 http:// 或 https:// 地址" };
  }
  if (enabled && !webhookUrl) {
    return { ok: false, error: "启用通知时必须填写 webhookUrl" };
  }

  const publicBaseUrlRaw = input.publicBaseUrl !== undefined ? input.publicBaseUrl : prev.publicBaseUrl;
  if (typeof publicBaseUrlRaw !== "string") return { ok: false, error: "publicBaseUrl 必须是字符串" };
  const publicBaseUrl = publicBaseUrlRaw.trim();
  if (publicBaseUrl && !parseHttpUrl(publicBaseUrl)) {
    return { ok: false, error: "publicBaseUrl 必须是合法的 http:// 或 https:// 地址" };
  }

  const rawEvents = input.events !== undefined ? input.events : prev.events;
  if (!rawEvents || typeof rawEvents !== "object" || Array.isArray(rawEvents)) {
    return { ok: false, error: "events 必须是对象" };
  }
  const events = { ...prev.events };
  for (const key of ["turnComplete", "needsInput", "error"]) {
    if (rawEvents[key] !== undefined) {
      if (typeof rawEvents[key] !== "boolean") return { ok: false, error: `events.${key} 必须是布尔值` };
      events[key] = rawEvents[key];
    }
  }

  const minDurationSec = input.minDurationSec !== undefined ? input.minDurationSec : prev.minDurationSec;
  if (typeof minDurationSec !== "number" || !Number.isFinite(minDurationSec) || minDurationSec < 0 || minDurationSec > MAX_DURATION_LIMIT_SEC) {
    return { ok: false, error: `minDurationSec 必须是 0–${MAX_DURATION_LIMIT_SEC} 之间的数字` };
  }

  const cooldownSec = input.cooldownSec !== undefined ? input.cooldownSec : prev.cooldownSec;
  if (typeof cooldownSec !== "number" || !Number.isFinite(cooldownSec) || cooldownSec < 0 || cooldownSec > MAX_COOLDOWN_LIMIT_SEC) {
    return { ok: false, error: `cooldownSec 必须是 0–${MAX_COOLDOWN_LIMIT_SEC} 之间的数字` };
  }

  return {
    ok: true,
    config: { enabled, provider, webhookUrl, publicBaseUrl, events, minDurationSec, cooldownSec },
  };
}

export function buildSessionDeepLink(publicBaseUrl, sessionRef) {
  const parsed = parseHttpUrl(publicBaseUrl);
  if (!parsed) return "";
  let ref = "";
  if (typeof sessionRef === "string") {
    ref = sessionRef.trim();
  } else if (sessionRef && typeof sessionRef === "object") {
    const sessionPath = typeof sessionRef.sessionPath === "string" ? sessionRef.sessionPath.trim() : "";
    const sessionId = typeof sessionRef.sessionId === "string" ? sessionRef.sessionId.trim() : "";
    ref = sessionPath || sessionId;
  }
  if (!ref) return "";
  const cleanBase = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  return `${cleanBase}/?session=${encodeURIComponent(ref)}`;
}

export function formatDuration(durationMs) {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) return "";
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function defaultTitleFor(event) {
  if (event === "turnComplete") return "pi-shell 任务已完成";
  if (event === "needsInput") return "pi-shell 等待你的输入";
  if (event === "error") return "pi-shell 会话异常";
  if (event === "test") return "pi-shell 通知测试";
  return "pi-shell 通知";
}

export function formatWebhookPayload(provider, payload = {}) {
  const event = typeof payload.event === "string" && payload.event ? payload.event : "turnComplete";
  const title = (typeof payload.title === "string" && payload.title.trim()) || defaultTitleFor(event);
  const summary = typeof payload.summary === "string" ? payload.summary.trim() : "";
  const project = typeof payload.project === "string" ? payload.project.trim() : "";
  const sessionTitle = typeof payload.sessionTitle === "string" ? payload.sessionTitle.trim() : "";
  const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
  const durationMs = typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs) ? payload.durationMs : null;
  const durationText = durationMs != null ? formatDuration(durationMs) : "";
  const deepLink = typeof payload.deepLink === "string" ? payload.deepLink.trim() : "";
  const timestamp = typeof payload.timestamp === "string" && payload.timestamp ? payload.timestamp : new Date().toISOString();

  const metaParts = [];
  if (project) metaParts.push(project);
  if (sessionTitle) metaParts.push(sessionTitle);
  else if (sessionId) metaParts.push(sessionId.slice(0, 12));
  const metaLine = metaParts.join(" · ");

  switch (provider) {
    case "wecom": {
      const lines = [`**${title}**`];
      if (metaLine) lines.push(`> ${metaLine}`);
      if (durationText) lines.push(`耗时：${durationText}`);
      if (summary) lines.push(summary);
      if (deepLink) lines.push(`[打开会话](${deepLink})`);
      return { msgtype: "markdown", markdown: { content: lines.join("\n") } };
    }
    case "feishu": {
      const lines = [title];
      if (metaLine) lines.push(metaLine);
      if (durationText) lines.push(`耗时：${durationText}`);
      if (summary) lines.push(summary);
      if (deepLink) lines.push(deepLink);
      return { msg_type: "text", content: { text: lines.join("\n") } };
    }
    case "dingtalk": {
      const lines = [`### ${title}`];
      if (metaLine) lines.push(`- ${metaLine}`);
      if (durationText) lines.push(`- 耗时：${durationText}`);
      if (summary) lines.push("", summary);
      if (deepLink) lines.push("", `[打开会话](${deepLink})`);
      return { msgtype: "markdown", markdown: { title, text: lines.join("\n") } };
    }
    case "bark": {
      const bodyLines = [];
      if (metaLine) bodyLines.push(metaLine);
      if (durationText) bodyLines.push(`耗时：${durationText}`);
      if (summary) bodyLines.push(summary);
      const out = { title, body: bodyLines.join("\n") || title, group: "pi-shell" };
      if (deepLink) out.url = deepLink;
      return out;
    }
    default:
      return {
        source: "pi-shell",
        event,
        title,
        summary,
        sessionId: sessionId || null,
        sessionTitle: sessionTitle || null,
        project: project || null,
        durationMs,
        url: deepLink || null,
        timestamp,
      };
  }
}

function checkProviderResponseError(provider, text) {
  if (!text) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  if (provider === "wecom" || provider === "dingtalk") {
    if (typeof parsed.errcode === "number" && parsed.errcode !== 0) {
      return `provider error ${parsed.errcode}: ${String(parsed.errmsg || "unknown").slice(0, 160)}`;
    }
  } else if (provider === "feishu") {
    if (typeof parsed.code === "number" && parsed.code !== 0) {
      return `provider error ${parsed.code}: ${String(parsed.msg || "unknown").slice(0, 160)}`;
    }
    if (typeof parsed.StatusCode === "number" && parsed.StatusCode !== 0) {
      return `provider error ${parsed.StatusCode}: ${String(parsed.StatusMessage || "unknown").slice(0, 160)}`;
    }
  }
  return null;
}

export class WebhookNotifier {
  constructor({ filePath = "", log = () => {}, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS, now = () => Date.now() } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : "";
    this.log = log;
    this._fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this._now = now;
    this.config = cloneNotifyConfig(DEFAULT_NOTIFY_CONFIG);
    this.lastDelivery = null;
    this._cooldowns = new Map();
  }

  loadSync() {
    if (!this.filePath) return this;
    const res = readJsonSafe(this.filePath);
    if (!res.ok) {
      if (!res.enoent) {
        this.log("warn", "notify_config_load_failed", { reason: res.error?.code || res.error?.message || res.stage });
      }
      return this;
    }
    const checked = validateNotifyConfig(res.data, DEFAULT_NOTIFY_CONFIG);
    if (!checked.ok) {
      this.log("warn", "notify_config_invalid", { reason: checked.error });
      return this;
    }
    this.config = checked.config;
    return this;
  }

  getConfig() {
    return cloneNotifyConfig(this.config);
  }

  getLastDelivery() {
    return this.lastDelivery ? { ...this.lastDelivery } : null;
  }

  async setConfig(input) {
    const checked = validateNotifyConfig(input, this.config);
    if (!checked.ok) {
      throw Object.assign(new Error(checked.error), { code: "BAD_REQUEST", status: 400 });
    }
    if (this.filePath) {
      await atomicWriteJson(this.filePath, checked.config);
    }
    this.config = checked.config;
    this.log("info", "notify_config_saved", {
      enabled: checked.config.enabled,
      provider: checked.config.provider,
      webhook: redactUrl(checked.config.webhookUrl),
    });
    return this.getConfig();
  }

  async notify(info = {}, { overrideConfig = null, bypassFilters = false } = {}) {
    const cfg = overrideConfig ? cloneNotifyConfig(overrideConfig) : this.config;
    const event = typeof info.event === "string" && info.event ? info.event : "turnComplete";

    if (!bypassFilters) {
      if (!cfg.enabled || !cfg.webhookUrl) {
        return { skipped: true, reason: "disabled" };
      }
      if (event !== "test" && cfg.events?.[event] === false) {
        return { skipped: true, reason: "event_disabled" };
      }
      if (event === "turnComplete" && cfg.minDurationSec > 0) {
        const ms = typeof info.durationMs === "number" && Number.isFinite(info.durationMs) ? info.durationMs : 0;
        if (ms < cfg.minDurationSec * 1000) {
          return { skipped: true, reason: "below_min_duration" };
        }
      }
      const cooldownKey = `${info.engineId || "default"}:${event}`;
      const nowMs = this._now();
      if (cfg.cooldownSec > 0) {
        const lastAt = this._cooldowns.get(cooldownKey) ?? 0;
        if (lastAt > 0 && nowMs - lastAt < cfg.cooldownSec * 1000) {
          return { skipped: true, reason: "cooldown" };
        }
      }
      this._cooldowns.set(cooldownKey, nowMs);
    }

    const provider = resolveProvider(cfg.provider, cfg.webhookUrl);
    if (!parseHttpUrl(cfg.webhookUrl)) {
      const error = "webhookUrl 未配置或不是合法的 http(s) 地址";
      const delivery = { ok: false, at: new Date(this._now()).toISOString(), event, provider, status: null, error };
      this.lastDelivery = delivery;
      return { ok: false, provider, status: null, error, durationMs: 0 };
    }

    const deepLink = buildSessionDeepLink(cfg.publicBaseUrl, {
      sessionPath: info.sessionPath,
      sessionId: info.sessionId,
    });
    const timestamp = new Date(this._now()).toISOString();
    const payload = formatWebhookPayload(provider, { ...info, event, deepLink, timestamp });
    const redacted = redactUrl(cfg.webhookUrl);
    const t0 = this._now();

    let ok = false;
    let status = null;
    let error = null;
    try {
      const res = await this._fetch(cfg.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = res.status;
      const bodyText = await res.text().catch(() => "");
      if (!res.ok) {
        error = `HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 160).replace(/\s+/g, " ").trim()}` : ""}`;
      } else {
        const providerErr = checkProviderResponseError(provider, bodyText);
        if (providerErr) error = providerErr;
        else ok = true;
      }
    } catch (err) {
      error = err?.name === "TimeoutError" || err?.name === "AbortError"
        ? `请求超时（>${this.timeoutMs}ms）`
        : String(err?.cause?.message || err?.message || err || "发送失败").slice(0, 200);
    }

    const durationMs = Math.max(0, this._now() - t0);
    this.lastDelivery = { ok, at: new Date(this._now()).toISOString(), event, provider, status, error };
    this.log(ok ? "info" : "warn", ok ? "notify_sent" : "notify_failed", {
      event, provider, status, durationMs, target: redacted, ...(error ? { reason: error } : {}),
    });
    return { ok, provider, status, error, durationMs };
  }
}
