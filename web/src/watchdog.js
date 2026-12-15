// SSE transport watchdog (pure functions + injectable clock; engine liveness is decided by bridge).

export const STREAM_SUSPECT_MS = 45000;
export const STREAM_IDLE_MS = STREAM_SUSPECT_MS;
export const BRIDGE_SILENT_MS = 90000;
export const RECOVER_COOLDOWN_MS = 30000;

export const CONTROL_FRAME_TYPES = new Set([
  "ping",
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

export function isDataFrame(frame) {
  if (!frame || typeof frame !== "object") return false;
  if (typeof frame.type !== "string" || !frame.type) return false;
  return !CONTROL_FRAME_TYPES.has(frame.type);
}

export function silenceSince({ lastDataAt, streamStartedAt } = {}) {
  return Math.max(Number(lastDataAt) || 0, Number(streamStartedAt) || 0);
}

export function evaluateSilence({ streaming, lastDataAt, streamStartedAt, now, idleMs = STREAM_SUSPECT_MS } = {}) {
  const since = silenceSince({ lastDataAt, streamStartedAt });
  const threshold = idleMs;
  if (!streaming || !since) return { since, silentMs: 0, silent: false, threshold };
  const silentMs = Math.max(0, Number(now) - since);
  return { since, silentMs, silent: silentMs >= threshold, threshold };
}

/**
 * Transport-layer reconnect verdict using bridge health facts + SSE frame/heartbeat timings.
 * When `transportSilentMs` is finite and <= threshold, SSE TCP is proven alive (no false reconnect
 * during legitimate long waits such as schedules, long tools, or slow thinking).
 */
export function evaluateTransport({
  streamingFromHealth,
  bridgeSilentMs,
  sseSilentMs,
  transportSilentMs,
  sseSilentThresholdMs = STREAM_SUSPECT_MS,
  bridgeSilentThresholdMs = BRIDGE_SILENT_MS,
} = {}) {
  const sse = Math.max(0, Number(sseSilentMs) || 0);
  const bridge = bridgeSilentMs == null ? null : Number(bridgeSilentMs);
  const out = { mode: "none", needReconnect: false, reason: "not-streaming", sseSilentMs: sse, bridgeSilentMs: bridge };
  if (streamingFromHealth !== true) return out;
  if (!Number.isFinite(bridge)) return { ...out, reason: "bridge-unknown" };
  if (bridge >= Number(bridgeSilentThresholdMs)) return { ...out, mode: "bridge", reason: "bridge-silent" };
  const threshold = Number(sseSilentThresholdMs);
  const hasTransport = transportSilentMs != null && Number.isFinite(Number(transportSilentMs));
  if (hasTransport && Math.max(0, Number(transportSilentMs)) <= threshold) {
    return { ...out, reason: "transport-alive" };
  }
  const effectiveSse = hasTransport ? Math.max(0, Number(transportSilentMs)) : sse;
  if (effectiveSse > threshold) return { ...out, mode: "reconnect", needReconnect: true, reason: "sse-silent" };
  return { ...out, reason: "quiet" };
}

export function createWatchdog({ idleMs = STREAM_SUSPECT_MS, cooldownMs = RECOVER_COOLDOWN_MS, now = () => Date.now() } = {}) {
  let lastDataAt = 0;
  let lastTransportAt = 0;
  let lastFireAt = null;
  let fires = 0;
  return {
    idleMs,
    cooldownMs,
    noteData(at = now()) {
      const t = Number(at) || 0;
      lastDataAt = t;
      if (t > lastTransportAt) lastTransportAt = t;
    },
    noteTransport(at = now()) {
      lastTransportAt = Number(at) || 0;
    },
    restartClock(at = now()) {
      const t = Number(at) || 0;
      lastDataAt = t;
      lastTransportAt = t;
    },
    evaluate({ streaming, streamStartedAt, at = now() } = {}) {
      const base = evaluateSilence({ streaming, lastDataAt, streamStartedAt, now: at, idleMs });
      const coolLeft = lastFireAt == null ? 0 : Math.max(0, cooldownMs - (at - lastFireAt));
      return { ...base, due: base.silent && coolLeft === 0, cooldownLeftMs: coolLeft, lastFireAt, fires };
    },
    markFired(at = now()) {
      lastFireAt = Number(at) || 0;
      fires += 1;
      return lastFireAt;
    },
    state() {
      return { lastDataAt, lastTransportAt, lastFireAt, fires, idleMs, cooldownMs };
    },
  };
}
