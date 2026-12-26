// attach-coalesce：接管连发合并（SessionOpenCoordinator 单测）
//
// 事故（2026-11-30）：同一引擎一次用户操作连收 3 次 open → 3 次 switch_session 在 pi 侧串行（各 4–6s），
// 最后一次的 session_attached ms 里装的是排队时间。令牌只丢结果、拦不住已发出的切换，
// 因此合并必须发生在「派发 switch_session」之前。
//
// 本组用例锁住的四条不变量：
//   1) 最新者胜：沉降窗口内的多次 open → 只派发 1 次，目标 = 最后一次的会话；
//   2) 相同路径去重：连发同一条会话 → 也只派发 1 次（不得 3 次）；
//   3) 被顶替者当场拿到 superseded（不排队、不挂住）；
//   4) 不泄漏：落地后 inFlight/pending/计时器全清；forget 后状态整条消失。
import test from "node:test";
import assert from "node:assert/strict";
import {
  SessionOpenCoordinator,
  resolveSettleMs,
  DEFAULT_SETTLE_MS,
  MAX_SETTLE_MS,
} from "../src/session-open-coordinator.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const engineOf = (id = "col-a") => ({ id, extra: {} });

/** 可控制的 runAttach：记录每次派发的目标，Promise 由测试显式 resolve（落地会话可变） */
function makeRunner() {
  const calls = [];
  const settled = [];
  let release = null;
  const runAttach = (engine, sessionPath) => {
    calls.push(sessionPath);
    return new Promise((resolve) => {
      release = (landed) => {
        settled.push({ path: sessionPath, landed: landed ?? sessionPath });
        resolve({ landed: landed ?? sessionPath });
      };
    });
  };
  return { calls, settled, runAttach, release: (landed) => release?.(landed) };
}

test("连发 3 次（3 条不同会话）→ 只派发 1 次 switch，目标 = 最后一次", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 30 });
  const engine = engineOf();

  const first = c.open(engine, "C:/sessions/a.jsonl");
  await sleep(10);
  const second = c.open(engine, "C:/sessions/b.jsonl");
  await sleep(10);
  const third = c.open(engine, "C:/sessions/c.jsonl");

  assert.equal(first.action, "active", "第一次 open 是这次切换的主人");
  assert.equal(second.action, "superseded", "第二次被合并（当场回 superseded）");
  assert.equal(third.action, "superseded", "第三次被合并（当场回 superseded）");
  assert.equal(runner.calls.length, 0, "沉降窗口内不得派发（还没有 switch_session 发出去）");

  await sleep(80);
  assert.deepEqual(runner.calls, ["C:/sessions/c.jsonl"], "应只派发 1 次，且目标是最新者");
  assert.equal(c.stats(engine).switches, 1);

  runner.release();
  await sleep(10);
  assert.equal(c.stats(engine).inFlight, null, "落地后不得留着 inFlight");
  assert.equal(c.stats(engine).pending, null, "落地后不得留着 pending");
  assert.equal(c.stats(engine).armed, false, "落地后不得留着沉降计时器");
  assert.equal(c.idle(engine), true, "收尾后协调器应回到空闲（可走复用快路径）");
});

test("连发 3 次（同一条会话）→ 只派发 1 次 switch", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 30 });
  const engine = engineOf();
  const target = "C:/sessions/same.jsonl";

  c.open(engine, target);
  await sleep(10);
  const second = c.open(engine, target);
  await sleep(10);
  const third = c.open(engine, target);

  assert.equal(second.action, "superseded");
  assert.equal(third.action, "superseded");
  await sleep(80);
  assert.deepEqual(runner.calls, [target], "同路径连发只切 1 次（不得 3 次）");

  // 在飞期间再要求同一条会话 → 也合并（落地后直接复用，0 次额外切换）
  const again = c.open(engine, target);
  assert.equal(again.action, "superseded");
  assert.equal(again.reason, "in-flight-same");
  runner.release();
  await sleep(10);
  assert.equal(runner.calls.length, 1, "同一条会话在飞时不再派发第二次");
  assert.equal(c.stats(engine).pending, null);
});

test("在飞期间的 open：不同目标 → 落地后再切一次；相同目标 → 复用不再切", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 0 }); // 沉降关：严格 leading-edge
  const engine = engineOf();

  c.open(engine, "C:/sessions/a.jsonl");
  await sleep(5);
  assert.deepEqual(runner.calls, ["C:/sessions/a.jsonl"], "settleMs=0 → 立刻派发（单次打开不被拖慢）");

  // 不同目标：排队，落地后立刻再派发一次（总共 2 次，而不是 3 次排进 pi 的串行队列）
  const b = c.open(engine, "C:/sessions/b.jsonl");
  const d = c.open(engine, "C:/sessions/c.jsonl");
  assert.equal(b.action, "superseded");
  assert.equal(d.action, "superseded");
  assert.equal(d.queued, true);
  assert.equal(runner.calls.length, 1, "在飞期间不排第二个 switch_session 进 pi");
  runner.release("C:/sessions/a.jsonl");
  await sleep(10);
  assert.deepEqual(runner.calls, ["C:/sessions/a.jsonl", "C:/sessions/c.jsonl"], "落地后只补一次最新目标");

  // 相同目标：pending 与落地会话相同 → 直接复用，不再切
  const e = c.open(engine, "C:/sessions/c.jsonl");
  assert.equal(e.reason, "in-flight-same");
  runner.release("C:/sessions/c.jsonl");
  await sleep(10);
  assert.equal(runner.calls.length, 2, "同目标落地后不得再切一次");
  assert.equal(c.stats(engine).switches, 2);
});

test("reset/forget：作废排队目标，不留计时器与状态", async () => {
  const dropped = [];
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({
    runAttach: runner.runAttach,
    settleMs: 30,
    onDrop: (engine, file, reason) => dropped.push({ id: engine.id, file, reason }),
  });
  const engine = engineOf();

  c.open(engine, "C:/sessions/a.jsonl");
  assert.equal(c.stats(engine).armed, true);
  assert.equal(c.reset(engine, "mcp-switch"), true, "reset 应报告丢掉了排队目标");
  await sleep(60);
  assert.equal(runner.calls.length, 0, "reset 后不得再派发");
  assert.deepEqual(dropped, [{ id: "col-a", file: "C:/sessions/a.jsonl", reason: "mcp-switch" }]);

  c.open(engine, "C:/sessions/b.jsonl");
  c.forget(engine);
  await sleep(60);
  assert.equal(runner.calls.length, 0, "forget 后不得再派发（引擎已离池）");
  assert.deepEqual(c.stats(engine), { switches: 0, inFlight: null, pending: null, armed: false, lastDoneAt: 0 });
});

test("重置/重启中的引擎：排队目标直接作废并通知（不静默挂住 HTTP 调用方）", async () => {
  const dropped = [];
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({
    runAttach: runner.runAttach,
    settleMs: 0,
    onDrop: (engine, file, reason) => dropped.push({ file, reason }),
  });
  const engine = engineOf();
  c.open(engine, "C:/sessions/a.jsonl");
  await sleep(5);
  // 在飞期间引擎进入重启：排队目标不该被派发到半死的引擎上
  engine.extra.restarting = true;
  c.open(engine, "C:/sessions/b.jsonl");
  runner.release("C:/sessions/a.jsonl");
  await sleep(10);
  assert.deepEqual(runner.calls, ["C:/sessions/a.jsonl"], "重启中不派发排队目标");
  assert.deepEqual(dropped, [{ file: "C:/sessions/b.jsonl", reason: "restarting" }]);
  assert.equal(c.stats(engine).pending, null);
});

test("resolveSettleMs：缺省/非法回落 120，0 保留（关闭沉降），超上限截断到 200", () => {
  assert.equal(DEFAULT_SETTLE_MS, 120);
  assert.equal(resolveSettleMs(undefined), DEFAULT_SETTLE_MS);
  assert.equal(resolveSettleMs(""), DEFAULT_SETTLE_MS);
  assert.equal(resolveSettleMs("abc"), DEFAULT_SETTLE_MS);
  assert.equal(resolveSettleMs("-5"), DEFAULT_SETTLE_MS);
  assert.equal(resolveSettleMs("0"), 0, "0 = 严格 leading-edge（单次打开零额外等待）");
  assert.equal(resolveSettleMs("80"), 80);
  const warns = [];
  assert.equal(resolveSettleMs("5000", { log: (level, event, fields) => warns.push({ level, event, fields }) }), MAX_SETTLE_MS);
  assert.equal(warns.length, 1, "截断必须留日志（不静默改口径）");
  assert.equal(warns[0].event, "attach_settle_clamped");
});
// ---- flush()：prompt 之类的「作用于当前会话」的命令必须排在切换之后 ----
// 事故（2026-12-01 门禁 bgUi A8）：沉降窗口期间到达的 prompt 落到**旧会话**上，紧接着的
// switch_session 又把它 resetStream 掉 → 那一轮的输出整段消失（孤儿接管用例因此红）。
test("flush：还在沉降窗口里的目标被立刻派发（不等满窗口），并在落定后放行", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 10000 }); // 故意设很长
  const engine = engineOf();

  const decision = c.open(engine, "/sessions/a.jsonl");
  assert.equal(decision.action, "active");
  await sleep(20);
  assert.equal(runner.calls.length, 0, "沉降窗口没到，还没派发");

  const t0 = Date.now();
  const flushedPromise = c.flush(engine);
  await sleep(20);
  assert.equal(runner.calls.length, 1, "flush 应跳过剩余沉降窗口立刻派发");
  runner.release("/sessions/a.jsonl");
  const flushed = await flushedPromise;
  assert.equal(flushed.ok, true);
  assert.ok(Date.now() - t0 < 5000, "落定后立刻放行，不需要等满 settleMs");
  assert.equal(c.idle(engine), true, "放行后回到空闲（可以再走快路径）");
  assert.equal(c.stats(engine).switches, 1);
});

test("flush：没有待落定的接管时零等待（单次打开的常规路径不变慢）", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 30 });
  const engine = engineOf();

  const t0 = Date.now();
  const flushed = await c.flush(engine);
  assert.equal(flushed.waitedMs, 0);
  assert.ok(Date.now() - t0 < 10, "空闲引擎的 flush 是同步成本");
  assert.equal(runner.calls.length, 0);
});

test("flush：在飞期间排队的目标 → 等在飞落定 + 追切那一次，才放行", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 0 });
  const engine = engineOf();

  assert.equal(c.open(engine, "/sessions/a.jsonl").action, "active");
  await sleep(10);
  assert.equal(runner.calls.length, 1);
  assert.equal(c.open(engine, "/sessions/b.jsonl").action, "superseded"); // 在飞期间：并入 pending

  const flushedPromise = c.flush(engine);
  let released = false;
  flushedPromise.then(() => {
    released = true;
  });
  await sleep(30);
  assert.equal(released, false, "在飞没结束前不能放行（否则 prompt 又落到旧会话）");

  runner.release("/sessions/a.jsonl"); // 目标不同 → 还会追切 b
  await sleep(20);
  assert.equal(runner.calls.length, 2);
  runner.release("/sessions/b.jsonl");
  await flushedPromise;
  assert.equal(released, true);
  assert.equal(c.idle(engine), true);
});

test("flush：超时不谎称落定（ok=false），并且不泄漏 waiter", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 0 });
  const engine = engineOf();

  c.open(engine, "/sessions/slow.jsonl");
  await sleep(10);
  const flushed = await c.flush(engine, { timeoutMs: 60 });
  assert.equal(flushed.ok, false);
  assert.ok(flushed.waitedMs >= 50);
  runner.release("/sessions/slow.jsonl");
  await sleep(20);
  assert.equal(c.idle(engine), true, "超时后引擎落定照样回到空闲");
});

test("flush：在飞的切换失败（runAttach reject）也放行，不挂住等待者", async () => {
  const c = new SessionOpenCoordinator({
    settleMs: 0,
    runAttach: () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("pi 子进程已退出")), 20)),
  });
  const engine = engineOf();

  c.open(engine, "/sessions/a.jsonl");
  const flushed = await c.flush(engine);
  assert.equal(flushed.ok, true, "切不成也要放行（prompt 由 pi 自己回错，不能把 HTTP 挂死）");
  assert.equal(c.idle(engine), true);
});

test("flush：引擎离池（forget）时立刻唤醒等待者，状态整条消失（不泄漏 waiter）", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 0 });
  const engine = engineOf();

  c.open(engine, "/sessions/a.jsonl");
  await sleep(10); // 这次切换一直不落定（runner 不 release）
  const flushedPromise = c.flush(engine);
  const raced = await Promise.race([flushedPromise, sleep(1000).then(() => "hung")]);
  assert.equal(raced, "hung", "flush 确实在等这次切换");

  c.forget(engine); // 引擎被池回收
  const flushed = await flushedPromise; // 必须被唤醒
  assert.equal(flushed.ok, true);
  assert.equal(c.stats(engine).switches, 0, "forget 之后状态整条清空");
});

test("runSwitch：同文件复用在飞 attach，不同文件严格串行不并发", async () => {
  const runner = makeRunner();
  const c = new SessionOpenCoordinator({ runAttach: runner.runAttach, settleMs: 0 });
  const engine = engineOf();

  // 1) open() 正在切 a.jsonl；同文件 runSwitch 直接复用，不重复派发
  c.open(engine, "C:/sessions/a.jsonl");
  await sleep(10);
  assert.deepEqual(runner.calls, ["C:/sessions/a.jsonl"]);

  const reusedPromise = c.runSwitch(engine, "C:/sessions/a.jsonl", async () => {
    throw new Error("should not execute duplicate switch");
  }, { reuseSame: true, yieldToPending: true });

  runner.release("C:/sessions/a.jsonl");
  const reused = await reusedPromise;
  assert.equal(reused.reused, true);
  assert.equal(reused.landed, "C:/sessions/a.jsonl");
  assert.equal(runner.calls.length, 1);

  // 2) 不同文件 runSwitch 必须等待在飞结束再执行（并发数始终 <= 1）
  let active = 0;
  let maxActive = 0;
  const order = [];
  const p1 = c.runSwitch(engine, "C:/sessions/b.jsonl", async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push("b-start");
    await sleep(30);
    order.push("b-end");
    active -= 1;
    return { landed: "C:/sessions/b.jsonl" };
  });
  const p2 = c.runSwitch(engine, "C:/sessions/c.jsonl", async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push("c-start");
    await sleep(10);
    order.push("c-end");
    active -= 1;
    return { landed: "C:/sessions/c.jsonl" };
  }, { reuseSame: false });

  await Promise.all([p1, p2]);
  assert.equal(maxActive, 1, "同一引擎任意时刻最多只有 1 个 switch 在飞");
  assert.deepEqual(order, ["b-start", "b-end", "c-start", "c-end"]);

  // 3) yieldToPending: 有更新的 pending open 时，restore 主动让位
  const slow = c.runSwitch(engine, "C:/sessions/d.jsonl", async () => {
    await sleep(30);
    return { landed: "C:/sessions/d.jsonl" };
  });
  c.open(engine, "C:/sessions/e.jsonl");
  const yielded = await c.runSwitch(engine, "C:/sessions/f.jsonl", async () => {
    throw new Error("should yield to pending open");
  }, { reuseSame: true, yieldToPending: true });
  assert.equal(yielded.superseded, true);
  await slow;
  runner.release("C:/sessions/e.jsonl");
  await c.flush(engine);
});
