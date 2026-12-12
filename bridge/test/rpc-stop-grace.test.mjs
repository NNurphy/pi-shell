// #68 停机宽限（stop）：关 stdin → grace 内自己退就不发任何信号 → 到期 SIGTERM → 2s → SIGKILL
//
// 背景（pi 1.8+ RPC 语义）：收到 SIGTERM / stdin EOF 后先把手里的活干完（会话落盘、token 刷新）再退出；
// 旧 stop() 是「立刻 SIGTERM → 2s → SIGKILL」，Windows 上 kill 连 SIGTERM 都不给机会（TerminateProcess）。
// 本用例全部用假子进程（不真 spawn pi、不 sleep(8000)）：注入 30–100ms 的 stopGraceMs。
import test from "node:test";
import assert from "node:assert/strict";
import { PiRpc, STOP_GRACE_MS, parseStopGraceMs } from "../src/rpc.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KILL_GRACE_MS = 2000; // 与 rpc.mjs 的常量一致（不导出，按契约写死）

/** 假子进程：记录 stdin.end() 与 kill 信号，close 由用例手动 emit */
function makeFakeChild() {
  const kills = [];
  const handlers = new Map();
  const child = {
    pid: 4321,
    stdin: {
      writable: true,
      ended: 0,
      write() {
        return true;
      },
      end() {
        this.ended += 1;
      },
      once() {},
      on() {},
    },
    stdout: { on() {}, setEncoding() {} },
    stderr: { on() {}, setEncoding() {} },
    on() {},
    once(evt, cb) {
      const list = handlers.get(evt) ?? [];
      list.push(cb);
      handlers.set(evt, list);
    },
    kill(sig) {
      kills.push(sig);
      return true;
    },
  };
  const emit = (evt) => {
    const list = handlers.get(evt) ?? [];
    handlers.delete(evt);
    for (const cb of list) cb();
  };
  return { child, kills, emit };
}

function makeRpc(overrides = {}) {
  const logs = [];
  const rpc = new PiRpc({
    cliPath: "C:/fake/cli.js",
    agentDir: "C:/fake/agent",
    installDir: "C:/fake/install",
    workspaceCwd: "C:/fake",
    log: (level, event, fields) => logs.push({ level, event, fields: fields ?? {} }),
    ...overrides,
  });
  const fake = makeFakeChild();
  rpc.child = fake.child;
  rpc.childPid = fake.child.pid;
  return { rpc, logs, ...fake };
}

test("T1：stop() 先关 stdin，grace 到期前不发任何信号", async () => {
  const { rpc, logs, child, kills, emit } = makeRpc({ stopGraceMs: 200 });
  const p = rpc.stop("test-t1");

  assert.equal(child.stdin.ended, 1, "stop() 必须先 end(stdin)，让 pi 自己收尾");
  assert.deepEqual(kills, [], "grace 内不得 kill");
  assert.ok(logs.some((l) => l.event === "pi_stop_stdin_closed" && l.fields.pid === 4321));

  await sleep(60);
  assert.deepEqual(kills, [], "grace 未到期前不得 SIGTERM");
  emit("close"); // 让 stop 收尾
  await p;
});

test("T2：grace 到期 → SIGTERM；再过 KILL_GRACE_MS 仍不 close → SIGKILL（顺序与次数）", async () => {
  const { rpc, logs, kills, emit } = makeRpc({ stopGraceMs: 30 });
  const p = rpc.stop("test-t2");

  await sleep(80); // > grace(30)，< grace+KILL_GRACE_MS
  assert.deepEqual(kills, ["SIGTERM"], "grace 到期只发 SIGTERM");
  const sigtermLog = logs.find((l) => l.event === "pi_stop_sigterm");
  assert.ok(sigtermLog, "必须记 pi_stop_sigterm");
  assert.equal(sigtermLog.fields.graceMs, 30);

  await sleep(KILL_GRACE_MS + 120); // 总计 > 30 + 2000
  assert.deepEqual(kills, ["SIGTERM", "SIGKILL"], "SIGTERM 后 2s 仍活着才 SIGKILL（各一次）");

  emit("close");
  await p;
});

test("T3：close 在 grace 内到达 → 立即 resolve，之后不再发 SIGTERM/SIGKILL", async () => {
  const { rpc, kills, emit } = makeRpc({ stopGraceMs: 120 });
  const p = rpc.stop("test-t3");
  await sleep(5);
  emit("close");
  await p; // 不等 grace 到期就返回

  await sleep(160); // 跨过 grace 窗口，确认定时器已清
  assert.deepEqual(kills, [], "已经自己退了，不得再补信号");
});

test("T4：parseStopGraceMs —— 正整数用之；空/非法/≤0 回退 8000 且非法值有 warn", () => {
  const logs = [];
  const log = (level, event, fields) => logs.push({ level, event, fields: fields ?? {} });

  assert.equal(STOP_GRACE_MS, 8000);
  assert.equal(parseStopGraceMs("5000", log), 5000);
  assert.equal(parseStopGraceMs(" 120 ", log), 120);
  assert.deepEqual(logs, [], "合法值不得记 warn（含首尾空白）");

  for (const raw of ["", undefined, null, "abc", "0", "-1", "1.5", "12ms"]) {
    assert.equal(parseStopGraceMs(raw, log), 8000, `${JSON.stringify(raw)} 应回退默认`);
  }
  // 空值属于「没配」：不 warn；其余非法值逐个 warn
  const warned = logs.filter((l) => l.event === "pi_stop_grace_invalid");
  assert.deepEqual(
    warned.map((l) => l.fields.raw),
    ["abc", "0", "-1", "1.5", "12ms"],
  );
  assert.ok(warned.every((l) => l.fields.fallbackMs === 8000 && l.level === "warn"));
  // 不传 log 也不能炸
  assert.equal(parseStopGraceMs("nope"), 8000);
});

test("T4b：构造参数 stopGraceMs 非法 → 回退 STOP_GRACE_MS（不因 NaN/负数把宽限变成 0）", () => {
  for (const bad of [undefined, null, 0, -5, Number.NaN, "7000"]) {
    assert.equal(makeRpc({ stopGraceMs: bad }).rpc.stopGraceMs, STOP_GRACE_MS);
  }
  assert.equal(makeRpc({ stopGraceMs: 1234 }).rpc.stopGraceMs, 1234);
});

// T5 回归：_killChild（握手超时/崩溃/crash-limit 路径）仍是「立即 SIGTERM」，不等待宽限。
// SIGTERM 后 2s → SIGKILL 的完整时序由 T2 覆盖（同一条 KILL_GRACE_MS 路径）；这里只钉「立即」。
test("T5：_killChild 立刻 SIGTERM（失败路径不享受停机宽限）", () => {
  const { rpc, logs, kills } = makeRpc();
  rpc._killChild("handshake-error");
  assert.deepEqual(kills, ["SIGTERM"]);
  assert.ok(logs.some((l) => l.event === "pi_kill_sigterm" && l.fields.reason === "handshake-error"));
});
