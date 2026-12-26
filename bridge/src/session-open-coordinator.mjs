// pi-shell bridge · per-engine session open coalescer (latest-wins settle + single in-flight switch)
export const DEFAULT_SETTLE_MS = 120;
export const MAX_SETTLE_MS = 200;

function samePath(a, b) {
  if (!a || !b) return false;
  if (process.platform !== "win32") return a === b;
  return String(a).replace(/\//g, "\\").toLowerCase() === String(b).replace(/\//g, "\\").toLowerCase();
}

export function resolveSettleMs(raw, { log = null } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) return DEFAULT_SETTLE_MS;
  const n = Number.parseInt(text, 10);
  if (!Number.isInteger(n) || n < 0) return DEFAULT_SETTLE_MS;
  if (n <= MAX_SETTLE_MS) return n;
  log?.("warn", "attach_settle_clamped", { raw: text, used: MAX_SETTLE_MS, max: MAX_SETTLE_MS });
  return MAX_SETTLE_MS;
}

export class SessionOpenCoordinator {
  constructor({ runAttach, settleMs = DEFAULT_SETTLE_MS, log = () => {}, now = Date.now, onDrop = null } = {}) {
    this.runAttach = runAttach;
    this.onDrop = onDrop;
    this.settleMs = Number.isFinite(settleMs) && settleMs >= 0 ? settleMs : DEFAULT_SETTLE_MS;
    this.log = log;
    this.now = now;
    this._engines = new Map();
  }

  idle(engine) {
    const st = this._engines.get(engine);
    return !st || (!st.inFlight && !st.pending && !st.timer);
  }

  stats(engine) {
    const st = this._engines.get(engine);
    if (!st) return { switches: 0, inFlight: null, pending: null, armed: false, lastDoneAt: 0 };
    return {
      switches: st.switches, inFlight: st.inFlight?.path ?? null, pending: st.pending?.path ?? null,
      armed: Boolean(st.timer), lastDoneAt: st.lastDoneAt,
    };
  }

  open(engine, sessionPath) {
    const st = this._state(engine), at = this.now();
    if (st.inFlight) {
      if (samePath(st.inFlight.path, sessionPath) && !st.pending) {
        this.log("info", "session_open_coalesced", { engine: engine.id, file: sessionPath, into: "in-flight", file2: st.inFlight.path });
        return { action: "superseded", reason: "in-flight-same", target: st.inFlight.path, queued: false };
      }
      const replaced = st.pending?.path ?? null;
      st.pending = { path: sessionPath, at };
      this.log("info", "session_open_coalesced", { engine: engine.id, file: sessionPath, into: "pending", inFlight: st.inFlight.path, replaced });
      return { action: "superseded", reason: "in-flight", target: st.inFlight.path, queued: true };
    }
    if (st.pending) {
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

  async flush(engine, { timeoutMs = 30000 } = {}) {
    const st = this._engines.get(engine);
    if (!st) return { ok: true, waitedMs: 0 };
    if (st.pending && !st.inFlight) {
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      this.log("info", "session_open_flush", { engine: engine.id, file: st.pending.path, settleSkipped: true });
      this._dispatch(engine, st);
    }
    if (!st.inFlight && !st.pending) return { ok: true, waitedMs: 0 };
    const t0 = this.now();
    const settled = await new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      st.waiters.push(waiter);
      waiter.timer = setTimeout(() => {
        const idx = st.waiters.indexOf(waiter);
        if (idx >= 0) st.waiters.splice(idx, 1);
        resolve(false);
      }, Math.max(0, timeoutMs));
      waiter.timer.unref?.();
    });
    const waitedMs = this.now() - t0;
    if (!settled) this.log("warn", "session_open_flush_timeout", { engine: engine.id, waitedMs, timeoutMs });
    return { ok: settled, waitedMs };
  }

  reset(engine, reason = "reset") {
    const st = this._engines.get(engine);
    if (!st) return false;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    const dropped = st.pending?.path ?? null;
    st.pending = null;
    if (dropped) {
      this.log("info", "session_open_coalesce_dropped", { engine: engine?.id ?? null, file: dropped, reason });
      this.onDrop?.(engine, dropped, reason);
    }
    this._notifySettled(st);
    return Boolean(dropped);
  }

  forget(engine) {
    const st = this._engines.get(engine);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    this._engines.delete(engine);
    this._notifySettled(st, { force: true });
  }

  _notifySettled(st, { force = false } = {}) {
    if (!st?.waiters?.length || (!force && (st.inFlight || st.pending))) return;
    for (const w of st.waiters.splice(0)) { if (w.timer) clearTimeout(w.timer); w.resolve(true); }
  }

  _state(engine) {
    let st = this._engines.get(engine);
    if (!st) { st = { inFlight: null, pending: null, timer: null, switches: 0, lastDoneAt: 0, waiters: [] }; this._engines.set(engine, st); }
    return st;
  }

  _arm(engine, st) {
    if (st.timer) clearTimeout(st.timer);
    if (this.settleMs <= 0) { this._dispatch(engine, st); return; }
    const timer = setTimeout(() => { if (st.timer === timer) { st.timer = null; this._dispatch(engine, st); } }, this.settleMs);
    timer.unref?.();
    st.timer = timer;
  }

  async runSwitch(engine, sessionPath, fn, { reuseSame = true, yieldToPending = false } = {}) {
    const st = this._state(engine);
    while (st.inFlight) {
      if (reuseSame && samePath(st.inFlight.path, sessionPath) && !st.pending) {
        this.log("info", "session_switch_reused_inflight", { engine: engine.id, file: sessionPath });
        const landed = await st.inFlight.promise.catch(() => null);
        return { reused: true, landed };
      }
      if (yieldToPending && st.pending && !samePath(st.pending.path, sessionPath)) {
        this.log("info", "session_switch_yielded_to_pending", { engine: engine.id, file: sessionPath, pending: st.pending.path });
        return { superseded: true, landed: null };
      }
      await st.inFlight.promise.catch(() => null);
      if (yieldToPending && st.pending && !samePath(st.pending.path, sessionPath)) {
        this.log("info", "session_switch_yielded_to_pending", { engine: engine.id, file: sessionPath, pending: st.pending.path });
        return { superseded: true, landed: null };
      }
    }

    if (st.pending && reuseSame && samePath(st.pending.path, sessionPath)) {
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      this.log("info", "session_switch_reused_pending", { engine: engine.id, file: sessionPath });
      this._dispatch(engine, st);
      if (st.inFlight) {
        const landed = await st.inFlight.promise.catch(() => null);
        return { reused: true, landed };
      }
      return { reused: true, landed: null };
    }

    if (st.pending && yieldToPending) {
      this.log("info", "session_switch_yielded_to_pending", { engine: engine.id, file: sessionPath, pending: st.pending.path });
      return { superseded: true, landed: null };
    }

    const startedAt = this.now();
    st.switches += 1;
    let landed = null;
    const promise = Promise.resolve()
      .then(() => fn())
      .then((res) => {
        landed = res && typeof res === "object" ? (res.landed ?? null) : null;
        return res;
      })
      .finally(() => {
        st.inFlight = null;
        st.lastDoneAt = this.now();
        if (st.pending) {
          const next = st.pending.path;
          if (samePath(next, landed)) {
            st.pending = null;
            this.log("info", "session_open_coalesce_reused", { engine: engine.id, file: next, switches: st.switches });
          } else {
            this._dispatch(engine, st);
          }
        }
        this._notifySettled(st);
      });
    st.inFlight = { path: sessionPath, startedAt, promise };
    return await promise;
  }

  _dispatch(engine, st) {
    if (st.inFlight || !st.pending) return;
    const target = st.pending.path;
    if (engine.extra?.restarting) {
      st.pending = null;
      this.log("info", "session_open_coalesce_dropped", { engine: engine.id, file: target, reason: "restarting" });
      this.onDrop?.(engine, target, "restarting");
      return;
    }
    const waitedMs = this.now() - (st.pending.at ?? this.now());
    st.pending = null;
    st.switches += 1;
    let landed = null;
    const promise = Promise.resolve()
      .then(() => this.runAttach(engine, target))
      .then((res) => { landed = res && typeof res === "object" ? (res.landed ?? null) : null; return landed; })
      .catch((err) => { this.log("warn", "session_open_dispatch_failed", { engine: engine.id, file: target, reason: err?.message }); return null; })
      .finally(() => {
        st.inFlight = null;
        st.lastDoneAt = this.now();
        if (st.pending) {
          const next = st.pending.path;
          if (samePath(next, landed)) {
            st.pending = null;
            this.log("info", "session_open_coalesce_reused", { engine: engine.id, file: next, switches: st.switches });
          } else {
            this._dispatch(engine, st);
          }
        }
        this._notifySettled(st);
      });
    st.inFlight = { path: target, startedAt: this.now(), promise };
    this.log("info", "session_open_dispatch", { engine: engine.id, file: target, waitedMs, switches: st.switches });
  }
}
