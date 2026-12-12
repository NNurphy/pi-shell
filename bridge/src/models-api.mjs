// pi-shell bridge · 模型清单只读磁盘，永不重启引擎（#81）
//
// maintainer 决定（2026-12-12）：「模型表永不重启，也没问题」，正确形态是
// 「我读到了，我还切了这个模型，真的要用了（如果这时候确实需要重启）再重启」。
//
// 口径（本模块是唯一实现，index.mjs 只做接线）：
//   S1 清单来源 = **磁盘**（models-store.json + models.json，见 models-config.mjs 的
//      listDiskModels）。引擎的 get_available_models **只用来打标**：
//        provider/id 命中引擎表 → loaded:true，没命中 → loaded:false。
//      引擎未就绪 / 取表失败 / 空表 → 全部 loaded:false，**照样 200**。
//   S2 ⟳（POST /api/models/reload）一律只重读磁盘 + 重取引擎表打标，
//      **永不调用 restartEngine**（本模块连 restart 依赖都不接受）。
//   S3 needsEngineRestart 保留为**纯判定**（供 UI 提示「有 provider 引擎还没加载」），
//      不再驱动任何重启动作。
//   S4 前端兼容字段 stale / warming 保留：stale=true 表示「引擎还没就绪、loaded 标是暂定的」，
//      warming=true 表示「表现还是空的，可能马上就有」（前端据此退避重试）。
//
// 缓存：磁盘清单的解析缓存按文件 mtime+size 失效（models-config.mjs）；本模块只在内存里
// 记「上次的磁盘清单」供 ⟳ 算 added/removed，不落盘。

/** 这些状态下引擎给不出新表（不是错误，只是还没准备好） */
export const MODELS_NOT_READY_STATES = new Set(["not_started", "starting", "crashed", "failed", "stopping"]);

/** 磁盘清单还是空的时候退避重读的间隔（毫秒，次数 = 数组长度；0 = 立刻重读一次） */
export const MODELS_DISK_RETRY_DELAYS = [0, 150, 300];

/** 引擎现在能不能真的回答 get_available_models（有 rpc 且状态不是 restart/crash 途中） */
export function isModelsEngineReady(engine) {
  if (!engine?.rpc) return false;
  return !MODELS_NOT_READY_STATES.has(engine.state ?? "not_started");
}

/** 清单项的稳定键（打标 / 算差集都用它） */
export const modelKey = (model) => `${model?.provider ?? ""}/${model?.id ?? ""}`;

/**
 * 用引擎表给磁盘清单打 loaded 标。引擎表里没有 = loaded:false（**不是**从清单里删掉）。
 * @param {Array<object>} diskModels 磁盘清单（已按凭据过滤或全量）
 * @param {Array<object>} engineTable 引擎 get_available_models 的结果
 * @returns {Array<object>} 新数组，每项带 loaded:boolean
 */
export function markLoaded(diskModels, engineTable) {
  const known = new Set((Array.isArray(engineTable) ? engineTable : []).map(modelKey));
  return (Array.isArray(diskModels) ? diskModels : []).map((model) => ({
    ...model,
    loaded: known.has(modelKey(model)),
  }));
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 取引擎表（只影响 loaded 标，不影响 200）：未就绪 / 报错 / 非数组都算「没有表」。
 * @returns {Promise<{ok:boolean, models:any[]}>} ok=true 只表示「引擎就绪且取到了数组」
 */
async function engineTableOf(engine, fetchModels, log) {
  if (!isModelsEngineReady(engine) || typeof fetchModels !== "function") return { ok: false, models: [] };
  try {
    const data = await fetchModels(engine);
    return { ok: true, models: Array.isArray(data?.models) ? data.models : [] };
  } catch (err) {
    log("warn", "models_engine_table_failed", {
      engine: engine?.id ?? null,
      reason: err?.code || err?.message,
    });
    return { ok: false, models: [] };
  }
}

/** 统一响应体（GET /api/models 与 ⟳ 共用形状；前端只看 models / stale / warming / sources） */
export function modelsPayload({
  models = [],
  all = false,
  stale = false,
  warming = false,
  engineState = "not_started",
  sources = { disk: [], engine: "not-ready" },
} = {}) {
  return {
    models,
    total: models.length,
    configuredCount: models.filter((model) => model.configured !== false).length,
    all,
    stale,
    warming,
    engineState,
    starting: engineState === "starting",
    sources,
  };
}

/** 记「上次的磁盘清单」到引擎上（只用于 ⟳ 算 added/removed，不下发） */
function rememberDiskModels(engine, models) {
  if (!engine?.extra) return;
  engine.extra.modelsDisk = (Array.isArray(models) ? models : []).map(({ loaded, ...rest }) => rest);
}

/**
 * GET /api/models 的全部判定逻辑（HTTP 层只负责把 (status, body) 发出去）。
 * S1：磁盘是清单来源；引擎表只打 loaded 标；引擎未就绪 → 全 false + 200。
 *
 * @param {object} engine 调用方那一列的引擎（可为 null：桥刚起/该列还没引擎）
 * @param {object} deps
 * @param {boolean} [deps.all]        ?all=1：把无凭据的 provider 也列出来（每项带 configured）
 * @param {()=>({models:any[], files?:string[]})} deps.listDisk 读磁盘清单（includeUnconfigured 由调用方决定）
 * @param {(engine:object)=>Promise<object>} [deps.fetchModels]
 * @param {(status:number, body:object)=>void} deps.send
 * @param {(level:string,event:string,fields?:object)=>void} [deps.log]
 * @param {number[]} [deps.retryDelays]
 * @param {(ms:number)=>Promise<void>} [deps.sleep]
 */
export async function respondModels(engine, {
  all = false,
  listDisk,
  fetchModels,
  send,
  log = () => {},
  retryDelays = MODELS_DISK_RETRY_DELAYS,
  sleep = defaultSleep,
}) {
  const readDisk = () => {
    const out = listDisk?.() ?? { models: [], files: [] };
    const models = Array.isArray(out) ? out : out.models;
    const files = Array.isArray(out) ? [] : out.files;
    return { models: Array.isArray(models) ? models : [], files: Array.isArray(files) ? files : [] };
  };

  // S1：磁盘清单（pi 刚起时 models-store.json 可能还在落盘 → 退避重读几次）
  let disk = readDisk();
  let retries = 0;
  while (disk.models.length === 0 && retries < retryDelays.length) {
    await sleep(retryDelays[retries]);
    retries += 1;
    disk = readDisk();
  }

  const table = await engineTableOf(engine, fetchModels, log);
  const marked = markLoaded(disk.models, table.models);
  const shown = all ? marked : marked.filter((model) => model.configured !== false);
  const engineState = engine?.state ?? "not_started";
  rememberDiskModels(engine, disk.models);

  const payload = modelsPayload({
    models: shown,
    all,
    // 引擎没就绪 → loaded 标是暂定的（前端顶栏据此提示「加载状态待定」，就绪后自动刷新一次）
    stale: !table.ok,
    // 表还是空的 = 可能马上就有（磁盘文件刚落盘 / 引擎刚起）：前端退避重试，不显示「终态空」
    warming: shown.length === 0,
    engineState,
    sources: { disk: disk.files, engine: table.ok ? "ok" : "not-ready" },
  });

  log("info", "models_listed", {
    engine: engine?.id ?? null,
    engineState,
    all,
    diskModels: disk.models.length,
    engineTable: table.models.length,
    loaded: shown.filter((model) => model.loaded).length,
    pending: shown.filter((model) => !model.loaded).length,
    retries,
    sources: payload.sources,
  });
  send(200, payload);
  return payload;
}

/**
 * POST /api/models/reload 的全部判定逻辑：**只**重读磁盘 + 重取引擎表打标。
 * S2：这里没有 restartEngine 这个依赖 —— 结构上就不可能重启引擎。
 *
 * @param {object} engine
 * @param {object} deps
 * @param {()=>({models:any[], files?:string[]})} deps.listDisk
 * @param {(engine:object)=>Promise<object>} [deps.fetchModels]
 * @param {()=>{providers:Set<string>, declaredProviders:Set<string>}} [deps.readConfig] 纯判定用（可省）
 * @param {(level:string,event:string,fields?:object)=>void} [deps.log]
 * @returns {Promise<{models:any[], added:number, removed:number, engine:"ok"|"not-ready",
 *                    stale:boolean, needsEngineRestart:boolean, sources:object}>}
 */
export async function reloadModels(engine, { listDisk, fetchModels, readConfig, log = () => {} }) {
  const before = Array.isArray(engine?.extra?.modelsDisk) ? engine.extra.modelsDisk : [];
  const out = listDisk?.() ?? { models: [], files: [] };
  const disk = Array.isArray(out.models) ? out.models : [];
  const files = Array.isArray(out.files) ? out.files : [];

  const table = await engineTableOf(engine, fetchModels, log);
  const models = markLoaded(disk, table.models);

  const beforeKeys = new Set(before.map(modelKey));
  const afterKeys = new Set(models.map(modelKey));
  const added = [...afterKeys].filter((key) => !beforeKeys.has(key)).length;
  const removed = [...beforeKeys].filter((key) => !afterKeys.has(key)).length;
  rememberDiskModels(engine, models);

  // S3：纯判定，只回给 UI 提示用（永不据此重启）
  const cfg = typeof readConfig === "function" ? readConfig() : null;
  const needsEngineRestart = cfg ? needsEngineRestartOf(table.models, cfg) : false;

  const result = {
    models,
    added,
    removed,
    engine: table.ok ? "ok" : "not-ready",
    stale: !table.ok,
    needsEngineRestart,
    sources: { disk: files, engine: table.ok ? "ok" : "not-ready" },
  };
  log("info", "models_disk_reread", {
    engineId: engine?.id ?? null,
    engineState: engine?.state ?? "not_started",
    diskModels: models.length,
    engineTable: table.models.length,
    loaded: models.filter((model) => model.loaded).length,
    added,
    removed,
    engineTableState: result.engine,
    needsEngineRestart,
  });
  return result;
}

/** 模型表指纹（provider/id 排序拼接）：只用来判断「引擎表变没变」 */
export const modelsSignature = (models) =>
  (Array.isArray(models) ? models : [])
    .map((m) => `${m?.provider}/${m?.id}`)
    .sort()
    .join(",");

/**
 * 是否需要重启 pi 引擎才能看到新模型？（**纯判定**：只供 UI 提示，不驱动重启）
 *
 * #72：只看缺口。catalog 文件（models.json / models-store.json）变化本身不构成重启理由 ——
 * pi 自己会改写 models-store.json（凭据增删也会触发）。
 *
 * 判据：配置里**声明**过（declaredProviders）且**已配置**（providers）的 provider，
 * 在引擎返回的模型表里一个模型都没有 → 引擎还不认这个 provider（要重启才加载）。
 *
 * @param {any[]} models    引擎当前返回的模型表
 * @param {{providers:Set<string>, declaredProviders:Set<string>}} cfg
 * @returns {boolean}
 */
export function needsEngineRestartOf(models, cfg) {
  const providers = cfg?.providers ?? new Set();
  const declared = cfg?.declaredProviders ?? new Set();
  const present = new Set((Array.isArray(models) ? models : []).map((m) => m?.provider));
  for (const provider of providers) {
    if (present.has(provider)) continue;
    if (declared.has(provider)) return true;
  }
  return false;
}

/**
 * 兼容既有调用口径的签名（首个参数是引擎、判据本身不再读它）。
 * @param {object} _engine
 * @param {any[]} models
 * @param {{providers:Set<string>, declaredProviders:Set<string>}} cfg
 * @returns {boolean}
 */
export function needsEngineRestart(_engine, models, cfg) {
  return needsEngineRestartOf(models, cfg);
}
