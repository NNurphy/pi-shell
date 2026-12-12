// pi-shell bridge · 「每个项目目录（cwd）记住该带哪些 MCP server」sidecar 持久化
//
// 事故（#63）：在某个项目里通过 ⋯ → MCP 勾选/取消 server 只是一次性的重启参数，
// 换个会话 / 刷新页面（新 clientId）/ 引擎被空闲回收后重建 / 桥重启后首次认领 ——
// 名单又回到 default 或 cwd 规则，用户得每列重勾一遍。
//
// 本模块把「该 cwd 的名单」落盘成桥自己维护的 sidecar（**不写 pi 的会话文件**）：
//   <agentDir>/pi-shell-mcp-projects.json（PI_SHELL_MCP_PROJECTS_FILE 可覆盖）
// 结构：{ version:1, updatedAt:<iso>, projects: { "<cwd>": { cwd, servers, at } } }
// 空数组是**合法记录**（= 该项目明确「全关」），与「没有记录」必须区分。
//
// 口径与 session-memory.mjs（SessionMemoryStore）完全一致：
// - 原子写：临时文件 + rename
// - 去抖：默认 200ms
// - 上限：max（默认 128）按 at 淘汰最旧（LRU）
// - 启动同步加载；文件不存在 / 读失败 / 格式错 → 空表 + warn，不影响启动
//
// 决策（maintainer 2026-12-08）：资源面板的「关 MCP」只为省内存、**不写记忆**（A）；
// 不加「清除本项目记忆」按钮，撤销记忆 = 在该项目的 MCP 面板里把开关拨成想要的状态。

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const MCP_PROJECTS_FILE_NAME = "pi-shell-mcp-projects.json";
export const MCP_PROJECTS_VERSION = 1;
export const MCP_PROJECTS_MAX = 128; // 项目目录数有上限：防止长期运行时无限增长
export const MCP_PROJECTS_DEBOUNCE_MS = 200;

// pi 的 server 名只允许字母/数字/_/-（与 mcp-config.mjs 的 isServerName 同口径）
const SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

/**
 * sidecar 路径（与 origins / last-sessions 同口径）：
 *   1) PI_SHELL_MCP_PROJECTS_FILE 显式覆盖（测试 / 证据脚本夹具）
 *   2) sessionsDir 存在时 → 落在该目录旁（测试夹具不污染真实 agentDir）
 *   3) 否则 <agentDir>/pi-shell-mcp-projects.json
 */
export function resolveMcpProjectsFile({ env = process.env, agentDir, sessionsDir } = {}) {
  const override = typeof env.PI_SHELL_MCP_PROJECTS_FILE === "string" ? env.PI_SHELL_MCP_PROJECTS_FILE.trim() : "";
  if (override) return path.resolve(override);
  if (sessionsDir) return path.join(path.dirname(path.resolve(sessionsDir)), MCP_PROJECTS_FILE_NAME);
  return path.join(path.resolve(agentDir ?? "."), MCP_PROJECTS_FILE_NAME);
}

/** 记忆 key：绝对路径；Windows 路径大小写不敏感 → 统一小写（空值 → ""） */
export function normalizeCwdKey(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return "";
  const resolved = path.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** at 既接受 epoch ms（桥内部口径）也接受 ISO 字符串（手改 sidecar 时） */
function normalizeAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** servers：逐项按 pi 的命名规则过滤 + 去重（顺序保留）；空数组合法（= 显式全关） */
export function normalizeServers(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const name of value) {
    if (typeof name !== "string" || !SERVER_NAME_RE.test(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** 一条项目记忆（坏记录返回 null：加载时跳过，不整表报废） */
export function normalizeProjectRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.cwd !== "string" || !value.cwd.trim()) return null;
  const servers = normalizeServers(value.servers);
  if (!servers) return null;
  return { cwd: path.resolve(value.cwd), servers, at: normalizeAt(value.at) };
}

function cloneRecord(record) {
  return record ? { cwd: record.cwd, servers: [...record.servers], at: record.at } : null;
}

/**
 * cwd → 名单 的落盘版本（Map 语义子集：get / has / set / delete / relocate / size）。
 * 写盘失败只告警（记忆是增强，不是正确性前置）；下一次 set 会重试。
 */
export class McpProjectStore {
  constructor({ filePath, max = MCP_PROJECTS_MAX, log } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : "";
    this.max = max;
    this.log = log || (() => {});
    this.records = new Map(); // cwdKey → { cwd, servers, at }
    this.dirty = false;
    this._timer = null;
    this._chain = Promise.resolve();
  }

  get size() {
    return this.records.size;
  }

  /** 启动期同步加载（一次）；坏文件只告警，不当机 */
  loadSync() {
    if (!this.filePath) return this;
    let text = "";
    try {
      text = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") {
        this.log("warn", "mcp_project_memory_load_failed", { file: this.filePath, reason: err?.code || err?.message });
      }
      return this;
    }
    try {
      const doc = JSON.parse(text);
      const projects =
        doc && typeof doc === "object" && !Array.isArray(doc) && doc.projects && typeof doc.projects === "object" && !Array.isArray(doc.projects)
          ? doc.projects
          : null;
      if (!projects) throw new Error("缺少 projects 对象");
      for (const [rawKey, value] of Object.entries(projects)) {
        const record = normalizeProjectRecord(value);
        if (!record) continue; // 坏记录跳过（不整表报废）
        const key = normalizeCwdKey(rawKey) || normalizeCwdKey(record.cwd);
        if (!key) continue;
        this.records.set(key, record);
      }
      this._trim();
      if (this.records.size > 0) {
        this.log("info", "mcp_project_memory_loaded", { file: this.filePath, count: this.records.size });
      }
    } catch (err) {
      this.records.clear();
      this.log("warn", "mcp_project_memory_load_failed", { file: this.filePath, reason: err?.message || String(err) });
    }
    return this;
  }

  /** 某 cwd 的名单（记录的深拷贝）；没有记录 → null（= 「未记住」，与「记住空名单」不同） */
  get(cwd) {
    const key = normalizeCwdKey(cwd);
    if (!key) return null;
    return cloneRecord(this.records.get(key));
  }

  has(cwd) {
    const key = normalizeCwdKey(cwd);
    return Boolean(key) && this.records.has(key);
  }

  /** 写入/刷新一条记忆 → 去抖落盘；返回写入的记录（cwd 非法或 servers 不是数组 → null） */
  set(cwd, servers, { delay = MCP_PROJECTS_DEBOUNCE_MS } = {}) {
    if (typeof cwd !== "string" || !cwd.trim()) return null;
    const list = normalizeServers(servers);
    if (!list) return null;
    const normalized = { cwd: path.resolve(cwd), servers: list, at: Date.now() };
    this.records.set(normalizeCwdKey(cwd), normalized);
    this._trim();
    this.dirty = true;
    this.scheduleFlush(delay);
    return cloneRecord(normalized);
  }

  /** 删掉某 cwd 的记录 → 去抖落盘 */
  delete(cwd, { delay = MCP_PROJECTS_DEBOUNCE_MS } = {}) {
    const key = normalizeCwdKey(cwd);
    if (!key || !this.records.delete(key)) return false;
    this.dirty = true;
    this.scheduleFlush(delay);
    return true;
  }

  /**
   * 目录改名/移动（POST /api/sessions/relocate）→ 记忆 key 跟着搬。
   * 目标已有条目时按 at 较新者胜；返回搬动条数（0 或 1）。
   */
  relocate(oldCwd, newCwd) {
    const fromKey = normalizeCwdKey(oldCwd);
    const toKey = normalizeCwdKey(newCwd);
    if (!fromKey || !toKey || fromKey === toKey) return 0;
    const record = this.records.get(fromKey);
    if (!record) return 0;
    this.records.delete(fromKey);
    const moved = { ...record, cwd: path.resolve(newCwd) };
    const existing = this.records.get(toKey);
    if (!existing) {
      this.records.set(toKey, moved);
    } else if (existing.at <= moved.at) {
      this.records.set(toKey, { ...moved, at: Math.max(moved.at, existing.at) });
    } else {
      // 目标更新：保留目标条目（moved 被丢弃）
      this.records.set(toKey, existing);
    }
    this._trim();
    this.dirty = true;
    this.scheduleFlush();
    return 1;
  }

  /** 超过上限 → 按 at 淘汰最旧（LRU） */
  _trim() {
    if (this.records.size <= this.max) return;
    const sorted = [...this.records.entries()].sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0));
    let excess = this.records.size - this.max;
    for (const [key] of sorted) {
      if (excess <= 0) break;
      this.records.delete(key);
      excess -= 1;
    }
    this.dirty = true;
  }

  /** 写盘对象（key 排序，便于 diff / 手改） */
  toObject(now = new Date()) {
    const projects = {};
    for (const key of [...this.records.keys()].sort()) projects[key] = cloneRecord(this.records.get(key));
    return {
      version: MCP_PROJECTS_VERSION,
      updatedAt: now instanceof Date ? now.toISOString() : String(now),
      projects,
    };
  }

  _serialize() {
    return `${JSON.stringify(this.toObject(), null, 2)}\n`;
  }

  /** 去抖落盘（勾选一次只需写一次） */
  scheduleFlush(delay = MCP_PROJECTS_DEBOUNCE_MS) {
    if (!this.filePath || this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      void this.flush();
    }, Math.max(0, delay));
    this._timer.unref?.();
  }

  /** 串行化落盘：临时文件 + rename（Windows 上 rename 覆盖已存在文件是原子替换） */
  flush() {
    if (!this.filePath || !this.dirty) return this._chain;
    this._chain = this._chain.then(
      () => this._writeAtomic(),
      () => this._writeAtomic(),
    );
    return this._chain;
  }

  async _writeAtomic() {
    if (!this.dirty) return;
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    const body = this._serialize();
    this.dirty = false; // 先清：写失败时下一次 set/scheduleFlush 会重试
    try {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      await fsp.writeFile(tmp, body, "utf8");
      await fsp.rename(tmp, this.filePath);
    } catch (err) {
      this.dirty = true;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      this.log("warn", "mcp_project_memory_write_failed", { file: this.filePath, reason: err?.code || err?.message });
    }
  }

  /** 进程退出兜底（exit 回调里不能 await）：同步原子写一次，别丢掉最后 200ms 的记忆 */
  flushSync() {
    if (!this.filePath || !this.dirty) return false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    const body = this._serialize();
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, body, "utf8");
      fs.renameSync(tmp, this.filePath);
      return true;
    } catch (err) {
      this.dirty = true;
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
      this.log("warn", "mcp_project_memory_write_failed", { file: this.filePath, reason: err?.code || err?.message });
      return false;
    }
  }
}