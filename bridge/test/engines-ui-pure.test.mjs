// #87 单测：引擎行排序 / 标题 / 状态标 / 格式化（web/src/engines-ui.js 的纯函数）
//
// 为什么在 bridge/test：这些函数被顶栏下拉浮层、满池引导弹窗、⋯ → 资源面板三处共用，
// 排序错了会把「已关标签页的引擎」排到当前页后面（用户就不敢点释放了）。
// 这里只测纯函数：模块顶层不碰 DOM，node 可以直接 import。
import test from "node:test";
import assert from "node:assert/strict";

import {
  cleanableRows,
  engineDisplayTitle,
  engineRowMeta,
  engineRowRank,
  engineStatusLabel,
  fmtMb,
  fmtSpan,
  isDetachedIdle,
  projectShortName,
  sortEngineRows,
} from "../../web/src/engines-ui.js";

const row = (over = {}) => ({
  client: "tabA#c1",
  state: "idle",
  sseCount: 1,
  sessionId: "0123456789abcdef",
  sessionTitle: "会话标题",
  cwd: "C:/work/proj-a",
  rssMB: 92,
  idleSec: 5,
  ...over,
});

test("排序：已关标签页排最前，本页列排最后，同档闲置久的在前", () => {
  const locals = ["tabA#c1", "tabA#c2"];
  const rows = [
    row({ client: "tabA#c1", sseCount: 2, idleSec: 1 }), // 当前页 → 最后档
    row({ client: "tabB#c1", sseCount: 1, idleSec: 3 }), // 其它标签页 → 中档
    row({ client: "tabC#c1", sseCount: 0, idleSec: 30 }), // 已关标签页 · 后台闲置 → 最前
    row({ client: "tabD#c1", sseCount: 0, idleSec: 90 }), // 已关标签页（更久没用）→ 最前且排第一
    row({ client: "tabE#c1", state: "streaming", sseCount: 0, idleSec: 200 }), // 流式中：不算「已关闲置」
  ];
  const order = sortEngineRows(rows, { localClients: locals }).map((r) => r.client);
  assert.deepEqual(order, ["tabD#c1", "tabC#c1", "tabE#c1", "tabB#c1", "tabA#c1"]);
  assert.deepEqual(rows.map((r) => r.client), ["tabA#c1", "tabB#c1", "tabC#c1", "tabD#c1", "tabE#c1"], "不改原数组");
});

test("分档：本页列永远最后一档（即使 sseCount=0 也不会被当成「已关标签页」）", () => {
  assert.equal(engineRowRank(row({ sseCount: 0 }), { localClients: ["tabA#c1"] }), 2);
  assert.equal(engineRowRank(row({ sseCount: 0 }), { localClients: [] }), 0);
  assert.equal(engineRowRank(row({ state: "streaming", sseCount: 0 }), { localClients: [] }), 1);
  assert.equal(engineRowRank(row({ sseCount: 1 }), { localClients: [] }), 1);
});

test("isDetachedIdle / cleanableRows：只有「无 SSE 且非流式」可一键清理", () => {
  assert.equal(isDetachedIdle(row({ sseCount: 0 })), true);
  assert.equal(isDetachedIdle(row({ sseCount: 0, state: "streaming" })), false);
  assert.equal(isDetachedIdle(row({ sseCount: 1 })), false);
  const rows = [row({ client: "a", sseCount: 0 }), row({ client: "b", sseCount: 2 }), row({ client: "c", sseCount: 0, state: "streaming" })];
  assert.deepEqual(cleanableRows(rows).map((r) => r.client), ["a"]);
});

test("状态标：当前页 / 其它列 / 标签页已关 · 后台闲置 / 其它标签页", () => {
  const opts = { localClients: ["tabA#c1", "tabA#c2"], activeClient: "tabA#c1" };
  assert.equal(engineStatusLabel(row({ client: "tabA#c1" }), opts), "当前页");
  assert.equal(engineStatusLabel(row({ client: "tabA#c2" }), opts), "当前页 · 其它列");
  assert.equal(engineStatusLabel(row({ client: "tabC#c1", sseCount: 0 }), opts), "标签页已关 · 后台闲置");
  assert.equal(engineStatusLabel(row({ client: "tabB#c1", sseCount: 1 }), opts), "其它标签页");
  assert.equal(
    engineStatusLabel(row({ client: "tabB#c1", sseCount: 0, state: "streaming" }), opts),
    "其它标签页 · 后台运行中",
  );
});

test("标题：自定义标题 → 本地列标题 → sessionId 前 8 位 → 新会话", () => {
  assert.equal(engineDisplayTitle(row({ sessionTitle: "自定义" }), { title: "列标题" }), "自定义");
  assert.equal(engineDisplayTitle(row({ sessionTitle: "" }), { title: "列标题" }), "列标题");
  assert.equal(engineDisplayTitle(row({ sessionTitle: "", sessionId: "0123456789abcdef" }), null), "01234567");
  assert.equal(engineDisplayTitle(row({ sessionTitle: "", sessionId: null }), null), "新会话");
});

test("副信息：项目短名 + 状态标 + 空闲时长；cwd 空时项目名给 —", () => {
  const meta = engineRowMeta(row({ client: "tabC#c1", sseCount: 0, idleSec: 125 }), {
    localClients: ["tabA#c1"],
    activeClient: "tabA#c1",
  });
  assert.equal(meta, "proj-a · 标签页已关 · 后台闲置 · 空闲 2 分钟");
  assert.equal(projectShortName("C:\\work\\proj-b\\"), "proj-b");
  assert.equal(projectShortName("C:/work/proj-b"), "proj-b");
  assert.equal(projectShortName(""), "—");
});

test("格式化：RSS 与时长", () => {
  assert.equal(fmtMb(92.4), "92.4MB");
  assert.equal(fmtMb(92), "92MB");
  assert.equal(fmtMb(412.36), "412MB");
  assert.equal(fmtMb(3.14), "3.1MB");
  assert.equal(fmtMb(null), "—");
  assert.equal(fmtSpan(9), "9 秒");
  assert.equal(fmtSpan(90), "2 分钟");
  assert.equal(fmtSpan(7200), "2 小时");
  assert.equal(fmtSpan(-1), null);
});
