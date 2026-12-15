// #71 B1 / #86 单测：SSE 看门狗判据（纯函数 + 可注入时钟，不需要浏览器/桥）
//
// 事故口径见 web/src/watchdog.js 文件头。这里锁四件事：
//   W1 阈值：streaming + 45s 无数据帧才算本地静默超时；44s 不算，非 streaming 永不算；
//   W2 控制帧不算数据帧（bridge_state / resume / turn_changes / engine_health …），只有数据帧能消警；
//   W3 冷却：首次判定立刻 due，冷却期内不再 due，冷却过后仍静默 → 再 due 一次（重试），
//      数据帧到达即回到非静默。
//   W4 #86 evaluateTransport：三个分支（重连 / 交给桥 / 不动），输入全部是桥给的事实。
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
  evaluateTransport,
  BRIDGE_SILENT_MS,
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

// ---------------- #86：传输层判据（引擎死活由桥判定，前端只判「该不该重连」）----------------

test("W4a 分支1 重连：桥说引擎在干活（silentMs 新鲜）但这条 SSE 静默 >45s → needReconnect", () => {
  assert.equal(BRIDGE_SILENT_MS, 90000);
  const v = evaluateTransport({ streamingFromHealth: true, bridgeSilentMs: 12000, sseSilentMs: 45001 });
  assert.equal(v.mode, "reconnect");
  assert.equal(v.needReconnect, true);
  assert.equal(v.reason, "sse-silent");
  // 刚好 45s 还不算（严格大于阈值，与 W1a 的 >= 口径分开：这里是「这条连接」的判据）
  assert.equal(evaluateTransport({ streamingFromHealth: true, bridgeSilentMs: 12000, sseSilentMs: 45000 }).needReconnect, false);
  // 引擎刚动过但这条连接也刚有帧 → 什么都不做
  assert.equal(evaluateTransport({ streamingFromHealth: true, bridgeSilentMs: 12000, sseSilentMs: 1000 }).mode, "none");
});

test("W4b 分支2 交给桥：桥说引擎 >=90s 没动 → needReconnect=false（前端不得自己判死）", () => {
  const v = evaluateTransport({ streamingFromHealth: true, bridgeSilentMs: 90000, sseSilentMs: 200000 });
  assert.equal(v.mode, "bridge");
  assert.equal(v.needReconnect, false);
  assert.equal(v.reason, "bridge-silent");
  assert.equal(evaluateTransport({ streamingFromHealth: true, bridgeSilentMs: 89999, sseSilentMs: 200000 }).mode, "reconnect");
});

test("W4c 分支3 不动：本列非 streaming（这一轮结束了），或桥的事实缺失 → 一律不动作", () => {
  assert.equal(evaluateTransport({ streamingFromHealth: false, bridgeSilentMs: 999999, sseSilentMs: 999999 }).mode, "none");
  assert.equal(evaluateTransport({ streamingFromHealth: false, bridgeSilentMs: 0, sseSilentMs: 999999 }).needReconnect, false);
  // 拿不到桥的活动事实（引擎行还没到）→ 不猜
  const unknown = evaluateTransport({ streamingFromHealth: true, bridgeSilentMs: null, sseSilentMs: 999999 });
  assert.equal(unknown.mode, "none");
  assert.equal(unknown.reason, "bridge-unknown");
  assert.equal(unknown.needReconnect, false);
  assert.equal(evaluateTransport({}).mode, "none");
});

test("W4d engine_health 是桥的结论帧，不算数据帧（不能靠它清掉静默计时）", () => {
  assert.equal(CONTROL_FRAME_TYPES.has("engine_health"), true);
  assert.equal(isDataFrame({ type: "engine_health", verdict: "stalled" }), false);
});

test("W5 v2.0 长等待防误报：ping 属于控制帧，SSE 传输存活时（transportSilentMs<=阈值）绝不误触发重连", () => {
  assert.equal(CONTROL_FRAME_TYPES.has("ping"), true);
  assert.equal(isDataFrame({ type: "ping", ts: T0 }), false);
  // 场景：ext-provider-wait 定时唤醒 / 长 bash / 慢思考：无数据帧 60s，但 15s SSE ping 持续到达（transportSilentMs=8s）
  const alive = evaluateTransport({
    streamingFromHealth: true,
    bridgeSilentMs: 12000,
    sseSilentMs: 60000,
    transportSilentMs: 8000,
  });
  assert.equal(alive.mode, "none");
  assert.equal(alive.needReconnect, false);
  assert.equal(alive.reason, "transport-alive");

  // 场景：真正 TCP 半开/断网：连续丢 ping 超过 45s（transportSilentMs=46s）→ 触发重连
  const dead = evaluateTransport({
    streamingFromHealth: true,
    bridgeSilentMs: 12000,
    sseSilentMs: 60000,
    transportSilentMs: 46000,
  });
  assert.equal(dead.mode, "reconnect");
  assert.equal(dead.needReconnect, true);
  assert.equal(dead.reason, "sse-silent");

  // noteTransport 独立更新传输时间戳，不污染 lastDataAt
  let now = T0;
  const wd = createWatchdog({ now: () => now });
  wd.noteData(T0);
  now = T0 + 15000;
  wd.noteTransport(now);
  assert.equal(wd.state().lastDataAt, T0);
  assert.equal(wd.state().lastTransportAt, T0 + 15000);
});
