// pi-shell bridge · pi 用户级配置读写（~/.pi/agent 下的 settings.json / trust.json / auth.json）
//
// 为什么单独一个模块（#77c；设计 `docs/design/v1.8-interaction-upgrade.md` §2.1.3 第 20/23/24/25 条）：
//   `/settings` `/scoped-models` `/trust` 都要动 `<agentDir>/*.json`，这三处**必须是同一套写盘口径**——
//   先读原文 → 保留未涉及字段 → 备份 → `<file>.tmp-<pid>` → rename（原子）。
//   口径只在这里实现一次：index.mjs 的 `/trust` 本地动作与 `/api/builtin/exec` 都调它。
//
// 边界（硬约束）：
//   - 模块加载时零 IO、零进程；所有函数都要显式传 `agentDir`（不在模块里读 env，测试可注入临时目录）；
//   - **不读也不改写白名单以外的键**（pi 的 settings.json 里有几十项，误删一项就是一个"设置丢了"的 bug）；
//   - trust.json 的值口径跟 pi 1.9.1 `dist/core/trust-manager.js` 一致：`true | false | null`
//     （写成 "always"/"never" 字符串会让 pi 直接抛 `Invalid trust store`，所以对外 API 收 always/never、
//      落盘一律布尔）。
//
// 事实出处（pi 1.9.1）：
//   - `docs/settings.md`：`cacheWarming: "off"|"streaming"|"idle"`（Global setting only）、
//     `defaultThinkingLevel`、`enabledModels`（string[]）、`compaction.enabled`（boolean）；
//   - `dist/core/trust-manager.js`：trust.json = `{ "<canonicalCwd>": boolean|null }`，key 按字典序写。

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const SETTINGS_FILE_NAME = "settings.json";
export const TRUST_FILE_NAME = "trust.json";
export const AUTH_FILE_NAME = "auth.json";
export const BACKUP_DIR_NAME = "backups";
/** 备份保留份数（新旧按文件名时间戳排序） */
export const BACKUP_KEEP = 5;

/** `/settings` 写入侧的白名单键（卡 A3：只允许这些） */
export const SETTINGS_WRITABLE_KEYS = Object.freeze([
  "defaultModel",
  "defaultThinkingLevel",
  "cacheWarming",
  "compaction.enabled",
  "enabledModels",
]);

/** `cacheWarming` 只能是这三个值（pi 1.9.1 settings schema） */
export const CACHE_WARMING_VALUES = Object.freeze(["off", "streaming", "idle"]);
/** `defaultThinkingLevel` 的合法值（pi 1.9.1 ModelThinkingLevel） */
export const THINKING_LEVEL_VALUES = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
/** 全局生效的键（文档写明 Global only → 返回值要标 note:"global-only"） */
export const GLOBAL_ONLY_KEYS = Object.freeze(["cacheWarming"]);

/** 带 HTTP 状态的配置错误（index.mjs 直接按 status 回，不猜） */
export function configError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function badValue(message) {
  return configError("BAD_VALUE", message, 400);
}

/** 读一个 JSON 对象；文件不存在 → `{}`；非法 JSON / 结构不对 → CONFLICT（未改写，别静默覆盖） */
export async function readJsonObject(file) {
  let raw;
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw configError("CONFLICT", `${file} 读不到（${err?.code ?? err?.message}），未改写`, 409);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw configError("CONFLICT", `${file} 不是合法 JSON，未改写`, 409);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError("CONFLICT", `${file} 结构不对（期望对象），未改写`, 409);
  }
  return parsed;
}

/** 原子写 JSON：`<file>.tmp-<pid>` → rename（不产生半截文件） */
export async function atomicWriteJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw configError("PI_ERROR", `写 ${file} 失败：${err?.code ?? err?.message}`, 500);
  }
  return file;
}

/** 备份时间戳（UTC，可字典序排序） */
function backupStamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** 只留最近 keep 份 `<base>-*.json`（旧的不删=备份目录无限长） */
async function pruneBackups(dir, prefix, keep) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const mine = names
    .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
    .sort()
    .reverse();
  const removed = [];
  for (const name of mine.slice(keep)) {
    await fsp.rm(path.join(dir, name), { force: true }).catch(() => {});
    removed.push(name);
  }
  return removed;
}

/**
 * 写前备份 `<agentDir>/backups/<base>-<stamp>.json`。
 * 原文不存在（首次写）→ 返回 null（没有可备份的内容）。
 */
export async function backupFile(agentDir, fileName, keep = BACKUP_KEEP) {
  const source = path.join(agentDir, fileName);
  try {
    await fsp.access(source);
  } catch {
    return null;
  }
  const dir = path.join(agentDir, BACKUP_DIR_NAME);
  await fsp.mkdir(dir, { recursive: true });
  const base = path.basename(fileName, ".json");
  const target = path.join(dir, `${base}-${backupStamp()}.json`);
  await fsp.copyFile(source, target);
  await pruneBackups(dir, `${base}-`, keep);
  return target;
}

/** 点号路径读写（白名单里的 `compaction.enabled` 要落到嵌套对象，且不能抹掉 compaction 其它字段） */
export function setDottedPath(target, dottedKey, value) {
  const parts = String(dottedKey ?? "")
    .split(".")
    .filter(Boolean);
  if (parts.length === 0) throw configError("BAD_REQUEST", "键不能为空", 400);
  let cursor = target;
  for (const part of parts.slice(0, -1)) {
    if (!cursor[part] || typeof cursor[part] !== "object" || Array.isArray(cursor[part])) cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
  return target;
}

/** 读点号路径（返回 undefined = 没这个键） */
export function getDottedPath(target, dottedKey) {
  const parts = String(dottedKey ?? "")
    .split(".")
    .filter(Boolean);
  let cursor = target;
  for (const part of parts) {
    if (!cursor || typeof cursor !== "object") return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

/** 单个键的值校验（白名单键 → 合法值；其余 → BAD_REQUEST） */
export function validateSettingValue(key, value) {
  switch (key) {
    case "cacheWarming":
      if (typeof value !== "string" || !CACHE_WARMING_VALUES.includes(value)) {
        throw badValue(`cacheWarming 只能是 ${CACHE_WARMING_VALUES.join(" / ")}（收到 ${JSON.stringify(value)}）`);
      }
      return value;
    case "defaultThinkingLevel":
      if (typeof value !== "string" || !THINKING_LEVEL_VALUES.includes(value)) {
        throw badValue(
          `defaultThinkingLevel 只能是 ${THINKING_LEVEL_VALUES.join(" / ")}（收到 ${JSON.stringify(value)}）`,
        );
      }
      return value;
    case "defaultModel":
      if (typeof value !== "string" || !value.trim()) {
        throw badValue(`defaultModel 必须是非空字符串（收到 ${JSON.stringify(value)}）`);
      }
      return value.trim();
    case "compaction.enabled":
      if (typeof value !== "boolean") {
        throw badValue(`compaction.enabled 必须是布尔值（收到 ${JSON.stringify(value)}）`);
      }
      return value;
    case "enabledModels": {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
        throw badValue(`enabledModels 必须是字符串数组（收到 ${JSON.stringify(value)}）`);
      }
      return [...new Set(value.map((item) => item.trim()).filter(Boolean))];
    }
    default:
      throw configError(
        "BAD_REQUEST",
        `settings-set 只允许这些键：${SETTINGS_WRITABLE_KEYS.join(", ")}（收到 ${JSON.stringify(key)}）`,
        400,
      );
  }
}

/**
 * 写 `settings.json` 的一个白名单键。
 * @returns {Promise<{file:string, changed:string[], needsRestart:boolean, note?:string, backup:string|null}>}
 */
export async function setSettings({ agentDir, key, value, log } = {}) {
  const name = String(key ?? "").trim();
  if (!SETTINGS_WRITABLE_KEYS.includes(name)) {
    throw configError(
      "BAD_REQUEST",
      `settings-set 只允许这些键：${SETTINGS_WRITABLE_KEYS.join(", ")}（收到 ${JSON.stringify(key)}）`,
      400,
    );
  }
  const normalized = validateSettingValue(name, value);
  const file = path.join(agentDir, SETTINGS_FILE_NAME);
  const current = await readJsonObject(file);
  const before = getDottedPath(current, name);
  const changed = JSON.stringify(before) !== JSON.stringify(normalized);
  const next = { ...current };
  setDottedPath(next, name, normalized);
  const backup = await backupFile(agentDir, SETTINGS_FILE_NAME);
  await atomicWriteJson(file, next);
  log?.("info", "settings_saved", { file, key: name, changed, backup });
  const result = { file, changed: changed ? [name] : [], needsRestart: true, backup };
  if (GLOBAL_ONLY_KEYS.includes(name)) result.note = "global-only";
  return result;
}

/** 与 pi 的 `canonicalizePath` 对齐：realpath（大小写/短名/符号链接归一），目录不存在时退回 resolve */
export function canonicalCwd(cwd) {
  const resolved = path.resolve(String(cwd ?? "."));
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/** 对外 API 的 decision 口径 → 落盘布尔（true=always，false=never） */
export function normalizeTrustDecision(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === true) return "always";
  if (raw === false) return "never";
  const text = String(raw).trim().toLowerCase();
  if (["always", "trust", "true", "yes", "1"].includes(text)) return "always";
  if (["never", "distrust", "false", "no", "0"].includes(text)) return "never";
  throw badValue(`decision 只能是 always / never（收到 ${JSON.stringify(raw)}）`);
}

/** 读 trust.json（值必须是 true/false/null，与 pi 的 readTrustFile 同口径） */
export async function readTrust(file) {
  const data = await readJsonObject(file);
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== true && value !== false && value !== null) {
      throw configError(
        "CONFLICT",
        `${file} 里 ${JSON.stringify(key)} 的值必须是 true / false / null（收到 ${JSON.stringify(value)}），未改写`,
        409,
      );
    }
    out[key] = value;
  }
  return out;
}

/**
 * 写 `<agentDir>/trust.json` 的一条记录（先读后合并、排序、原子写、备份）。
 * @returns {Promise<{file:string, cwd:string, decision:"always"|"never", stored:boolean,
 *   needsRestart:boolean, changed:boolean, backup:string|null}>}
 */
export async function writeTrust({ agentDir, cwd, decision = "always", log } = {}) {
  const normalized = normalizeTrustDecision(decision);
  const key = canonicalCwd(cwd);
  const file = path.join(agentDir, TRUST_FILE_NAME);
  const current = await readTrust(file);
  const next = {};
  for (const k of Object.keys(current).sort()) next[k] = current[k];
  const stored = normalized === "always";
  const changed = next[key] !== stored;
  next[key] = stored;
  const sorted = {};
  for (const k of Object.keys(next).sort()) sorted[k] = next[k];
  const backup = await backupFile(agentDir, TRUST_FILE_NAME);
  await atomicWriteJson(file, sorted);
  log?.("info", "trust_saved", { cwd: key, decision: normalized, file, changed, backup });
  return { file, cwd: key, decision: normalized, stored, needsRestart: true, changed, backup };
}

/** `auth.json` 绝对路径（登录监听用） */
export function authFilePath(agentDir) {
  return path.join(agentDir, AUTH_FILE_NAME);
}

/** `auth.json` 的 mtimeMs；文件不存在 → null（首次登录时 null ≠ 时间戳，也算"变了"） */
export async function authMtimeMs(agentDir) {
  try {
    const st = await fsp.stat(authFilePath(agentDir));
    return st.mtimeMs;
  } catch {
    return null;
  }
}
