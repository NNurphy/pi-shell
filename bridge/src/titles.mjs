// pi-shell bridge · custom session titles sidecar (sessions-titles.json)
import path from "node:path";
import { DebouncedJsonStore, isWin, normalizeKey } from "./json-store.mjs";

export { normalizeKey };
export const TITLES_FILE_NAME = "sessions-titles.json";
export const TITLE_MAX_CHARS = 120;

const matchKey = (relPath) => { const k = normalizeKey(relPath); return isWin ? k.toLowerCase() : k; };
const badRequest = (msg) => Object.assign(new Error(msg), { code: "BAD_REQUEST", status: 400 });

export function sessionKeyFor(absPath, roots = []) {
  const abs = path.resolve(String(absPath ?? ""));
  const absKey = isWin ? abs.toLowerCase() : abs;
  for (const item of roots) {
    if (!item?.root) continue;
    const root = path.resolve(item.root);
    const rootKey = isWin ? root.toLowerCase() : root;
    if (absKey === rootKey || !absKey.startsWith(rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep)) continue;
    const rel = path.relative(root, abs).split(path.sep).join("/");
    return normalizeKey(`${item.prefix || path.basename(root)}/${rel}`);
  }
  return normalizeKey(abs);
}

export class TitleStore extends DebouncedJsonStore {
  constructor({ filePath, maxChars = TITLE_MAX_CHARS, log } = {}) {
    super({ filePath, log, writeFailedEvent: "titles_write_failed" });
    this.maxChars = maxChars;
  }

  loadSync() {
    return super.loadSync((doc) => {
      const entries = doc && typeof doc === "object" && !Array.isArray(doc) ? Object.entries(doc) : [];
      for (const [key, value] of entries) {
        const title = typeof value === "string" ? value : value?.title;
        if (typeof title !== "string") continue;
        const trimmed = title.trim(), normalized = normalizeKey(key);
        if (!trimmed || !normalized) continue;
        this.records.set(matchKey(normalized), {
          key: normalized,
          title: trimmed.slice(0, this.maxChars),
          updatedAt: typeof value?.updatedAt === "string" && value.updatedAt ? value.updatedAt : new Date(0).toISOString(),
        });
      }
    }, {
      clearFirst: true,
      onError: (err, stage) => {
        if (stage === "read") this.log("warn", "titles_load_failed", { reason: err?.code || err?.message });
        else { this.log("warn", "titles_load_failed", { reason: "invalid-json", detail: err?.message }); this.records.clear(); }
      },
    });
  }

  reload() { return this.loadSync(); }
  get(relPath) { return this.records.get(matchKey(relPath))?.title ?? null; }
  has(relPath) { return this.records.has(matchKey(relPath)); }

  set(relPath, title, at = new Date()) {
    const key = normalizeKey(relPath);
    if (!key) throw badRequest("file 必填");
    if (typeof title !== "string") throw badRequest("title 必须是字符串");
    const trimmed = title.trim();
    if (!trimmed) return this.delete(relPath);
    if (trimmed.length > this.maxChars) throw badRequest(`标题超过 ${this.maxChars} 字（${trimmed.length}）`);
    const mk = matchKey(key), prev = this.records.get(mk);
    if (prev && prev.title === trimmed && prev.key === key) return false;
    this.records.set(mk, { key, title: trimmed, updatedAt: at instanceof Date ? at.toISOString() : String(at) });
    this.dirty = true;
    return true;
  }

  delete(relPath) {
    const hit = this.records.delete(matchKey(relPath));
    if (hit) this.dirty = true;
    return hit;
  }

  toObject() {
    const out = {};
    for (const r of [...this.records.values()].sort((a, b) => a.key.localeCompare(b.key))) {
      out[r.key] = { title: r.title, updatedAt: r.updatedAt };
    }
    return out;
  }

  all() { return this.toObject(); }
}
