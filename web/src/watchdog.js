// pi-shell · SSE 看门狗（PLAN §2 #71 B1 → #86 收窄为「传输层看门狗」）
//
// 事故（2026-12-11）：机器睡眠恢复后 pi 子进程管道已断，但桥里 state 还是 streaming，
// 页面永远等不到输出 —— 「SSE 连接还开着」不等于「引擎还活着」。
//
// 事故（2026-12-12）：会话 AI 明明还在输出，页面底部却提示「引擎仍未响应：请用托盘重启」。
// 实证 logs/bridge.log：前端 45s 无帧 → 重连 → 桥侧 `engine_probe_skipped_active
// state=streaming lastActivitySource=record:message_update`（引擎明明在吐 message_update，
// 桥判对了、不重启），可前端自己又贴了一条「请重启」—— 因为前端把「这条 SSE 没收到帧」
// 当成了「引擎死了」。
//
// 分工（2026-12-12 Murphy 定）：**引擎死活只由桥判定，前端顶多做翻译，绝不自己加判断**。
//   · 本模块只回答一个问题：**这条 SSE 是不是该重连了**（传输层事实）；
//   · 「引擎卡住 / 已恢复 / 恢复失败」由桥用事件帧 `engine_health` 直接说，前端转述；
//   · 本列 state / silentMs / pending 来自页面本来就在做的 2s `/api/health` 轮询
//     （响应里每列一行，桥已经把事实给全了）→ **零新增请求、零新增周期操作**。
//
// 判据（三个分支，全部用桥给的事实）：
//   1) 本列 state=streaming 且桥侧 silentMs < 90s（引擎在干活）且这条 SSE 静默 > 45s
//      → 传输断了，该重连（mode="reconnect"）；
//   2) 本列 state=streaming 且桥侧 silentMs >= 90s → 不是传输问题，交给桥
//      （重连会触发桥的探活/重启，桥自己下结论，前端只显示「引擎可能卡住，正在自动恢复…」）；
//   3) 本列非 streaming → 这一轮结束了，「没帧」是应该的，什么都不做。
//
// 本模块是纯函数/可注入时钟（不碰 DOM、不碰 fetch），单测见 bridge/test/web-watchdog.test.mjs。

/** SSE 静默多久算「这条连接该重连了」（毫秒）—— 只说明传输，不说明引擎 */
export const STREAM_SUSPECT_MS = 45000;

/** 向后兼容的旧名（既有单测/证据脚本按它取默认阈值） */
export const STREAM_IDLE_MS = STREAM_SUSPECT_MS;

/**
 * 桥侧「引擎最近活动」距今多久算「引擎真的没动」（毫秒）。
 * 到了这条线，就不是传输问题而是引擎侧的事 —— 交给桥（探活/重启/广播 engine_health）。
 * 比 SSE 静默阈值宽一倍：长工具执行时桥侧活动也会停顿，宁可晚一点交给桥，也不谎报。
 */
export const BRIDGE_SILENT_MS = 90000;

/** 两次自动动作（重连 / 交给桥）之间的最小间隔（毫秒）：不刷屏、不狂重连 */
export const RECOVER_COOLDOWN_MS = 30000;

/**
 * 控制帧：桥在「引擎什么都没干」时也会发（连接快照、重连回放、扩展 UI 请求、迟到回执对账、
 * 引擎健康结论…）。它们能到达只能证明「桥 → 浏览器」这段活着，**不能**证明「pi 子进程 → 桥」
 * 这段活着，所以一律不算数据帧。`engine_health` 是桥的**结论**而不是引擎的输出，同样不算。
 */
export const CONTROL_FRAME_TYPES = new Set([
  "resume",
  "bridge_state",
  "session_attached",
  "session_attach_failed",
  "turn_changes",
  "resync",
  "extension_ui_request",
  "rpc_reconciled",
  "engine_health",
]);

/** 这一帧算「数据帧」吗？（未知类型按数据帧处理：宁可提前消除警报，也不谎报引擎死） */
export function isDataFrame(frame) {
  if (!frame || typeof frame !== "object") return false;
  if (typeof frame.type !== "string" || !frame.type) return false;
  return !CONTROL_FRAME_TYPES.has(frame.type);
}

/**
 * 静默起点：最近一次数据帧 与 本轮 streaming 开始时间 取较晚者。
 * （回合刚开始还没吐字时，起点就是 streamStartedAt，不会立刻被判静默。）
 */
export function silenceSince({ lastDataAt, streamStartedAt } = {}) {
  const data = Number(lastDataAt) || 0;
  const started = Number(streamStartedAt) || 0;
  return Math.max(data, started);
}

/**
 * 纯判据：这条连接本地静默多久（不做任何引擎侧推断）。
 * @returns {{since:number, silentMs:number, silent:boolean, threshold:number}}
 */
export function evaluateSilence({ streaming, lastDataAt, streamStartedAt, now, idleMs = STREAM_SUSPECT_MS } = {}) {
  const since = silenceSince({ lastDataAt, streamStartedAt });
  const threshold = idleMs;
  if (!streaming || !since) return { since, silentMs: 0, silent: false, threshold };
  const silentMs = Math.max(0, Number(now) - since);
  return { since, silentMs, silent: silentMs >= threshold, threshold };
}

/**
 * #86 唯一判据（纯函数）：这条 SSE 是不是该重连了？
 * 输入全部是桥给的事实 + 本地帧间隔，不做因果推断。
 *
 * @param {{streamingFromHealth?: boolean, bridgeSilentMs?: number|null, sseSilentMs?: number,
 *          sseSilentThresholdMs?: number, bridgeSilentThresholdMs?: number}} args
 * @returns {{mode:"reconnect"|"bridge"|"none", needReconnect:boolean, reason:string,
 *            sseSilentMs:number, bridgeSilentMs:number|null}}
 *   mode="reconnect" → 传输断了，重连（文案：「连接中断，正在重连…」，不提引擎）；
 *   mode="bridge"    → 交给桥（文案：「引擎可能卡住，正在自动恢复…」，重连只是给桥探活的机会）；
 *   mode="none"      → 这一轮结束了/还很安静/拿不到桥的事实 → 什么都不做。
 */
export function evaluateTransport({
  streamingFromHealth,
  bridgeSilentMs,
  sseSilentMs,
  sseSilentThresholdMs = STREAM_SUSPECT_MS,
  bridgeSilentThresholdMs = BRIDGE_SILENT_MS,
} = {}) {
  const sse = Math.max(0, Number(sseSilentMs) || 0);
  const bridge = bridgeSilentMs == null ? null : Number(bridgeSilentMs);
  const out = { mode: "none", needReconnect: false, reason: "not-streaming", sseSilentMs: sse, bridgeSilentMs: bridge };
  // 分支 3：这一轮本来就不该有帧（idle / settled / 还没开始 → 不动）
  if (streamingFromHealth !== true) return out;
  // 桥的事实缺失（引擎行还没到 / 字段未升级）→ 不猜，什么都不做
  if (!Number.isFinite(bridge)) return { ...out, reason: "bridge-unknown" };
  // 分支 2：桥说引擎 90s 没动 → 不是传输问题，交给桥（探活/重启/广播 engine_health）
  if (bridge >= Number(bridgeSilentThresholdMs)) return { ...out, mode: "bridge", reason: "bridge-silent" };
  // 分支 1：引擎在干活（桥侧活动新鲜）但这条 SSE 静默 → 传输断了，重连
  if (sse > Number(sseSilentThresholdMs)) return { ...out, mode: "reconnect", needReconnect: true, reason: "sse-silent" };
  return { ...out, reason: "quiet" };
}

/**
 * 看门狗时钟：记忆「最近一次数据帧」与「上次动作」，给出「现在能不能动作」（冷却）。
 * 时钟可注入（now），因此单测不需要真等 45 秒。
 */
export function createWatchdog({ idleMs = STREAM_SUSPECT_MS, cooldownMs = RECOVER_COOLDOWN_MS, now = () => Date.now() } = {}) {
  let lastDataAt = 0;
  let lastFireAt = null;
  let fires = 0;
  return {
    idleMs,
    cooldownMs,
    /** 收到一帧数据 → 重置静默计时 */
    noteData(at = now()) {
      lastDataAt = Number(at) || 0;
    },
    /** 连接重建/用户主动恢复 → 从这一刻重新计时（不算数据帧） */
    restartClock(at = now()) {
      lastDataAt = Number(at) || 0;
    },
    /** 判据 + 冷却：silent=本地静默超阈值；due=冷却允许，可以动手 */
    evaluate({ streaming, streamStartedAt, at = now() } = {}) {
      const base = evaluateSilence({ streaming, lastDataAt, streamStartedAt, now: at, idleMs });
      const coolLeft = lastFireAt == null ? 0 : Math.max(0, cooldownMs - (at - lastFireAt));
      return {
        ...base,
        due: base.silent && coolLeft === 0,
        cooldownLeftMs: coolLeft,
        lastFireAt,
        fires,
      };
    },
    /** 记一次「已经动作」 */
    markFired(at = now()) {
      lastFireAt = Number(at) || 0;
      fires += 1;
      return lastFireAt;
    },
    state() {
      return { lastDataAt, lastFireAt, fires, idleMs, cooldownMs };
    },
  };
}
