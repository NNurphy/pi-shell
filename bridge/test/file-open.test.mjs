// #93 本地系统打开端点（file-open.mjs）单测（零窗口弹出、零端口）
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  DANGEROUS_OPEN_EXTS,
  buildFileOpenCommand,
  fileOpenAvailable,
  isDangerousExt,
  normalizeOpenTarget,
  openLocalPath,
} from "../src/file-open.mjs";

function makeFakeSpawn(calls, { emitError = null } = {}) {
  return (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.unref = () => { child._unreffed = true; };
    queueMicrotask(() => {
      if (emitError) child.emit("error", emitError);
      else child.emit("spawn");
    });
    return child;
  };
}

test("fileOpenAvailable：仅允许 loopback 地址", () => {
  assert.equal(fileOpenAvailable({ remoteAddress: "127.0.0.1" }), true);
  assert.equal(fileOpenAvailable({ remoteAddress: "::1" }), true);
  assert.equal(fileOpenAvailable({ remoteAddress: "::ffff:127.0.0.1" }), true);
  assert.equal(fileOpenAvailable({ remoteAddress: "100.64.0.10" }), false);
  assert.equal(fileOpenAvailable({ remoteAddress: "192.168.1.20" }), false);
  assert.equal(fileOpenAvailable({ remoteAddress: undefined }), false);
});

test("isDangerousExt & DANGEROUS_OPEN_EXTS：拦截常见 Windows 可执行/脚本后缀", () => {
  for (const ext of [".exe", ".BAT", ".cmd", ".ps1", ".vbs", ".msi", ".lnk", ".scr", ".reg"]) {
    assert.equal(isDangerousExt(`C:\\tmp\\demo${ext}`), true, ext);
  }
  for (const ext of [".pdf", ".html", ".htm", ".md", ".txt", ".png", ".json", ".js", ".ts"]) {
    assert.equal(isDangerousExt(`C:\\tmp\\demo${ext}`), false, ext);
  }
  assert.ok(DANGEROUS_OPEN_EXTS.has(".ps1"));
});

test("buildFileOpenCommand：Windows 直接调用 explorer.exe + shell:false，危险后缀降级为 reveal", () => {
  const normal = buildFileOpenCommand({
    targetPath: "C:\\work\\My Docs\\报告 & v1.pdf",
    mode: "open",
    isDirectory: false,
    platform: "win32",
  });
  assert.equal(normal.cmd, "explorer.exe");
  assert.equal(normal.effectiveMode, "open");
  assert.equal(normal.downgraded, false);
  assert.equal(normal.windowsVerbatimArguments, true);
  assert.equal(normal.windowsHide, false);
  assert.deepEqual(normal.args, ['"C:\\work\\My Docs\\报告 & v1.pdf"']);

  const dangerous = buildFileOpenCommand({
    targetPath: "C:\\work\\run-me.ps1",
    mode: "open",
    isDirectory: false,
    platform: "win32",
  });
  assert.equal(dangerous.cmd, "explorer.exe");
  assert.equal(dangerous.effectiveMode, "reveal");
  assert.equal(dangerous.downgraded, true);
  assert.equal(dangerous.reason, "executable_ext");
  assert.deepEqual(dangerous.args, ['/select,"C:\\work\\run-me.ps1"']);

  const dir = buildFileOpenCommand({
    targetPath: "C:\\work\\run-me.ps1",
    mode: "open",
    isDirectory: true,
    platform: "win32",
  });
  assert.equal(dir.effectiveMode, "open");
  assert.equal(dir.downgraded, false);
});

test("buildFileOpenCommand：macOS 与 Linux 参数正确", () => {
  const macOpen = buildFileOpenCommand({ targetPath: "/tmp/a b.pdf", mode: "open", platform: "darwin" });
  assert.deepEqual(macOpen.args, ["/tmp/a b.pdf"]);
  const macReveal = buildFileOpenCommand({ targetPath: "/tmp/a b.pdf", mode: "reveal", platform: "darwin" });
  assert.deepEqual(macReveal.args, ["-R", "/tmp/a b.pdf"]);

  const linuxReveal = buildFileOpenCommand({ targetPath: "/tmp/dir/a.pdf", mode: "reveal", isDirectory: false, platform: "linux" });
  assert.equal(linuxReveal.cmd, "xdg-open");
  assert.deepEqual(linuxReveal.args, ["/tmp/dir"]);
});

test("normalizeOpenTarget：拒绝空路径、NUL 与 Windows 引号，支持 baseDir 解析相对路径", () => {
  assert.throws(() => normalizeOpenTarget(""), { code: "BAD_REQUEST" });
  assert.throws(() => normalizeOpenTarget("a\0b"), { code: "BAD_REQUEST" });
  assert.throws(() => normalizeOpenTarget('C:\\a"b.md', { platform: "win32" }), { code: "BAD_REQUEST" });
  const base = path.join(os.tmpdir(), "pi-shell-base");
  assert.equal(normalizeOpenTarget("docs/a.md", { baseDir: base }), path.resolve(base, "docs/a.md"));
});

test("openLocalPath：真实文件存在校验、shell:false 调用与脚本降级", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-file-open-"));
  const pdf = path.join(dir, "报告 1.pdf");
  const script = path.join(dir, "danger.cmd");
  fs.writeFileSync(pdf, "%PDF-1.4\n", "utf8");
  fs.writeFileSync(script, "@echo off\n", "utf8");
  try {
    const calls = [];
    const r1 = await openLocalPath({
      rawPath: pdf,
      mode: "open",
      platform: "win32",
      spawnFn: makeFakeSpawn(calls),
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.effectiveMode, "open");
    assert.equal(r1.downgraded, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "explorer.exe");
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, false);
    assert.equal(calls[0].opts.windowsVerbatimArguments, true);
    assert.deepEqual(calls[0].args, [`"${fs.realpathSync(pdf)}"`]);

    const r2 = await openLocalPath({
      rawPath: script,
      mode: "open",
      platform: "win32",
      spawnFn: makeFakeSpawn(calls),
    });
    assert.equal(r2.effectiveMode, "reveal");
    assert.equal(r2.downgraded, true);
    assert.equal(r2.reason, "executable_ext");

    await assert.rejects(
      () => openLocalPath({ rawPath: path.join(dir, "missing.pdf"), spawnFn: makeFakeSpawn(calls) }),
      { code: "NOT_FOUND" },
    );
    await assert.rejects(
      () => openLocalPath({ rawPath: pdf, mode: "delete", spawnFn: makeFakeSpawn(calls) }),
      { code: "BAD_REQUEST" },
    );
    await assert.rejects(
      () => openLocalPath({ rawPath: pdf, spawnFn: makeFakeSpawn([], { emitError: new Error("ENOENT") }) }),
      { code: "PI_ERROR" },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
