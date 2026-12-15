// pi-shell bridge · disk-first models listing & reload API (never restarts engines)
export const MODELS_NOT_READY_STATES = new Set(["not_started", "starting", "crashed", "failed", "stopping"]);
export const MODELS_DISK_RETRY_DELAYS = [0, 150, 300];

export const isModelsEngineReady = (engine) => Boolean(engine?.rpc) && !MODELS_NOT_READY_STATES.has(engine.state ?? "not_started");
export const modelKey = (model) => `${model?.provider ?? ""}/${model?.id ?? ""}`;

export function markLoaded(diskModels, engineTable) {
  const known = new Set((Array.isArray(engineTable) ? engineTable : []).map(modelKey));
  return (Array.isArray(diskModels) ? diskModels : []).map((m) => ({ ...m, loaded: known.has(modelKey(m)) }));
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function engineTableOf(engine, fetchModels, log) {
  if (!isModelsEngineReady(engine) || typeof fetchModels !== "function") return { ok: false, models: [] };
  try {
    const data = await fetchModels(engine);
    return { ok: true, models: Array.isArray(data?.models) ? data.models : [] };
  } catch (err) {
    log("warn", "models_engine_table_failed", { engine: engine?.id ?? null, reason: err?.code || err?.message });
    return { ok: false, models: [] };
  }
}

export function modelsPayload({ models = [], all = false, stale = false, warming = false, engineState = "not_started", sources = { disk: [], engine: "not-ready" } } = {}) {
  return {
    models, total: models.length, configuredCount: models.filter((m) => m.configured !== false).length,
    all, stale, warming, engineState, starting: engineState === "starting", sources,
  };
}

function rememberDiskModels(engine, models) {
  if (engine?.extra) engine.extra.modelsDisk = (Array.isArray(models) ? models : []).map(({ loaded, ...rest }) => rest);
}

export async function respondModels(engine, { all = false, listDisk, fetchModels, send, log = () => {}, retryDelays = MODELS_DISK_RETRY_DELAYS, sleep = defaultSleep }) {
  const readDisk = () => {
    const out = listDisk?.() ?? { models: [], files: [] };
    const models = Array.isArray(out) ? out : out.models;
    const files = Array.isArray(out) ? [] : out.files;
    return { models: Array.isArray(models) ? models : [], files: Array.isArray(files) ? files : [] };
  };
  let disk = readDisk(), retries = 0;
  while (disk.models.length === 0 && retries < retryDelays.length) {
    await sleep(retryDelays[retries++]);
    disk = readDisk();
  }
  const table = await engineTableOf(engine, fetchModels, log);
  const marked = markLoaded(disk.models, table.models);
  const shown = all ? marked : marked.filter((m) => m.configured !== false);
  const engineState = engine?.state ?? "not_started";
  rememberDiskModels(engine, disk.models);
  const payload = modelsPayload({
    models: shown, all, stale: !table.ok, warming: shown.length === 0, engineState,
    sources: { disk: disk.files, engine: table.ok ? "ok" : "not-ready" },
  });
  log("info", "models_listed", {
    engine: engine?.id ?? null, engineState, all, diskModels: disk.models.length, engineTable: table.models.length,
    loaded: shown.filter((m) => m.loaded).length, pending: shown.filter((m) => !m.loaded).length, retries, sources: payload.sources,
  });
  send(200, payload);
  return payload;
}

export async function reloadModels(engine, { listDisk, fetchModels, readConfig, log = () => {} }) {
  const before = Array.isArray(engine?.extra?.modelsDisk) ? engine.extra.modelsDisk : [];
  const out = listDisk?.() ?? { models: [], files: [] };
  const disk = Array.isArray(out.models) ? out.models : [];
  const files = Array.isArray(out.files) ? out.files : [];
  const table = await engineTableOf(engine, fetchModels, log);
  const models = markLoaded(disk, table.models);
  const beforeKeys = new Set(before.map(modelKey)), afterKeys = new Set(models.map(modelKey));
  const added = [...afterKeys].filter((k) => !beforeKeys.has(k)).length;
  const removed = [...beforeKeys].filter((k) => !afterKeys.has(k)).length;
  rememberDiskModels(engine, models);
  const cfg = typeof readConfig === "function" ? readConfig() : null;
  const needsEngineRestart = cfg ? needsEngineRestartOf(table.models, cfg) : false;
  const result = {
    models, added, removed, engine: table.ok ? "ok" : "not-ready", stale: !table.ok,
    needsEngineRestart, sources: { disk: files, engine: table.ok ? "ok" : "not-ready" },
  };
  log("info", "models_disk_reread", {
    engineId: engine?.id ?? null, engineState: engine?.state ?? "not_started", diskModels: models.length,
    engineTable: table.models.length, loaded: models.filter((m) => m.loaded).length,
    added, removed, engineTableState: result.engine, needsEngineRestart,
  });
  return result;
}

export const modelsSignature = (models) =>
  (Array.isArray(models) ? models : []).map((m) => `${m?.provider}/${m?.id}`).sort().join(",");

export function needsEngineRestartOf(models, cfg) {
  const providers = cfg?.providers ?? new Set(), declared = cfg?.declaredProviders ?? new Set();
  const present = new Set((Array.isArray(models) ? models : []).map((m) => m?.provider));
  for (const p of providers) if (!present.has(p) && declared.has(p)) return true;
  return false;
}

export const needsEngineRestart = (_engine, models, cfg) => needsEngineRestartOf(models, cfg);
