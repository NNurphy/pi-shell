// pi-shell bridge · 接管连发合并（attach-coalesce）
//
// 事故（2026-11-30）：一次用户操作让同一引擎连收 3 次 POST /api/session/open
// （09:26:26.231 / .808 / 27.703，目标 3 条不同会话）→ 3 次 `switch_session` 在 pi 侧**串行**执行，
// 每次 4–6s（与会话大小基本无关）→ 最后一次的 `session_attached ms=11452` 里装的是排队时间。
// 前两次的结果按 token 被丢弃，**但 RPC 已经发出去、必须等它跑完** —— 白等的 10s 就是这里来的。
//
// 为什么令牌（attachToken）不够：它只丢弃**结果**，拦不住**已经发出的切换**。要省时间必须在
// 「发出 switch_session」之前就合并。
//
// 策略（每个引擎一份状态）：
//   - `pending`（最新者胜）：当前还没有切换在飞时，登记本次目标，等一个很短的沉降窗口
//     （settleMs，默认 120ms）把同一动作的连发收齐，再只派发**一次**切换；
//   - `inFlight`：切换在飞期间到达的 open 一律并入 `pending`（不留队列、不排队等 RPC 超时）；
//   - 在飞结束后：`pending` 与已落地会话相同 → 直接复用（0 次额外切换）；不同 → 立刻再派发一次。
//   - 被顶替的请求由调用方立即回 200 `attach:"superseded"`（HTTP 不挂住，内容走文件直读），
//     最终落地会话由 SSE `session_attached` 广播给前端。
//   - `flush(engine)`：把还在沉降窗口里的目标**立刻**派发并等它落定。调用方是「会排在 pi 串行队列里
//     的前台命令」（目前是 prompt）—— 否则 120ms 沉降窗口期间发出的 prompt 会落到**旧会话**上，
//     紧接着那次切换又把它 resetStream 掉（bgUi A8 的孤儿接管就是这么红起来的）。
//
// 关于 settleMs（为什么不是「固定延迟偷懒」）：单次 open 的 HTTP 响应**完全不经过这里**
// （读文件先回，接管是后台动作），沉降窗口只推迟「派发切换」这一拍，代价是接管完成时间
// +settleMs（默认 120ms，可与 PI_SHELL_ATTACH_SETTLE_MS 调，设 0 = 严格 leading-edge）。
// 没有它，「连发 3 次 → 只切 1 次」在物理上不成立：第 1 次必须等一等才知道后面还有没有来。
export const DEFAULT_SETTLE_MS = 120;
export const MAX_SETTLE_MS = 200; // 超过这个数会把「单次打开不变慢」（误差 200ms）吃掉

/** Windows 下路径大小写/分隔符不敏感（与 index.mjs 的 samePath 同口径） */
function samePath(a, b) {
  if (!a || !b) return false;
  if (process.platform !== "win32") return a === b;
  return String(a).replace(/\//g, "\\").toLowerCase() === String(b).replace(/\//g, "\\").toLowerCase();
}

/** 从环境读沉降窗口（非法值/缺省回落到 120；0 = 关闭沉降；超过上限按上限截断并记 warn） */
export function resolveSettleMs(raw, { log = null } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) return DEFAULT_SETTLE_MS;
  const n = Number.parseInt(text, 10);
  if (!Number.isInteger(n) || n < 0) return DEFAULT_SETTLE_MS;
  if (n <= MAX_SETTLE_MS) return n;
  log?.("warn", "attach_settle_clamped", { raw: text, used: MAX_SETTLE_MS, max: MAX_SETTLE_MS });
  return MAX_SETTLE_MS;
}

/**
 * 每个引擎的接管协调器：保证「同一时刻只有一次 switch_session 在飞」，并把连发合并成一次。
 *
 * 用法（index.mjs）：
 *   const decision = coordinator.open(engine, sessionPath);
 *   // decision.action === "active"     → 本次请求派发这次切换（响应沿用今天的 attach:"pending"）
 *   // decision.action === "superseded" → 已并入别人那一次（响应 attach:"superseded"）
 *   coordinator.idle(engine) // 没有在飞/排队 → 可以走「已附着同一会话」的快路径
 */
export class SessionOpenCoordinator {
  /**
   * @param {object} opts
   * @param {(engine:object, sessionPath:string)=>Promise<{landed?:string|null}|void>} opts.runAttach
   *        实际执行一次的切换（index.mjs 的 attachSession）；返回值里的 landed = 落地会话文件
   * @param {number} [opts.settleMs] 沉降窗口（毫秒；0 = 立即派发）
   * @param {Function} [opts.log]
   * @param {()=>number} [opts.now]
   */
  constructor({ runAttach, settleMs = DEFAULT_SETTLE_MS, log = () => {}, now = Date.now, onDrop = null } = {}) {
    this.runAttach = runAttach;
    this.onDrop = onDrop;
    this.settleMs = Number.isFinite(settleMs) && settleMs >= 0 ? settleMs : DEFAULT_SETTLE_MS;
    this.log = log;
    this.now = now;
    this._engines = new Map(); // engine → 状态（forget 时删；引擎被回收必须 forget，否则 pending 泄漏）
  }

  /** 该引擎此刻可以走「已附着同一会话」快路径吗（没有在飞、没有排队、没有待派发的沉降计时器） */
  idle(engine) {
    const st = this._engines.get(engine);
    if (!st) return true;
    return !st.inFlight && !st.pending && !st.timer;
  }

  /** 观察用（单测 / 诊断）：切换派发次数、在飞目标、排队目标 */
  stats(engine) {
    const st = this._engines.get(engine);
    if (!st) return { switches: 0, inFlight: null, pending: null, armed: false, lastDoneAt: 0 };
    return {
      switches: st.switches,
      inFlight: st.inFlight ? st.inFlight.path : null,
      pending: st.pending ? st.pending.path : null,
      armed: !!st.timer,
      lastDoneAt: st.lastDoneAt,
    };
  }

  /**
   * 登记一次 open（必须在「读文件 + 预检」之后调用：那些步骤不改引擎状态）。
   * @returns {{action:"active"|"superseded", reason:string, target:string|undefined, queued:boolean}}
   *   - active：调用方就是这次切换的主人（等沉降窗口结束 → 派发）；
   *   - superseded：已并入在飞/排队的那一次（调用方立即回 200 superseded，不等结果）。
   */
  open(engine, sessionPath) {
    const st = this._state(engine);
    const at = this.now();

    if (st.inFlight) {
      // 在飞期间的 open：只更新「最新者胜」的目标，绝不排第二个 switch_session 去 pi 里排队
      const same = samePath(st.inFlight.path, sessionPath);
      if (same && !st.pending) {
        this.log("info", "session_open_coalesced", { engine: engine.id, file: sessionPath, into: "in-flight", file2: st.inFlight.path });
        return { action: "superseded", reason: "in-flight-same", target: st.inFlight.path, queued: false };
      }
      const replaced = st.pending ? st.pending.path : null;
      st.pending = { path: sessionPath, at };
      this.log("info", "session_open_coalesced", { engine: engine.id, file: sessionPath, into: "pending", inFlight: st.inFlight.path, replaced });
      return { action: "superseded", reason: "in-flight", target: st.inFlight.path, queued: true };
    }

    if (st.pending) {
      // 已有一个排队目标（正等沉降窗口派发）：最新者胜，同路径保留原样
      const prev = st.pending.path;
      if (!samePath(prev, sessionPath)) st.pending = { path: sessionPath, at };
      this._arm(engine, st);
      this.log("info", "session_open_coalesced", { engine: engine.id, file: sessionPath, into: "queued", replaced: prev });
      return { action: "superseded", reason: "queued", target: st.pending.path, queued: true };
    }

    st.pending = { path: sessionPath, at };
    this._arm(engine, st);
    return { action: "active", reason: "fresh", target: sessionPath, queued: true };
  }

  /**
   * 等这台引擎的接管落定（有排队目标时**跳过剩余沉降窗口立刻派发**）。
   * 用途：任何会被 pi 串行执行的「作用于当前会话」的命令（prompt）必须在切换之后发出，
   * 否则会落到旧会话、并被随后的 resetStream 抹掉。空闲时是零成本的（同步返回）。
   * @returns {Promise<{ok:boolean, waitedMs:number}>} ok=false 只在超时（不静默假装落定）
   */
  async flush(engine, { timeoutMs = 30000 } = {}) {
    const st = this._engines.get(engine);
    if (!st) return { ok: true, waitedMs: 0 };
    if (st.pending && !st.inFlight) {
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      this.log("info", "session_open_flush", { engine: engine.id, file: st.pending.path, settleSkipped: true });
      this._dispatch(engine, st);
    }
    if (!st.inFlight && !st.pending) return { ok: true, waitedMs: 0 };
    const t0 = this.now();
    const settled = await new Promise((resolve) => {
      const waiter = { resolve };
      st.waiters.push(waiter);
      const timer = setTimeout(() => {
        const idx = st.waiters.indexOf(waiter);
        if (idx >= 0) st.waiters.splice(idx, 1);
        resolve(false);
      }, Math.max(0, timeoutMs));
      if (typeof timer.unref === "function") timer.unref();
      waiter.timer = timer;
    });
    const waitedMs = this.now() - t0;
    if (!settled) this.log("warn", "session_open_flush_timeout", { engine: engine.id, waitedMs, timeoutMs });
    return { ok: settled, waitedMs };
  }

  /** 引擎要重启/换会话/被回收：丢掉排队目标与计时器（在飞的由调用方自己取消） */
  reset(engine, reason = "reset") {
    const st = this._engines.get(engine);
    if (!st) return false;
    let dropped = null;
    if (st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }
    if (st.pending) {
      dropped = st.pending.path;
      st.pending = null;
    }
    if (dropped) {
      this.log("info", "session_open_coalesce_dropped", { engine: engine?.id ?? null, file: dropped, reason });
      this.onDrop?.(engine, dropped, reason);
    }
    this._notifySettled(st); // 排队目标被作废 = 不会再有切换，等它的人可以走了
    return !!dropped;
  }

  /** 引擎已从池里移除：连状态一起丢掉（防 pending/计时器泄漏） */
  forget(engine) {
    const st = this._engines.get(engine);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    this._engines.delete(engine);
    this._notifySettled(st, { force: true }); // 引擎都没了：等落定的人不能挂住（ok 语义由调用方决定）
  }

  /** flush() 的唤醒点：只有在「没有在飞、也没有排队」时才放行（force = 这条状态已作废，别等） */
  _notifySettled(st, { force = false } = {}) {
    if (!st || !st.waiters?.length) return;
    if (!force && (st.inFlight || st.pending)) return;
    const waiters = st.waiters.splice(0, st.waiters.length);
    for (const w of waiters) {
      if (w.timer) clearTimeout(w.timer);
      w.resolve(true);
    }
  }

  _state(engine) {
    let st = this._engines.get(engine);
    if (!st) {
      st = { inFlight: null, pending: null, timer: null, switches: 0, lastDoneAt: 0, waiters: [] };
      this._engines.set(engine, st);
    }
    return st;
  }

  /** 沉降窗口：每次新的 open 都重置计时（同一动作的连发因此落到一次派发上） */
  _arm(engine, st) {
    if (st.timer) clearTimeout(st.timer);
    if (this.settleMs <= 0) {
      this._dispatch(engine, st);
      return;
    }
    const timer = setTimeout(() => {
      if (st.timer !== timer) return; // 已被更新的一次重置取代
      st.timer = null;
      this._dispatch(engine, st);
    }, this.settleMs);
    if (typeof timer.unref === "function") timer.unref(); // 桥是长驻进程；不要让计时器拖住退出
    st.timer = timer;
  }

  _dispatch(engine, st) {
    if (st.inFlight) return; // 只允许一次在飞（pi 侧本来就是串行的，多发的只会排队）
    const target = st.pending ? st.pending.path : null;
    if (!target) return;
    if (engine.extra?.restarting) {
      st.pending = null;
      this.log("info", "session_open_coalesce_dropped", { engine: engine.id, file: target, reason: "restarting" });
      this.onDrop?.(engine, target, "restarting");
      return;
    }
    const waitedMs = this.now() - (st.pending.at ?? this.now());
    st.pending = null;
    st.inFlight = { path: target, startedAt: this.now() };
    st.switches += 1;
    let landed = null;
    Promise.resolve()
      .then(() => this.runAttach(engine, target))
      .then((result) => {
        landed = result && typeof result === "object" ? result.landed ?? null : null;
      })
      .catch((err) => {
        this.log("warn", "session_open_dispatch_failed", { engine: engine.id, file: target, reason: err?.message });
      })
      .finally(() => {
        st.inFlight = null;
        st.lastDoneAt = this.now();
        if (st.pending) {
          const next = st.pending.path;
          if (samePath(next, landed)) {
            // 在飞的那一次已经落到了排队的同一条会话：不再切换
            st.pending = null;
            this.log("info", "session_open_coalesce_reused", { engine: engine.id, file: next, switches: st.switches });
          } else {
            this._dispatch(engine, st); // 不同：立刻（不再等沉降）切到最后一次请求的目标
          }
        }
        this._notifySettled(st);
      });
    this.log("info", "session_open_dispatch", { engine: engine.id, file: target, waitedMs, switches: st.switches });
  }
}