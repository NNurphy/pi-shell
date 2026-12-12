// pi-shell · SSE 看门狗（PLAN §2 #71 B1）
//
// 事故（2026-12-11）：机器睡眠恢复后 pi 子进程管道已断，但桥里引擎还是 streaming 并被 pin，
// 页面永远等不到输出 —— 因为「SSE 连接还开着」不等于「引擎还活着」。连接不断、帧不来，
// 前端没有任何超时判据，用户只能干等。
//
// 口径：**只看本列状态 + 数据帧间隔**，不看连接状态。
//   · streaming 且 45s（STREAM_IDLE_MS）内没有**任何数据帧** → 引擎无响应（可能刚从睡眠恢复）；
//   · 「数据帧」= 会改变会话内容/引擎运行的帧；控制帧（bridge_state / resume / turn_changes …）
//     和 SSE 注释心跳（`: ping`，EventSource 根本不透出）都不算 —— 否则桥一直发状态帧就能
//     把「引擎假活」永远盖住。
//   · 恢复尝试有冷却（RECOVER_COOLDOWN_MS），不刷屏、不狂重连；冷却过后仍无帧 → 允许再试一次
//     （桥侧探活有自己的 60s 活动窗口，第一次探可能被判「刚吐过 stdout」，需要再来一次）。
//
// 本模块是纯函数/可注入时钟（不碰 DOM、不碰 fetch），单测见 bridge/test/web-watchdog.test.mjs。

/** streaming 静默多久算「引擎无响应」（毫秒） */
export const STREAM_IDLE_MS = 45000;

/** 两次自动恢复尝试之间的最小间隔（毫秒） */
export const RECOVER_COOLDOWN_MS = 30000;

/**
 * 控制帧：桥在「引擎什么都没干」时也会发（连接快照、重连回放、扩展 UI 请求、迟到回执对账…）。
 * 它们能到达只能证明「桥 → 浏览器」这段活着，**不能**证明「pi 子进程 → 桥」这段活着，
 * 所以一律不算数据帧。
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
 * 纯判据：现在这一列算不算「静默超时」。
 * @returns {{since:number, silentMs:number, silent:boolean, threshold:number}}
 */
export function evaluateSilence({ streaming, lastDataAt, streamStartedAt, now, idleMs = STREAM_IDLE_MS } = {}) {
  const since = silenceSince({ lastDataAt, streamStartedAt });
  const threshold = idleMs;
  if (!streaming || !since) return { since, silentMs: 0, silent: false, threshold };
  const silentMs = Math.max(0, Number(now) - since);
  return { since, silentMs, silent: silentMs >= threshold, threshold };
}

/**
 * 看门狗：记忆「最近一次数据帧」与「上次恢复尝试」，给出「该不该现在恢复」。
 * 时钟可注入（now），因此单测不需要真等 45 秒。
 */
export function createWatchdog({ idleMs = STREAM_IDLE_MS, cooldownMs = RECOVER_COOLDOWN_MS, now = () => Date.now() } = {}) {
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
    /** 判据 + 冷却：due=true 时才该真的触发恢复 */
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
    /** 记一次「已经触发恢复」 */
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
