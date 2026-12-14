// #70 假活引擎恢复（真桥 + 假 pi，不 spawn 真 pi、不占 7788）
//
// 事故：机器睡眠恢复后 pi 子进程管道已断，但桥里 engine 还是 streaming 并被 pin 2h，
// 页面永远等不到输出；网页「重试」只重连 SSE，不解决引擎假活。
//
// 口径：SSE 连接建立时探一次活（get_state，5s 超时）——
//   成功 → 什么都不做；超时/报错且不在跑长工具 → 换掉这一列子进程并广播 bridge_state。
//   只在连接建立时探测一次，不做定时轮询。
//
// 本测试用共享假引擎的 `{"op":"mute"}`（进程活着但一个字节都不回）复刻假活现场：
//   1) 连接前 mute → 连接后 5s 探活超时 → 触发一次 engine_unresponsive_restart
//   2) 新进程（未 mute）→ 引擎恢复 idle、/api/models 有表、SSE 收到新 pid 的 bridge_state
//   3) 之后的连接只 log engine_probe_ok，不再重启（不轮询、不自激）
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cleanupFixture,
  createFixture,
  sleep,
  startBridge,
  stopBridge,
  waitFor,
} from "./support/bridge-harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const SHARED_ENGINE = path.join(HERE, "support", "fake-engine.mjs");

/** 夹具：把夹具 install 树的 cli.js 指到共享假引擎（唯一实现，不复制第二份协议） */
function fixtureWithSharedEngine() {
  const fixture = createFixture("pi-shell-recovery");
  const pkgDir = path.join(fixture.agentDir, "install", "releases", "1.5.0", "node_modules", "@earendil-works", "pi-coding-agent");
  fs.writeFileSync(
    path.join(pkgDir, "cli.js"),
    `"use strict";\nimport(${JSON.stringify(pathToFileURL(SHARED_ENGINE).href)}).catch((err) => { console.error(err); process.exit(1); });\n`,
    "utf8",
  );
  // provider "fake" 必须算「已配置」，否则 /api/models 的 configured 过滤会把假模型滤掉
  fs.writeFileSync(path.join(fixture.agentDir, "auth.json"), JSON.stringify({ fake: { type: "api_key", key: "fixture" } }, null, 2), "utf8");
  fixture.controlFile = path.join(fixture.root, "fake-control.jsonl");
  fs.writeFileSync(fixture.controlFile, "", "utf8");
  fixture.fakeLog = path.join(fixture.root, "fake-engine.log");
  return fixture;
}

function readLog(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function countEvents(text, event) {
  // 桥日志格式：`<ISO>|level|event|field=value …`（不是 JSON）
  return text.split(`|${event}|`).length - 1;
}

/** 打开一条 SSE 连接并后台累积帧（返回 { frames(), close() }） */
function openSse(port) {
  const frames = [];
  let buffer = "";
  const req = http.get({ host: "127.0.0.1", port, path: "/api/events" }, (res) => {
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n\n");
      while (idx >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
        if (dataLine) {
          try {
            frames.push(JSON.parse(dataLine.slice(6)));
          } catch {}
        }
        idx = buffer.indexOf("\n\n");
      }
    });
    res.on("error", () => {});
  });
  req.on("error", () => {});
  return {
    frames,
    close() {
      try {
        req.destroy();
      } catch {}
    },
  };
}

async function healthOf(port) {
  try {
    return await (await fetch(`http://127.0.0.1:${port}/api/health`, { cache: "no-store" })).json();
  } catch {
    return null;
  }
}

test("假活引擎：连接时探活超时 → 只换这一列子进程并广播 bridge_state（不轮询）", async (t) => {
  const fixture = fixtureWithSharedEngine();
  let bridge = null;
  let sse = null;
  let sse2 = null;
  const enginePids = new Set();
  try {
    bridge = await startBridge(fixture, {
      portBase: 8150,
      env: {
        FAKE_CONTROL: fixture.controlFile,
        FAKE_LOG: fixture.fakeLog,
        // 活动窗口压到 0：假引擎刚握过手（平时也算「刚有 stdout，不必探」），
        // 这里要验的是「探活能判出假活」，所以强制每次连接都探。
        PI_SHELL_RECOVERY_ACTIVITY_MS: "0",
      },
    });
    assert.equal(bridge.ready.ok, true, `桥未就绪：${bridge.stderr()}`);
    const port = bridge.port;

    const first = await healthOf(port);
    const pid0 = first?.pi?.pid;
    assert.ok(Number.isInteger(pid0), `拿不到引导引擎 pid：${JSON.stringify(first?.pi)}`);
    enginePids.add(pid0);
    assert.equal(first?.pi?.state, "idle");

    // 假活：进程活着，但此后不回应任何请求（连 response 都不回）
    fs.appendFileSync(fixture.controlFile, `${JSON.stringify({ op: "mute" })}\n`, "utf8");
    const muted = await waitFor(async () => ({ ok: readLog(fixture.fakeLog).includes('"event":"muted"') }), { ms: 8000, step: 50 });
    assert.equal(muted.ok, true, "假引擎未进入 mute 状态");

    // #86：/api/health 的每列行要带引擎活动事实（前端判据的唯一输入，只翻译不推断）
    const rowA = (await healthOf(port))?.engines?.[0];
    assert.ok(rowA, "health.engines 缺行");
    assert.equal(typeof rowA.lastActivityAt, "number", `lastActivityAt 应为 ms 数：${JSON.stringify(rowA)}`);
    assert.equal(typeof rowA.silentMs, "number", `silentMs 应为数：${JSON.stringify(rowA)}`);
    assert.equal(typeof rowA.pending, "number", `pending 应为数：${JSON.stringify(rowA)}`);
    assert.ok(rowA.silentMs >= 0 && rowA.lastActivityAt > 0, `活动字段取值不合理：${JSON.stringify(rowA)}`);
    await sleep(1200);
    const rowB = (await healthOf(port))?.engines?.[0];
    assert.ok(rowB.silentMs > rowA.silentMs, `silentMs 应随时间增长（${rowA.silentMs} → ${rowB.silentMs}）`);
    assert.equal(rowB.lastActivityAt, rowA.lastActivityAt, "没有新活动时 lastActivityAt 不应变");

    // 连接建立 → 5s 探活超时 → 换掉这一列子进程
    sse = openSse(port);
    const restarted = await waitFor(
      async () => {
        const log = readLog(fixture.logFile);
        const n = countEvents(log, "engine_unresponsive_restart");
        return { ok: n >= 1, count: n, recovered: countEvents(log, "engine_recovered_after_restart") };
      },
      { ms: 40000, step: 200 },
    );
    assert.equal(restarted.ok, true, `未触发 engine_unresponsive_restart（日志：${readLog(fixture.logFile).slice(-1500)}）`);
    assert.equal(restarted.count, 1, "只应重启一次");
    const recovered = await waitFor(
      async () => {
        const log = readLog(fixture.logFile);
        return { ok: countEvents(log, "engine_recovered_after_restart") >= 1, recovered: countEvents(log, "engine_recovered_after_restart") };
      },
      { ms: 40000, step: 200 },
    );
    assert.equal(recovered.ok, true, `重启后未记 engine_recovered_after_restart（日志：${readLog(fixture.logFile).slice(-1500)}）`);
    const logAfterRestart = readLog(fixture.logFile);
    assert.match(logAfterRestart, /\|engine_unresponsive_restart\|.*pid=\d+/, "日志里要有旧 pid");
    assert.equal(countEvents(logAfterRestart, "engine_recovered_after_restart"), 1, "重启后要记 recovered");

    // 新进程 = 未 mute 的假引擎 → 引擎回到 idle，pid 变了
    const healed = await waitFor(
      async () => {
        const body = await healthOf(port);
        const pid = body?.pi?.pid;
        return { ok: Number.isInteger(pid) && pid !== pid0 && body?.pi?.state === "idle", pid, state: body?.pi?.state };
      },
      { ms: 30000, step: 200 },
    );
    assert.equal(healed.ok, true, `引擎未自愈：pid=${healed.pid} state=${healed.state}（旧 pid=${pid0}）`);
    enginePids.add(healed.pid);

    // 页面拿到新 pid 的 bridge_state（不用等下一次状态变化）
    const stateFrame = await waitFor(
      async () => {
        const frame = [...sse.frames].reverse().find((f) => f?.type === "bridge_state" && Number.isInteger(f?.pi?.pid));
        return { ok: frame?.pi?.pid === healed.pid, pid: frame?.pi?.pid };
      },
      { ms: 15000, step: 100 },
    );
    assert.equal(stateFrame.ok, true, `SSE 未收到新 pid 的 bridge_state（收到 pid=${stateFrame.pid}，期望 ${healed.pid}）`);

    // #86：桥在判定那一刻把结论原样播给页面（事件驱动，不是定时帧）
    const stalled = sse.frames.find((f) => f?.type === "engine_health" && f?.verdict === "stalled");
    assert.ok(stalled, `SSE 未收到 engine_health/stalled（帧：${JSON.stringify(sse.frames.filter((f) => f?.type === "engine_health"))}）`);
    assert.equal(stalled.pid, pid0, "stalled 帧要带被重启的旧 pid");
    assert.equal(typeof stalled.silentMs, "number", `stalled.silentMs 应为数：${JSON.stringify(stalled)}`);
    assert.ok(typeof stalled.state === "string" && stalled.state.length > 0, `stalled.state 应为判活那一刻的状态字符串：${JSON.stringify(stalled)}`);
    assert.equal(typeof stalled.at, "number", "stalled.at 应为 ms 时间戳");
    const recoveredFrame = sse.frames.find((f) => f?.type === "engine_health" && f?.verdict === "recovered");
    assert.ok(recoveredFrame, "SSE 未收到 engine_health/recovered");
    assert.equal(recoveredFrame.pid, healed.pid, "recovered 帧要带新 pid");
    const healthAfter = (await healthOf(port))?.engines?.[0];
    assert.ok(healthAfter?.pending === 0 || Number.isInteger(healthAfter?.pending), `pending 应为整数：${JSON.stringify(healthAfter)}`);
    assert.ok(healthAfter.lastActivityAt > 0 && healthAfter.silentMs < 10000, `新引擎的活动应新鲜：${JSON.stringify(healthAfter)}`);

    // 恢复后的引擎能真的答话：/api/models 有表（表非空 = 引擎在回应 get_available_models）
    const models = await (await fetch(`http://127.0.0.1:${port}/api/models`, { cache: "no-store" })).json();
    assert.equal(models?.stale, false, `模型表应已就绪：${JSON.stringify(models)}`);
    assert.ok((models?.models?.length ?? 0) >= 1, `模型表应非空：${JSON.stringify(models)}`);

    // 不轮询：再等 3s，重启计数不涨；健康引擎上的新连接只 log engine_probe_ok
    await sleep(3000);
    assert.equal(countEvents(readLog(fixture.logFile), "engine_unresponsive_restart"), 1, "不该有第二次重启（不做定时轮询）");
    sse.close();
    sse = null;
    sse2 = openSse(port);
    const probeOk = await waitFor(async () => ({ ok: countEvents(readLog(fixture.logFile), "engine_probe_ok") >= 1 }), { ms: 15000, step: 100 });
    assert.equal(probeOk.ok, true, "健康引擎上的连接应探活成功（engine_probe_ok）");
    assert.equal(countEvents(readLog(fixture.logFile), "engine_unresponsive_restart"), 1, "健康引擎绝不能被探活误杀");
  } finally {
    try {
      sse?.close();
    } catch {}
    try {
      sse2?.close();
    } catch {}
    const live = await healthOf(bridge?.port);
    for (const engine of live?.engines ?? []) if (Number.isInteger(engine?.piPid)) enginePids.add(engine.piPid);
    if (Number.isInteger(live?.pi?.pid)) enginePids.add(live.pi.pid);
    await stopBridge(bridge?.child);
    for (const pid of enginePids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await cleanupFixture(fixture);
  }
});

test("刚吐过 stdout 的引擎不探活（默认活动窗口）：连接不制造无意义 get_state", async (t) => {
  const fixture = fixtureWithSharedEngine();
  let bridge = null;
  let sse = null;
  const enginePids = new Set();
  try {
    bridge = await startBridge(fixture, { portBase: 8180, env: { FAKE_CONTROL: fixture.controlFile, FAKE_LOG: fixture.fakeLog } });
    assert.equal(bridge.ready.ok, true, `桥未就绪：${bridge.stderr()}`);
    const first = await healthOf(bridge.port);
    if (Number.isInteger(first?.pi?.pid)) enginePids.add(first.pi.pid);

    sse = openSse(bridge.port);
    const skipped = await waitFor(async () => ({ ok: countEvents(readLog(fixture.logFile), "engine_probe_skipped_active") >= 1 }), { ms: 10000, step: 100 });
    assert.equal(skipped.ok, true, `最近有 stdout 的引擎不该被探活（日志：${readLog(fixture.logFile).slice(-800)}）`);
    await sleep(1500);
    assert.equal(countEvents(readLog(fixture.logFile), "engine_unresponsive_restart"), 0, "不得误杀健康引擎");
    assert.equal(countEvents(readLog(fixture.logFile), "engine_probe_ok"), 0, "跳过时不该发 get_state");
    const after = await healthOf(bridge.port);
    assert.equal(after?.pi?.pid, first?.pi?.pid, "pid 不变（没重启）");
  } finally {
    try {
      sse?.close();
    } catch {}
    const live = await healthOf(bridge?.port);
    for (const engine of live?.engines ?? []) if (Number.isInteger(engine?.piPid)) enginePids.add(engine.piPid);
    if (Number.isInteger(live?.pi?.pid)) enginePids.add(live.pi.pid);
    await stopBridge(bridge?.child);
    for (const pid of enginePids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await cleanupFixture(fixture);
  }
});
