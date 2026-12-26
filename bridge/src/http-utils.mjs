// bridge/src/http-utils.mjs · HTTP 响应、请求体解析、方法守卫与静态文件服务（零第三方依赖）

import fsp from "node:fs/promises";
import path from "node:path";

export const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'";

export const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
};

export const HTTP_STATUS = {
  BAD_REQUEST: 400, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409,
  PI_ERROR: 502, PI_NOT_READY: 503, TIMEOUT: 504,
};

const MAX_BODY_BYTES = 8 * 1024 * 1024;
export const baseHeaders = (extra) => ({ "Content-Security-Policy": CSP, ...extra });

export function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, baseHeaders({ "Content-Type": "application/json; charset=utf-8", "Content-Length": payload.length }));
  res.end(payload);
}

export const sendError = (res, status, code, message) => sendJson(res, status, { error: { code, message } });

export function sendText(res, status, text) {
  const payload = Buffer.from(text, "utf8");
  res.writeHead(status, baseHeaders({ "Content-Type": "text/plain; charset=utf-8", "Content-Length": payload.length }));
  res.end(payload);
}

export function sendRpcError(res, err, log) {
  const code = HTTP_STATUS[err?.code] ? err.code : "PI_ERROR";
  const message = err?.message || "pi 请求失败";
  log?.("warn", "api_error", { code, status: HTTP_STATUS[code], reason: message });
  sendError(res, HTTP_STATUS[code], code, message);
}

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("请求体过大"), { code: "BAD_REQUEST" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => reject(Object.assign(err, { code: "BAD_REQUEST" })));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        const value = JSON.parse(text);
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          return reject(Object.assign(new Error("请求体必须是 JSON 对象"), { code: "BAD_REQUEST" }));
        }
        resolve(value);
      } catch {
        reject(Object.assign(new Error("请求体不是合法 JSON"), { code: "BAD_REQUEST" }));
      }
    });
  });
}

export function methodGuard(res, method, allowed) {
  const ok = Array.isArray(allowed) ? allowed.includes(method) : method === allowed;
  if (!ok) sendError(res, 405, "BAD_REQUEST", "method not allowed");
  return ok;
}

async function sendFile(res, filePath, log) {
  let data;
  try { data = await fsp.readFile(filePath); } catch (err) {
    if (err?.code === "ENOENT") return sendError(res, 404, "NOT_FOUND", "no such file");
    log?.("error", "static_read_failed", { reason: err?.code || err?.message });
    return sendError(res, 500, "PI_ERROR", "static read failed");
  }
  const type = MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  const headers = { "Content-Type": type, "Content-Length": data.length };
  if (path.basename(filePath) === "sw.js") {
    headers["Cache-Control"] = "no-cache";
    headers["Service-Worker-Allowed"] = "/";
  }
  res.writeHead(200, baseHeaders(headers));
  res.end(res.req?.method === "HEAD" ? undefined : data);
}

export async function serveStaticFile(req, res, pathname, { webRoot, log } = {}) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return sendError(res, 400, "BAD_REQUEST", "malformed path"); }
  if (rel.includes("\0")) return sendError(res, 400, "BAD_REQUEST", "malformed path");

  const requested = rel.replace(/^\/+/, "");
  const resolved = requested === "" ? path.join(webRoot, "index.html") : path.resolve(webRoot, requested);
  if (resolved !== webRoot && !resolved.startsWith(webRoot + path.sep)) {
    log?.("warn", "static_forbidden", { path: pathname });
    return sendError(res, 403, "FORBIDDEN", "path outside web root");
  }

  let stat, realPath, realRoot;
  try {
    stat = await fsp.stat(resolved);
    [realPath, realRoot] = await Promise.all([fsp.realpath(resolved), fsp.realpath(webRoot)]);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return sendError(res, 404, "NOT_FOUND", "no such file");
    log?.("error", "static_stat_failed", { reason: err?.code || err?.message });
    return sendError(res, 500, "PI_ERROR", "static read failed");
  }
  if (realPath !== realRoot && !realPath.startsWith(realRoot + path.sep)) {
    log?.("warn", "static_forbidden", { path: pathname, reason: "symlink escape" });
    return sendError(res, 403, "FORBIDDEN", "path outside web root");
  }
  if (stat.isDirectory()) {
    return resolved === webRoot ? sendFile(res, path.join(webRoot, "index.html"), log) : sendError(res, 404, "NOT_FOUND", "no such file");
  }
  return sendFile(res, resolved, log);
}
