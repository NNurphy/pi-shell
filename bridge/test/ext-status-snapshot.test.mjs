// #70 单测：扩展状态灯快照（setStatus 只在当时有 SSE 连接时广播 → 新连接拿不到既有状态）
//
// 事故：EXT-A 的灯掉了就再也回不来（EXT-B 碰巧 turn_end 会重发才显得有）。
// 修法：桥侧按 statusKey 维护一份灯表，新连接建立时把当前灯逐条只写给该连接。
//
// 被测的是 bridge/src/ext-status.mjs（index.mjs 只接线）。
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_STATUS_KEY,
  isSetStatus,
  snapshotFrames,
  statusKeyOf,
  statusTextOf,
  updateExtStatus,
} from "../src/ext-status.mjs";

const setStatus = (statusKey, statusText, extra = {}) => ({
  type: "extension_ui_request",
  method: "setStatus",
  ...(statusKey === undefined ? {} : { statusKey }),
  ...(statusText === undefined ? {} : { statusText }),
  ...extra,
});

test("T1 updateExtStatus：set → 覆盖同 key → 省略 statusText 删除该 key（其它 key 不动）", () => {
  const map = new Map();
  updateExtStatus(map, setStatus("ext-a", "🏛️ EXT-A 运行中"));
  updateExtStatus(map, setStatus("ext-b", "☀️ EXT-B 在线"));
  assert.deepEqual([...map.entries()], [["ext-a", "🏛️ EXT-A 运行中"], ["ext-b", "☀️ EXT-B 在线"]]);

  // 同 key 更新只替换该段
  updateExtStatus(map, setStatus("ext-a", "🏛️ EXT-A 派发中"));
  assert.equal(map.get("ext-a"), "🏛️ EXT-A 派发中");
  assert.equal(map.get("ext-b"), "☀️ EXT-B 在线");

  // 省略 statusText = 清除该 key（pi 1.9.1 同形：省字段，不是发空串）
  updateExtStatus(map, setStatus("ext-b"));
  assert.equal(map.has("ext-b"), false);
  assert.equal(map.get("ext-a"), "🏛️ EXT-A 派发中");

  // 空串 / 纯空白 / 非字符串 → 同样是清除
  updateExtStatus(map, setStatus("ext-a", "   "));
  assert.equal(map.size, 0);
  updateExtStatus(map, setStatus("ext-a", "灯"));
  updateExtStatus(map, setStatus("ext-a", 123));
  assert.equal(map.size, 0, "非字符串 statusText 当「没有文本」处理（不做 String() 强转）");
});

test("T2 statusKey 归一化：缺省/空串 → default；ANSI 颜色码剥掉、trim", () => {
  assert.equal(statusKeyOf({}), DEFAULT_STATUS_KEY);
  assert.equal(statusKeyOf({ statusKey: "" }), DEFAULT_STATUS_KEY);
  assert.equal(statusKeyOf({ statusKey: 42 }), DEFAULT_STATUS_KEY, "非字符串 key 不硬转");
  assert.equal(statusKeyOf({ statusKey: "ext-a" }), "ext-a");
  assert.equal(statusTextOf({ statusText: "  \u001b[32m☀️ EXT-B\u001b[0m  " }), "☀️ EXT-B");

  const map = new Map();
  updateExtStatus(map, setStatus(undefined, "无 key 的灯"));
  assert.equal(map.get(DEFAULT_STATUS_KEY), "无 key 的灯");
});

test("T3 非 setStatus 记录一律忽略（notify / setWidget / 交互弹窗 / 普通记录）", () => {
  const map = new Map([["ext-a", "保留"]]);
  const others = [
    { type: "extension_ui_request", method: "notify", message: "hi" },
    { type: "extension_ui_request", method: "setWidget", statusText: "不该进灯" },
    { type: "extension_ui_request", method: "confirm", statusKey: "x", statusText: "y" },
    { type: "message_end" },
    { type: "setStatus", statusKey: "直接命令", statusText: "不算" },
    null,
    undefined,
  ];
  for (const record of others) {
    assert.equal(isSetStatus(record), false, `i 不应被当成 setStatus: ${JSON.stringify(record)}`);
    updateExtStatus(map, record);
  }
  assert.deepEqual([...map.entries()], [["ext-a", "保留"]]);
  // 表不是 Map：不崩、不伪造（调用方 bug 由日志暴露，不在纯函数里炸桥）
  assert.equal(updateExtStatus(null, setStatus("a", "b")), null);
  assert.equal(snapshotFrames(null).length, 0);
});

test("T4 snapshotFrames：按 key 字典序输出，带原始 statusKey/statusText，空表 = 空数组", () => {
  const map = new Map([
    ["ext-b", "☀️ EXT-B 在线"],
    ["ext-a", "🏛️ EXT-A 运行中"],
  ]);
  const frames = snapshotFrames(map);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames.map((f) => f.statusKey), ["ext-a", "ext-b"], "排序稳定（不是插入序）");
  for (const frame of frames) {
    assert.equal(frame.type, "extension_ui_request");
    assert.equal(frame.method, "setStatus");
    assert.equal(typeof frame.id, "string");
    assert.ok(frame.id.length > 0);
    assert.equal(typeof frame.statusText, "string");
  }
  assert.equal(frames[0].statusText, "🏛️ EXT-A 运行中");
  assert.equal(frames[1].statusText, "☀️ EXT-B 在线");
  assert.equal(new Set(frames.map((f) => f.id)).size, 2, "id 不重复");

  assert.deepEqual(snapshotFrames(new Map()), []);
});

test("T5 清空（换进程 / 释放引擎 → map.clear()）后快照为空，不残留旧灯", () => {
  const map = new Map();
  updateExtStatus(map, setStatus("ext-a", "🏛️ EXT-A 运行中"));
  updateExtStatus(map, setStatus("ext-b", "☀️ EXT-B 在线"));
  assert.equal(snapshotFrames(map).length, 2);

  map.clear(); // 桥在 spawn / restart / release 时清空
  assert.deepEqual(snapshotFrames(map), []);

  updateExtStatus(map, setStatus("ext-a", "新进程的灯"));
  assert.deepEqual(snapshotFrames(map).map((f) => f.statusText), ["新进程的灯"]);
});
