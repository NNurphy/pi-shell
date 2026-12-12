// pi-shell bridge · #77a 命令体系（桥侧唯一真源）
//
// 为什么需要它（设计 `docs/design/v1.8-interaction-upgrade.md` §2.1）：
// pi 1.9.1 的 `get_commands` 只返回 extension commands / prompt templates / skills，
// **不含内置命令**（TUI 层实现，RPC 协议里没有「执行内置命令」）。所以手打 `/reload`
// 会当成普通用户消息发给模型 → 模型回一句话 → 体感「命令没用」。
//
// 本模块的职责边界（§2.1.4 性能预算，硬约束）：
//   - 只有静态数据 + 纯函数；**模块加载时零 IO、零进程、零 import**（`node:` 都不需要）；
//   - 不在请求路径上读文件；副作用全部交给 index.mjs 的派发层；
//   - 命令表 26 条来自 §2.1.3 的矩阵，逐条给出「实现类别 / 生效方式 / 跑着时是否允许」。
//
// 实现类别（矩阵原文）：
//   C1 直通：pi 有对应 RPC，桥直接调。
//   C2 壳内：语义等价物是 pi-shell 自己的能力（面板 / 引擎重启 / 配置文件）。
//   C3 外部进程：必须借 `pi` CLI 或 `gh`（按需拉起一个进程，不常驻）。
//   C4 不移植：本批明确不给，面板里灰显 + 一句「为什么」。

export const PI_VERSION = "1.9.1";

/**
 * 26 条内置命令静态表（§2.1.3 逐行对应，顺序与矩阵一致）。
 * @type {ReadonlyArray<{name:string, cls:"C1"|"C2"|"C3"|"C4", desc:string,
 *   acceptsArgs:boolean, needsRestart:boolean, busy:"allow"|"deny", piVersion:string, reason?:string}>}
 */
const TABLE = [
  { name: "new", cls: "C2", desc: "打开「新建会话 · 选项目」弹层", acceptsArgs: false, needsRestart: false, busy: "deny" },
  { name: "resume", cls: "C2", desc: "聚焦左侧会话列表 + 搜索框（列表就是 resume）", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "name", cls: "C1", desc: "设置会话名（同步侧栏标题）；无参回显当前名", acceptsArgs: true, needsRestart: false, busy: "allow" },
  { name: "session", cls: "C1", desc: "会话信息卡（tokens / 成本 / 上下文用量）", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "tree", cls: "C2", desc: "打开会话树面板", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "fork", cls: "C1", desc: "从某条历史用户消息开一个新会话", acceptsArgs: false, needsRestart: false, busy: "deny" },
  { name: "clone", cls: "C1", desc: "在当前位复制本会话", acceptsArgs: false, needsRestart: false, busy: "deny" },
  { name: "compact", cls: "C1", desc: "压缩上下文（可追加自定义说明）", acceptsArgs: true, needsRestart: false, busy: "deny" },
  { name: "import", cls: "C2", desc: "导入 JSONL 会话（校验 header → 复制进会话目录 → 接管）", acceptsArgs: true, needsRestart: false, busy: "deny" },
  { name: "copy", cls: "C1", desc: "复制最后一条助手消息", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "export", cls: "C1", desc: "把会话导出成 HTML（可指定路径）", acceptsArgs: true, needsRestart: false, busy: "allow" },
  { name: "share", cls: "C3", desc: "用 gh gist 生成私有分享链接（需二次确认）", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "bug", cls: "C2", desc: "生成问题报告（版本 / 引擎状态 / 日志尾部）", acceptsArgs: true, needsRestart: false, busy: "allow" },
  { name: "trust", cls: "C2", desc: "写 ~/.pi/agent/trust.json，下次启动生效", acceptsArgs: false, needsRestart: true, busy: "allow" },
  { name: "mcp", cls: "C2", desc: "打开 MCP 面板（含按项目记忆）", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "reload", cls: "C2", desc: "重启本列引擎（会话 / 模型 / 思考 / MCP 全保留）", acceptsArgs: false, needsRestart: false, busy: "deny" },
  { name: "hotkeys", cls: "C2", desc: "列内快捷键卡（pi-shell 自己的键位）", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "changelog", cls: "C2", desc: "读 pi 安装目录的 CHANGELOG 最新几条", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "quit", cls: "C2", desc: "停本列引擎（确认后执行，不等于退出 pi-shell）", acceptsArgs: false, needsRestart: false, busy: "allow" },
  { name: "settings", cls: "C2", desc: "打开设置面板（本壳项 + pi 常用项），重启后生效", acceptsArgs: false, needsRestart: true, busy: "allow" },
  { name: "model", cls: "C1", desc: "切换模型；无参打开顶栏模型下拉", acceptsArgs: true, needsRestart: false, busy: "allow" },
  { name: "thinking", cls: "C1", desc: "设置思考级别；无参聚焦顶栏 thinking 下拉", acceptsArgs: true, needsRestart: false, busy: "allow" },
  { name: "scoped-models", cls: "C2", desc: "编辑 settings.enabledModels（模型循环清单），重启后生效", acceptsArgs: false, needsRestart: true, busy: "allow" },
  { name: "login", cls: "C3", desc: "拉起 pi auth login <provider>（要交互）", acceptsArgs: true, needsRestart: false, busy: "allow" },
  { name: "logout", cls: "C3", desc: "pi auth logout <provider>（无交互，退出码即结果）", acceptsArgs: true, needsRestart: false, busy: "allow" },
  {
    name: "llama",
    cls: "C4",
    desc: "本地 llama.cpp 路由管理：不移植",
    acceptsArgs: false,
    needsRestart: false,
    busy: "allow",
    reason: "需要 TUI 交互 + 启停本地 llama.cpp 服务，塞进网页壳只会变成半个坏的；请用终端 `pi` 里的 /llama。",
  },
];

export const BUILTIN_COMMANDS = Object.freeze(
  TABLE.map((cmd) => Object.freeze({ piVersion: PI_VERSION, ...cmd })),
);

// 名字 → 条目（拦截路径上只做一次 Map.get，§2.1.4）
const BY_NAME = new Map(BUILTIN_COMMANDS.map((cmd) => [cmd.name, cmd]));

/** 取一条内置命令的静态定义（未知 → null） */
export function getBuiltinCommand(name) {
  if (typeof name !== "string") return null;
  return BY_NAME.get(name.trim().toLowerCase()) ?? null;
}

/**
 * `/name [args]` → `{ name, args }`；**不是**斜杠开头、名字不在表里 → `null`。
 *
 * 口径（§2.1.3 末段）：未知命令保持今天的行为 —— 当普通文本发出去，不误伤 `/xxx` 这类正文。
 * 前导空格（`  /reload`）不算命令；`/plan` 不在这张表里（它是桥侧改写，见 index.mjs）。
 */
export function parseBuiltin(message) {
  if (typeof message !== "string") return null;
  if (!message.startsWith("/")) return null;
  const body = message.slice(1);
  const sep = body.search(/\s/);
  const name = (sep === -1 ? body : body.slice(0, sep)).trim().toLowerCase();
  if (!name || !BY_NAME.has(name)) return null;
  const args = sep === -1 ? "" : body.slice(sep).trim();
  return { name, args };
}

/**
 * 纯函数路由：命中内置表 → 判别式对象；不在表里 → null。
 * **不得 await 任何东西**；副作用（RPC / 文件 / 进程 / 前端动作）全部交给 index.mjs 的派发层。
 *
 * @param {{name:string, args?:string, engine?:object, ctx?:object}} input
 * @returns {{kind:"rpc", command:string, params:object, echo?:string}
 *   | {kind:"local", action:string, args:object}
 *   | {kind:"ui", action:string, args:object}
 *   | {kind:"external", cmd:string, args:string[]}
 *   | {kind:"unsupported", reason:string, terminalHint:string}
 *   | null}
 */
export function routeBuiltin({ name, args } = {}) {
  const cmd = getBuiltinCommand(name);
  if (!cmd) return null;
  const text = typeof args === "string" ? args.trim() : String(args ?? "").trim();

  switch (cmd.name) {
    // ---------- C1 直通（pi 有对应 RPC）----------
    case "name":
      // 无参回显（矩阵：`set_session_name` + 同步 titles sidecar；无参回显）
      return text
        ? { kind: "rpc", command: "set_session_name", params: { name: text } }
        : { kind: "rpc", command: "get_state", params: {}, echo: "sessionName" };
    case "session":
      return { kind: "rpc", command: "get_session_stats", params: {} };
    case "fork":
      return text
        ? { kind: "rpc", command: "fork", params: { entryId: text } }
        : { kind: "rpc", command: "get_fork_messages", params: {} };
    case "clone":
      return { kind: "rpc", command: "clone", params: {} };
    case "compact":
      return { kind: "rpc", command: "compact", params: text ? { customInstructions: text } : {} };
    case "copy":
      return { kind: "rpc", command: "get_last_assistant_text", params: {} };
    case "export":
      return { kind: "rpc", command: "export_html", params: text ? { outputPath: text } : {} };
    case "model": {
      // 无参 → 打开顶栏模型下拉（矩阵原文），带参才直通 set_model
      if (!text) return { kind: "ui", action: "open-model-picker", args: {} };
      const slash = text.indexOf("/");
      if (slash <= 0 || slash === text.length - 1) {
        return { kind: "ui", action: "open-model-picker", args: { query: text } };
      }
      return {
        kind: "rpc",
        command: "set_model",
        params: { provider: text.slice(0, slash), modelId: text.slice(slash + 1) },
      };
    }
    case "thinking":
      return text
        ? { kind: "rpc", command: "set_thinking_level", params: { level: text } }
        : { kind: "ui", action: "focus-thinking", args: {} };

    // ---------- C2 桥能直接做的（local）----------
    case "reload":
      return { kind: "local", action: "restart", args: {} };
    case "trust":
      return { kind: "local", action: "trust", args: {} };
    case "import":
      return { kind: "local", action: "import", args: { path: text } };

    // ---------- C2 必须前端做的（ui，见 #77b）----------
    case "new":
      return { kind: "ui", action: "new", args: {} };
    case "resume":
      return { kind: "ui", action: "resume", args: {} };
    case "tree":
      return { kind: "ui", action: "tree", args: {} };
    case "bug":
      return { kind: "ui", action: "bug", args: { description: text } };
    case "mcp":
      return { kind: "ui", action: "mcp", args: {} };
    case "hotkeys":
      return { kind: "ui", action: "hotkeys", args: {} };
    case "changelog":
      return { kind: "ui", action: "changelog", args: {} };
    case "settings":
      return { kind: "ui", action: "settings", args: {} };
    case "scoped-models":
      return { kind: "ui", action: "scoped-models", args: {} };
    case "quit":
      return { kind: "ui", action: "quit-confirm", args: {} };

    // ---------- C3 外部进程（不执行，交前端 / 用户确认后拉起）----------
    case "share":
      // 会话可能含敏感内容 → 矩阵要求默认二次确认；#77a 只把意图交给前端
      return { kind: "ui", action: "share-confirm", args: {} };
    case "login":
      return { kind: "external", cmd: "pi", args: ["auth", "login", ...(text ? [text] : [])] };
    case "logout":
      return { kind: "external", cmd: "pi", args: ["auth", "logout", ...(text ? [text] : [])] };

    // ---------- C4 不移植 ----------
    case "llama":
      return {
        kind: "unsupported",
        reason: cmd.reason ?? "本批不移植",
        terminalHint: "在终端运行 `pi`，然后输入 /llama",
      };

    default:
      return null;
  }
}

/**
 * `/api/commands` 合并用的形状（`source:"builtin"`，与既有内置 plan 同构扩展）。
 * 纯派生：每次返回新数组，调用方可自由排序 / 过滤。
 */
export function builtinCommandList() {
  return BUILTIN_COMMANDS.map((cmd) => {
    const item = {
      name: cmd.name,
      description: cmd.desc,
      source: "builtin",
      cls: cmd.cls,
      acceptsArgs: cmd.acceptsArgs,
      needsRestart: cmd.needsRestart,
      busy: cmd.busy,
    };
    if (cmd.reason) item.reason = cmd.reason;
    return item;
  });
}
