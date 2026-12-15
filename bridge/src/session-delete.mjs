// pi-shell bridge · reversible session delete (move to backup dir with size verification)
import fsp from "node:fs/promises";
import path from "node:path";

const WIN = process.platform === "win32";
const norm = (p) => (WIN ? String(p).toLowerCase() : String(p));
const fail = (status, code, message) => Object.assign(new Error(message), { code, status });
const exists = (p) => fsp.stat(p).then(() => true, () => false);

export function isInside(child, root) {
  const c = norm(child), r = norm(root);
  if (!c || !r || c === r) return false;
  return c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

export function backupStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export async function deleteSessionFile({ rawPath, roots = [], backupRoot, attachedFile = null, now = new Date(), onDeleted = null }) {
  if (typeof rawPath !== "string" || !rawPath.trim()) throw fail(400, "BAD_REQUEST", "path 必填");
  if (!backupRoot) throw fail(500, "PI_ERROR", "备份根未配置");
  const resolved = path.resolve(rawPath.trim());
  const rootList = [...new Set(roots.filter((r) => typeof r === "string" && r).map((r) => path.resolve(r)))];
  const owner = rootList.find((r) => isInside(resolved, r));
  if (!owner) throw fail(403, "FORBIDDEN", "只能删除会话目录内的文件");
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

  if (typeof attachedFile === "string" && attachedFile.trim()) {
    const attached = path.resolve(attachedFile.trim());
    if (norm(attached) === norm(resolved) || norm(attached) === norm(real)) {
      throw fail(409, "CONFLICT", "会话正在使用：请先中止或切走");
    }
  }

  const relPath = path.relative(ownerReal, real) || path.basename(real);
  if (relPath.startsWith("..") || path.isAbsolute(relPath)) throw fail(403, "FORBIDDEN", "会话文件不在会话根内");
  const stamp = backupStamp(now);
  let backupPath = path.join(backupRoot, stamp, relPath);
  for (let i = 1; i <= 50 && (await exists(backupPath)); i++) backupPath = path.join(backupRoot, `${stamp}-${i}`, relPath);

  const bytes = st.size;
  try { await fsp.mkdir(path.dirname(backupPath), { recursive: true }); } catch (err) {
    throw fail(502, "PI_ERROR", `备份目录创建失败（未删除原文件）：${err?.code || err?.message}`);
  }
  try {
    await fsp.rename(real, backupPath);
  } catch (renameErr) {
    if (!["EXDEV", "EPERM", "EACCES", "ENOTSUP", "EBUSY"].includes(renameErr?.code)) {
      throw fail(502, "PI_ERROR", `备份失败（未删除原文件）：${renameErr?.code || renameErr?.message}`);
    }
    try {
      await fsp.copyFile(real, backupPath);
      const copied = await fsp.stat(backupPath);
      if (copied.size !== bytes) throw new Error(`备份字节数不一致（${copied.size} ≠ ${bytes}）`);
      await fsp.unlink(real);
    } catch (copyErr) {
      await fsp.rm(backupPath, { force: true }).catch(() => {});
      throw fail(502, "PI_ERROR", `备份失败（未删除原文件）：${copyErr?.message}`);
    }
  }

  if (await exists(resolved)) throw fail(502, "PI_ERROR", "删除后原文件仍存在");
  let backupStat;
  try { backupStat = await fsp.stat(backupPath); } catch { throw fail(502, "PI_ERROR", "备份文件不存在"); }
  if (backupStat.size !== bytes) throw fail(502, "PI_ERROR", `备份字节数不一致（${backupStat.size} ≠ ${bytes}）`);
  if (typeof onDeleted === "function") { try { await onDeleted({ deleted: resolved, backup: backupPath, bytes }); } catch {} }
  return { deleted: resolved, backup: backupPath, bytes };
}
