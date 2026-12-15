// pi-shell bridge · user-level pi config IO (settings.json / trust.json / auth.json)
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson as writeJsonTmp } from "./json-store.mjs";

export const SETTINGS_FILE_NAME = "settings.json";
export const TRUST_FILE_NAME = "trust.json";
export const AUTH_FILE_NAME = "auth.json";
export const BACKUP_DIR_NAME = "backups";
export const BACKUP_KEEP = 5;
export const SETTINGS_WRITABLE_KEYS = Object.freeze(["defaultModel", "defaultThinkingLevel", "cacheWarming", "compaction.enabled", "enabledModels"]);
export const CACHE_WARMING_VALUES = Object.freeze(["off", "streaming", "idle"]);
export const THINKING_LEVEL_VALUES = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const GLOBAL_ONLY_KEYS = Object.freeze(["cacheWarming"]);

export const configError = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const badValue = (message) => configError("BAD_VALUE", message, 400);

export async function readJsonObject(file) {
  let raw;
  try { raw = await fsp.readFile(file, "utf8"); } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw configError("CONFLICT", `${file} 读不到（${err?.code ?? err?.message}），未改写`, 409);
  }
  let parsed;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw configError("CONFLICT", `${file} 不是合法 JSON，未改写`, 409);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError("CONFLICT", `${file} 结构不对（期望对象），未改写`, 409);
  }
  return parsed;
}

export async function atomicWriteJson(file, data) {
  try { await writeJsonTmp(file, data); return file; } catch (err) {
    throw configError("PI_ERROR", `写 ${file} 失败：${err?.code ?? err?.message}`, 500);
  }
}

async function pruneBackups(dir, prefix, keep) {
  let names;
  try { names = await fsp.readdir(dir); } catch { return []; }
  const removed = [];
  for (const name of names.filter((n) => n.startsWith(prefix) && n.endsWith(".json")).sort().reverse().slice(keep)) {
    await fsp.rm(path.join(dir, name), { force: true }).catch(() => {});
    removed.push(name);
  }
  return removed;
}

export async function backupFile(agentDir, fileName, keep = BACKUP_KEEP) {
  const source = path.join(agentDir, fileName);
  try { await fsp.access(source); } catch { return null; }
  const dir = path.join(agentDir, BACKUP_DIR_NAME);
  await fsp.mkdir(dir, { recursive: true });
  const base = path.basename(fileName, ".json");
  const target = path.join(dir, `${base}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await fsp.copyFile(source, target);
  await pruneBackups(dir, `${base}-`, keep);
  return target;
}

export function setDottedPath(target, dottedKey, value) {
  const parts = String(dottedKey ?? "").split(".").filter(Boolean);
  if (!parts.length) throw configError("BAD_REQUEST", "键不能为空", 400);
  let cursor = target;
  for (const part of parts.slice(0, -1)) {
    if (!cursor[part] || typeof cursor[part] !== "object" || Array.isArray(cursor[part])) cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
  return target;
}

export function getDottedPath(target, dottedKey) {
  let cursor = target;
  for (const part of String(dottedKey ?? "").split(".").filter(Boolean)) {
    if (!cursor || typeof cursor !== "object") return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

export function validateSettingValue(key, value) {
  if (key === "cacheWarming") {
    if (typeof value !== "string" || !CACHE_WARMING_VALUES.includes(value)) {
      throw badValue(`cacheWarming 只能是 ${CACHE_WARMING_VALUES.join(" / ")}（收到 ${JSON.stringify(value)}）`);
    }
    return value;
  }
  if (key === "defaultThinkingLevel") {
    if (typeof value !== "string" || !THINKING_LEVEL_VALUES.includes(value)) {
      throw badValue(`defaultThinkingLevel 只能是 ${THINKING_LEVEL_VALUES.join(" / ")}（收到 ${JSON.stringify(value)}）`);
    }
    return value;
  }
  if (key === "defaultModel") {
    if (typeof value !== "string" || !value.trim()) throw badValue(`defaultModel 必须是非空字符串（收到 ${JSON.stringify(value)}）`);
    return value.trim();
  }
  if (key === "compaction.enabled") {
    if (typeof value !== "boolean") throw badValue(`compaction.enabled 必须是布尔值（收到 ${JSON.stringify(value)}）`);
    return value;
  }
  if (key === "enabledModels") {
    if (!Array.isArray(value) || value.some((i) => typeof i !== "string" || !i.trim())) {
      throw badValue(`enabledModels 必须是字符串数组（收到 ${JSON.stringify(value)}）`);
    }
    return [...new Set(value.map((i) => i.trim()).filter(Boolean))];
  }
  throw configError("BAD_REQUEST", `settings-set 只允许这些键：${SETTINGS_WRITABLE_KEYS.join(", ")}（收到 ${JSON.stringify(key)}）`, 400);
}

export async function setSettings({ agentDir, key, value, log } = {}) {
  const name = String(key ?? "").trim();
  const normalized = validateSettingValue(name, value);
  const file = path.join(agentDir, SETTINGS_FILE_NAME);
  const current = await readJsonObject(file);
  const changed = JSON.stringify(getDottedPath(current, name)) !== JSON.stringify(normalized);
  const next = { ...current };
  setDottedPath(next, name, normalized);
  const backup = await backupFile(agentDir, SETTINGS_FILE_NAME);
  await atomicWriteJson(file, next);
  log?.("info", "settings_saved", { file, key: name, changed, backup });
  const result = { file, changed: changed ? [name] : [], needsRestart: true, backup };
  if (GLOBAL_ONLY_KEYS.includes(name)) result.note = "global-only";
  return result;
}

export function canonicalCwd(cwd) {
  const resolved = path.resolve(String(cwd ?? "."));
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

export function normalizeTrustDecision(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === true) return "always";
  if (raw === false) return "never";
  const text = String(raw).trim().toLowerCase();
  if (["always", "trust", "true", "yes", "1"].includes(text)) return "always";
  if (["never", "distrust", "false", "no", "0"].includes(text)) return "never";
  throw badValue(`decision 只能是 always / never（收到 ${JSON.stringify(raw)}）`);
}

export async function readTrust(file) {
  const data = await readJsonObject(file), out = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== true && v !== false && v !== null) {
      throw configError("CONFLICT", `${file} 里 ${JSON.stringify(k)} 的值必须是 true / false / null（收到 ${JSON.stringify(v)}），未改写`, 409);
    }
    out[k] = v;
  }
  return out;
}

export async function writeTrust({ agentDir, cwd, decision = "always", log } = {}) {
  const normalized = normalizeTrustDecision(decision);
  const key = canonicalCwd(cwd);
  const file = path.join(agentDir, TRUST_FILE_NAME);
  const current = await readTrust(file);
  const stored = normalized === "always";
  const changed = current[key] !== stored;
  current[key] = stored;
  const sorted = Object.fromEntries(Object.keys(current).sort().map((k) => [k, current[k]]));
  const backup = await backupFile(agentDir, TRUST_FILE_NAME);
  await atomicWriteJson(file, sorted);
  log?.("info", "trust_saved", { cwd: key, decision: normalized, file, changed, backup });
  return { file, cwd: key, decision: normalized, stored, needsRestart: true, changed, backup };
}

export const authFilePath = (agentDir) => path.join(agentDir, AUTH_FILE_NAME);

export async function authMtimeMs(agentDir) {
  try { return (await fsp.stat(authFilePath(agentDir))).mtimeMs; } catch { return null; }
}
