// pi-shell bridge · configured providers (auth.json / credentials.env) & disk model catalog
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CREDENTIALS_FILE = "credentials.env";
export const CACHE_FILES = ["auth.json", CREDENTIALS_FILE, "models.json", "models-store.json"];
export const DISK_MODEL_FILES = ["models-store.json", "models.json"];

const CREDENTIAL_PROVIDERS = {
  ANTHROPIC_API_KEY: ["anthropic"], OPENAI_API_KEY: ["openai"], DEEPSEEK_API_KEY: ["deepseek"],
  MOONSHOT_API_KEY: ["moonshotai-cn"], KIMI_API_KEY: ["kimi-coding"],
  ARK_API_KEY: ["ark"], VOLC_ARK_API_KEY: ["ark"],
  ZAI_API_KEY: ["zai-coding-cn"], ZHIPU_API_KEY: ["zai-coding-cn"], GLM_API_KEY: ["zai-coding-cn"],
  GOOGLE_API_KEY: ["google"], GEMINI_API_KEY: ["google"],
  OPENROUTER_API_KEY: ["openrouter"], GROQ_API_KEY: ["groq"], MISTRAL_API_KEY: ["mistral"], XAI_API_KEY: ["xai"],
};

const PROVIDER_ALIASES = {
  "moonshotai-cn": ["moonshotai", "moonshot"],
  "kimi-coding": ["kimi", "moonshotai", "moonshot"],
  "zai-coding-cn": ["zai", "zai-coding", "zhipu", "glm"],
  "ark-agent": ["ark"],
  ark: ["ark-agent"],
};

const GENERIC_API_KEY = /^([A-Z][A-Z0-9_]*)_API_KEY$/;
const CRED_FIELDS = ["key", "apiKey", "accessToken", "refreshToken", "token"];

export const resolveAgentDir = (agentDir) =>
  path.resolve(agentDir || process.env.PI_SHELL_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"));

function hasCredentialValue(value) {
  if (typeof value === "string") return value.trim().length > 0;
  return Boolean(value && typeof value === "object" && CRED_FIELDS.some((f) => typeof value[f] === "string" && value[f].trim().length > 0));
}

function addWithAliases(set, provider) {
  const name = String(provider || "").trim();
  if (!name) return;
  set.add(name);
  for (const alias of PROVIDER_ALIASES[name] ?? []) set.add(alias);
  for (const [canonical, aliases] of Object.entries(PROVIDER_ALIASES)) {
    if (canonical === name || aliases.includes(name)) {
      set.add(canonical);
      for (const a of aliases) set.add(a);
    }
  }
}

function readJsonQuiet(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function parseCredentialsEnv(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (name && value) out.push(name);
  }
  return out;
}

/** Reads configured providers strictly from agentDir auth.json & credentials.env (never process.env). */
export function readConfiguredProviderNames({ agentDir } = {}) {
  const dir = resolveAgentDir(agentDir), set = new Set();
  const auth = readJsonQuiet(path.join(dir, "auth.json"));
  if (auth && typeof auth === "object" && !Array.isArray(auth)) {
    for (const [provider, cred] of Object.entries(auth)) if (hasCredentialValue(cred)) addWithAliases(set, provider);
  }
  try {
    for (const name of parseCredentialsEnv(fs.readFileSync(path.join(dir, CREDENTIALS_FILE), "utf8"))) {
      const known = CREDENTIAL_PROVIDERS[name];
      if (known) for (const p of known) addWithAliases(set, p);
      else { const m = name.match(GENERIC_API_KEY); if (m) addWithAliases(set, m[1].toLowerCase()); }
    }
  } catch {}
  set.delete("");
  return set;
}

export function readConfiguredProviders({ agentDir } = {}) {
  const expanded = new Set();
  for (const name of readConfiguredProviderNames({ agentDir })) addWithAliases(expanded, name);
  return expanded;
}

export function readDeclaredProviders({ agentDir } = {}) {
  const dir = resolveAgentDir(agentDir), set = new Set();
  const modelsJson = readJsonQuiet(path.join(dir, "models.json"));
  if (modelsJson?.providers && typeof modelsJson.providers === "object") {
    for (const p of Object.keys(modelsJson.providers)) set.add(p);
  }
  const store = readJsonQuiet(path.join(dir, "models-store.json"));
  if (store && typeof store === "object" && !Array.isArray(store)) {
    for (const p of Object.keys(store)) set.add(p);
  }
  return set;
}

export function fileFingerprint(file) {
  try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return "missing"; }
}

let cache = null;
let diskCache = null;

export function getModelsConfig({ agentDir, force = false } = {}) {
  const dir = resolveAgentDir(agentDir);
  const files = Object.fromEntries(CACHE_FILES.map((f) => [f, fileFingerprint(path.join(dir, f))]));
  const stamp = CACHE_FILES.map((f) => `${f}=${files[f]}`).join("|");
  if (!force && cache && cache.stamp === stamp) return cache.value;
  const configuredProviders = readConfiguredProviderNames({ agentDir: dir });
  const providers = new Set();
  for (const name of configuredProviders) addWithAliases(providers, name);
  const value = { agentDir: dir, providers, configuredProviders, declaredProviders: readDeclaredProviders({ agentDir: dir }), files, stamp };
  cache = { stamp, value };
  return value;
}

export function invalidateModelsConfig() { cache = null; }

export function isProviderConfigured(provider, configured) {
  if (!provider) return false;
  return (configured instanceof Set ? configured : new Set(configured ?? [])).has(provider);
}

export function diskModelFiles({ agentDir } = {}) {
  const dir = resolveAgentDir(agentDir);
  return DISK_MODEL_FILES.filter((file) => fs.existsSync(path.join(dir, file)));
}

function modelsOfEntry(entry) {
  const source = Array.isArray(entry) ? entry : entry?.models;
  if (Array.isArray(source)) return source;
  return source && typeof source === "object" ? Object.values(source) : [];
}

function toDiskModel(providerKey, model) {
  const id = String(model?.id ?? "").trim();
  if (!id) return null;
  const out = { provider: String(model?.provider || providerKey || "").trim(), id, name: String(model?.name || id), reasoning: model?.reasoning === true, loaded: false };
  if (model?.thinkingLevelMap && typeof model.thinkingLevelMap === "object") out.thinkingLevelMap = model.thinkingLevelMap;
  if (Number.isFinite(model?.contextWindow)) out.contextWindow = model.contextWindow;
  if (Number.isFinite(model?.maxTokens)) out.maxTokens = model.maxTokens;
  return out;
}

export function listDiskModels({ agentDir, includeUnconfigured = false, log = () => {} } = {}) {
  const dir = resolveAgentDir(agentDir);
  const stamp = DISK_MODEL_FILES.map((f) => `${f}=${fileFingerprint(path.join(dir, f))}`).join("|");
  if (!diskCache || diskCache.stamp !== stamp) {
    const all = [], seen = new Set(), unreadable = [];
    for (const file of DISK_MODEL_FILES) {
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")); } catch (err) {
        if (err?.code !== "ENOENT") unreadable.push({ file, reason: err?.code || err?.message });
        continue;
      }
      const providers = file === "models.json" ? parsed?.providers : parsed;
      if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
        unreadable.push({ file, reason: "no-providers" });
        continue;
      }
      for (const [providerKey, entry] of Object.entries(providers)) {
        for (const raw of modelsOfEntry(entry)) {
          const model = toDiskModel(providerKey, raw);
          if (!model) continue;
          const key = `${model.provider}/${model.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          all.push(model);
        }
      }
    }
    diskCache = { stamp, all, unreadable };
  }
  if (diskCache.unreadable.length && diskCache.warnStamp !== stamp) {
    diskCache.warnStamp = stamp;
    log("warn", "models_store_unreadable", { files: diskCache.unreadable });
  }
  const models = annotateModels(diskCache.all, readConfiguredProviders({ agentDir: dir }));
  return includeUnconfigured ? models : models.filter((m) => m.configured);
}

export function annotateModels(models, configured) {
  const set = configured instanceof Set ? configured : new Set(configured ?? []);
  return (Array.isArray(models) ? models : []).map((m) => ({ ...m, configured: set.has(m?.provider) }));
}
