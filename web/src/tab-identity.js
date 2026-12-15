// pi-shell · N1-a：标签页身份（BroadcastChannel + localStorage 心跳锁防复制标签页冲突）
export const CLIENT_KEY = "pi-shell.client";
export const CLIENTS_KEY = "pi-shell.clients";
export const CHANNEL_NAME = "pi-shell.tab-identity";
export const HELLO_WAIT_MS = 300;
export const STALE_MS = 30000;
export const HEARTBEAT_MS = 5000;

const randomId = () =>
  globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const safeGet = (storage, key) => { try { return storage.getItem(key); } catch { return null; } };
const safeSet = (storage, key, val) => { try { storage.setItem(key, val); } catch {} };

function readTable(storage, log) {
  const raw = safeGet(storage, CLIENTS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    log?.("warn", "clients_table_parse_failed", { reason: err?.message });
    return {};
  }
}

const writeTable = (storage, table) => safeSet(storage, CLIENTS_KEY, JSON.stringify(table));

function isReloadNavigation() {
  try {
    const type = globalThis.performance?.getEntriesByType?.("navigation")?.[0]?.type;
    return type === "reload" || type === "back_forward";
  } catch {
    return false;
  }
}

function pruneTable(table, now, staleMs) {
  for (const [id, entry] of Object.entries(table)) {
    if (!entry || typeof entry !== "object" || !Number.isFinite(entry.ts) || now - entry.ts > staleMs) {
      delete table[id];
    }
  }
}

export async function createTabIdentity({
  storage = globalThis.sessionStorage,
  local = globalThis.localStorage,
  now = Date.now,
  helloWaitMs = HELLO_WAIT_MS,
  staleMs = STALE_MS,
  heartbeatMs = HEARTBEAT_MS,
  makeId = randomId,
  log = () => {},
} = {}) {
  const tabId = makeId();
  let clientId = safeGet(storage, CLIENT_KEY) || makeId();
  let lastWriteAt = 0;
  let stopped = false;
  let sawHere = false;
  const conflictListeners = new Set();
  const handledConflicts = new Set();
  let bc = null;

  const notifyConflict = (nextId, reason) => {
    log("info", "tab_identity_changed", { from: clientId, to: nextId, reason, tabId });
    for (const fn of conflictListeners) {
      try { fn(nextId, { from: clientId, reason }); }
      catch (err) { log("warn", "tab_identity_listener_failed", { reason: err?.message }); }
    }
  };

  const adopt = (nextId) => {
    if (!nextId || nextId === clientId) return clientId;
    clientId = nextId;
    safeSet(storage, CLIENT_KEY, clientId);
    beat();
    return clientId;
  };

  const beat = () => {
    if (!local) return;
    const t = now();
    const table = readTable(local, log);
    pruneTable(table, t, staleMs);
    const owner = table[clientId];
    if (owner && owner.tabId !== tabId && Number(owner.ts) > lastWriteAt && !handledConflicts.has(clientId)) {
      handledConflicts.add(clientId);
      const next = makeId();
      adopt(next);
      notifyConflict(next, "heartbeat");
      return;
    }
    table[clientId] = { tabId, ts: t };
    lastWriteAt = t;
    writeTable(local, table);
  };

  if (local && !isReloadNavigation()) {
    const t = now();
    const table = readTable(local, log);
    pruneTable(table, t, staleMs);
    const owner = table[clientId];
    if (owner && owner.tabId !== tabId) {
      const prev = clientId;
      clientId = makeId();
      log("info", "tab_identity_occupied", { from: prev, to: clientId, ownerTab: owner.tabId, tabId });
    }
    writeTable(local, table);
    safeSet(storage, CLIENTS_KEY, clientId);
    safeSet(storage, CLIENT_KEY, clientId);
  } else if (storage) {
    if (!safeGet(storage, CLIENT_KEY)) safeSet(storage, CLIENT_KEY, clientId);
    if (local) {
      const t = now();
      const table = readTable(local, log);
      pruneTable(table, t, staleMs);
      table[clientId] = { tabId, ts: t };
      writeTable(local, table);
      lastWriteAt = t;
    }
  }

  if (typeof BroadcastChannel === "function") {
    try {
      bc = new BroadcastChannel(CHANNEL_NAME);
      bc.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || typeof msg !== "object" || !msg.clientId || msg.tabId === tabId) return;
        if (msg.type === "hello" && msg.clientId === clientId) {
          try { bc.postMessage({ type: "here", clientId, tabId }); } catch {}
        } else if (msg.type === "here" && msg.clientId === clientId) {
          sawHere = true;
          if (!handledConflicts.has(clientId)) {
            handledConflicts.add(clientId);
            const next = makeId();
            adopt(next);
            notifyConflict(next, "broadcast");
          }
        }
      };
      bc.postMessage({ type: "hello", clientId, tabId });
    } catch (err) {
      log("warn", "tab_identity_channel_failed", { reason: err?.message });
      bc = null;
    }
  }

  if (bc) {
    await new Promise((resolve) => setTimeout(resolve, helloWaitMs));
    if (sawHere && !stopped) {
      try { bc.postMessage({ type: "hello", clientId, tabId }); } catch {}
    }
  }

  beat();
  const heartbeatTimer = setInterval(beat, heartbeatMs);
  heartbeatTimer.unref?.();

  const onPageHide = () => {
    if (!local) return;
    const table = readTable(local, log);
    if (table[clientId]?.tabId === tabId) delete table[clientId];
    writeTable(local, table);
    try { bc?.postMessage({ type: "bye", clientId, tabId }); } catch {}
  };
  globalThis.addEventListener?.("pagehide", onPageHide);

  return {
    get clientId() { return clientId; },
    tabId,
    adopt,
    onConflict(fn) { conflictListeners.add(fn); return () => conflictListeners.delete(fn); },
    heartbeat: beat,
    stop() {
      stopped = true;
      clearInterval(heartbeatTimer);
      try { globalThis.removeEventListener?.("pagehide", onPageHide); } catch {}
      onPageHide();
      try { bc?.close(); } catch {}
    },
  };
}
