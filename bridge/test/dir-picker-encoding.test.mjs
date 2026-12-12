// #74 单测：系统文件夹窗口（PowerShell 脚本）跨机器编码
//
// 背景：Windows PowerShell 5.1 读 `.ps1` 时，**无 BOM 会按 ANSI 解码**。
// 中文机器 ACP=936（GBK）→ 脚本里的中文字面量乱码 → 引号/括号错位 → 解析失败，
// 前端只看到「窗口异常退出：◆◆◆◆」。修法两层：
//   1) 落盘文件一律带 UTF-8 BOM；
//   2) 主路径改 `-EncodedCommand`（UTF-16LE → base64），完全绕开文件解码；
//      命令行超长（>30000 字符）回落文件路径，文件仍带 BOM。
//
// 本套件只测纯函数与落盘字节，**绝不 spawn 真 powershell、绝不弹窗**。

import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  PICKER_ENCODED_MAX_CHARS,
  PICKER_SCRIPT_BOM,
  buildPickerScript,
  encodePickerScriptCommand,
  firstStderrLine,
  pickerScriptFileForced,
  pickerScriptFileText,
  planPickerSpawn,
} from "../src/dir-browser.mjs";

const TMP = [];
async function tmpFile(name) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `pi-shell-pick-enc-${name}-`));
  TMP.push(dir);
  return path.join(dir, "picker.ps1");
}

test.after(async () => {
  for (const dir of TMP.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
  }
});

test("落盘脚本前 3 字节是 UTF-8 BOM（EF BB BF）", async () => {
  const file = await tmpFile("bom");
  const script = buildPickerScript();
  await fsp.writeFile(file, pickerScriptFileText(script), "utf8");
  const bytes = await fsp.readFile(file);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "BOM 必须是 EF BB BF");
  assert.equal(bytes.subarray(3).toString("utf8"), script, "BOM 之后必须与源脚本逐字节一致");
  assert.equal(PICKER_SCRIPT_BOM, "\uFEFF");
});

test("-EncodedCommand 载荷：base64 → utf16le 解码与源脚本逐字节一致", () => {
  const script = buildPickerScript();
  const encoded = encodePickerScriptCommand(script);
  assert.match(encoded, /^[A-Za-z0-9+/]+={0,2}$/, "必须是纯 base64（不能带颜色码/换行）");
  const decoded = Buffer.from(encoded, "base64").toString("utf16le");
  assert.equal(decoded, script);
  assert.deepEqual(Buffer.from(decoded, "utf16le"), Buffer.from(script, "utf16le"));
});

test("默认脚本走 -EncodedCommand，且参数长度 < 30000", () => {
  const plan = planPickerSpawn(buildPickerScript(), { forceFile: false });
  assert.equal(plan.mode, "encoded");
  assert.equal(plan.args[0], "-NoProfile");
  assert.equal(plan.args[1], "-STA");
  assert.deepEqual(plan.args.slice(2, 5), ["-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  assert.equal(plan.args[5], plan.encodedCommand);
  assert.ok(plan.encodedCommand.length < PICKER_ENCODED_MAX_CHARS, `encoded=${plan.encodedCommand.length} 应 < 30000`);
  assert.ok(plan.encodedCommand.length < 30000);
});

test("超长脚本回落文件路径（reason=too_long），文件路径仍可用", () => {
  const longScript = "# " + "x".repeat(12000); // UTF-16LE → base64 ≈ 32000 字符
  const plan = planPickerSpawn(longScript, { forceFile: false });
  assert.equal(plan.mode, "file");
  assert.equal(plan.reason, "too_long");
  assert.equal(plan.args, null);
  assert.ok(plan.encodedCommand.length > PICKER_ENCODED_MAX_CHARS);
  // 文件回落的书写内容仍带 BOM（GBK 机器靠这个才能正确解析）
  assert.equal(pickerScriptFileText(longScript).slice(0, 1), "\uFEFF");
});

test("PI_SHELL_PICK_PS_FILE 强制文件路径（排查/回退开关）", () => {
  const plan = planPickerSpawn(buildPickerScript(), { forceFile: true });
  assert.equal(plan.mode, "file");
  assert.equal(plan.reason, "forced");
  assert.equal(pickerScriptFileForced({ PI_SHELL_PICK_PS_FILE: "1" }), true);
  assert.equal(pickerScriptFileForced({ PI_SHELL_PICK_PS_FILE: "0" }), false);
  assert.equal(pickerScriptFileForced({}), false);
});

test("firstStderrLine：只取首行非空（桥侧不许把整段乱码塞进 UI）", () => {
  assert.equal(firstStderrLine(""), "");
  assert.equal(firstStderrLine("\r\n  第一行错误  \r\n第二行"), "第一行错误");
  assert.equal(firstStderrLine("一\n二\n三"), "一");
});
