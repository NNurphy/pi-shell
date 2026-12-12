// pi-shell bridge · 扩展状态灯（setStatus）快照（#70）
//
// 事故：`setStatus` 帧只在「当时有 SSE 连接」时广播（控制帧按设计不进回放），
// 新连接 / 刷新页面拿不到既有状态 → ARCHON 的灯掉了就再也回不来
// （HELIOS 碰巧 `turn_end` 会重发才显得有）。
//
// 口径（本模块是唯一实现，index.mjs 只做接线）：
//   - `updateExtStatus(map, record)`：只认 `extension_ui_request` + `method === "setStatus"`；
//     statusText 为空（省略 / 非字符串 / trim 后空串）→ 删除该 key；其余记录忽略。
//     key 缺省 `"default"`，ANSI 颜色码剥掉（与前端 #69 同一口径，避免同一盏灯两边文本不一致）。
//   - `snapshotFrames(map)`：把当前灯生成 `extension_ui_request/setStatus` 帧数组
//     （按 key 字典序，位置稳定），连接建立时**只写给该连接**、不进广播、不进尾部缓冲。
// 控制帧类型表（CONTROL_FRAME_TYPES）不动：快照是「新连接现发」，不是回放旧帧。

/** setStatus 的缺省 key（与 pi 1.9.1 docs/rpc-extension-ui.md / 前端 column.js 一致） */
export const DEFAULT_STATUS_KEY = "default";
const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;

/** 一条 record 是不是 setStatus 帧（其余扩展 UI 方法不动状态灯） */
export function isSetStatus(record) {
  return record?.type === "extension_ui_request" && record?.method === "setStatus";
}

/** 归一化 statusKey：非空字符串用之，否则落到缺省 key（不做 String() 强转，避免把对象当 key） */
export function statusKeyOf(record) {
  return typeof record?.statusKey === "string" && record.statusKey ? record.statusKey : DEFAULT_STATUS_KEY;
}

/** 归一化 statusText：只接受字符串；剥 ANSI 后 trim。空 = 清除该 key */
export function statusTextOf(record) {
  if (typeof record?.statusText !== "string") return "";
  return record.statusText.replace(ANSI_PATTERN, "").trim();
}

/**
 * 用一条 record 更新状态灯表（原地改：Map 由调用方持有，引擎生命周期内唯一）。
 * @param {Map<string,string>|null} map
 * @param {any} record pi RPC 记录
 * @returns {Map<string,string>|null} 同一个 map（非 setStatus 记录原样返回，便于链式判断）
 */
export function updateExtStatus(map, record) {
  if (!(map instanceof Map)) return map ?? null;
  if (!isSetStatus(record)) return map;
  const key = statusKeyOf(record);
  const text = statusTextOf(record);
  if (text) map.set(key, text);
  else map.delete(key);
  return map;
}

/**
 * 当前状态灯 → `extension_ui_request` 帧数组（新连接专用快照）。
 * 按 key 字典序输出：同一批灯每次重报位置固定（与前端 #69 的排序口径一致）。
 * @param {Map<string,string>|null} map
 * @param {{idPrefix?:string}} [opts]
 */
export function snapshotFrames(map, { idPrefix = "ext-status-snapshot" } = {}) {
  if (!(map instanceof Map) || map.size === 0) return [];
  return [...map.entries()]
    .filter(([, text]) => typeof text === "string" && text !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([statusKey, statusText], index) => ({
      type: "extension_ui_request",
      id: `${idPrefix}-${statusKey}-${index + 1}`,
      method: "setStatus",
      statusKey,
      statusText,
    }));
}
