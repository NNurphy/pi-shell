// pi-shell bridge · 模型清单：未就绪不门禁（#65）/ ⟳ 自动对齐（#66）
//
// 用户口径（Murphy 2026-12-10 原话）：
//   「为什么你一个网页壳，非要等一个插件启动……你就自己启动，有什么模型就给什么，
//     我自己看到 AGY 模型没有，我会刷新的嘛」
//   「为什么模型列表读到新的就要我重启桥」
//
// 口径（本模块是唯一实现，index.mjs 只做接线）：
//   P2 引擎未就绪（not_started / starting / crashed / failed / stopping，或没有 rpc）时
//      /api/models 仍然 200 —— 返回该引擎**上次成功**的清单（可为空）+ stale:true
//      + engineState / starting。就绪时照旧 200、stale:false，并刷新这份缓存。
//   P3 ⟳ 命中 needsEngineRestart 且该列**空闲** → 只重启该列引擎一次并重取新表
//      （restarted:true / needsEngineRestart:false）；该列**忙** → 不重启（busy:true）。
//   P4（#70）冷启动空表 ≠ 「就绪的 0 个模型」：pi 1.9.1 刚起时 catalog 还在刷，
//      get_available_models 会短暂返回 []。空表**永不**写成「就绪」的 fresh 缓存：
//      有旧表 → 回旧表 + stale:true,warming:true；连旧表都没有 → 退避重试 3 次（400/800/1200ms），
//      仍空 → stale:true,warming:true。只有非空表才 noteModelsCache。
//
// 缓存只在内存（engine.extra.modelsCache）：桥重启后为空是正常的，就绪后第一次取表就填上。

/** 这些状态下引擎给不出新表（不是错误，只是还没准备好） */
export const MODELS_NOT_READY_STATES = new Set(["not_started", "starting", "crashed", "failed", "stopping"]);

/** #70：空表退避重试的间隔（毫秒，次数 = 数组长度）；单测可注入更短的 */
export const MODELS_WARMUP_RETRY_DELAYS = [400, 800, 1200];

/** 引擎现在能不能真的回答 get_available_models（有 rpc 且状态不是 restart/crash 途中） */
export function isModelsEngineReady(engine) {
  if (!engine?.rpc) return false;
  return !MODELS_NOT_READY_STATES.has(engine.state ?? "not_started");
}

/** 记一次「成功的模型清单」到引擎内存缓存（不落盘：桥重启无需保留） */
export function noteModelsCache(engine, annotated) {
  if (!engine?.extra) return null;
  const list = Array.isArray(annotated) ? annotated : [];
  engine.extra.modelsCache = {
    at: Date.now(),
    annotated: list,
    usable: list.filter((model) => model?.configured),
  };
  return engine.extra.modelsCache;
}

/** 取缓存（没有就是空表 —— 「有什么给什么」，空表也是合法答案） */
export function cachedModels(engine) {
  const cache = engine?.extra?.modelsCache ?? null;
  if (!cache) return { at: null, annotated: [], usable: [] };
  return {
    at: cache.at ?? null,
    annotated: Array.isArray(cache.annotated) ? cache.annotated : [],
    usable: Array.isArray(cache.usable) ? cache.usable : [],
  };
}

/**
 * /api/models 的响应体（就绪 / 未就绪两条路径共用同一口径，前端只看 stale/warming 决定要不要等）。
 * warming=true 表示「表可能马上就有」（冷启动空表 / 引擎未就绪且无缓存），前端据此显示「加载中」并自动重试。
 * @param {object} engine
 * @param {{all?:boolean, stale?:boolean, warming?:boolean}} [opts]
 */
export function modelsPayload(engine, { all = false, stale = false, warming = false } = {}) {
  const cache = cachedModels(engine);
  const engineState = engine?.state ?? "not_started";
  return {
    models: all ? cache.annotated : cache.usable,
    total: cache.annotated.length,
    configuredCount: cache.usable.length,
    all,
    stale,
    warming,
    engineState,
    starting: engineState === "starting",
  };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 引擎给的表（统一成数组：空/null/非数组都算「没有表」） */
function rawModelsOf(data) {
  return Array.isArray(data?.models) ? data.models : [];
}

/**
 * GET /api/models 的全部判定逻辑（HTTP 层只负责把 (status, body) 发出去）。
 * 未就绪 → 200 + 上次清单 + stale:true；就绪且有表 → 200 + 新表 + stale:false（并刷新缓存）；
 * 就绪但空表（#70 冷启动）→ 旧表/空表 + stale:true,warming:true，**不覆盖缓存**。
 */
export async function respondModels(engine, {
  all = false,
  fetchModels,
  readConfig,
  annotate,
  remember,
  send,
  log = () => {},
  retryDelays = MODELS_WARMUP_RETRY_DELAYS,
  sleep = defaultSleep,
}) {
  if (!isModelsEngineReady(engine)) {
    const cache = cachedModels(engine);
    // 没有任何旧表 → 表还在热（warming:true），前端显示「加载中」并自动重试
    const payload = modelsPayload(engine, { all, stale: true, warming: cache.annotated.length === 0 });
    log("info", "models_stale_served", {
      engine: engine?.id ?? null,
      engineState: engine?.state ?? "not_started",
      cachedAt: cache.at,
      cachedModels: cache.usable.length,
    });
    send(200, payload);
    return payload;
  }

  let raw = rawModelsOf(await fetchModels(engine));
  let retries = 0;
  if (raw.length === 0) {
    // 铁律：空表永不写成「就绪」的 fresh 缓存
    const cached = cachedModels(engine);
    if (cached.annotated.length > 0) {
      const payload = modelsPayload(engine, { all, stale: true, warming: true });
      log("info", "models_empty_warming", {
        engine: engine?.id ?? null,
        engineState: engine?.state ?? null,
        retries,
        cachedModels: cached.usable.length,
        served: "cache",
      });
      send(200, payload);
      return payload;
    }
    // 连旧表都没有：退避重试几次（pi 1.9.1 目录刷新窗口很短，不值得让前端自己扛）
    while (raw.length === 0 && retries < retryDelays.length) {
      await sleep(retryDelays[retries]);
      retries += 1;
      try {
        raw = rawModelsOf(await fetchModels(engine));
      } catch (err) {
        log("warn", "models_warmup_fetch_failed", {
          engine: engine?.id ?? null,
          retries,
          reason: err?.code || err?.message,
        });
        break;
      }
    }
    if (raw.length === 0) {
      const payload = modelsPayload(engine, { all, stale: true, warming: true });
      log("info", "models_empty_warming", {
        engine: engine?.id ?? null,
        engineState: engine?.state ?? null,
        retries,
        cachedModels: 0,
        served: "empty",
      });
      send(200, payload);
      return payload;
    }
    log("info", "models_warmup_recovered", { engine: engine?.id ?? null, retries, models: raw.length });
  }

  const cfg = readConfig();
  remember(engine, raw, cfg);
  const annotated = annotate(raw, cfg.providers);
  noteModelsCache(engine, annotated);
  const payload = modelsPayload(engine, { all, stale: false, warming: false });
  send(200, payload);
  return payload;
}

/** 模型表指纹（provider/id 排序拼接）：只用来判断「引擎表变没变」 */
export const modelsSignature = (models) =>
  (Array.isArray(models) ? models : [])
    .map((m) => `${m?.provider}/${m?.id}`)
    .sort()
    .join(",");

/** 把这次模型表 + 文件指纹记到引擎上，供 /api/models/reload 判断「引擎是否需要重启」 */
export function noteModelsSnapshot(engine, models, cfg) {
  if (!engine?.extra) return null;
  const snapshot = { signature: modelsSignature(models), files: { ...cfg.files } };
  engine.extra.modelsSnapshot = snapshot;
  return snapshot;
}

/**
 * 是否需要重启 pi 引擎才能看到新模型？（唯一的判据 = 真实缺口）
 *
 * #72：**只看缺口**。catalog 文件（models.json / models-store.json）变化本身**不构成**重启理由 ——
 * pi 自己会改写 models-store.json（凭据增删也会触发），旧口径「文件变了但引擎表没变 → 重启」
 * 会在只删一个 key 时也重启引擎、打断用户当前回合。文件变化只用来失效配置缓存。
 *
 * 判据：配置里**声明**过（declaredProviders）且**已配置**（providers）的 provider，
 * 在引擎返回的模型表里一个模型都没有 → 引擎不认这个 provider，必须重启去加载。
 * 只改凭据（auth.json / credentials.env）不算：过滤在桥侧做，引擎表本来就有这些模型。
 *
 * @param {object} _engine  该列引擎（保留位置，判据本身不再依赖上次快照）
 * @param {any[]} models    引擎当前返回的模型表
 * @param {{providers:Set<string>, declaredProviders:Set<string>}} cfg
 * @returns {boolean}
 */
export function needsEngineRestart(_engine, models, cfg) {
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
 * 该列引擎是否忙到不该自动重启：
 *   - 正在 streaming（用户在看输出，重启等于中断）；
 *   - 桥侧有异步操作在飞（attach / 重连恢复的 switch_session）；
 *   - rpc 有未决请求（在途回合）；
 *   - 有交互式扩展弹窗挂着（等用户点选）。
 */
export function engineBusyForRestart(engine) {
  if (!engine) return false;
  if (engine.state === "streaming") return true;
  if (engine.busy === true) return true;
  const rpc = engine.rpc;
  if (!rpc) return false;
  if ((rpc._pending?.size ?? 0) > 0) return true;
  if ((rpc._openUiRequests?.size ?? 0) > 0) return true;
  return false;
}

/**
 * 一次 ⟳：清缓存后的重读 → 问引擎要表 → 判是否需要重启 → 空闲则自动重启该列一次并重取。
 * 编排在这里（可单测），真实重启动作由 deps.restartEngine 实现（index.mjs 只换该列子进程）。
 *
 * @param {object} engine
 * @param {object} deps
 * @param {()=>object} deps.readModelsConfig   重读凭据/目录（force=true 语义由调用方保证）
 * @param {(raw:any[], providers:Set<string>)=>any[]} deps.annotate  标 configured
 * @param {(engine:object, raw:any[], cfg:object)=>boolean} deps.needsRestart  引擎是否还拿着旧表
 * @param {(engine:object, raw:any[], cfg:object)=>void} deps.remember      记本次表/文件指纹
 * @param {(engine:object)=>Promise<object>} deps.restartEngine             重启该列引擎并等 idle
 * @param {(level:string,event:string,fields?:object)=>void} [deps.log]
 * @returns {Promise<{raw:any[], annotated:any[], cfg:object, before:object|null, restarted:boolean, busy:boolean, needsEngineRestart:boolean}>}
 */
export async function reloadModelsForEngine(engine, deps) {
  const { readModelsConfig, annotate, needsRestart, remember, restartEngine, log = () => {} } = deps;
  const before = engine?.extra?.modelsSnapshot ?? null;
  const fetchOnce = async () => {
    const data = await engine.rpc.request("get_available_models");
    return data?.models ?? [];
  };

  const cfg = readModelsConfig();
  let raw = await fetchOnce();
  // 先判「是否需要重启」（用的是**上一次**的表 + 文件指纹），再记本次快照
  let needsEngineRestart = needsRestart(engine, raw, cfg);
  remember(engine, raw, cfg);

  let restarted = false;
  let busy = false;
  if (needsEngineRestart) {
    if (engineBusyForRestart(engine)) {
      busy = true;
      log("info", "models_reload_busy", { engine: engine?.id ?? null, state: engine?.state ?? null });
    } else {
      const oldPid = engine.rpc?.snapshot?.().pid ?? null;
      log("info", "models_reload_restart_start", { engine: engine?.id ?? null, oldPid });
      await restartEngine(engine); // 只换该列子进程（绝不重启桥、不影响其它列）
      restarted = true;
      raw = await fetchOnce();
      needsEngineRestart = needsRestart(engine, raw, cfg);
      remember(engine, raw, cfg);
      log("info", "models_reload_restart_done", {
        engine: engine?.id ?? null,
        oldPid,
        newPid: engine.rpc?.snapshot?.().pid ?? null,
        needsEngineRestart,
      });
    }
  }

  const annotated = annotate(raw, cfg.providers);
  // 铁律（#70）：空表不覆盖缓存——否则⟳一次就把旧表抹成「就绪的 0 个模型」
  if (annotated.length > 0) noteModelsCache(engine, annotated);
  return { raw, annotated, cfg, before, restarted, busy, needsEngineRestart };
}
