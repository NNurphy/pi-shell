// pi-shell bridge · 会话自定义标题（#49）
//
// 为什么：`.jsonl` 会话文件由 pi 拥有，桥不改它（改了会被下一条 message 覆写、也破坏溯源）。
// 自定义标题因此落在**桥自己的 sidecar**：`<agentDir>/sessions-titles.json`，
// 结构 `{ "<相对会话根的文件键>": { title, updatedAt } }`。
//
// 键口径与 `origins.mjs` / `sessions.mjs` 的 sidecar 键一致：
//   `<会话根目录名>/<编码 cwd 目录>/<文件名>`（统一 `/`，去前导 `./`，Windows 大小写无关匹配）
// → `SessionIndex` 里的 fileRelPath 可以直接拿来查，不需要第二套定位规则。
//
// 铁律：
// - **原子写**（同目录 `.tmp-<pid>` → rename），半截文件不会出现在正式路径上
// - 损坏 JSON → 安全降级为空表 + warn 日志，绝不崩桥
// - `title.trim()` 为空串 = 删除记录（恢复自动摘要）；长度上限 120 字（超出由调用方回 400）
// - 写盘失败只告警（标题是便利功能，不能因为它拖垮删除/列表端点）

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const TITLES_FILE_NAME = "sessions-titles.json";
export const TITLE_MAX_CHARS = 120;

const isWin = process.platform === "win32";

/** sidecar 键归一：统一 '/' 分隔、去掉前导 './'（与 origins.mjs 同口径） */
export function normalizeKey(relPath) {
  return String(relPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

/** 大小写无关匹配用的比较键（Windows 不区分大小写） */
function matchKey(relPath) {
  const key = normalizeKey(relPath);
  return isWin ? key.toLowerCase() : key;
}

/**
 * 绝对路径 → sidecar 键（与 SessionIndex 的 fileRelPath 同构）。
 * @param {string} absPath 会话文件绝对路径
 * @param {Array<{root:string,prefix?:string}>} roots 会话根（主根 + agent 根）
 * @returns {string} 命中根 → `<prefix>/<相对路径>`；未命中 → 归一后的绝对路径（调用方应先做白名单校验）
 */
export function sessionKeyFor(absPath, roots = []) {
  const abs = path.resolve(String(absPath ?? ""));
  const absKey = isWin ? abs.toLowerCase() : abs;
  for (const item of roots) {
    if (!item?.root) continue;
    const root = path.resolve(item.root);
    const rootKey = isWin ? root.toLowerCase() : root;
    if (absKey === rootKey) continue;
    if (!absKey.startsWith(rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep)) continue;
    const rel = path.relative(root, abs).split(path.sep).join("/");
    const prefix = item.prefix || path.basename(root);
    return normalizeKey(`${prefix}/${rel}`);
  }
  return normalizeKey(abs);
}

function badRequest(message) {
  return Object.assign(new Error(message), { code: "BAD_REQUEST", status: 400 });
}

/**
 * sessions-titles.json 读写。
 * 文件结构：{ "<fileRelPath>": { title, updatedAt } }
 */
export class TitleStore {
  constructor({ filePath, maxChars = TITLE_MAX_CHARS, log } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : "";
    this.maxChars = maxChars;
    this.log = log || (() => {});
    this.records = new Map(); // matchKey → { key, title, updatedAt }
    this.dirty = false;
    this._chain = Promise.resolve();
  }

  /** 同步读（启动期一次；坏文件只告警，不当机） */
  loadSync() {
    this.records.clear();
    this.dirty = false;
    if (!this.filePath) return this;
    let text = null;
    try {
      text = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") this.log("warn", "titles_load_failed", { reason: err?.code || err?.message });
      return this;
    }
    try {
      const doc = JSON.parse(text);
      const entries = doc && typeof doc === "object" && !Array.isArray(doc) ? Object.entries(doc) : [];
      for (const [key, value] of entries) {
        const title = typeof value === "string" ? value : value?.title;
        if (typeof title !== "string") continue;
        const trimmed = title.trim();
        if (!trimmed) continue;
        const normalized = normalizeKey(key);
        if (!normalized) continue;
        this.records.set(matchKey(normalized), {
          key: normalized,
          title: trimmed.slice(0, this.maxChars),
          updatedAt:
            typeof value?.updatedAt === "string" && value.updatedAt ? value.updatedAt : new Date(0).toISOString(),
        });
      }
    } catch (err) {
      // 损坏的文件不删（人工可能还要捞），只在内存里降级为空表；下次写入会原子覆盖
      this.log("warn", "titles_load_failed", { reason: "invalid-json", detail: err?.message });
      this.records.clear();
    }
    return this;
  }

  /** 重新从磁盘载入（测试 / 人工改文件后用） */
  reload() {
    return this.loadSync();
  }

  get size() {
    return this.records.size;
  }

  /** @returns {string|null} 自定义标题（未命名 → null） */
  get(relPath) {
    const record = this.records.get(matchKey(relPath));
    return record ? record.title : null;
  }

  has(relPath) {
    return this.records.has(matchKey(relPath));
  }

  /**
   * 写入标题。`title.trim()` 为空串 → 等价 delete（恢复默认摘要）。
   * @returns {boolean} 内容是否变化（未变化返回 false，不落盘）
   */
  set(relPath, title, at = new Date()) {
    const key = normalizeKey(relPath);
    if (!key) throw badRequest("file 必填");
    if (typeof title !== "string") throw badRequest("title 必须是字符串");
    const trimmed = title.trim();
    if (!trimmed) return this.delete(relPath);
    if (trimmed.length > this.maxChars) throw badRequest(`标题超过 ${this.maxChars} 字（${trimmed.length}）`);
    const prev = this.records.get(matchKey(key));
    if (prev && prev.title === trimmed && prev.key === key) return false;
    this.records.set(matchKey(key), {
      key,
      title: trimmed,
      updatedAt: at instanceof Date ? at.toISOString() : String(at),
    });
    this.dirty = true;
    return true;
  }

  /** @returns {boolean} 是否真的删掉了一条记录 */
  delete(relPath) {
    const hit = this.records.delete(matchKey(relPath));
    if (hit) this.dirty = true;
    return hit;
  }

  /** 键排序后的普通对象（写盘用；顺序稳定便于 diff/手改） */
  toObject() {
    const out = {};
    for (const record of [...this.records.values()].sort((a, b) => a.key.localeCompare(b.key))) {
      out[record.key] = { title: record.title, updatedAt: record.updatedAt };
    }
    return out;
  }

  all() {
    return this.toObject();
  }

  /** 串行化落盘（临时文件 + rename；Windows 上 rename 覆盖已存在文件是原子替换） */
  flush() {
    if (!this.filePath || !this.dirty) return this._chain;
    this._chain = this._chain.then(
      () => this._writeAtomic(),
      () => this._writeAtomic(),
    );
    return this._chain;
  }

  async _writeAtomic() {
    if (!this.filePath || !this.dirty) return;
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    const body = JSON.stringify(this.toObject(), null, 2) + "\n";
    this.dirty = false; // 先清：写失败时下次 flush 会重试
    try {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      await fsp.writeFile(tmp, body, "utf8");
      await fsp.rename(tmp, this.filePath);
    } catch (err) {
      this.dirty = true;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      this.log("warn", "titles_write_failed", { reason: err?.code || err?.message });
    }
  }
}