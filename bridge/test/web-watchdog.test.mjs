// #71 B1 单测：SSE 看门狗判据（纯函数 + 可注入时钟，不需要浏览器/桥）
//
// 事故口径见 web/src/watchdog.js 文件头。这里只锁三件事：
//   W1 阈值：streaming + 45s 无数据帧才算静默超时；44s 不算，非 streaming 永不算；
//   W2 控制帧不算数据帧（bridge_state / resume / turn_changes …），只有数据帧能消警；
//   W3 恢复冷却：首次判定立刻 due，冷却期内不再 due，冷却过后仍静默 → 再 due 一次（重试），
//      数据帧到达即回到非静默。
import test from "node:test";
import assert from "node:assert/strict";

import {
  STREAM_IDLE_MS,
  RECOVER_COOLDOWN_MS,
  CONTROL_FRAME_TYPES,
  isDataFrame,
  silenceSince,
  evaluateSilence,
  createWatchdog,
} from "../../web/src/watchdog.js";

const T0 = 1_700_000_000_000;

test("W1a 阈值：streaming 44s 静默不判、45s 判（默认 45s）", () => {
  const base = { streaming: true, lastDataAt: T0, streamStartedAt: T0 };
  assert.equal(STREAM_IDLE_MS, 45000);
  const at44 = evaluateSilence({ ...base, now: T0 + 44000 });
  assert.equal(at44.silent, false, `44s 不该判静默（silentMs=${at44.silentMs}）`);
  const at45 = evaluateSilence({ ...base, now: T0 + 45000 });
  assert.equal(at45.silent, true);
  assert.equal(at45.silentMs, 45000);
  assert.equal(at45.threshold, 45000);
});

test("W1b 非 streaming / 没有起点：永不判静默（idle、启动中都不许误报）", () => {
  assert.equal(evaluateSilence({ streaming: false, lastDataAt: T0, now: T0 + 999999 }).silent, false);
  assert.equal(evaluateSilence({ streaming: true, lastDataAt: 0, streamStartedAt: 0, now: T0 }).silent, false);
  // 回合刚开始还没吐字：起点是 streamStartedAt，不立刻判死
  const fresh = evaluateSilence({ streaming: true, lastDataAt: 0, streamStartedAt: T0, now: T0 + 1000 });
  assert.equal(fresh.silent, false);
  assert.equal(silenceSince({ lastDataAt: T0 + 500, streamStartedAt: T0 }), T0 + 500, "取较晚者");
});

test("W2 控制帧不算数据帧；数据帧/未知类型算", () => {
  for (const type of CONTROL_FRAME_TYPES) {
    assert.equal(isDataFrame({ type }), false, `控制帧 ${type} 不该算数据帧`);
  }
  for (const type of ["message_update", "message_end", "agent_settled", "tool_execution_start", "extension_ui_timeout"]) {
    assert.equal(isDataFrame({ type }), true, `${type} 应算数据帧`);
  }
  assert.equal(isDataFrame({}), false);
  assert.equal(isDataFrame(null), false);
});

test("W3 冷却：首次立即 due → 冷却期不 due → 冷却后仍静默再 due；数据帧到达消警", () => {
  let now = T0;
  const wd = createWatchdog({ now: () => now });
  wd.noteData(T0); // 收到一帧数据
  const stream = () => ({ streaming: true, streamStartedAt: T0, at: now });

  now = T0 + 44999;
  assert.equal(wd.evaluate(stream()).due, false);

  now = T0 + 45000;
  const first = wd.evaluate(stream());
  assert.equal(first.silent, true);
  assert.equal(first.due, true, "首次到达阈值必须立刻可恢复");

  wd.markFired(now);
  now = T0 + 45000 + 1000;
  const cooling = wd.evaluate(stream());
  assert.equal(cooling.silent, true);
  assert.equal(cooling.due, false, "冷却期内不许反复触发");
  assert.ok(cooling.cooldownLeftMs > 0);

  now = T0 + 45000 + RECOVER_COOLDOWN_MS;
  const retry = wd.evaluate(stream());
  assert.equal(retry.due, true, "冷却过后仍静默应允许再试一次（桥侧探活有 60s 活动窗口）");
  assert.equal(wd.state().fires, 1);

  // 数据帧到达 → 立刻不静默（并清掉静默计时）
  now = T0 + 45000 + RECOVER_COOLDOWN_MS + 10;
  wd.noteData(now);
  now += 1000;
  const resumed = wd.evaluate(stream());
  assert.equal(resumed.silent, false);
  assert.equal(resumed.silentMs, 1000);
});
