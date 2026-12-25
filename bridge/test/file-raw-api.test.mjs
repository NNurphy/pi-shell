// Sandboxed raw workspace file endpoint (/api/file/raw) + PWA static serving headers tests
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { RAW_MAX_BYTES, WorkspaceFiles } from "../src/files.mjs";
import { serveStaticFile } from "../src/http-utils.mjs";
import {
  cleanupFixture,
  createFixture,
  makeProject,
  startBridge,
  stopBridge,
} from "./support/bridge-harness.mjs";

test("WorkspaceFiles.resolveFileForRaw: MIME types, traversal/symlink rejection, size limit", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-raw-unit-")));
  const proj = path.join(root, "proj");
  const outside = path.join(root, "outside");
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  fs.writeFileSync(path.join(proj, "report.html"), "<h1>Hi</h1>", "utf8");
  fs.writeFileSync(path.join(proj, "doc.pdf"), Buffer.from("%PDF-1.4"));
  fs.writeFileSync(path.join(proj, "pic.png"), Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(path.join(proj, "archive.zip"), Buffer.from("PK\x03\x04"));
  fs.writeFileSync(path.join(proj, "sheet.xlsx"), Buffer.from("xlsx"));
  fs.writeFileSync(path.join(proj, "unknown.binx"), Buffer.from("bin"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "nope", "utf8");

  let symlinkCreated = false;
  try {
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(proj, "link.txt"), "file");
    symlinkCreated = true;
  } catch {
    // Windows without symlink privilege: try directory junction fallback
    try {
      fs.symlinkSync(outside, path.join(proj, "link-dir"), "junction");
      symlinkCreated = "junction";
    } catch {
      symlinkCreated = false;
    }
  }

  const wf = new WorkspaceFiles({ getRoot: () => proj });
  try {
    assert.equal((await wf.resolveFileForRaw("report.html")).mime, "text/html; charset=utf-8");
    assert.equal((await wf.resolveFileForRaw("doc.pdf")).mime, "application/pdf");
    assert.equal((await wf.resolveFileForRaw("pic.png")).mime, "image/png");
    assert.equal((await wf.resolveFileForRaw("archive.zip")).mime, "application/zip");
    assert.equal((await wf.resolveFileForRaw("sheet.xlsx")).mime, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal((await wf.resolveFileForRaw("unknown.binx")).mime, "application/octet-stream");

    await assert.rejects(() => wf.resolveFileForRaw(""), (err) => err.code === "BAD_REQUEST");
    await assert.rejects(() => wf.resolveFileForRaw("."), (err) => err.code === "BAD_REQUEST");
    await assert.rejects(() => wf.resolveFileForRaw("../outside/secret.txt"), (err) => err.code === "FORBIDDEN");

    if (symlinkCreated === true) {
      await assert.rejects(() => wf.resolveFileForRaw("link.txt"), (err) => err.code === "FORBIDDEN");
    } else if (symlinkCreated === "junction") {
      await assert.rejects(() => wf.resolveFileForRaw("link-dir/secret.txt"), (err) => err.code === "FORBIDDEN");
    }

    // Sparse file exceeding RAW_MAX_BYTES without allocating real disk blocks
    const hugePath = path.join(proj, "huge.bin");
    const fh = await fsp.open(hugePath, "w");
    try {
      await fh.truncate(RAW_MAX_BYTES + 1);
    } finally {
      await fh.close();
    }
    await assert.rejects(() => wf.resolveFileForRaw("huge.bin"), (err) => err.code === "BAD_REQUEST");
  } finally {
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test("HTTP GET/HEAD /api/file/raw + PWA static headers", async () => {
  const fixture = createFixture("pi-shell-raw-http");
  const proj = makeProject(fixture, "demo-proj");
  const outside = path.join(fixture.root, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret", "utf8");

  const htmlContent = "<!doctype html><html><body><script>window.__ok=1;</script><h1>Report</h1></body></html>";
  const chineseName = "分析报告 2026.html";
  fs.writeFileSync(path.join(proj, "report.html"), htmlContent, "utf8");
  fs.writeFileSync(path.join(proj, chineseName), "<h1>中文</h1>", "utf8");
  fs.writeFileSync(path.join(proj, "data.txt"), "hello raw", "utf8");

  const bridge = await startBridge(fixture, { portBase: 8280, initialCwd: proj });
  const baseUrl = `http://127.0.0.1:${bridge.port}`;

  try {
    assert.ok(bridge.ready.ok, `bridge not ready: ${bridge.stderr()}`);

    // Inline HTML: relaxed CSP (frame-ancestors 'none' only) so interactive reports render
    const htmlRes = await fetch(`${baseUrl}/api/file/raw?path=report.html`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(htmlRes.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(htmlRes.headers.get("content-disposition"), null);
    assert.equal(await htmlRes.text(), htmlContent);

    // HEAD returns headers without body
    const headRes = await fetch(`${baseUrl}/api/file/raw?path=report.html`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(Number(headRes.headers.get("content-length")), Buffer.byteLength(htmlContent));
    assert.equal(await headRes.text(), "");

    // Non-HTML inline: nosniff + strict CSP
    const txtRes = await fetch(`${baseUrl}/api/file/raw?path=data.txt`);
    assert.equal(txtRes.status, 200);
    assert.equal(txtRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(txtRes.headers.get("content-security-policy") || "", /default-src 'none'/);
    assert.equal(await txtRes.text(), "hello raw");

    // Download mode with Chinese filename
    const dlRes = await fetch(`${baseUrl}/api/file/raw?path=${encodeURIComponent(chineseName)}&download=1`);
    assert.equal(dlRes.status, 200);
    const cd = dlRes.headers.get("content-disposition") || "";
    assert.match(cd, /^attachment;/);
    assert.match(cd, /filename\*=UTF-8''/);
    assert.ok(cd.includes(encodeURIComponent(chineseName)));
    assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");

    // Sandbox traversal -> 403, missing -> 404
    const escRes = await fetch(`${baseUrl}/api/file/raw?path=${encodeURIComponent("../outside/secret.txt")}`);
    assert.equal(escRes.status, 403);
    const missRes = await fetch(`${baseUrl}/api/file/raw?path=missing.html`);
    assert.equal(missRes.status, 404);

    // Explicit unknown client via ?client= query param -> 409 ENGINE_NOT_BOUND
    const ghostRes = await fetch(`${baseUrl}/api/file/raw?path=data.txt&client=nonexistent-col`);
    assert.equal(ghostRes.status, 409);
  } finally {
    await stopBridge(bridge.child);
    await cleanupFixture(fixture);
  }
});

test("serveStaticFile: PWA headers for sw.js and .webmanifest", async () => {
  const webRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-pwa-static-")));
  fs.writeFileSync(path.join(webRoot, "sw.js"), "// service worker\n", "utf8");
  fs.writeFileSync(path.join(webRoot, "manifest.webmanifest"), JSON.stringify({ name: "pi-shell" }), "utf8");

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    await serveStaticFile(req, res, pathname, { webRoot });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const swRes = await fetch(`http://127.0.0.1:${port}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get("cache-control"), "no-cache");
    assert.equal(swRes.headers.get("service-worker-allowed"), "/");
    assert.equal(swRes.headers.get("content-type"), "text/javascript; charset=utf-8");

    const manRes = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`);
    assert.equal(manRes.status, 200);
    assert.equal(manRes.headers.get("content-type"), "application/manifest+json; charset=utf-8");
    assert.equal(manRes.headers.get("cache-control"), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(webRoot, { recursive: true, force: true }).catch(() => {});
  }
});
