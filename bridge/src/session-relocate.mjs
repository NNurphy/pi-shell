// pi-shell bridge · relocate session files & header.cwd after project directory move/rename
import fsp from "node:fs/promises";
import path from "node:path";
import { backupStamp, isInside } from "./session-delete.mjs";

const WIN = process.platform === "win32";
const norm = (p) => (WIN ? String(p).toLowerCase() : String(p));
const fail = (status, code, message) => Object.assign(new Error(message), { code, status });
const exists = (p) => fsp.stat(p).then(() => true, () => false);

export function encodeSessionDirName(cwd) {
  return `--${path.resolve(String(cwd)).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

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
  } catch { return null; } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function relKeyOf(ownerRoot, abs) {
  const rel = path.relative(ownerRoot, abs).split(path.sep).join("/");
  return `${path.basename(ownerRoot)}/${rel}`.replace(/^\.\//, "");
}

async function resolveExplicitFile(rawPath, roots) {
  const resolved = path.resolve(String(rawPath).trim());
  const owner = roots.find((r) => isInside(resolved, r));
  if (!owner) throw fail(403, "FORBIDDEN", "只能迁移会话目录内的文件");
  if (!resolved.toLowerCase().endsWith(".jsonl")) throw fail(400, "BAD_REQUEST", "path 必须是 .jsonl 会话文件");
  let st;
  try { st = await fsp.stat(resolved); } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw fail(404, "NOT_FOUND", "会话文件不存在");
    throw fail(400, "BAD_REQUEST", `会话文件不可读：${err?.code || err?.message}`);
  }
  if (!st.isFile()) throw fail(400, "BAD_REQUEST", "path 必须指向文件");
  let real;
  try { real = await fsp.realpath(resolved); } catch { throw fail(404, "NOT_FOUND", "会话文件不存在"); }
  const ownerReal = await fsp.realpath(owner).catch(() => owner);
  if (!isInside(real, ownerReal)) throw fail(403, "FORBIDDEN", "会话文件不在会话根内（符号链接逃逸）");
  return { src: resolved, real, owner, ownerReal };
}

async function scanRootForCwd(root, oldCwd) {
  let dirents;
  try { dirents = await fsp.readdir(root, { withFileTypes: true }); } catch { return []; }
  const candidates = [];
  for (const d of dirents) {
    if (d.isDirectory()) {
      const dirPath = path.join(root, d.name);
      try {
        for (const n of await fsp.readdir(dirPath)) if (n.toLowerCase().endsWith(".jsonl")) candidates.push(path.join(dirPath, n));
      } catch {}
    } else if (d.isFile() && d.name.toLowerCase().endsWith(".jsonl")) {
      candidates.push(path.join(root, d.name));
    }
  }
  const ownerReal = await fsp.realpath(root).catch(() => root);
  const hits = [];
  for (const filePath of candidates) {
    const header = await readHeaderLine(filePath);
    const cwd = typeof header?.cwd === "string" ? header.cwd.trim() : "";
    if (!cwd || !path.isAbsolute(cwd) || norm(path.resolve(cwd)) !== norm(oldCwd)) continue;
    let real;
    try { real = await fsp.realpath(filePath); } catch { continue; }
    if (!isInside(real, ownerReal)) continue;
    if (!(await fsp.stat(real).catch(() => null))?.isFile()) continue;
    hits.push({ src: filePath, real, owner: root, ownerReal });
  }
  return hits;
}

export async function relocateSessions({ oldCwd = null, files = [], newCwd, roots = [], backupRoot, activeFiles = [], now = new Date() } = {}) {
  if (!backupRoot) throw fail(500, "PI_ERROR", "备份根未配置");
  const rawNew = typeof newCwd === "string" ? newCwd.trim() : "";
  if (!rawNew) throw fail(400, "BAD_REQUEST", "newCwd 必填");
  const resolvedNew = path.resolve(rawNew);
  let newStat;
  try { newStat = await fsp.stat(resolvedNew); } catch { throw fail(400, "BAD_REQUEST", "目标目录不存在"); }
  if (!newStat.isDirectory()) throw fail(400, "BAD_REQUEST", "目标路径不是目录");

  const rawOld = typeof oldCwd === "string" ? oldCwd.trim() : "";
  const resolvedOld = rawOld ? path.resolve(rawOld) : null;
  if (resolvedOld && norm(resolvedOld) === norm(resolvedNew)) throw fail(400, "BAD_REQUEST", "目标目录与原目录相同");

  const rootList = [...new Set((Array.isArray(roots) ? roots : []).filter((r) => typeof r === "string" && r).map((r) => path.resolve(r)))];
  const fileList = (Array.isArray(files) ? files : []).filter((f) => typeof f === "string" && f.trim());

  let targets = [];
  if (fileList.length) {
    for (const raw of fileList) targets.push(await resolveExplicitFile(raw, rootList));
  } else if (resolvedOld) {
    for (const root of rootList) targets.push(...(await scanRootForCwd(root, resolvedOld)));
    if (!targets.length) throw fail(404, "NOT_FOUND", "没有找到该目录下的会话文件");
  } else {
    throw fail(400, "BAD_REQUEST", "请提供 oldCwd 或 files");
  }

  const seen = new Set();
  targets = targets.filter((t) => { const k = norm(t.real); if (seen.has(k)) return false; seen.add(k); return true; });

  const active = new Set((Array.isArray(activeFiles) ? activeFiles : []).filter((f) => typeof f === "string" && f.trim()).map((f) => norm(path.resolve(f))));
  for (const t of targets) {
    if (active.has(norm(t.src)) || active.has(norm(t.real))) throw fail(409, "CONFLICT", "会话正在使用：请先中止或切走");
  }

  const plans = [];
  for (const t of targets) {
    const buf = await fsp.readFile(t.real);
    const nl = buf.indexOf(0x0a);
    const headBuf = nl === -1 ? buf : buf.subarray(0, nl);
    const restBuf = nl === -1 ? Buffer.alloc(0) : buf.subarray(nl);
    let header = null;
    try { header = JSON.parse(headBuf.toString("utf8")); } catch {}
    if (!header || typeof header !== "object" || Array.isArray(header) || header.type !== "session") {
      throw fail(400, "BAD_REQUEST", `会话文件缺少 session header：${path.basename(t.real)}`);
    }
    const relPath = path.relative(t.ownerReal, t.real);
    const flat = path.dirname(relPath) === ".";
    const name = path.basename(t.real);
    const targetDir = flat ? t.ownerReal : path.join(t.ownerReal, encodeSessionDirName(resolvedNew));
    plans.push({
      ...t, flat, relPath, name, targetDir, target: path.join(targetDir, name),
      original: buf, body: Buffer.concat([Buffer.from(JSON.stringify({ ...header, cwd: resolvedNew }), "utf8"), restBuf]),
      sessionId: typeof header.id === "string" && header.id ? header.id : name.replace(/\.jsonl$/i, ""),
      oldRelKey: relKeyOf(t.owner, t.real),
    });
  }

  const taken = new Set();
  for (const plan of plans) {
    if (!plan.flat) {
      const ext = path.extname(plan.name), stem = plan.name.slice(0, -ext.length);
      let candidate = plan.target;
      for (let i = 1; i <= 200 && (taken.has(norm(candidate)) || (await exists(candidate))); i++) {
        candidate = path.join(plan.targetDir, `${stem}-${i}${ext}`);
      }
      plan.target = candidate;
    }
    taken.add(norm(plan.target));
    plan.newRelKey = relKeyOf(plan.owner, plan.target);
  }

  const stamp = backupStamp(now instanceof Date ? now : new Date());
  let backupDir = path.join(backupRoot, stamp);
  for (let i = 1; i <= 50 && (await exists(backupDir)); i++) backupDir = path.join(backupRoot, `${stamp}-${i}`);

  const relocated = [];
  let seq = 0;
  for (const plan of plans) {
    const backupPath = path.join(backupDir, plan.relPath);
    try {
      await fsp.mkdir(path.dirname(backupPath), { recursive: true });
      await fsp.writeFile(backupPath, plan.original);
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
      try { await fsp.unlink(plan.real); } catch (err) {
        throw fail(502, "PI_ERROR", `写入成功但删除原文件失败：${err?.code || err?.message}`);
      }
      await fsp.rmdir(path.dirname(plan.real)).catch(() => {});
    }
    relocated.push({ from: plan.real, to: plan.target, sessionId: plan.sessionId, oldRelKey: plan.oldRelKey, newRelKey: plan.newRelKey, backup: backupPath });
  }
  return { oldCwd: resolvedOld, newCwd: resolvedNew, count: relocated.length, relocated };
}
