// pi-shell bridge · 「项目目录改名/移动后，把旧会话搬迁到新目录」（#62）
//
// 问题：pi 把历史会话保存在 `<sessionsRoot>/--<编码 cwd>--/*.jsonl`，第 1 行 header 的 `cwd`
// 固定记录创建时的目录。项目目录改名后，旧文件与 header 都不会变 → 侧栏留下一个指向
// 不存在目录的失效分组，点开会 409 CONFLICT「项目目录已移动或删除」，没有任何恢复出口。
//
// 本模块只做一件事：把**旧 cwd 的会话文件**搬到**新 cwd 对应的编码子目录**，并把 header.cwd
// 改成新目录。正文（第 2 行及以后，含尾部换行）逐字节保持不变。
//
// 铁律：
// - 只动「会话根内」的 .jsonl（`isInside` + `realpath` 防符号链接逃逸；越界 403、非 .jsonl 400、不存在 404）
// - 任一目标文件正在使用（引擎 streaming / 已附着）→ 整体 409，一个字节都不动
// - 先校验所有 header 都能解析为 `type === "session"`，再备份原始字节，最后原子写目标
// - 目标同名已存在 → 追加 `-1` / `-2` 后缀，绝不覆盖别人的会话
// - 源/目标不同 → 写完才删原文件；原编码子目录空了顺手 rmdir（失败无所谓）

import fsp from "node:fs/promises";
import path from "node:path";
import { backupStamp, isInside } from "./session-delete.mjs";

const WIN = process.platform === "win32";

/** 路径比较口径：Windows 大小写不敏感 */
function norm(p) {
  return WIN ? String(p).toLowerCase() : String(p);
}

function fail(status, code, message) {
  return Object.assign(new Error(message), { code, status });
}

async function exists(p) {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * cwd → pi 的会话目录名。
 * 与 pi 1.5.0 `getDefaultSessionDirPath` 的规则完全一致：
 *   "--" + resolve(cwd) 去掉前导分隔符，再把 `/` `\` `:` 都换成 `-` + "--"
 * 例：`C:\Users\user\pi-shell` → `--C--Users-user-pi-shell--`
 */
export function encodeSessionDirName(cwd) {
  return `--${path
    .resolve(String(cwd))
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-")}--`;
}

/** 读会话文件第 1 行（header）解析为对象；读不到/坏 JSON → null */
async function readHeaderLine(filePath) {
  let fh = null;
  try {
    fh = await fsp.open(filePath, "r");
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const nl = text.indexOf("\n");
    const line = nl === -1 ? text : text.slice(0, nl);
    if (!line.trim()) return null;
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** sidecar 键（与 titles.mjs / origins.mjs 同口径）：`<根目录名>/<相对路径>`，统一 `/` */
function relKeyOf(ownerRoot, abs) {
  const rel = path.relative(ownerRoot, abs).split(path.sep).join("/");
  return `${path.basename(ownerRoot)}/${rel}`.replace(/^\.\//, "");
}

/**
 * 把「显式给了绝对路径的会话文件」解析成可迁移目标。
 * 白名单口径与 session-delete.mjs 完全一致：越界 403（先判越界再判扩展名）→ 非 .jsonl 400 →
 * 不存在 404 → 非普通文件 400 → realpath 仍在（真实）根内，否则 403。
 */
async function resolveExplicitFile(rawPath, roots) {
  const resolved = path.resolve(String(rawPath).trim());
  const owner = roots.find((root) => isInside(resolved, root));
  if (!owner) throw fail(403, "FORBIDDEN", "只能迁移会话目录内的文件");
  if (!resolved.toLowerCase().endsWith(".jsonl")) throw fail(400, "BAD_REQUEST", "path 必须是 .jsonl 会话文件");

  let st;
  try {
    st = await fsp.stat(resolved);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw fail(404, "NOT_FOUND", "会话文件不存在");
    throw fail(400, "BAD_REQUEST", `会话文件不可读：${err?.code || err?.message}`);
  }
  if (!st.isFile()) throw fail(400, "BAD_REQUEST", "path 必须指向文件");

  let real;
  try {
    real = await fsp.realpath(resolved);
  } catch {
    throw fail(404, "NOT_FOUND", "会话文件不存在");
  }
  const ownerReal = await fsp.realpath(owner).catch(() => owner);
  if (!isInside(real, ownerReal)) throw fail(403, "FORBIDDEN", "会话文件不在会话根内（符号链接逃逸）");
  return { src: resolved, real, owner, ownerReal };
}

/** 扫一个会话根：编码子目录内 + 根下扁平的 .jsonl，返回 header.cwd 规范化等于 oldCwd 的文件 */
async function scanRootForCwd(root, oldCwd) {
  const hits = [];
  let dirents = [];
  try {
    dirents = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return hits;
  }
  const candidates = [];
  for (const dirent of dirents) {
    if (dirent.isDirectory()) {
      const dirPath = path.join(root, dirent.name);
      let names = [];
      try {
        names = (await fsp.readdir(dirPath)).filter((n) => n.toLowerCase().endsWith(".jsonl"));
      } catch {
        continue;
      }
      for (const name of names) candidates.push(path.join(dirPath, name));
    } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith(".jsonl")) {
      candidates.push(path.join(root, dirent.name));
    }
  }
  for (const filePath of candidates) {
    const header = await readHeaderLine(filePath);
    const cwd = typeof header?.cwd === "string" ? header.cwd.trim() : "";
    if (!cwd || !path.isAbsolute(cwd)) continue;
    if (norm(path.resolve(cwd)) !== norm(oldCwd)) continue;
    let real;
    try {
      real = await fsp.realpath(filePath);
    } catch {
      continue;
    }
    const ownerReal = await fsp.realpath(root).catch(() => root);
    if (!isInside(real, ownerReal)) continue; // 符号链接逃逸：不碰
    const st = await fsp.stat(real).catch(() => null);
    if (!st?.isFile()) continue;
    hits.push({ src: filePath, real, owner: root, ownerReal });
  }
  return hits;
}

/**
 * 迁移会话到新目录（oldCwd 整组 / files 指定文件，二者取其一）。
 * @param {object} opts
 * @param {string|null} [opts.oldCwd]   失效目录（整组迁移；与 files 同时给时 files 优先）
 * @param {string[]} [opts.files]       指定会话文件绝对路径（白名单校验）
 * @param {string} opts.newCwd          新目录（必须存在且是目录）
 * @param {string[]} [opts.roots]       允许操作的会话根（主根 + agent 根）
 * @param {string} opts.backupRoot      备份根（<repo>/backups/relocated-sessions）
 * @param {string[]} [opts.activeFiles] 引擎正在使用（streaming / 已附着）的会话文件
 * @param {Date} [opts.now]             备份时间戳（测试注入）
 * @returns {Promise<{oldCwd:string|null,newCwd:string,count:number,relocated:Array}>}
 */
export async function relocateSessions({
  oldCwd = null,
  files = [],
  newCwd,
  roots = [],
  backupRoot,
  activeFiles = [],
  now = new Date(),
} = {}) {
  if (!backupRoot) throw fail(500, "PI_ERROR", "备份根未配置");

  // 1) 入参校验 ------------------------------------------------------------
  const rawNew = typeof newCwd === "string" ? newCwd.trim() : "";
  if (!rawNew) throw fail(400, "BAD_REQUEST", "newCwd 必填");
  const resolvedNew = path.resolve(rawNew);
  let newStat;
  try {
    newStat = await fsp.stat(resolvedNew);
  } catch {
    throw fail(400, "BAD_REQUEST", "目标目录不存在");
  }
  if (!newStat.isDirectory()) throw fail(400, "BAD_REQUEST", "目标路径不是目录");

  const rawOld = typeof oldCwd === "string" ? oldCwd.trim() : "";
  const resolvedOld = rawOld ? path.resolve(rawOld) : null;
  if (resolvedOld && norm(resolvedOld) === norm(resolvedNew)) {
    throw fail(400, "BAD_REQUEST", "目标目录与原目录相同");
  }

  const rootList = [...new Set((Array.isArray(roots) ? roots : []).filter((r) => typeof r === "string" && r).map((r) => path.resolve(r)))];
  const fileList = (Array.isArray(files) ? files : []).filter((f) => typeof f === "string" && f.trim());

  // 2) 找出要迁移的文件 ----------------------------------------------------
  let targets = [];
  if (fileList.length) {
    for (const raw of fileList) targets.push(await resolveExplicitFile(raw, rootList));
  } else if (resolvedOld) {
    for (const root of rootList) targets.push(...(await scanRootForCwd(root, resolvedOld)));
    if (targets.length === 0) throw fail(404, "NOT_FOUND", "没有找到该目录下的会话文件");
  } else {
    throw fail(400, "BAD_REQUEST", "请提供 oldCwd 或 files");
  }

  // 去重（同一文件可能同时命中显式列表/两个根）
  const seen = new Set();
  targets = targets.filter((t) => {
    const key = norm(t.real);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // 3) 使用中保护：任一目标在 activeFiles 里 → 整体 409，一个字节都不动 ----------
  const active = new Set((Array.isArray(activeFiles) ? activeFiles : []).filter((f) => typeof f === "string" && f.trim()).map((f) => norm(path.resolve(f))));
  for (const t of targets) {
    if (active.has(norm(t.src)) || active.has(norm(t.real))) {
      throw fail(409, "CONFLICT", "会话正在使用：请先中止或切走");
    }
  }

  // 4) 前置校验：所有 header 先解析（异常 → 整体中止，不改任何文件）-------------
  const plans = [];
  for (const t of targets) {
    const buf = await fsp.readFile(t.real);
    const nl = buf.indexOf(0x0a);
    const headBuf = nl === -1 ? buf : buf.subarray(0, nl);
    const restBuf = nl === -1 ? Buffer.alloc(0) : buf.subarray(nl); // 从 "\n" 开始的剩余字节
    let header = null;
    try {
      header = JSON.parse(headBuf.toString("utf8"));
    } catch {
      header = null;
    }
    if (!header || typeof header !== "object" || Array.isArray(header) || header.type !== "session") {
      throw fail(400, "BAD_REQUEST", `会话文件缺少 session header：${path.basename(t.real)}`);
    }
    const relPath = path.relative(t.ownerReal, t.real);
    const flat = path.dirname(relPath) === ".";
    const name = path.basename(t.real);
    const targetDir = flat ? t.ownerReal : path.join(t.ownerReal, encodeSessionDirName(resolvedNew));
    const nextHeader = Buffer.from(JSON.stringify({ ...header, cwd: resolvedNew }), "utf8");
    plans.push({
      ...t,
      flat,
      relPath,
      name,
      targetDir,
      target: path.join(targetDir, name),
      body: Buffer.concat([nextHeader, restBuf]),
      sessionId: typeof header.id === "string" && header.id ? header.id : name.replace(/\.jsonl$/i, ""),
      oldRelKey: relKeyOf(t.owner, t.real),
    });
  }

  // 目标路径去冲突（同一次迁移里两个源同名也算）：已存在 → -1 / -2 …，绝不覆盖
  const taken = new Set();
  for (const plan of plans) {
    if (plan.flat) {
      taken.add(norm(plan.target));
      plan.newRelKey = relKeyOf(plan.owner, plan.target);
      continue;
    }
    const ext = path.extname(plan.name); // ".jsonl"
    const stem = plan.name.slice(0, -ext.length);
    let candidate = plan.target;
    for (let i = 1; i <= 200; i += 1) {
      const clash = taken.has(norm(candidate)) || (await exists(candidate));
      if (!clash) break;
      candidate = path.join(plan.targetDir, `${stem}-${i}${ext}`);
    }
    plan.target = candidate;
    taken.add(norm(candidate));
    plan.newRelKey = relKeyOf(plan.owner, candidate);
  }

  // 5) 备份原始字节 → 6) 原子写目标 → 7) 删源 + 清空壳目录-------------------------
  const stamp = backupStamp(now instanceof Date ? now : new Date());
  let backupDir = path.join(backupRoot, stamp);
  for (let i = 1; i <= 50 && (await exists(backupDir)); i += 1) backupDir = path.join(backupRoot, `${stamp}-${i}`);

  const relocated = [];
  let seq = 0;
  for (const plan of plans) {
    const backupPath = path.join(backupDir, plan.relPath);
    try {
      await fsp.mkdir(path.dirname(backupPath), { recursive: true });
      const original = await fsp.readFile(plan.real);
      await fsp.writeFile(backupPath, original);
    } catch (err) {
      throw fail(502, "PI_ERROR", `备份失败（未改动原文件）：${err?.code || err?.message}`);
    }

    await fsp.mkdir(plan.targetDir, { recursive: true });
    const tmp = path.join(plan.targetDir, `.tmp-${process.pid}-${++seq}`);
    try {
      await fsp.writeFile(tmp, plan.body);
      await fsp.rename(tmp, plan.target);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw fail(502, "PI_ERROR", `迁移失败（原文件已备份，未删除）：${err?.code || err?.message}`);
    }

    if (!plan.flat && norm(plan.real) !== norm(plan.target)) {
      try {
        await fsp.unlink(plan.real);
      } catch (err) {
        throw fail(502, "PI_ERROR", `写入成功但删除原文件失败：${err?.code || err?.message}`);
      }
      await fsp.rmdir(path.dirname(plan.real)).catch(() => {}); // 只清空壳：非空会失败，无所谓
    }

    relocated.push({
      from: plan.real,
      to: plan.target,
      sessionId: plan.sessionId,
      oldRelKey: plan.oldRelKey,
      newRelKey: plan.newRelKey,
      backup: backupPath,
    });
  }

  return { oldCwd: resolvedOld, newCwd: resolvedNew, count: relocated.length, relocated };
}