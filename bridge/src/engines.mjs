// pi-shell bridge · multi-engine pool (per-client pi processes & lifecycle)
export const DEFAULT_CLIENT = "default";
export const DEFAULT_MAX_ENGINES = 4;
export const DEFAULT_IDLE_MS = 60000;
export const DEFAULT_DETACH_IDLE_MS = 60000;
export const MAX_PIN_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_ADOPT_GRACE_MS = 30000;

export class Engine {
  constructor({ id, rpc = null, owner = null, pinned = false, mcp = [], now = Date.now() } = {}) {
    this.id = id;
    this.rpc = rpc;
    this.owner = owner;
    this.mcp = Array.isArray(mcp) ? [...new Set(mcp)] : [];
    this.pinned = pinned;
    this.createdAt = now;
    this.lastSeenAt = now;
    this.streamStartedAt = null;
    this.detachedAt = null;
    this.hadSse = false;
    this.explicitlyDetached = false;
    this.busyOps = 0;
    this.tabs = new Map();
    this.tab = null;
    this.rejectedTabs = new Set();
    this.recycleCount = 0;
    this.lastRecycleReason = null;
    this.extra = {};
  }

  get state() { return this.rpc?.state ?? "not_started"; }
  get pid() { return this.rpc?.snapshot?.()?.pid ?? null; }
  get sessionFile() { return this.rpc?.lastGetState?.sessionFile ?? null; }
  get sessionId() { return this.rpc?.lastGetState?.sessionId ?? null; }
  get claimedSessionFile() { return this.extra?.claim ?? null; }
  get busy() { return this.busyOps > 0; }
  sseCount() { return this.extra?.sseClients?.size ?? 0; }
  touch(now = Date.now()) { this.lastSeenAt = now; return this; }
  beginBusy(now = Date.now()) { this.busyOps += 1; return this.touch(now); }
  endBusy(now = Date.now()) { if (this.busyOps > 0) this.busyOps -= 1; return this.touch(now); }
  noteStreaming(now = Date.now()) { if (this.streamStartedAt == null) this.streamStartedAt = now; this.lastSeenAt = now; return this; }
  noteSettled(now = Date.now()) {
    this.streamStartedAt = null;
    this.lastSeenAt = now;
    if (this.sseCount() === 0 && (this.detachedAt != null || this.hadSse || this.explicitlyDetached)) {
      this.detachedAt = now;
    }
    return this;
  }
  noteConnected(now = Date.now()) {
    this.hadSse = true;
    this.detachedAt = null;
    this.explicitlyDetached = false;
    return this.touch(now);
  }
  noteDisconnected(now = Date.now(), { explicit = false } = {}) {
    if (explicit) this.explicitlyDetached = true;
    if (this.sseCount() === 0 && (this.hadSse || explicit)) this.detachedAt = this.detachedAt ?? now;
    return this;
  }

  touchTab(tabId, now = Date.now(), takeoverMs = 10000) {
    if (!tabId) return { tab: this.tab, previous: null, tookOver: false };
    const previous = this.tab;
    const prevRec = previous ? this.tabs.get(previous) : null;
    const tookOver = Boolean(previous && previous !== tabId && prevRec && now - prevRec.lastSeen <= takeoverMs);
    const rec = this.tabs.get(tabId);
    if (rec) rec.lastSeen = now;
    else this.tabs.set(tabId, { firstSeen: now, lastSeen: now });
    this.tab = tabId;
    this.rejectedTabs.delete(tabId);
    if (tookOver) this.rejectedTabs.add(previous);
    return { tab: tabId, previous, tookOver };
  }

  isTabRejected(tabId) { return Boolean(tabId && tabId !== this.tab && this.rejectedTabs.has(tabId)); }

  health() {
    const snap = this.rpc?.snapshot?.() ?? null;
    return {
      id: this.id, client: this.owner, tab: this.tab, state: this.state,
      starting: snap?.starting === true, startingMs: snap?.startingMs ?? 0,
      sessionFile: this.sessionFile, pid: this.pid, mcp: [...this.mcp],
    };
  }
}

export class EnginePool {
  constructor({
    create, max = DEFAULT_MAX_ENGINES, idlePolicy = "timed", idleMs = DEFAULT_IDLE_MS,
    detachIdleMs = DEFAULT_DETACH_IDLE_MS, maxPinMs = MAX_PIN_MS, log = () => {}, now = Date.now, onRemove = null, rssOf = null,
  } = {}) {
    this.create = create;
    this.onRemove = onRemove;
    this.rssOf = rssOf;
    this.max = max;
    this.idlePolicy = idlePolicy === "never" ? "never" : "timed";
    this.idleMs = idleMs;
    this.detachIdleMs = detachIdleMs;
    this.maxPinMs = maxPinMs;
    this.log = log;
    this.now = now;
    this._engines = new Map();
    this.recycleHistory = new Map();
  }

  get size() { return this._engines.size; }
  list() { return [...this._engines.values()]; }
  ids() { return [...this._engines.keys()]; }
  get(id) { return (id && this._engines.get(id)) || null; }

  byOwner(clientId) {
    for (const engine of this._engines.values()) if (engine.owner === clientId) return engine;
    return null;
  }

  find(clientId) { return clientId ? (this.get(clientId) ?? this.byOwner(clientId)) : null; }
  add(engine) { this._engines.set(engine.id, engine); return engine; }
  pinSince(engine) { return engine?.streamStartedAt ?? engine?.lastSeenAt ?? 0; }
  pinExpired(engine, now = this.now()) { return Boolean(engine) && now - this.pinSince(engine) > this.maxPinMs; }

  isDetachedExpired(engine, now = this.now()) {
    return Boolean(
      engine &&
      this.detachIdleMs != null &&
      engine.detachedAt != null &&
      engine.sseCount() === 0 &&
      engine.state !== "streaming" &&
      engine.state !== "compacting" &&
      !engine.busy &&
      !engine.pinned &&
      now - engine.detachedAt > this.detachIdleMs,
    );
  }

  isAlive(engine, now = this.now()) {
    if (!engine) return false;
    if (engine.pinned) return true;
    if (engine.state === "stopping") return false;
    if (engine.busy) return true;
    if (engine.state === "streaming" || engine.state === "compacting") return !this.pinExpired(engine, now);
    if (this.isDetachedExpired(engine, now)) return false;
    if (engine.sseCount() > 0 || this.idlePolicy === "never") return true;
    return now - engine.lastSeenAt <= this.idleMs;
  }

  liveCount(now = this.now()) { return this.list().filter((e) => this.isAlive(e, now)).length; }
  full(now = this.now()) { this.sweep(now); return this.liveCount(now) >= this.max; }

  capacityError() {
    return Object.assign(
      new Error(`引擎池已满（${this.max}/${this.max}）。可在右上「资源」面板释放不用的列，或关掉不需要的标签页。`),
      { code: "PI_NOT_READY", status: 503 },
    );
  }

  getOrCreate(clientId) {
    this.sweep();
    const hit = this.find(clientId);
    if (hit) return hit.touch(this.now());
    if (this.full()) throw this.capacityError();
    return this.add(this.create(clientId));
  }

  own(engine, clientId) {
    if (!engine) return null;
    if (engine.id !== clientId) {
      const previous = engine.id;
      this._engines.delete(previous);
      engine.id = clientId;
      this._engines.set(clientId, engine);
      this.log("info", "engine_claimed", { from: previous, to: clientId });
    }
    engine.owner = clientId;
    engine.pinned = false;
    engine.detachedAt = null;
    engine.explicitlyDetached = false;
    return engine.touch(this.now());
  }

  async release(target, reason = "release") {
    const engine = typeof target === "string" ? this.get(target) : target;
    if (!engine || this._engines.get(engine.id) !== engine) return false;
    this._engines.delete(engine.id);
    const kind = recycleReasonKind(reason);
    const idleSec = Math.max(0, Math.round((this.now() - engine.lastSeenAt) / 1000));
    engine.recycleCount += 1;
    engine.lastRecycleReason = kind;
    const clientKey = engine.owner ?? engine.id;
    const prev = this.recycleHistory.get(clientKey) ?? { count: 0, lastReason: null };
    this.recycleHistory.delete(clientKey);
    this.recycleHistory.set(clientKey, { count: prev.count + 1, lastReason: kind });
    for (const key of this.recycleHistory.keys()) {
      if (this.recycleHistory.size <= 256) break;
      this.recycleHistory.delete(key);
    }
    this.log("info", "engine_recycled", {
      id: engine.id, reason, kind, idleSec, rssMB: await this.measureRssMB(engine), pid: engine.pid ?? null,
    });
    try { await engine.rpc?.stop(`engine-${reason}`); } catch (err) {
      this.log("warn", "engine_stop_failed", { id: engine.id, reason: err?.message });
    }
    try { this.onRemove?.(engine, reason); } catch (err) {
      this.log("warn", "engine_onremove_failed", { id: engine.id, reason: err?.message });
    }
    return true;
  }

  async measureRssMB(engine) {
    if (!this.rssOf) return null;
    try { return await this.rssOf(engine); } catch (err) {
      this.log("warn", "engine_rss_failed", { id: engine.id, reason: err?.message });
      return null;
    }
  }

  async releaseAll(reason = "shutdown") {
    for (const engine of this.list()) await this.release(engine, reason);
  }

  sweep(now = this.now()) {
    const removed = [];
    const collect = (engine, reason) => {
      removed.push(engine.id);
      this.release(engine, reason).catch((err) => this.log("warn", "engine_sweep_failed", { id: engine.id, reason: err?.message }));
    };
    for (const engine of this.list()) {
      if (engine.state === "stopping" || engine.pinned || engine.busy) continue;
      if (engine.state === "streaming" || engine.state === "compacting") {
        if (!this.pinExpired(engine, now)) continue;
        this.log("warn", "engine_pin_expired", { id: engine.id, streamingMs: now - this.pinSince(engine), maxPinMs: this.maxPinMs });
        collect(engine, "pin-expired");
        continue;
      }
      if (this.isDetachedExpired(engine, now)) {
        collect(engine, "detach-idle");
        continue;
      }
      if (this.idlePolicy === "never" || engine.sseCount() > 0 || now - engine.lastSeenAt <= this.idleMs) continue;
      collect(engine, "idle-sweep");
    }
    return removed;
  }

  recycleInfo(engine) {
    const hist = this.recycleHistory.get(engine.owner ?? engine.id) ?? null;
    if (!hist) return { recycleCount: engine.recycleCount, lastRecycleReason: engine.lastRecycleReason };
    return {
      recycleCount: hist.count + engine.recycleCount,
      lastRecycleReason: engine.recycleCount > 0 ? engine.lastRecycleReason : hist.lastReason,
    };
  }

  snapshot(now = this.now()) {
    return this.list().map((engine) => ({
      ...engine.health(),
      idlePolicy: this.idlePolicy,
      idleMs: this.idlePolicy === "never" ? null : this.idleMs,
      idleSec: Math.max(0, Math.round((now - engine.lastSeenAt) / 1000)),
      ageSec: Math.max(0, Math.round((now - engine.createdAt) / 1000)),
      ...this.recycleInfo(engine),
      live: this.isAlive(engine, now),
    }));
  }

  sessionOwner(sessionFile, { except = null } = {}) {
    if (!sessionFile) return null;
    const norm = (p) => (typeof p === "string" ? p.replace(/\//g, "\\").toLowerCase() : "");
    const target = norm(sessionFile);
    for (const engine of this.list()) {
      if (except && (engine.id === except || engine.owner === except)) continue;
      if (norm(engine.sessionFile) === target || norm(engine.claimedSessionFile) === target) return engine;
    }
    return null;
  }

  adoptable(sessionFile, { now = this.now(), graceMs = DEFAULT_ADOPT_GRACE_MS, except = null } = {}) {
    if (!sessionFile) return null;
    const engine = this.sessionOwner(sessionFile, { except });
    if (!engine || engine.state === "stopping" || engine.sseCount() > 0) return null;
    if (engine.explicitlyDetached || engine.hadSse) return engine;
    return now - engine.lastSeenAt < graceMs ? null : engine;
  }

  async adopt(engine, clientId, { reason = "adopt-swap" } = {}) {
    if (!engine || !clientId) return null;
    const previous = this.find(clientId), from = engine.id;
    let released = null;
    if (previous && previous !== engine) {
      released = previous.id;
      await this.release(previous, reason); // release first so own() never orphans previous process
    }
    const adopted = this.own(engine, clientId);
    this.log("info", "engine_adopted", {
      from, to: clientId, pid: adopted?.pid ?? null, released,
      sessionFile: adopted?.sessionFile ?? adopted?.claimedSessionFile ?? null,
    });
    return adopted;
  }
}

const parsePositiveInt = (raw, fallback) => {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
};

export const resolveMaxEngines = (raw) => parsePositiveInt(raw, DEFAULT_MAX_ENGINES);
export const resolveIdleMs = (raw) => parsePositiveInt(raw, DEFAULT_IDLE_MS);
export function resolveDetachIdleMs(raw) {
  const text = String(raw ?? "").trim().toLowerCase();
  if (!text) return DEFAULT_DETACH_IDLE_MS;
  if (text === "0" || text === "off" || text === "never") return null;
  return parsePositiveInt(text, DEFAULT_DETACH_IDLE_MS);
}

export function resolveIdlePolicy(raw) {
  const text = String(raw ?? "").trim();
  return text ? { idlePolicy: "timed", idleMs: resolveIdleMs(text) } : { idlePolicy: "never", idleMs: null };
}

export function recycleReasonKind(reason) {
  const r = String(reason ?? "");
  if (r === "idle-sweep" || r === "detach-idle" || r === "idle" || r === "pin-expired") return "idle";
  if (r === "capacity" || r === "evict") return "capacity";
  if (r === "manual" || r === "user-release" || r === "release") return "manual";
  return null;
}
