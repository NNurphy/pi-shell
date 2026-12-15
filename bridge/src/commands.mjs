// pi-shell bridge · zero-import builtin slash-command catalog & pure router
export const PI_VERSION = "1.9.1";

// [name, cls, desc, acceptsArgs, needsRestart, busy, reason?]
const RAW_TABLE = [
  ["new", "C2", "打开「新建会话 · 选项目」弹层", false, false, "deny"],
  ["resume", "C2", "聚焦左侧会话列表 + 搜索框（列表就是 resume）", false, false, "allow"],
  ["name", "C1", "设置会话名（同步侧栏标题）；无参回显当前名", true, false, "allow"],
  ["session", "C1", "会话信息卡（tokens / 成本 / 上下文用量）", false, false, "allow"],
  ["tree", "C2", "打开会话树面板", false, false, "allow"],
  ["fork", "C1", "从某条历史用户消息开一个新会话", false, false, "deny"],
  ["clone", "C1", "在当前位复制本会话", false, false, "deny"],
  ["compact", "C1", "压缩上下文（可追加自定义说明）", true, false, "deny"],
  ["import", "C2", "导入 JSONL 会话（校验 header → 复制进会话目录 → 接管）", true, false, "deny"],
  ["copy", "C1", "复制最后一条助手消息", false, false, "allow"],
  ["export", "C1", "把会话导出成 HTML（可指定路径）", true, false, "allow"],
  ["share", "C3", "用 gh gist 生成私有分享链接（需二次确认）", false, false, "allow"],
  ["bug", "C2", "生成问题报告（版本 / 引擎状态 / 日志尾部）", true, false, "allow"],
  ["trust", "C2", "写 ~/.pi/agent/trust.json，下次启动生效", false, true, "allow"],
  ["mcp", "C2", "打开 MCP 面板（含按项目记忆）", false, false, "allow"],
  ["reload", "C2", "重启本列引擎（会话 / 模型 / 思考 / MCP 全保留）", false, false, "deny"],
  ["hotkeys", "C2", "列内快捷键卡（pi-shell 自己的键位）", false, false, "allow"],
  ["changelog", "C2", "读 pi 安装目录的 CHANGELOG 最新几条", false, false, "allow"],
  ["quit", "C2", "停本列引擎（确认后执行，不等于退出 pi-shell）", false, false, "allow"],
  ["settings", "C2", "打开设置面板（本壳项 + pi 常用项），重启后生效", false, true, "allow"],
  ["model", "C1", "切换模型；无参打开顶栏模型下拉", true, false, "allow"],
  ["thinking", "C1", "设置思考级别；无参聚焦顶栏 thinking 下拉", true, false, "allow"],
  ["scoped-models", "C2", "编辑 settings.enabledModels（模型循环清单），重启后生效", false, true, "allow"],
  ["login", "C3", "拉起 pi auth login <provider>（要交互）", true, false, "allow"],
  ["logout", "C3", "pi auth logout <provider>（无交互，退出码即结果）", true, false, "allow"],
  ["llama", "C4", "本地 llama.cpp 路由管理：不移植", false, false, "allow", "需要 TUI 交互 + 启停本地 llama.cpp 服务，塞进网页壳只会变成半个坏的；请用终端 `pi` 里的 /llama。"],
];

export const BUILTIN_COMMANDS = Object.freeze(RAW_TABLE.map(([name, cls, desc, acceptsArgs, needsRestart, busy, reason]) =>
  Object.freeze(reason ? { piVersion: PI_VERSION, name, cls, desc, acceptsArgs, needsRestart, busy, reason } : { piVersion: PI_VERSION, name, cls, desc, acceptsArgs, needsRestart, busy }),
));

const BY_NAME = new Map(BUILTIN_COMMANDS.map((cmd) => [cmd.name, cmd]));

export function getBuiltinCommand(name) {
  return typeof name === "string" ? (BY_NAME.get(name.trim().toLowerCase()) ?? null) : null;
}

export function parseBuiltin(message) {
  if (typeof message !== "string" || !message.startsWith("/")) return null;
  const body = message.slice(1), sep = body.search(/\s/);
  const name = (sep === -1 ? body : body.slice(0, sep)).trim().toLowerCase();
  if (!name || !BY_NAME.has(name)) return null;
  return { name, args: sep === -1 ? "" : body.slice(sep).trim() };
}

const SIMPLE_UI = new Set(["new", "resume", "tree", "mcp", "hotkeys", "changelog", "settings", "scoped-models"]);

export function routeBuiltin({ name, args } = {}) {
  const cmd = getBuiltinCommand(name);
  if (!cmd) return null;
  const text = typeof args === "string" ? args.trim() : String(args ?? "").trim();
  if (SIMPLE_UI.has(cmd.name)) return { kind: "ui", action: cmd.name, args: {} };
  switch (cmd.name) {
    case "name": return text ? { kind: "rpc", command: "set_session_name", params: { name: text } } : { kind: "rpc", command: "get_state", params: {}, echo: "sessionName" };
    case "session": return { kind: "rpc", command: "get_session_stats", params: {} };
    case "fork": return text ? { kind: "rpc", command: "fork", params: { entryId: text } } : { kind: "rpc", command: "get_fork_messages", params: {} };
    case "clone": return { kind: "rpc", command: "clone", params: {} };
    case "compact": return { kind: "rpc", command: "compact", params: text ? { customInstructions: text } : {} };
    case "copy": return { kind: "rpc", command: "get_last_assistant_text", params: {} };
    case "export": return { kind: "rpc", command: "export_html", params: text ? { outputPath: text } : {} };
    case "model": {
      if (!text) return { kind: "ui", action: "open-model-picker", args: {} };
      const slash = text.indexOf("/");
      if (slash <= 0 || slash === text.length - 1) return { kind: "ui", action: "open-model-picker", args: { query: text } };
      return { kind: "rpc", command: "set_model", params: { provider: text.slice(0, slash), modelId: text.slice(slash + 1) } };
    }
    case "thinking": return text ? { kind: "rpc", command: "set_thinking_level", params: { level: text } } : { kind: "ui", action: "focus-thinking", args: {} };
    case "reload": return { kind: "local", action: "restart", args: {} };
    case "trust": return { kind: "local", action: "trust", args: {} };
    case "import": return { kind: "local", action: "import", args: { path: text } };
    case "bug": return { kind: "ui", action: "bug", args: { description: text } };
    case "quit": return { kind: "ui", action: "quit-confirm", args: {} };
    case "share": return { kind: "ui", action: "share-confirm", args: {} };
    case "login": return { kind: "external", cmd: "pi", args: ["auth", "login", ...(text ? [text] : [])] };
    case "logout": return { kind: "external", cmd: "pi", args: ["auth", "logout", ...(text ? [text] : [])] };
    case "llama": return { kind: "unsupported", reason: cmd.reason ?? "本批不移植", terminalHint: "在终端运行 `pi`，然后输入 /llama" };
    default: return null;
  }
}

export function builtinCommandList() {
  return BUILTIN_COMMANDS.map((cmd) => {
    const item = { name: cmd.name, description: cmd.desc, source: "builtin", cls: cmd.cls, acceptsArgs: cmd.acceptsArgs, needsRestart: cmd.needsRestart, busy: cmd.busy };
    if (cmd.reason) item.reason = cmd.reason;
    return item;
  });
}
