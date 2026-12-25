// pi-shell bridge · read-only workspace file browser & reader (resolve + realpath sandbox)
import fsp from "node:fs/promises";
import path from "node:path";

export const TEXT_MAX_BYTES = 1024 * 1024;
export const BINARY_MAX_BYTES = 8 * 1024 * 1024;
export const RAW_MAX_BYTES = 32 * 1024 * 1024;

const TEXT_EXT = new Set([
  ".md", ".markdown", ".txt", ".log", ".json", ".jsonl", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".css", ".scss", ".html", ".htm", ".xml", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".sh", ".bash",
  ".ps1", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs", ".sql", ".csv",
]);

const MIME = {
  ".md": "text/markdown; charset=utf-8", ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".log": "text/plain; charset=utf-8", ".ts": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".jsonl": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8", ".yaml": "application/yaml; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".pdf": "application/pdf",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const err = (code, message) => Object.assign(new Error(message), { code });

export class WorkspaceFiles {
  constructor({ getRoot }) { this.getRoot = getRoot; }
  root() { return path.resolve(this.getRoot()); }

  async resolveSafe(relPath) {
    const root = this.root(), raw = typeof relPath === "string" ? relPath : "";
    if (raw.includes("\0")) throw err("BAD_REQUEST", "路径含非法字符");
    if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) throw err("FORBIDDEN", "不允许绝对路径");
    const abs = raw ? path.resolve(root, raw) : root;
    const rootReal = await fsp.realpath(root).catch(() => { throw err("NOT_FOUND", "工作区目录不存在"); });
    if (abs !== root && !abs.startsWith(root + path.sep)) throw err("FORBIDDEN", "路径越出工作区");
    const real = await fsp.realpath(abs).catch(() => { throw err("NOT_FOUND", "路径不存在"); });
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) throw err("FORBIDDEN", "路径越出工作区（符号链接）");
    const stat = await fsp.stat(real).catch(() => { throw err("NOT_FOUND", "路径不存在"); });
    return { root, rootReal, abs, real, stat };
  }

  async list(relPath = "") {
    const { real, stat } = await this.resolveSafe(relPath || "");
    if (!stat.isDirectory()) throw err("BAD_REQUEST", "不是目录");
    const root = this.root(), entries = [];
    for (const d of await fsp.readdir(real, { withFileTypes: true })) {
      const abs = path.join(real, d.name);
      let st;
      try { st = await fsp.stat(abs); } catch { continue; }
      const isDir = st.isDirectory();
      entries.push({
        name: d.name, path: path.relative(root, abs).split(path.sep).join("/"),
        type: isDir ? "dir" : "file", size: isDir ? null : st.size, modifiedAt: new Date(st.mtimeMs).toISOString(),
      });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return { path: path.relative(root, real).split(path.sep).join("/"), entries };
  }

  async resolveFileForRaw(relPath) {
    if (typeof relPath !== "string" || !relPath) throw err("BAD_REQUEST", "path 必填");
    const { real, stat } = await this.resolveSafe(relPath);
    if (!stat.isFile()) throw err("BAD_REQUEST", "不是文件");
    if (stat.size > RAW_MAX_BYTES) throw err("BAD_REQUEST", `文件超过 32 MiB（${stat.size} 字节）`);
    const ext = path.extname(real).toLowerCase();
    const mime = MIME[ext] || "application/octet-stream";
    return { real, stat, mime, filename: path.basename(real) };
  }

  async read(relPath) {
    if (typeof relPath !== "string" || !relPath) throw err("BAD_REQUEST", "path 必填");
    const { real, stat } = await this.resolveSafe(relPath);
    if (!stat.isFile()) throw err("BAD_REQUEST", "不是文件");
    const ext = path.extname(real).toLowerCase(), mime = MIME[ext] || "application/octet-stream";
    let isText = TEXT_EXT.has(ext);
    if (!isText && stat.size <= BINARY_MAX_BYTES) {
      const fh = await fsp.open(real, "r");
      try {
        const probe = Buffer.alloc(Math.min(8192, stat.size));
        const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
        isText = !probe.subarray(0, bytesRead).includes(0);
      } finally { await fh.close(); }
    }
    if (isText) {
      if (stat.size > TEXT_MAX_BYTES) throw err("BAD_REQUEST", `文本文件超过 1 MiB（${stat.size} 字节）`);
      const buf = await fsp.readFile(real);
      return { content: buf.toString("utf8"), mime: mime.startsWith("application/octet-stream") ? "text/plain; charset=utf-8" : mime, size: stat.size, encoding: "utf8" };
    }
    if (stat.size > BINARY_MAX_BYTES) throw err("BAD_REQUEST", `二进制文件超过 8 MiB（${stat.size} 字节）`);
    return { content: (await fsp.readFile(real)).toString("base64"), mime, size: stat.size, encoding: "base64" };
  }
}
