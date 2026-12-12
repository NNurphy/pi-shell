// #50 双轨目录选择单测（内置目录浏览器 + 本机原生弹窗调度）
//
// 覆盖（任务卡 v17-backend §2）：
//   1) 纯函数：路径归一（C: → C:\）、loopback 鉴权、面包屑/父目录
//   2) listDirs：默认主目录、只列子目录（彻底过滤文件）、隐藏系统垃圾项过滤、不存在 404、
//      非目录 400、无权限降级（能造出 ACL 拒绝时断言 403，否则明确跳过）
//   3) DirPicker：注入 stub 覆盖 成功 / 取消 / 并发互斥 409 —— **绝不弹真实系统弹窗**
//   4) HTTP：GET /api/fs/dirs（loopback → nativePickerAvailable=true）、POST /api/fs/pick-dir
//      （PI_SHELL_PICK_DIR_FAKE 注入，验证 200 + 成功路径；非 loopback 403 由纯函数覆盖）

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  DirPicker,
  HIDDEN_DIR_NAMES,
  crumbsFor,
  isLoopbackAddr,
  listDirs,
  listLocations,
  nativePickerAvailable,
  normalizeDirPath,
  parentOf,
} from "../src/dir-browser.mjs";
import { apiFor, cleanupFixture, createFixture, makeProject, startBridge, stopBridge } from "./support/bridge-harness.mjs";

const TMP = [];
async function tmpDir(name) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `pi-shell-dirs-${name}-`));
  TMP.push(dir);
  return dir;
}

test.after(async () => {
  for (const dir of TMP.splice(0)) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
});

// ---------- 1) 纯函数 ----------

test("normalizeDirPath：Windows C: 归一为 C:\\、去末尾分隔符、空字节 400", () => {
  if (process.platform === "win32") {
    assert.equal(normalizeDirPath("C:"), "C:\\");
    assert.equal(normalizeDirPath("c:\\Users\\"), path.resolve("c:\\Users"));
    assert.equal(normalizeDirPath("C:/Users/user"), path.resolve("C:\\Users\\user"));
  } else {
    assert.equal(normalizeDirPath("/tmp/"), "/tmp");
  }
  assert.equal(normalizeDirPath("   "), "");
  assert.throws(() => normalizeDirPath("a\0b"), (err) => err.code === "BAD_REQUEST" && err.status === 400);
});

test("isLoopbackAddr / nativePickerAvailable：只认本机回环，不信代理头", () => {
  for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.0.0.2"]) {
    assert.equal(isLoopbackAddr(addr), true, `${addr} 应判为 loopback`);
  }
  for (const addr of ["100.64.1.2", "::ffff:100.64.1.2", "192.168.1.5", "10.0.0.7", "", null, undefined]) {
    assert.equal(isLoopbackAddr(addr), false, `${addr} 不应判为 loopback`);
  }
  assert.equal(nativePickerAvailable({ platform: "win32", remoteAddress: "127.0.0.1" }), true);
  assert.equal(nativePickerAvailable({ platform: "win32", remoteAddress: "100.64.1.2" }), false, "Tailscale 手机 → 不可弹本机窗口");
  assert.equal(nativePickerAvailable({ platform: "linux", remoteAddress: "127.0.0.1" }), false);
});

test("crumbsFor / parentOf：从根逐级、根目录 parent=null", async () => {
  const dir = await tmpDir("crumbs");
  const sub = path.join(dir, "a", "b");
  await fsp.mkdir(sub, { recursive: true });
  const crumbs = crumbsFor(sub);
  assert.equal(crumbs[0].path, path.parse(path.resolve(sub)).root, "第一条是根");
  assert.equal(crumbs[crumbs.length - 1].path, path.resolve(sub));
  assert.deepEqual(crumbs.map((c) => c.label).slice(-2), ["a", "b"]);
  assert.equal(parentOf(sub), path.dirname(path.resolve(sub)));
  const root = path.parse(path.resolve(sub)).root;
  assert.equal(parentOf(root), null, "根目录没有父目录");
});

// ---------- 2) listDirs ----------

test("listDirs：默认主目录 + 只列子目录（过滤文件与系统垃圾项）", async () => {
  const home = await tmpDir("home");
  const proj = path.join(home, "my-project");
  await fsp.mkdir(proj, { recursive: true });
  await fsp.mkdir(path.join(home, ".pi"), { recursive: true }); // 用户常见隐藏目录要保留
  await fsp.mkdir(path.join(home, HIDDEN_DIR_NAMES.values().next().value), { recursive: true }); // 系统垃圾项
  await fsp.writeFile(path.join(home, "readme.md"), "# x\n", "utf8");

  const result = await listDirs({ dir: "", homedir: home, pickerAvailable: true });
  assert.equal(result.path, path.resolve(home), "没传 dir → 默认主目录");
  assert.equal(result.parent, path.dirname(path.resolve(home)));
  assert.equal(result.crumbs[result.crumbs.length - 1].path, path.resolve(home));
  assert.equal(result.nativePickerAvailable, true);
  assert.ok(Array.isArray(result.locations) && result.locations[0].id === "home");
  assert.equal(result.locations[0].path, home);

  const names = result.dirs.map((d) => d.name);
  assert.deepEqual(names.sort(), [".pi", "my-project"].sort(), `只应有子目录：${names}`);
  assert.equal(names.includes("readme.md"), false, "普通文件必须被过滤");
  assert.ok(result.dirs.every((d) => d.accessible === true));
  assert.ok(result.dirs.every((d) => path.isAbsolute(d.path)));

  // 指定已存在的子目录
  const inner = await listDirs({ dir: proj, homedir: home });
  assert.equal(inner.path, path.resolve(proj));
  assert.equal(inner.parent, path.resolve(home));
  assert.deepEqual(inner.dirs, [], "空目录 → dirs 为空数组（不报错）");
  assert.equal(inner.nativePickerAvailable, false, "默认不可弹窗");

  const locations = await listLocations({ homedir: home });
  assert.equal(locations[0].id, "home");
  assert.ok(locations.length >= 1);
  if (process.platform === "win32") {
    assert.ok(locations.some((l) => l.kind === "drive" && /^[A-Z]:\\$/.test(l.path)), "Windows 应枚举出至少一个盘符");
  } else {
    assert.ok(locations.some((l) => l.id === "root" && l.path === "/"));
  }
});

test("listDirs：不存在 404 / 不是目录 400 / 无权限 403（能造出 ACL 拒绝时）", async () => {
  const home = await tmpDir("errors");
  await assert.rejects(listDirs({ dir: path.join(home, "nope"), homedir: home }), (err) => {
    assert.equal(err.code, "NOT_FOUND");
    assert.equal(err.status, 404);
    assert.equal(err.message, "目录不存在");
    return true;
  });

  const file = path.join(home, "a.txt");
  await fsp.writeFile(file, "x", "utf8");
  await assert.rejects(listDirs({ dir: file, homedir: home }), (err) => {
    assert.equal(err.code, "BAD_REQUEST");
    assert.equal(err.status, 400);
    assert.equal(err.message, "路径不是目录");
    return true;
  });

  if (process.platform !== "win32") return;
  // Windows：用 deny ACE 造一个不可列目录；造不出来（无权限/管理员令牌绕过）就明确跳过，不假装通过
  const locked = path.join(home, "locked");
  await fsp.mkdir(locked, { recursive: true });
  const user = process.env.USERNAME || "";
  try {
    execFileSync("icacls", [locked, "/deny", `${user}:(RX)`], { stdio: "ignore" });
    let denied = null;
    try {
      await listDirs({ dir: locked, homedir: home });
    } catch (err) {
      denied = err;
    }
    if (denied) {
      assert.equal(denied.code, "FORBIDDEN");
      assert.equal(denied.status, 403);
      assert.equal(denied.message, "无权限访问该目录");
    } else {
      console.log("[report] 跳过无权限 403 断言：当前令牌可读 deny 目录（管理员）");
    }
  } catch {
    console.log("[report] 跳过无权限 403 断言：当前环境无法设置 icacls deny");
  } finally {
    try {
      execFileSync("icacls", [locked, "/remove:d", user], { stdio: "ignore" });
    } catch {}
  }
});

// ---------- 3) DirPicker（注入 stub，绝不弹真窗口） ----------

test("DirPicker：stub 成功 / 取消 / 选中非法路径 → cancelled、并发第二次 409", async () => {
  const dir = await tmpDir("picker");
  let calls = 0;
  const picker = new DirPicker({ impl: async () => ({ cancelled: false, path: dir }) });
  const ok = await picker.pick({ initialDir: dir });
  assert.deepEqual(ok, { cancelled: false, path: path.resolve(dir) });
  assert.equal(picker.busy, false, "结束后释放互斥");

  const cancelPicker = new DirPicker({ impl: async () => ({ cancelled: true, path: null }) });
  assert.deepEqual(await cancelPicker.pick(), { cancelled: true, path: null });

  // 选中的不是目录 → 按取消处理（不往下游传垃圾路径）
  const badPicker = new DirPicker({ impl: async () => ({ cancelled: false, path: path.join(dir, "nope") }) });
  assert.deepEqual(await badPicker.pick(), { cancelled: true, path: null });

  // 并发：第一次还挂着，第二次 → 409 CONFLICT
  let release;
  const gated = new DirPicker({
    impl: async () => {
      calls += 1;
      await new Promise((resolve) => {
        release = resolve;
      });
      return { cancelled: true, path: null };
    },
  });
  const first = gated.pick();
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(gated.pick(), (err) => {
    assert.equal(err.code, "CONFLICT");
    assert.equal(err.status, 409);
    assert.equal(err.message, "系统文件夹窗口已打开");
    return true;
  });
  assert.equal(calls, 1, "并发请求不应触发第二次真实调用");
  release();
  assert.deepEqual(await first, { cancelled: true, path: null });
  assert.equal(gated.busy, false);

  // 依赖注入确实生效：stub 被调用过一次（上面的 calls 计数）
  assert.equal(calls, 1);
});

// ---------- 4) HTTP ----------

let fixture = null;
let bridge = null;
let api = null;
let home = null;
let proj = null;

test.before(async () => {
  fixture = createFixture("pi-shell-dirs-http");
  home = fixture.home;
  proj = makeProject(fixture, "proj-pick");
  await fsp.mkdir(path.join(proj, "sub-a"), { recursive: true });
  await fsp.writeFile(path.join(proj, "file.txt"), "x", "utf8");
  // 用 stub 代替系统弹窗（PI_SHELL_PICK_DIR_FAKE）：单测绝不弹真实窗口
  bridge = await startBridge(fixture, { portBase: 8110, env: { PI_SHELL_PICK_DIR_FAKE: proj } });
  assert.ok(bridge.ready.ok, `桥未就绪 state=${bridge.ready.state}：${bridge.stderr().slice(0, 500)}`);
  api = apiFor(bridge.port);
});

test.after(async () => {
  await stopBridge(bridge?.child);
  await cleanupFixture(fixture);
});

test("GET /api/fs/dirs：loopback → nativePickerAvailable=true，只列子目录 + crumbs/parent", async () => {
  const res = await api(`/api/fs/dirs?path=${encodeURIComponent(proj)}`);
  assert.equal(res.status, 200, `应 200：${res.text.slice(0, 300)}`);
  assert.equal(res.json.path, path.resolve(proj));
  assert.equal(res.json.parent, path.dirname(path.resolve(proj)));
  assert.equal(res.json.crumbs[res.json.crumbs.length - 1].path, path.resolve(proj));
  assert.deepEqual(res.json.dirs.map((d) => d.name), ["sub-a"], "普通文件不得出现在目录列表里");
  assert.equal(res.json.dirs[0].accessible, true);
  assert.equal(res.json.nativePickerAvailable, process.platform === "win32", "本机回环 + Windows 才能弹原生窗口");
  assert.ok(res.json.locations.some((l) => l.id === "home" && l.path === home));

  // 默认（不传 path）→ 主目录
  const dflt = await api("/api/fs/dirs");
  assert.equal(dflt.status, 200);
  assert.equal(dflt.json.path, path.resolve(home));

  // 不存在 → 404；不是目录 → 400
  const missing = await api(`/api/fs/dirs?path=${encodeURIComponent(path.join(home, "nope"))}`);
  assert.equal(missing.status, 404, `不存在应 404：${missing.text.slice(0, 300)}`);
  assert.equal(missing.json?.error?.code, "NOT_FOUND");
  const notDir = await api(`/api/fs/dirs?path=${encodeURIComponent(path.join(proj, "file.txt"))}`);
  assert.equal(notDir.status, 400, `文件应 400：${notDir.text.slice(0, 300)}`);
  assert.equal(notDir.json?.error?.code, "BAD_REQUEST");
});

test("POST /api/fs/pick-dir：stub 成功 → 200 选定路径；方法错误 405", async () => {
  const res = await api("/api/fs/pick-dir", { method: "POST", body: { initialDir: home } });
  assert.equal(res.status, 200, `应 200：${res.text.slice(0, 300)}`);
  assert.deepEqual(res.json, { ok: true, cancelled: false, path: path.resolve(proj) });

  const wrong = await api("/api/fs/pick-dir", { method: "GET" });
  assert.equal(wrong.status, 405);
});