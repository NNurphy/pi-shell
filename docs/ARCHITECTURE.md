# ARCHITECTURE · 架构与代码地图

> 适用范围：**pi-shell v2.2.0**（Android 移动端重塑与 PWA + 单向 Webhook 推送 + 双端跳轮 + 文件智能打开/直出 + 模型徽标与列表修复 + 通用会话模型一致性守卫：bridge + 原生 ESM 前端，运行于本机官方 pi 1.9.1）
> 最后更新：2026-12-26（v2.2.0 生效；见 §24.6–§24.7；2.1.1：取消 `.entry` 占位高度估算与 `ResizeObserver` 贴底稳态、`.col-status` 三合一状态条、气泡防遮挡与居中 `#jump-bottom`，§24.5）
> 维护者：开发 Agent（下一任）
>
> **维护约定**：每次小版本发版（`x.Y.0`）必须更新本文的版本号与新增机制小节（见 `docs/RUNBOOK.md` §3）。
>
> 契约与实测事实以 `docs/03-design.md` 为准；本文只做"人读版"地图，不复制契约。
> **公仓说明**：开发期的门禁 / 证据脚本（`scripts/evidence/`、`scripts/test-gate.mjs` 等）不随公仓发布，文中提到时只用于解释机制。
> 两者冲突时：**代码 > 本文 > 设计文档**（`docs/03` 的版本号目前停在 v1.2.2，v1.3.0 新增的四个端点只在代码与本文件里有记录）。

---

## 0. 一页速览

| 层 | 是什么 | 关键文件 | 不变量 |
|---|---|---|---|
| 浏览器 | 一套原生 ESM 网页，零构建、零远程资源 | `web/index.html`、`web/src/*.js` | 每列一个 `clientId = <tab>#cN`，一列 = 一个会话 = 一份 SSE |
| 桥 | Node ESM，零第三方依赖，只绑回环（可选 Tailscale 双栈） | `bridge/src/*.mjs` | 不改会话文件（唯一显式例外：用户主动「重定位」，只改 `header.cwd`，§17）；只读 git；日志不记正文 |
| 引擎池 | 一到多个 `pi --mode rpc` 子进程，按列归属 | `bridge/src/engines.mjs` | 上限 4、**默认不自动回收（`idlePolicy=never`；显式 `PI_SHELL_IDLE_MS` 才 `timed`，流式中 pin，2h 兜底）**、池满 4/4 不淘汰（503 + 提示去资源面板释放）、同会话不得双开（无人看管的孤儿引擎可接管） |
| 引擎 | 官方 pi 1.9.1，用同一份 `~/.pi/agent` | `bridge/src/rpc.mjs` | JSONL over stdio，stdout 只放协议数据 |

当前并发口径：**并发 = 列**（**1–2 列 / 页**；v1.7.1 起 `MAX_COLUMNS=2`，三列退场），**引擎 = 列 + 引导引擎**（上限 4，`PI_SHELL_MAX_ENGINES` 可改）。
v1.0.x 的"每个浏览器标签页一个引擎"仍成立（一个标签页默认 1 列），但同一标签页里开 2 列就等于 2 个引擎。

---

## 1. 三层结构与数据流

```
┌──────────────── 浏览器（http://127.0.0.1:7788，桌面；Tailscale 模式另有 http://100.x:7788）────────────────┐
│ web/index.html + 原生 ESM                                                                    │
│   main.js    外壳编排：建/关列、活动列、顶栏跟随、命令面板、设置、MCP 面板、重启桥、健康轮询(2s)   │
│   column.js  一列的全套状态：会话流 / Composer / 滚动 / SSE / 列表打开 / 本轮改动 / 列头          │
│   list.js    会话列表：cwd 分组 + AGENT 板块 + 虚拟化 + 内存过滤                                  │
│   render.js  条目 → DOM：thinking/工具折叠、工具耗时与嵌套、图片                                    │
│   markdown.js / stream.js  MD 子集渲染（含 `file:///` 短标签解析） / 流式增量状态                    │
└──▲────────────────────────┬──────────────────────────────┬──────────────────────────────────────┘
   │ ① SSE（每列一条）        │ ② HTTP /api/*（带 X-Pi-Shell-Client） │ ③ 静态 /src/*（CSP 在响应头）
   │ GET /api/events?client=  │                                       │
┌──┴────────────────────────▼───────────────────────────────────────▼──────────────────────────────┐
│ bridge（Node ESM，零依赖）                                                                        │
│   index.mjs       路由 / 静态 / SSE 广播 / 会话打开两段式编排 / 引擎重启 / 本轮改动接线 / 日志       │
│   wake-lock.mjs   Windows 任务运行防休眠（ES_SYSTEM_REQUIRED，严禁 ES_DISPLAY_REQUIRED，stdin EOF 释放） │
│   engines.mjs     引擎池：getOrCreate · own(claim) · release · sweep(never|timed) · sessionOwner(409) │
│   rpc.mjs         spawn(process.execPath, cli.js) + JSONL 请求配对 + 崩溃退避重启                    │
│   framing.mjs     只按 \n 切分 + 半行缓冲 + 32MiB 单行上限                                          │
│   mcp-config.mjs  MCP 按需：配置校验/原子写/cwd 规则/临时 agentDir（shim）构建与回收                │
│   origins.mjs     会话来源分类（user/agent/test）+ 元数据文件 持久化 + 工具执行窗口                  │
│   sessions.mjs    会话扫描与摘要（只读）/ readSessionEntries（读文件先渲染）                        │
│   turn-changes.mjs 本轮改动快照（write/edit 前后各一份）+ diff 现算                                 │
│   models-config.mjs 只列已配置模型（auth.json / credentials.env）                                  │
│   session-delete.mjs 真删除（先移到 backups/deleted-sessions/<ts>/）                               │
│   files.mjs / git.mjs  工作区只读文件 / 只读 git（GIT_OPTIONAL_LOCKS=0）                            │
│   bind.mjs        绑定地址解析（loopback / tailscale 双栈 / 显式 IP / 0.0.0.0 拒绝）                │
└──▲────────────────────────────────────────────────────────────────▲─────────────────────────────┘
   │ stdin：命令 JSONL（带 id）                                        │ stdout：response / 事件 JSONL
┌──┴──────────────────────────────────────────────────────────────────┴─────────────────────────────┐
│ 引擎池：N 个 `pi 1.9.1 --mode rpc [--session-dir …] [--no-mcp]`                                    │
│   每个子进程独立 PI_CODING_AGENT_DIR（默认 ~/.pi/agent；勾了 MCP 时指向临时 shim 目录）             │
└───────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **① SSE 按引擎路由**：`broadcast(engine, payload)` 只写给 `engine.extra.sseClients`——也就是只写给"这一列"的那条 `EventSource`。帧里带 `engine`（= 该列的 clientId），列与列之间不会串流。**已落盘的历史不缓存**，补齐靠 `session/open` + `GET /api/session/entries?since=<最后 entryId>`（`resync` 帧要求全量重载）；**未落盘的尾巴**（v1.5，`sse-tail.mjs`）按 `?since=` / `Last-Event-ID` 回放，先发一帧 `resume={from,to,truncated}`（见 §13.4）。
- **② HTTP**：35 条路由（`bridge/src/index.mjs` 实点，v1.6.0 新增 `GET /api/plan`），契约以 `docs/03 §5` 为单一事实来源。
- **③ 静态**：仅 `web/`，禁目录列表，越界/符号链接 403。

---

## 2. 引擎池（`bridge/src/engines.mjs`）

一个 `Engine = {id, rpc, owner, mcp[], pinned, createdAt, lastSeenAt, extra}`；`extra` 挂桥侧状态（`cwd`、`claim`、`sseClients`、`pendingExtDialogs`、`restarting`）。池只做**生命周期**，协议仍由 `rpc.mjs` 负责。

| 动作 | 触发 | 口径 |
|---|---|---|
| 创建 | `POST /api/engine/claim`、`/api/events`、任一"操作型"端点首次带新 clientId | `getOrCreate(clientId)`：先 `sweep()` 清僵尸 → `find()` 命中就复用 → 否则 `full()` 判上限 → 新建 |
| 上限 | `PI_SHELL_MAX_ENGINES`（默认 **4**） | 池满 → `503 PI_NOT_READY`「引擎池已满（4/4）。可在右上「资源」面板释放不用的列…」——**不淘汰任何在用引擎**（v1.8.0，`#80`） |
| 活引擎口径 | `isAlive()` | `pinned` 引导引擎算活着；`stopping` 不算；**`streaming` 算活着（S1：pin，超过 `MAX_PIN_MS`=2h 才不算）**；有 SSE 连接算活着。**`idlePolicy="never"`（默认）下池内记录一律算活**（不存在"过了 idleMs 就算死"）；只有 `timed` 才按 `idleMs` 判。**不数池内全部记录**（旧实现把僵尸算活，导致关掉标签页后 60s 内重开被误判超限） |
| 认领 | 标签页第一次来（`X-Pi-Shell-Client` 或 `?client=`） | `own(engine, clientId)`：池内键与 `id` 同步改名（SSE 帧/health 里显示的就是列标识），`pinned=false` → 从此按普通引擎处理（是否被空闲回收由 `idlePolicy` 决定，默认 `never` 不回收）。启动即拉起的**引导引擎**被第一个来认领的列拿走，不额外起进程 |
| 回收 | `sweep()`，每 **5s** 一轮 | 先跳过 `stopping` / `pinned` / **`streaming`（S1）** / 有 SSE；**`idlePolicy="never"`（默认）→ 到此为止，不做空闲回收**；只有 `timed`（显式 `PI_SHELL_IDLE_MS`）才继续判 `idleMs` → 命中 → `release(engine, "idle-sweep")`：先 `rpc.stop()`，再 `onRemove(engine)`（MCP shim 的临时目录就在这里删） |
| S1 pin | 状态变化钩子（`bridge/src/index.mjs` `noteEngineState()`） | `streaming` → `noteStreaming()` 记本轮起点（`streamStartedAt`）；`idle`（含 `agent_settled`）→ `noteSettled()` 清起点 + `touch()`，再按 `idleMs` 回收（**仅 `timed`**）。流式超过 `MAX_PIN_MS`（2h）→ 允许回收并记 `warn engine_pin_expired`（兜底，防卡死占槽）。`PI_SHELL_IDLE_MS` 显式设置才切到 `timed`（`resolveIdlePolicy()`；未设/空串 → `never`） |
| S3 接管 | `POST /api/session/open` 命中别的引擎占着同一会话时 | `pool.adoptable()` 四条全中（同会话 + 非自己 + **无 SSE** + 静默 ≥ `ADOPT_GRACE_MS`）才走 `pool.adopt()`：**先 `release` 本 clientId 的旧引擎，再 `own()`**（同键覆盖会静默丢进程） |
| 同会话保护 | `POST /api/session/open` 之前 | `sessionOwner(sessionFile, {except})`：比对 `rpc.lastGetState.sessionFile` **和** `extra.claim`（attach 未完成时的占位），路径归一 + 大小写不敏感；命中别的引擎 → `409 CONFLICT`「该会话已在另一个标签页打开」。**例外**：命中引擎无 SSE 且静默 ≥30s（`PI_SHELL_ADOPT_GRACE_MS`）→ 可接管（S3，见 §13.5），有活跃标签仍然 409 |
| 重启（应用 MCP） | `POST /api/engine/restart {client, mcp:[…]}` | 见 §3；名单不变 → 幂等返回 `restarted:false`（不白停一次子进程）；`streaming` 中或正在重启 → `409` |

**引导引擎（pinned）**：桥启动就拉起一条 pi，既有脚本（`waitHealth`）依赖它；未被认领前不参与空闲回收，被认领后按普通引擎处理。

**引擎归属（操作型 vs 全局）**：`claim / events / session/open|new|entries|tree|fork|clone / prompt / abort / clear-queue / model / thinking / thinking-levels / stats / ext-ui-response / workspace / turn-changes(按列 cwd) / engine/restart` 走**调用方自己的引擎**；`health / sessions（含 DELETE）/ git/diff / files / file / models / models/reload / mcp/state / mcp/config / restart` 走**桥自身**（不额外起进程）。

---

## 3. MCP shim（`bridge/src/mcp-config.mjs`）

### 3.1 为什么需要它（硬事实）

pi 1.9.1 **没有**"按 server 选择性加载"的开关（`docs/03` H-16）：

- `--no-mcp` 是唯一内建开关，只能**全开 / 全关**；
- server 名单只从两处读：`<agentDir>/mcp.json`（全局）与 `<cwd>/.pi/mcp.json`（项目级，需受信任）；
- **没有** `--mcp-config`、**没有** `PI_MCP_CONFIG`；
- 唯一可重定向的是 `<agentDir>` 本身（`PI_CODING_AGENT_DIR`）。

### 3.2 做法：为一条引擎生成临时 agentDir

```
建引擎（mcp 非空）
  → createMcpShim({agentDir, servers, client})
       · 真实 agentDir 里的**目录** → symlink(…, "junction")（skills / install / memory / state …）
       · 真实 agentDir 里的**文件** → copyFile（settings.json / auth.json / models*.json …）
       · 只把 mcp.json 换成"只含选中 server"的生成文件（删掉 entry.enabled，选中即启用）
       · 目录：%TEMP%\pi-shell-mcp\<client 安全化>-XXXXXX
  → 子进程以 PI_CODING_AGENT_DIR=<shim> 启动（此时**不加** --no-mcp）
  → 回收 / 换名单 → cleanup()：rmSync 递归删（对 junction 只删链接、不动真实目录）
```

**选中集为空** → 不建 shim，子进程直接 `--no-mcp`（最省，单引擎整棵树 ≈90MB vs 全开 ≈544MB）。

### 3.3 名单从哪来

| 优先级 | 来源 | 说明 |
|---|---|---|
| 1 | 手动勾选（`POST /api/engine/restart {mcp:[…]}`） | 按列，覆盖一切；列头显示 `MCP·N` |
| 2 | cwd 规则 `rules[].cwd` | `~/.pi/agent/pi-shell-mcp.json`（`PI_SHELL_MCP_CONFIG` 可覆盖路径）；`*`/`?` 通配、**首条命中即止**、大小写不敏感 |
| 3 | `default` | 都不命中时用；缺省 `[]` = 不带 |

候选名单永远来自 `~/.pi/agent/mcp.json` 的 `mcpServers`（名称/command/args/env/description 原样继承）；`"enabled": false` 只是"默认休眠"，勾选照样能开。写了不存在的名字 → 静默剔除（`mcp_shim_unknown_server` 只进日志）。

### 3.4 已知限制（照实写）

- shim 里 `settings.json` / `auth.json` 是**拷贝**：引擎内对设置/token 的写入落在临时目录，重启时从真实目录重取（不写坏真实配置，但该引擎内改设置"看起来没生效"）。
- 名单变化必须**换子进程**（pi 不能进程内懒加载 MCP）；UI 有"约 1 秒重启 / 会话不变"提示与开关禁用态。
- 脚本直接 `claim` 带 `mcp` 不会立刻生效：响应给 `needsRestart:true`，要随后调 `POST /api/engine/restart`。
- 桥被强杀会残留 `%TEMP%\pi-shell-mcp\` 目录；下次启动兜底，可手删。
- `bilibili` 这类 `command` 指向本机绝对路径的自定义 server **未实测**。

---

## 4. 会话来源分类（`bridge/src/origins.mjs`）

机制级分类（不是给历史会话贴一次性标签），三类：`user` / `agent` / `test`。

判定顺序（命中即止，`classifyOrigin()` 是纯函数，便于单测）：

1. **手动覆盖**：元数据文件里已有记录 → 原样使用（可手改）。
2. **目录规则**：会话文件位于 `PI_SHELL_AGENT_SESSIONS_DIR`（默认 `~/.pi/agent/sessions-agents`）之下 → `agent`；元数据文件的键带根名前缀时无绝对路径也能判。
3. **工具执行窗口**：`header.timestamp` 落在任一引擎的 `tool_execution_start/end` 窗口 `[start-2s, end+5s]` 内 → `agent`。这是"AI 派生的会话"的机制指纹（AI 只能在工具调用期间派生新会话）。`ToolWindowTracker` 保留最近 200 个窗口，未闭合窗口按"至今仍在执行"处理。
4. **测试规则**：路径含 `pi-shell-probe` / `pi-shell-e2e` / `pi-shell-audit`，或 `header.cwd` 在系统临时目录下 → `test`。
5. 其余 → `user`。

持久化：`<agentDir>/sessions-origins.json`（覆盖 `PI_SHELL_SESSIONS_DIR` 时落在其同级目录）→ `{ "<相对会话根路径>": {origin, reason, classifiedAt} }`。键归一（`\`→`/`、去 `./`），原子写（tmp + rename），200ms 防抖合并写，超过 5000 条按 `classifiedAt` 删最旧。**桥自己维护的元数据文件，不写进 pi 的会话文件**。

界面口径：`/api/sessions` 默认不返回 `test` 会话；`agent` 会话进侧栏顶部独立板块「AGENT 会话（N）」并带 `AGENT` 徽标。

---

## 5. 会话树（前端派生，不改桥协议）

- 数据源：`GET /api/session/tree` = pi `get_tree` 的嵌套结构，**全部派生在前端**（父链 / depth / childCount / 子树节点数），桥不动。
- **主干优先**：默认只展开"当前 leaf 的父链"，兄弟折叠成一个"分支摘要行"（点开分页加载）。
- **扁平渲染**：一行一个 `div`，**不嵌套 DOM**（避免深链把布局吃掉）；缩进 = `min(depth, 3) * 12px`，超过 3 层显示 `D<depth>` 徽标而不是继续缩进。
- **深链兜底**：主干 > 1500 节点时根侧留 300 + 叶子侧留 1200、中间折叠成"展开 500"；DOM 行数硬上限 4000、每页 500 行。实测 949 层、5000 节点仍可用（首屏 85ms、DOM 行 1502）。
- **交互层**（v1.2.0 / PIX-2）：单击=选中（`aria-selected`，全局唯一，不动主对话）；双击或 `Enter`=在主对话中定位（`.is-located`）；`f`/「从此处继续」= `POST /api/session/fork`；「复制消息」= 剪贴板；`j`/`k` 上下选、`/` 聚焦搜索；「仅看分支点」只留 user 节点 / 分叉点 / 叶子。
- **三档展示口径**（v1.7.0，`web/src/main.js`）：顶部常驻切换条 `user`（仅我的消息，默认）/ `dialog`（完整对话）/ `raw`（全部原始节点）。`user` 与 `dialog` 都是**前端过滤派生**——隐去 `model_change` / `thinking_level_change` / `toolResult` 等技术噪音，补轮次号 / 时间 / 中文角色 / 工具数；`raw` 走既有主干/折叠/分页底盘，技术节点名中文化。切档**不改会话文件、不新增桥接口**，面板内部滚动时切换条置顶常驻。
- **fork 只支持 user 节点**：assistant / 工具节点按钮禁用并给 tooltip——刻意口径（从 AI 的话中间分叉没有语义）。

---

## 6. 本轮改动快照（`bridge/src/turn-changes.mjs`）

回答"这一轮 AI 到底改了哪些文件、改了什么"。

- **机制**：桥监听 pi 事件流的 `tool_execution_start` / `tool_execution_end`（外加流式 `toolcall_end` 预抓一次），对 write/edit 类工具（`args.path` / `args.file_path`）把文件拷到 `backups/turn-snapshots/<sessionId>/<turn>/<hash>-before|after`（可用 `PI_SHELL_TURN_SNAPSHOTS` 覆盖根目录）。
- **轮号**：会话内第 N 条 user 消息；旧会话的基数从会话文件里数回来（桥重启 / 打开旧会话都不错位）。
- **diff 来源**：读取时用 `git diff --no-index --unified=3` 现算（失败退化为空 diff，不阻塞工具执行）。
- **上限**：单轮 ≤50 个文件存内容、单文件 ≤2MiB、单轮总 ≤50MiB、单轮路径记录 ≤500、单文件 diff ≤512KiB（超出截断）；每会话只留最近 **20 轮**（启动时 + 每轮结束时清理）。
- **接口**：`GET /api/turn-changes?session=<id>&turn=<n>`（`turn` 省略 = 当前最近一轮）。
- **界面**：顶栏 `Changes` → 面板默认「本轮」（第 N 轮 · M 个文件，A/M/D + `+A −B` + 内联 diff），另一页「工作区」对齐 `git status --porcelain`；无改动显示空态。工作区干净/非 git 仓库时 Changes 按钮仍会在"本轮有改动"时出现。
- **已知竞态**：事件是异步回放而非 hook，桥收到时 pi 可能已经开始写文件 → `before` 偶发等于改后内容（diff 偏小）。

---

## 7. 安全边界

| 面 | 口径 | 实现 |
|---|---|---|
| 默认监听 | 只绑 `127.0.0.1`，不联网、无账号、无 cookie 登录 | `bind.mjs` `resolveBind()` 未设 `PI_SHELL_BIND` → loopback |
| 手机访问 | `PI_SHELL_BIND=tailscale` → 自动取 `tailscale ip -4`（失败再扫网卡 100.64.0.0/10）并**双栈**监听 `127.0.0.1` + `100.x`（同一端口、共享 handler） | 只走加密 tailnet，不开公网、不做端口转发 |
| 通配绑定 | `PI_SHELL_BIND=0.0.0.0` / `::` / `*` → **拒绝启动**（exit 1，文案给替代方案），除非 `PI_SHELL_ALLOW_LAN=1` | 日志 `bind_adjusted reason=wildcard_allowed_by_env` |
| 非法值 | 回落 `127.0.0.1` 并告警（不静默外露，也不静默崩溃） | `reason: invalid_bind` |
| 认证 | **无**——tailnet 即边界（能连到端口的人就能操作 pi） | 设计取舍，写进 USER-GUIDE 与 RUNBOOK §6.5 |
| 文件/Git | 只读；`resolve` + `realpath` 双重校验；文本 1MiB / 二进制 8MiB；`GIT_OPTIONAL_LOCKS=0` + 5s 超时 | `files.mjs` / `git.mjs` |
| 日志 | 只记动作（方法/路径/状态/耗时/事件名），**不记消息正文**，`API-key` / `tvly-` 类密钥兜底脱敏；按大小轮转（`PI_SHELL_LOG_MAX_MB=5` × `PI_SHELL_LOG_KEEP=5`），启动时顺带整理 launcher/notify/mcp | `log.mjs`、`index.mjs` log() |
| 静态 | 仅 `web/`，禁目录列表，越界/符号链接 403，CSP 走响应头 | `index.mjs` |

---

## 8. 模块地图（模块 → 职责 → 关键入口）

### 8.1 桥（`bridge/src/`）

| 模块 | 职责 | 关键导出 / 入口 |
|---|---|---|
| `index.mjs` | HTTP 路由、静态、SSE 广播与尾巴回放、会话打开两段式编排（含孤儿接管）、会话视图、新会话选目录、引擎重启、本轮改动接线、绑定启动、日志、**面板上下文路由（`resolvePanelContext(req)` 按 `X-Pi-Shell-Client` 定位活动列）**、**自定义标题端点**、**迟到回执对账广播（`rpc_reconciled`）**、**会话重定位端点（`POST /api/sessions/relocate`）** | `main()`、`broadcast(engine, payload)`、`resolvePanelContext()`、`resolveOpEngine()`、`handleEngineRestart()`、`handleSessionView()`、`handleNewSession()`、`handleSessionTitle()`、`handleSessionsRelocate()`、`activeSessionFiles()`、`moveSidecarKeys()`、`handleFsDirs()`、`handleFsPickDir()`、`restartEngineForCwd()`、`adoptOrphanEngine()`、`resetSseTail()`、`onLateResponse()` |
| `titles.mjs` | **会话自定义标题 sidecar**（v1.7.0）：`<agentDir>/sessions-titles.json` 原子写、损坏降级空表、空串=删除记录（恢复默认摘要）、120 字上限 | `TITLES_FILE_NAME`、`TITLE_MAX_CHARS`、`readTitles()` / `setTitle()` / `deleteTitle()`（键口径与 `origins.mjs` / `sessions.mjs` 的 sidecar 一致） |
| `dir-browser.mjs` | **双轨目录选择**（v1.7.0）：内置浏览器只列子目录 + 盘符/主目录快捷位；原生文件夹弹窗仅 loopback、Windows、并发 409、120s 硬超时。**v1.8.0**：脚本落盘带 UTF-8 BOM，主路径改 `-EncodedCommand`（base64 UTF-16LE；>30000 字符回落脚本文件，`PI_SHELL_PICK_PS_FILE=1` 强制文件路径），stderr 只取首行进日志 | `listDirs()` / `pickNativeDir()`、`NATIVE_PICK_TIMEOUT_MS=120000`、`HIDDEN_DIR_NAMES`、`pickNativeDirImpl`（单测注入，绝不弹真窗） |
| `session-open-coordinator.mjs` | 同一引擎接管连发合并（v1.6.1）：沉降窗口内只派发一次 `switch_session`，被顶替请求立即 `superseded` | `createSessionOpenCoordinator()`、`PI_SHELL_ATTACH_SETTLE_MS` |
| `log.mjs` | 日志按大小轮转：写前检查、启动整理其它日志、手动脚本共用同一套实现 | `rotateIfNeeded()` / `rotateIfNeededAsync()` / `appendWithRotation()` / `resolveLogLimits()` / `DEFAULT_ROTATE_FILES` |
| `engines.mjs` | 引擎池与生命周期（pin / 接管 / 回收策略与观测） | `EnginePool`（`getOrCreate/own/release/sweep/sessionOwner/adoptable/adopt/liveCount/snapshot/recycleInfo/capacityError`）、`Engine.noteStreaming/noteSettled`、`MAX_PIN_MS`、`DEFAULT_ADOPT_GRACE_MS`、`resolveMaxEngines()`、`DEFAULT_MAX_ENGINES=4`、`DEFAULT_IDLE_MS=60000`（**只在 `timed` 下用**）、`resolveIdlePolicy()`（未设/空串 → `never`；显式 >0 → `timed`） |
| `commands.mjs` | **26 条内置命令静态表 + 纯函数路由**（v1.8.0）：零 import、零 IO、零进程；`cls` 分 C1 直通 / C2 壳内 / C3 外部进程 / C4 不移植 | `BUILTIN_COMMANDS`、`parseBuiltin()` / `routeBuiltin()` / `builtinCommandList()` / `getBuiltinCommand()`、`PI_VERSION="1.9.1"` |
| `builtin-exec.mjs` | **`POST /api/builtin/exec` 白名单执行层**（v1.8.0）：login / logout / settings-set / scoped-models-set / trust / changelog / bug / share（其余 400）；外部进程按需 + 单例 + 超时；不建引擎、不碰会话 | `handleBuiltinExec()`、`BUILTIN_EXEC_ACTIONS`、`shareState()`、`DEFAULT_LOGIN_TIMEOUT_MS=180000` / `DEFAULT_LOGIN_POLL_MS=500` |
| `pi-config.mjs` | **pi 用户级配置写盘唯一实现**（v1.8.0）：settings 白名单校验 + 备份留 5 份 + `tmp-<pid>`→rename；`trust.json` 落盘**布尔**（跟 pi `trust-manager.js` 的 `readTrustFile` 一致）；读 `auth.json` mtime | `setSettingsKey()` / `writeTrust()` / `readAuthMtime()` |
| `rpc.mjs` | spawn + JSONL 请求配对 + 握手 + 崩溃退避重启；**活跃度静默超时 + 挂起交互对话框豁免 + 迟到回执对账**（v1.7.1） | `PiRpc`（`request()`、`args()`：`--mode rpc` / `--session-dir` / `--no-mcp`、`env()`：`PI_CODING_AGENT_DIR`）、`HANDSHAKE_TIMEOUT_MS=15000`（固定窗口）、`REQUEST_TIMEOUT_MS=30000`（**静默**窗口）、`MAX_REQUEST_TIMEOUT_MS=3600000`（绝对安全网）、`_timeoutRequest()` / `_rememberTimedOut()` / `_pauseSilentTimers()` / `_resumeSilentTimers()`
| `framing.mjs` | 只按 `\n` 切分、半行缓冲、32MiB 单行丢弃（`PI_SHELL_MAX_LINE_BYTES` 覆盖） | `parseRecord()` / `FrameSplitter` |
| `sse-tail.mjs` | SSE 尾巴缓冲：按 seq 保存未落盘帧，供断线/接管回放（不重复、不乱序） | `SseTail`（`push/reset/since`）、`DEFAULT_MAX_BYTES=2MB`、`DEFAULT_MAX_FRAME_BYTES=512KB` |
| `session-view.mjs` | 会话视图纯解析（B1）：`cwd/sessionFile/model/thinkingLevel/mcp` + 按 client 选引擎 | `buildSessionView()` / `normalizeModel()` / `pickSessionEngine()` / `pickReadEngine()` |
| `project-dir.mjs` | 新会话目录校验与归一（A1） | `normalizeProjectDir()` / `resolveProjectDir()` / `sameProjectDir()` |
| `mcp-config.mjs` | MCP 按需配置 + shim 构建 | `loadShellMcpConfig()` / `validateShellMcpConfig()` / `writeShellMcpConfig()` / `resolveMcpServers()` / `createMcpShim()` / `listAvailableServers()` |
| `origins.mjs` | 会话来源分类 + 工具窗口 + 元数据文件 | `classifyOrigin()` / `ToolWindowTracker` / `OriginStore`（含 `delete()`，供重定位后作废旧键） |
| `session-memory.mjs` | 「每个 client 最后打开的会话」持久化元数据文件（原子写 / 去抖 / LRU）；重定位后按 `from→to` + 旧 cwd 对齐 | `SessionMemoryStore`（`loadSync/get/set/delete/flush/flushSync/relocatePaths`）、`resolveLastSessionsFile()`、`SESSION_MEMORY_MAX=64` |
| `sessions.mjs` | 会话扫描与摘要（只读）、读文件先渲染；**分组/会话 `cwdMissing` 标记**（v1.7.2，并行 `stat`、同 cwd 只查一次） | `SessionIndex`（`list()` → `_markCwdMissing()`）、`messageText()` |
| `turn-changes.mjs` | 本轮快照与 diff | `TurnChanges`、`TURN_LIMITS`、`isWriteTool()` |
| `models-config.mjs` | 模型清单与凭据标注（v1.8.0 起清单来自**磁盘**） | `getModelsConfig()` / `invalidateModelsConfig()` / `annotateModels()` / `listDiskModels()` / `diskModelFiles()` / `DISK_MODEL_FILES`（`models-store.json` + `models.json`） |
| `session-delete.mjs` | 真删除（先移到 `backups/deleted-sessions/<ts>/`） | `deleteSession()` |
| `session-relocate.mjs` | **目录改名/移动后的会话迁移**（v1.7.2）：编码目录名与 pi 同规则、整批校验（越界/在用/header 非法全拒）、原字节备份 → 原子写 → 写后才删源；只改 `header.cwd` | `encodeSessionDirName()` / `relocateSessions({oldCwd,files,newCwd,roots,backupRoot,activeFiles})`、`backupStamp`（复用 `session-delete.mjs`）、`isInside` |
| `files.mjs` | 工作区只读文件 | `listDir()` / `readFileSafe()` |
| `git.mjs` | 只读 git（status / diff --stat / diff） | `gitStatus()` / `gitDiff()` |
| `bind.mjs` | 绑定地址解析与横幅 | `resolveBind()` / `bindHosts()` / `bindBannerLines()` |

### 8.2 前端（`web/`）

| 模块 | 职责 | 关键入口 |
|---|---|---|
| `index.html` | 结构：顶栏（含 `⋯` 菜单）、侧栏、`#columns`、Composer、斜杠候选浮层（`#cmd-panel` / `data-role=cmd-panel`）、计划模式条（`data-role=plan-mode`）、设置/MCP/面板/模态/遮罩；**v1.8.0**：每列 `.ext-stack`（扩展交互卡）、`#toast-stack`（通知栈）、每列 `.edit-bar`（编辑态提示条） | `#column-1`、`#overflow-menu`、`#mcp-panel`、`#panel`、`#toast-stack` |
| `src/toast.js` | **通知栈 v2**（v1.8.0 / v2.1.1）：`createToaster()` 写 `--composer-h` / `--dock-h` / `--jump-toast-offset`（ResizeObserver）、三路关闭、多行保真 + 展开、`×N` 合并、≤3 条队列、悬停暂停 + 进度条；`#toast` 只作兼容镜像 | `createToaster({root,mirror,composerOf,dockBoundaryOf,jumpZoneOf})` → `show/refreshLayout/closeTop/clear/destroy/debug` |
| `src/ext-dialog.js` | **扩展交互卡 v2**（v1.8.0）：`select`/`confirm`/`input`/`editor` + 队列 + 倒计时环 + 移动端 sheet；写 `--ext-h` 供 toast 避让；只在活动列抢焦点 | `createExtStack({root,onRespond,restoreFocus,isActive,notify})` → `push()` |
| `src/main.js` | 外壳：建/关列、活动列、顶栏跟随、命令面板、设置、MCP 面板、重启桥、健康轮询（2s，兼作布局自愈时钟）、会话列表编排、全局快捷键；**v1.7 新增**：会话重命名（铅笔/双击/`F2`）、双轨目录选择弹窗、面板请求统一出口（显式带 `X-Pi-Shell-Client`）、树三档切换条、单槽文件预览（列表/预览独立滚动 + `×` + `Esc` 分层）、移动端 Bottom Sheet；**v1.7.2**：目录选择器 `relocate` 模式（自动定位最近现存祖先）、重定位确认（迁后换路径立刻重开接管 + 展开新分组）、`visibilitychange`/`focus` 节流静默刷新 | `setColumnCount()`、`claimEngineFor()`、`pollHealth()`、`restartBridge()`、`openMcpPanel()`、`treeModeTabs()`、`panelFetch()`、`autoRefreshSessions()`、`requestRelocate()`、`relocateInto()`、`AUTO_REFRESH_MIN_MS=5000` |
| `src/icons.js` | **统一线性内联 SVG 图标体系**（v1.7.0）：39 枚图标，零外部资源；`hydrateIcons()` 把静态 `data-icon` 占位替换为内联 SVG | `ICON_NAMES`、`xIcon(name, opts)`、`hydrateIcons(root)` |
| `src/column.js` | 一列的全部状态与请求（会话流/Composer/滚动/SSE/打开会话/本轮改动/列头）；**v1.6 斜杠候选面板**（行内锚定、实时过滤、键盘/鼠标共用高亮、选中只插入不发送）与**计划渲染**（`PLAN_READY` 标记识别 → 计划卡片、七态与动作、`mtimeMs` 原地升版、计划模式条）；**v1.7.1**：直播态消息头时间位复用 `render.js` 的 `fmtClockTime`/`fmtFullTime`（`syncLiveClock()`），`rpc_reconciled` 帧到达时撤掉 504 提示；**v1.7.2**：`session_attach_failed` 归属判定同时看 `c.sessionPath` 与首次 open 期间的 `attachSessionRef.path`（接管帧先于 HTTP 响应到达的竞态），reason 命中目录失效时改写为可操作横幅 + 「重定位目录…」（`data-role=attach-relocate`） | `createColumn({key, clientId})`、`connect()`、`postJson()`、`openCommandPanel()`、`mountPlanCard()`、`splitPlanMarker()`、`planAwareEntry()`、`syncPlanMode()`、`syncLiveClock()` |
| `src/list.js` | 会话列表：cwd 分组 + AGENT 独立板块 + 虚拟化（>200 项）+ 内存过滤；分组 `cwdMissing` → 「目录缺失」徽标 + 组内「重定位」按钮，`cwdMissing` 行状态写「目录缺失」（v1.7.2） | 折叠键 `AGENT_SECTION`、`data-cwd-missing`、`data-role=group-relocate` |
| `src/render.js` | 条目 → DOM：折叠、工具耗时（`durationMs` 优先）、嵌套（`parentToolCallId`）、图片；**历史消息头时间戳**（`fmtClockTime()` 生成 `HH:mm` / 跨天 `MM-DD HH:mm` / 跨年 `YYYY-MM-DD HH:mm`，`fmtFullTime()` 供 `title` 显示到秒） | `renderEntries()`、`toolMeta`、`fmtClockTime()`、`fmtFullTime()`、`noteTimestamp()` |
| `src/markdown.js` | 最小 GFM 子集 → DOM（全 `textContent`/DOM API） | — |
| `src/stream.js` | 实时事件 → 文本状态（增量 + `*_end` 覆盖）；每条 live 消息带 `timestamp`（用户消息取本地发送时刻，assistant 取事件里的 `message.timestamp`，没有则不伪造） | — |
| `src/tokens.css` / `style.css` | 设计 token 单一来源（light/dark **四层明度阶梯** + 克制微渐变，v1.7.0）/ 全部布局规则（`≤900px` 单列+切换器，`≤768px` 移动：顶栏 5 个直接子元素、`100dvh` + 安全区、44×44 触控热区） | `body[data-cols]`、`body[data-theme]` |

### 8.3 脚本（`scripts/`）

| 脚本 | 用途 |
|---|---|
| `tray-pi-shell.ps1` | **托盘模式入口**（桌面 `pi-shell.lnk` 目标）：无常驻终端窗口；WinForms `NotifyIcon` + 右键菜单（打开页面/重启/停止）；tooltip 每 2s 轮询 `/api/engines/stats` 显示引擎数；停止/重启复用 restart 脚本的树杀口径（health→pid→父链→`taskkill /T /F`，引擎未就绪时端口兑底）；单实例（Mutex `Global\pi-shell-tray-<port>` + 端口已活转监控态）；`-Action restart\|stop` 与菜单同一条代码路径（信号文件 `logs/tray.signal`）；状态日志 `logs/tray.log`；图标随浅/深色主题切换 |
| `setup-windows.ps1` | 桌面快捷方式安装器：`pi-shell.lnk` → powershell 托盘入口（`tray-pi-shell.ps1`，运行方式=最小化）；「重启 pi-shell.lnk」→ `restart-pi-shell.cmd`；幂等，`-Remove` 删，`-DesktopDir` 重定向 |
| `start-pi-shell.cmd` | supervisor + 控制台调试入口：单实例、Tailscale 自动双栈、崩溃自愈（1s/2s/4s，5 分钟 3 次）、3s 后开浏览器；托盘模式下以隐藏窗口运行（自愈循环仍在） |
| `restart-pi-shell.cmd` / `.ps1` | 桌面「重启 pi-shell」快捷方式；树杀口径（health→pid→父链→`taskkill /T /F`）与托盘同源 |
| `tailscale-setup.ps1` | 打印 `100.x` 地址与排查清单；`-Apply` 只加一条仅 100.64.0.0/10 的入站规则 |
| `test-gate.mjs` | 分层发版门（`--full` = 21 套件：`unit` **268** 断言 + 20 个 E2E；`--tier patch` = 轻量健康集 4 套件） |
| `smoke-check.mjs` | 照妖镜（A-01~A-08 + N） |
| `scripts/*.mjs` | 运行时脚本（日志整理等）。开发期的门禁 / 证据脚本不随公仓发布，本文提到时仅作机制说明 |

---

## 9. 一次请求的生命周期（每列独立）

1. 列提交 → `POST /api/prompt`（带该列 `X-Pi-Shell-Client`）。
2. 桥 `rpc.request("prompt")`：pi 回 `{disposition}` → `started/queued` 置 `streaming`，`handled` **立即**置 `idle`。
3. pi 在 stdout 输出事件 → `framing` 切分 → `rpc` 解析 → 桥加 `seq` → **只广播给该引擎的 SSE 连接**。
4. `stream.js` 消费 `assistantMessageEvent` 增量 → 文本气泡；`message_end` 由 `render.js` **就地富渲染**（替换同一气泡，不新增）。
5. `agent_settled` → `idle`；页面刷新列表、`/api/stats`、`/api/turn-changes`（Changes 计数）。
6. 断线：SSE 每 15s 重试（不再 3 次弃疗）→ 横幅；重连带 `?since=<本列 lastSeq>`，桥先回 `resume` 帧再回放未落盘尾巴（v1.5）；已经落盘的部分由 `entries?since=<最后 entryId>` 补齐（`resync` 帧 = 全量重载）。`agent_settled` 后做一次权威重载，把回放合成的 live 节点换成正式 entry 节点。

**请求超时的口径（v1.7.1）**：`rpc.request()` 不再用「固定 30s」判死，而是**活跃度静默超时**——`_touchActivity()` 在 pi 任意 stdout 数据块 / 任意解析后的 JSON-RPC 记录到达时把在途请求的静默计时整窗重置（`REQUEST_TIMEOUT_MS=30000`，env `PI_SHELL_REQUEST_TIMEOUT_MS` 可覆盖，env 只在 `index.mjs` 读一次再显式传入）。三条豁免与兜底：

- **挂起交互对话框豁免**：`select` / `confirm` / `input` / `editor` 这四类等待用户输入的方法在途时 `_pauseSilentTimers()` 暂停所有非固定请求的静默计时（`notify` / `setStatus` 等纯通知不算），对话框关闭后按**完整窗口**重新计时（`_resumeSilentTimers()`）；用户思考不算 pi 死。
- **握手走固定窗口**：`get_state` 握手 `fixedTimeout: true`（15s），子进程刚起就假死不能被活跃度掩盖。
- **绝对上限安全网**：`MAX_REQUEST_TIMEOUT_MS`（1h）只防永久死锁，不当故障探测器。

**迟到回执对账**：真超时（`_timeoutRequest()`）出表前把请求登记进有界对账表（`_timedOut`，上限 64 条 / TTL 15min / 按插入顺序淘汰），`reject TIMEOUT` 但**不重发**；若 pi 之后真的回了这条回执，`rpc.mjs` 发 `late_response` 事件（带 `lateMs`），`index.mjs` 的 `onLateResponse()` 对 `prompt` / `switch_session` / `new_session` / `fork` / `clone` / `set_model` / `set_thinking_level` 这类命令**异步补一次 `get_state` 校准引擎状态**，并向该引擎广播 **`rpc_reconciled`** SSE 帧（`{id, command, ok, error}`）。`rpc_reconciled` 是**控制帧**（不进 SSE 尾巴回放，理由：只对当时那次请求有意义），前端 `column.js` 收到 `ok:true` 时撤掉 504 / 超时提示并做一次轻量状态 + 顶栏同步。

---

## 10. 不变量（人读版）

1. **同会话不得双开**：`sessionOwner()` 命中即 `409`——但 pi 本身不加锁，终端与网页同开**拦不住**（桥只能提示 + 备份）。
2. **默认不带 MCP**：新引擎一律 `--no-mcp`；要 MCP 必须显式勾选或命中 cwd 规则（名单在建引擎时决定，改名单 = 换子进程）。
3. **一列 = 一个引擎 = 一条 SSE = 一个会话**：`clientId = <tabId>#cN`；引擎池按 clientId 归属，SSE 按引擎广播。
4. **引擎上限 4 是硬约束**（`PI_SHELL_MAX_ENGINES`）；**列上限 2 是 UI 约束**（v1.7.1 起；遗留的 `3` 由 `setColumns()` 钳回 2 并给明确提示）；两者都靠 `liveCount()` 判，不数僵尸。
5. **默认分组收起**：每次打开页面侧栏分组不自动展开；同 cwd 的 agent 分组与主组合并，不出现两个同名分组。
6. **新会话不落盘**：发第一条消息前没有 `.jsonl`（列表里不会出现，`fork/clone` 也会被 pi 拒绝）。
7. **"看"走读文件，"接管"才 `switch_session`**：读文件渲染零副作用；接管才碰引擎（默认无 MCP 时 ≈0.2s，勾了 MCP 回退到 1–3s）。
8. **JSONL 只按 `\n` 切分**（禁 `readline`，U+2028/2029 会误判）；单行上限 32MiB，超限丢弃不中断（2026-11-25 事故：8.45MB `get_entries` 响应曾被旧 8MiB 上限丢弃，致接管 30s 超时）。上限可用 `PI_SHELL_MAX_LINE_BYTES`（纯数字字节数）覆盖，非法值回退默认并记 warn 日志（不静默）。
9. **不能 `spawn("pi")`**：Windows 下必须 `spawn(process.execPath, [cli.js, …])`；`.cmd` 退路不实现。
10. **stdout 只放协议数据**；日志写文件，仅 TTY 时镜像 stderr（非 TTY 不写，避免 Windows 管道同步写阻塞）。
11. **文件和 Git 只读**，路径 `resolve`+`realpath` 双校验，不写 `index.lock`。
12. **证据脚本零真实会话写入**：全部用 78xx/79xx 端口 + 夹具会话/夹具 agentDir，真实桥（7788）与 `~/.pi/agent` 全程不碰。
13. **`0.0.0.0` 默认拒绝**；Tailscale 模式必须双栈（只绑 `100.x` 会让 `127.0.0.1` 失效，这是 Q2 修过的回归）。
14. **fork 仅 user 节点**；嵌套工具调用（`parentToolCallId`）不进会话文件，历史会话无法重建嵌套。
15. **`health.engines[].mcp` 是 server 名单数组**（v1.3.0 起；v1.2.x 是 boolean）。
16. **默认不自动回收引擎**（v1.8.0，`#80`）：`idlePolicy="never"` → `sweep()` 不做空闲回收，关哪个引擎由用户在「资源」面板点「释放」（或关标签页后由用户自己决定）；**只有显式 `PI_SHELL_IDLE_MS=<ms>` 才回到 `timed`**（测试/低配机器 opt-in）。流式中的引擎无论哪种策略都算活着；只有超过 `MAX_PIN_MS`（2h）才允许强收（日志 `engine_pin_expired`）。显式 `abort` / `release` / 切会话 / 新建会话 / 改 MCP **不受 pin 保护**。
17. **池满不淘汰**（v1.8.0）：`liveCount() >= max` → `503 PI_NOT_READY` + 「去资源面板释放」文案；不存在「为腾位置静默 kill 别人回合」的路径。
18. **模型清单读磁盘、引擎表只打标**（v1.8.0）：`GET /api/models` 的 `models` 来自 `models-store.json` + `models.json` ∩ 凭据；引擎表只决定 `loaded`；`POST /api/models/reload` **永不重启引擎**（模块结构上没有 `restartEngine` 依赖）；显式重启只走 `POST /api/engine/restart {force:true}`。
19. **内置命令表是唯一真源**（v1.8.0）：`bridge/src/commands.mjs` 静态 26 条 + 纯函数路由；模块加载零 IO / 零进程 / 零 import；`/api/prompt` 只做一次 `Map.get` 拦截，未知命令仍当普通文本发出去。
20. **SSE 尾巴只回放未落盘部分**：回放起点 = `max(since, baseSeq)+1`；`message_end` 落盘即 `reset`；只缓冲 `streaming` 期间的内容帧，控制帧（`bridge_state` / `resync` / `session_attached*` / `extension_ui_request`）与启动期帧不进缓冲；超 `PI_SHELL_TAIL_MAX_BYTES`（2MB）或单帧 >512KB → `truncated`。
21. **接入（adopt）不 reset 尾巴、不重建 MCP shim**；且必须**先 release 再 own**（同 clientId 覆盖会静默丢旧引擎）。
22. **会话 cwd 的真相是会话 header**：`attach` / `new_session` / 引擎重启后回写到 `engine.extra.cwd`；顶栏只读 `GET /api/session/view?client=<本列>`，不再拼四个端点。
23. **面板数据只认活动列**（v1.7.0）：文件 / 预览 / 树 / 统计 / Diff / Changes / Plan / fork / clone 全部经 `resolvePanelContext(req)` 按 `X-Pi-Shell-Client` 定位引擎，**禁止静默落回其他项目引擎**（旧 `workspaceFiles` 全局单例已废除）；指不到活动列 → `409 ENGINE_NOT_BOUND`，不给别列数据。
24. **自定义标题只写 sidecar，绝不改 `.jsonl`**（v1.7.0）：`<agentDir>/sessions-titles.json` 原子写，空串 = 删记录（回默认摘要）；损坏 JSON → 空表 + warn，不崩桥。
25. **原生目录弹窗只服务 loopback**（v1.7.0）：`POST /api/fs/pick-dir` 对非回环请求 `403`、非 Windows `501`、并发 `409`；远程/手机只能走 `GET /api/fs/dirs` 内置浏览器（否则远程能往用户桌面弹窗）。

---

## 11. 版本与兼容（v1.0.1 → v1.8.0）

| 版本 | 主题 | 对使用者/脚本的破坏性 | 对本文件的机制增量 |
|---|---|---|---|
| v1.0.1 | 首屏可用、双击启动、Enter 发送、崩溃自愈 | — | 验收层（first-load / composer-e2e） |
| v1.0.2 | 新会话按钮、切换前确认 | — | `POST /api/session/new` |
| v1.0.3 | 会话分类、真删除、**每标签页一引擎**（上限 2）、界面内重启 | 并发口径首次引入 | 引擎池雏形、`sessions-origins.json` |
| v1.0.4 | Enter 换行 / Ctrl+Enter 发送、引擎上限默认 4 | **键盘语义变了**（v1.0.1 的 Enter=发送废弃） | — |
| v1.1.0 | B8 界面重做、**多列并行**、移动端、Tailscale 双栈默认开、树主干视图、模型只列已配置 | **并发从"标签页"变为"列"**；Tailscale 默认绑定；模型只认配置文件；侧栏默认 320 | 列/引擎 1:1、`bind.mjs`、布局自愈 |
| v1.2.0 | 树图交互、工具行耗时与嵌套、本轮改动面板 | 新增 `GET /api/turn-changes`；`backups/turn-snapshots/` 开始落盘 | `turn-changes.mjs` |
| v1.3.0 | **MCP 按需**（默认关、按列勾选、cwd 规则） | **默认不再加载任何 MCP**；`health.engines[].mcp` 从 boolean → **数组**；新增 `engine/restart`、`mcp/state`、`mcp/config` | `mcp-config.mjs`（shim） |
| v1.4.0 | 标签页身份自愈、资源面板、日志轮转 | — | `tab-identity.js`、`engine-stats.mjs`、`log.mjs` 轮转（§12） |
| v1.5.0 | **新会话选目录**（A1）、**顶栏跟随会话**（B1）、**后台不中断**（S1–S4） | 新增 `GET /api/session/view`；`POST /api/session/new` 接受 `{cwd}`（不同目录会重启本列引擎 1–3s）；**关闭/切走不再中止本轮**，回来可补齐；同会话 409 新增「孤儿可接管」例外 | `project-dir.mjs`、`session-view.mjs`、`sse-tail.mjs`、`engines.mjs` 的 pin/adopt（§13） |
| v1.5.1 | **重连恢复会话**（补丁：修 2026-11-14「重连后失忆」事故） | 无接口变化；桥侧 `lastSessionByClient` 记忆 + 前端 `openSession` 重新接管；引擎身份未知时**拦住发送** | `index.mjs` 的 `lastSessionByClient` / `restoreEngineSession`、`column.js` 的 `restoreSession`（§13.7） |
| v1.6.0 | 斜杠命令行内面板、计划协议与计划卡片 | `/api/commands` 追加内置 `plan`；新增 `GET /api/plan`（沙箱） | §15 |
| v1.6.1 | 接管连发合并 + 提示落定屏障 | 无破坏性；`/api/session/open` 多一个 `attach:"superseded"` | `session-open-coordinator.mjs` |
| v1.7.0 | **现代工作台**：会话命名、双轨选目录、面板按列隔离、树三档、单槽文件预览、视觉与移动端重做 | 无破坏性；新增 `/api/sessions/title`、`/api/fs/dirs`、`/api/fs/pick-dir`；**默认视图变了**（树默认「仅我的消息」、顶栏空闲零文字、移除旧左轨） | `titles.mjs`、`dir-browser.mjs`、`resolvePanelContext()`、`icons.js`、四层明度 token（§16） |
| v1.7.1 | **UI 细节精修 + 正文时间戳 + 双列收敛 + 活跃度静默超时**（对外 `1.4.1`） | **列上限 3 → 2**（三列退场）；命令回执超时由「固定 30s」改为「30s 无 pi 活动」；新增 `rpc_reconciled` SSE 控制帧与 env `PI_SHELL_REQUEST_TIMEOUT_MS` | `rpc.mjs` 的静默计时 / 对话框豁免 / `_timedOut` 对账、`index.mjs` 的 `onLateResponse()`、`render.js`-`stream.js`-`column.js` 时间戳链路、`main.js` 的 `MAX_COLUMNS=2`（§9 / §16） |
| v1.7.2 | **目录改名/移动后的会话识别与重定位迁移**（对外 `1.4.2`） | 无破坏性；`GET /api/sessions` 分组/会话新增 `cwdMissing`；新增 `POST /api/sessions/relocate`；**唯一一处会改会话文件**（仅 `header.cwd`，正文逐字节不变） | `sessions.mjs` 的 `_markCwdMissing()`、`session-relocate.mjs`、`index.mjs` 的 `handleSessionsRelocate()` / `activeSessionFiles()`、`session-memory.mjs#relocatePaths()`、`origins.mjs#delete()`、`main.js` 的 `autoRefreshSessions()`（§17） |
| v1.7.3 | **慢启动不判死 + 模型表不门禁 + `⟳` 自动对齐 + MCP 按项目记忆**（对外 `1.4.3`） | 兼容性：`GET /api/models` 未就绪时由 4xx/5xx 改为 **200 + `stale:true`**；`/api/models/reload` 按 `client` 解析引擎并可能**自动重启本列引擎一次**（返回 `restarted`/`busy`，v1.8.0 起不再重启，见 §21.3）；`/api/engines/stats`、`/api/health` 引擎项新增 `starting` / `startingMs`（`state` 枚举不变）；握手超时语义由「15s 判死」改为「存活即等待，总截止 `PI_SHELL_HANDSHAKE_DEADLINE_MS`（默认 120s）」 | `rpc.mjs` 的 `_handshake()` / `_onHandshakeOk()` / `_onHandshakeError()` / `snapshot()`、`models-api.mjs`（`handleModels` / `handleModelsReload`，v1.8.0 重写）、`engines.mjs#health()`、`main.js` 的 `loadModels` / `paintModelsHint` / `maybeRefreshStaleModels`（§18） |
| v1.7.4 | **可恢复性 + 结构化门禁证据**（对外 `1.4.4`）：模型空表按 warming 处理、扩展状态快照、连接探活、网页看门狗、托盘非阻塞 | 兼容性：`GET /api/models` 新增 `warming`；其余 API 与会话文件格式不变 | 见 §19–§20 |
| v1.8.0 | **交互升级 + 26 条内置命令 + 引擎不自动回收 + 模型表只读磁盘**（对外 `1.5.0`） | 兼容性：`GET /api/models` 的 `models` 改为**磁盘清单** + `loaded` 标 + `sources`；`/api/models/reload` **永不重启**（`restarted` 恒 `false`）；`/api/engine/restart` 新增 `force`；`/api/commands` 合并 26 条（`source:"builtin"`）；**新增 `POST /api/builtin/exec`（白名单 8）**；引擎默认 `idlePolicy=never`（`PI_SHELL_IDLE_MS` 才 `timed`）；扩展 dialog 的 DOM 从 `#modal` 换到列内 `.ext-card`；新增 env `PI_SHELL_PICK_PS_FILE` / `PI_SHELL_PI_CLI` / `PI_SHELL_PI_CHANGELOG` / `PI_SHELL_GH_CLI` / `PI_SHELL_LOGIN_{TIMEOUT,POLL}_MS` / `PI_SHELL_LOGOUT_TIMEOUT_MS` | `commands.mjs`、`builtin-exec.mjs`、`pi-config.mjs`、`toast.js`、`ext-dialog.js`、`engines.mjs` 的 `resolveIdlePolicy/snapshot/recycleInfo/capacityError`、`models-config.mjs#listDiskModels`、`models-api.mjs` 重写（§21） |

升级前必读的几条：
1. **v1.1.0 起"并发 = 列"**：一个标签页开 2 列 = 2 个引擎（v1.7.1 起上限 2，三列退场）；"复制标签页"会共享 `clientId`（刻意取舍，避免悄悄多占进程）。
2. **v1.1.0 起 Tailscale 默认开**：桌面快捷方式启动会自动加绑 `100.x`；`PI_SHELL_NO_TAILSCALE=1` 关，直接 `node bridge\src\index.mjs` 不自动绑。
3. **v1.1.0 起模型只认配置文件**（`auth.json` / `credentials.env`），环境变量里的假 key 不再被当真。
4. **v1.3.0 起默认无 MCP**：升级后 codegraph / mcp-obsidian 不会自动在；需要时逐列勾选或写规则文件。
5. **v1.5.0 起新会话先选目录**：点「新会话」会先弹项目选择层；脚本直接调 `POST /api/session/new` 不传 `cwd` 仍然可用（沿用当前运行时 cwd）。
6. **v1.5.0 起关标签不再中止本轮**：引擎会在后台跑完（pin）；但**桥进程重启**（含界面内「重启桥」）仍会释放全部引擎，正在跑的回合会丢。
7. **v1.8.0 起引擎默认常驻**：不再按空闲时间自动回收，关哪个引擎由你在「资源」面板点「释放」；池子 4/4 满时新列会提示去释放，**不会**静默淘汰别人的回合。

---

## 12. 运行时：标签页身份、引擎统计、日志轮转（v1.4）

### 12.1 标签页身份（tab-identity.js）
- `sessionStorage` 里的 clientId **会被"复制标签页"复制**；两个页面若共用同一个 clientId，会认领同一个引擎（互相顶掉、误报上限）。
- 解决：启动时用 `BroadcastChannel('pi-shell')` 广播 `hello`，300ms 内收到同 id 的 `here` → 判定被复制，**重新生成 clientId**；另有 `localStorage` 心跳表（30s TTL）兜底。
- 换 id 后重新 `claim` 并 `open` 原 sessionFile；若该会话已被旧页占用 → 409，页面保持只读并提示。

### 12.2 引擎统计（engine-stats.mjs）
- `GET /api/engines/stats` 返回每个引擎的 `{client, tab, state, sessionId, sessionTitle, mcp, piPid, rssMB, idleSec, pinned, live}`；`live` 取 `pool.isAlive()`（v1.5 起 `streaming` 算 `true`；v1.8.0 起默认 `idlePolicy=never` → 池内即活）。**v1.8.0 新增**：`idlePolicy`、`idleMs`（`never` 下 `null`）、`ageSec`（引擎创建至今）、`recycleCount`、`lastRecycleReason`（`idle`/`capacity`/`manual`/`null`；引擎换进程后计数跟着**列**走），`/api/health` 同口径。
- RSS 为**整棵进程树**（pi + MCP 子进程）之和；用一次 `Get-CimInstance Win32_Process` 批量取，**5 秒缓存**，不进入 health 热路径。
- `POST /api/engine/release`：只回收指定 client 的引擎（会话文件不动）。

### 12.3 日志轮转（log.mjs）
- `appendWithRotation`：写入前检查大小，超 `PI_SHELL_LOG_MAX_MB`（默认 5）→ `name` → `name.1` … → 删最旧，保留 `PI_SHELL_LOG_KEEP`（默认 5）份；轮转行记 `log_rotated`。
- 桥启动时对 `bridge.log / launcher.log / notify.log / mcp.log` 执行一次 `rotateIfNeededAsync`（不阻塞启动）。
- 手动：`node scripts/rotate-logs.mjs --max-mb 5 --keep 5 [--dry-run]`。

---

## 13. 会话即项目 + 后台不中断（v1.5）

### 13.1 新会话可选目录（A1）

- 端点：`POST /api/session/new` 接受可选 `{cwd}`；不传 = 沿用当前运行时 cwd（旧行为与响应里的 `cwd` 字段都保留）。
- 顺序（必须）：先 `resolveProjectDir()`（`path.resolve` + 去尾分隔符 + `stat` 必须是已存在目录）→ **再碰进程**。目录非法 → `400 BAD_REQUEST`，引擎与当前会话都不变。
- 换目录：与该列运行时 cwd 不同（忽略大小写/尾分隔符）才 `restartEngineForCwd()`——停子进程 → 写 `engine.extra.cwd` → 清 `claim`（新空会话不占旧文件）→ **按新 cwd 重算 MCP 名单**（项目级 `.pi/mcp.json` 规则随 cwd 变）→ 重建 rpc → 等 idle（≤45s）。同目录不重启。
- 拒绝：`streaming` → `409`；引擎正在重启 → `503`；重启失败 → `502 PI_ERROR`（保留错误文案，不静默换目录）。
- 前端：点「新会话」先弹「选择项目」（桌面居中卡片 / ≤768px 底部抽屉）。候选 = `/api/sessions` 各分组 cwd（按最近会话排序，含 agent 板块）+ `localStorage['pi-shell.recentDirs']` 最近 5 个 + 「其他目录…」手输；选中后写回最近 5 个；弹层单例（开着再点不叠层）。
- H-5 不变：新会话**发第一条消息才落盘**。

### 13.2 会话视图端点（B1）

- `GET /api/session/view?client=<id>` → `{cwd, sessionFile, model, thinkingLevel, mcp[]}`。纯只读：显式 client 未命中 → `404 NOT_FOUND`（**不创建**引擎）；未带 client → 主引擎（兼容既有脚本）；握手未完成 → `503`。
- 字段真相：`cwd` 取 `engine.extra.cwd`（T2 已在 attach / new / restart 后按**会话 header** 回写）；`sessionFile/model/thinkingLevel` 取最近一次 `get_state`（不额外发 RPC）；`mcp` 取引擎当前名单。无全局缓存，按 client 现算。
- `/api/models`、`/api/commands` 支持 `?client=`：命中该引擎，未命中回落主引擎。
- 前端 `syncHeaderFromSession(col)` 是顶栏唯一入口（切换列 / 列更新 / `openSession` / `newSession` / SSE `session_attached` 都调它）；`sessionViews` 按 client 缓存，切列先用缓存回填，避免闪上一列的值。
- `git/diff` 的 cwd 白名单两侧先 `path.resolve` 再比（修引擎重启窗口里 `sessionFile` 未回填导致的误判 403）。

### 13.3 流式中不回收（S1，`bridge/src/engines.mjs`）

```
state=streaming → noteStreaming() 记 streamStartedAt → isAlive=true / sweep 跳过
agent_settled / idle → noteSettled() 清起点 + touch() → 仅 idlePolicy="timed" 时再 linger 一个 idleMs 才回收
                     （默认 idlePolicy="never" → 不做空闲回收，用户自己在「资源」面板释放）
streaming 超过 MAX_PIN_MS（2h）→ 允许回收并记 warn engine_pin_expired（兜底，防「永远卡住」占死槽位）
```

- 回收策略由 `resolveIdlePolicy()` 决定：未设/空串 → `never`；显式 `PI_SHELL_IDLE_MS=<ms>`（>0）→ `timed`（旧语义，测试/低配机器 opt-in）；`DEFAULT_IDLE_MS=60000` 只在 `timed` 下生效。
- 回收一律记 `engine_recycled{id,reason,kind,idleSec,rssMB,pid}`（`kind` = `idle`/`capacity`/`manual`），并在 `/api/engines/stats`、`/api/health` 回 `recycleCount` / `lastRecycleReason`。
- 显式 `abort` / `release` / 切会话 / 新建会话 / 改 MCP **不受 pin 保护**（语义不变）。
- `isAlive()` 认 `streaming` → 资源面板 `live=true`、`引擎 N/4` 与上限判定同口径。

### 13.4 SSE 尾巴回放（S2，`bridge/src/sse-tail.mjs`）

- 边界用**落盘点**切：每个 `message_end` 广播后 `resetSseTail(engine)`（`baseSeq = seq`），此前帧丢弃（已完成内容在 entries 里）。
- **只缓冲本轮流式内容帧**（`engine.state === "streaming"`）；控制帧（`bridge_state` / `resync` / `session_attached*` / `extension_ui_request`）与启动期帧不进缓冲；连接快照也不入缓冲。
- 会话身份变化即 reset：`switch_session` / `new_session` / 引擎重启（MCP 切换、换 cwd）。**接管（adopt）不 reset**——前后是同一会话同一轮，尾巴就是后台还在跑的那段。
- 上限：`PI_SHELL_TAIL_MAX_BYTES`（默认 2MB）；单帧 >512KB 跳过并置 `truncated`；超总上限丢最旧帧。
- 连接时先回 `{type:"resume", from, to, truncated}`（控制帧，无 `id:` 行），再同步写回放帧；回放窗口 = `max(?since= 或 Last-Event-ID, baseSeq)+1 .. lastSeq`；无 `since`（新页面/刷新）从 `baseSeq+1` 开始（只补未落盘尾巴）。
- 不重复：回放起点永远在落盘点之后；`since` 与 `baseSeq` 之间的消息由 `entries?since=` 用真实 entry id 渲染。

### 13.5 孤儿接管（S3）

- `POST /api/session/open` 命中「同一会话被别的引擎占着」时，`pool.adoptable()` 四条全中才接管：
  1. 占着同一会话（`sessionFile` 或 attach 占位 `claim`，口径同 `sessionOwner`）；
  2. 不是本客户端自己的引擎；
  3. **没有任何 SSE 连接**（有活跃标签 → 仍 409，I1 不放宽）；
  4. 静默 ≥ `PI_SHELL_ADOPT_GRACE_MS`（默认 30000）；`stopping` 也排除。
- 动作（`pool.adopt()`）：**先 `release` 本 clientId 的旧引擎，再 `own()`**——`own()` 同键会静默覆盖记录，不先释放会漏掉旧 pi 子进程与 MCP shim（F25）。
- 响应带 `adopted:true` + `bridge_state`，前端据此自动 `connect()`，回放与实时帧都落在正确引擎上。
- 响应里的 `entries` / `leafId` 自 v1.5.5 起由**桥直读会话文件**（§13.8），不再拉一次 `get_entries` 全量 RPC。
- 代价：孤儿流式引擎计入 `MAX_ENGINES`（默认 4），4 条孤儿 → 新列 503（不新增「静默 kill 用户回合」的路径）。

### 13.6 前端「真相」（S4，`web/src/column.js`）

- `lastSeq` 游标：重连带 `?since=`；接管 / 换引擎后清空（两条引擎的 seq 空间不同）。
- `resume.truncated` → 明确提示「部分输出未能补齐」，并在回合结束强制一次权威重载。
- 有回放窗口也重载：`agent_settled` 后把回放合成的 live 节点换成正式 entries（顺带修正 fork 锚点）。
- **v1.5.2 起 `agent_settled` 一律走 `authoritativeReload()`**（不再只在「回放 / `truncated`」时）：直播态的思考块是展开的、且顺序以帧到达为准，只有落盘 entries 才是权威顺序（`thinking` → `text`）；重画后思考折叠成 `<details data-collapse="thinking" open=false>`、正文在其下方。在途重载中再来一次 → `reloadPending` 保留并在结束后补一次。
- 代价：每轮多一次 `POST /api/session/open`（走桥的 `session_open_reused` 复用路径：同会话文件直接复用引擎，不换会话、不重启引擎），换一次条目读取。
- 断线重连从「1/2/4s ×3 次弃疗」改为**每 15s 一直重试**；`visibilitychange` 回可见且 SSE 非 OPEN → 立刻重试一次（手机锁屏 / suspend）。
- 发送前 `ensureSessionIdentity()`：`attached` 且桥侧会话 ≠ 本列会话 → 先 `openSession` 再允许发送（防 prompt 进空会话）；**v1.5.1 起身份未知也先尝试恢复一次，仍未知则拦发（§13.7）**。
- 文案改真话：关列「关闭不会中止，会继续在后台运行」；切会话「这一轮未落盘的部分不会保留」。

### 13.7 重连恢复（v1.5.1）

**事故**（2026-11-14）：离开电脑 → 引擎被 60s 空闲回收 → 页面自动重连 → 桥新建空引擎 + 空会话（cwd 回到 `INITIAL_CWD`），页面仍显示旧历史 → 看似连续、实际 AI 失忆，模型退回默认。根因三条：① 桥没记住「这个 client 上次开的是哪个会话文件」，重建用 `INITIAL_CWD` 且不 `switch_session`；② v1.5 的断线重试是「无限静默重试」，错误状态不可见；③ `ensureSessionIdentity()` 在引擎 `sessionId` 未知时直接放行，prompt 落进空会话。

**桥侧记忆**（`bridge/src/index.mjs`，`lastSessionByClient`）：

- 语义：`clientId → { path, cwd, model, thinkingLevel, at }`。**只存元数据，不读会话正文**（N-07）。
- 与**引擎生命周期解耦**：`release` / `idle-sweep` 都**不清**（清掉等于把用户的会话绑定在一条随时会被回收的 pi 进程上）；只在「显式进入无会话文件状态」时清（`new_session` / 切工作区 / 切目录且无会话文件），日志 `session_memory_cleared`。
- 边界：上限 `SESSION_MEMORY_MAX = 64`，超出按 `at` 淘汰最旧；**同一 `clientId`** 才命中（标签页身份自愈会换 clientId → 靠前端兜底）。

**持久化元数据文件**（`bridge/src/session-memory.mjs`，`d44079e`）：记忆落盘到 `<agentDir>/pi-shell-last-sessions.json`（`PI_SHELL_LAST_SESSIONS_FILE` 可覆盖；覆盖 `PI_SHELL_SESSIONS_DIR` 时落在其同级），与 `sessions-origins.json`（§4）并列——**桥自己维护的元数据文件，不写 pi 的会话文件**。结构 `{ version:1, updatedAt, sessions: { <clientId>: { path, cwd, model, thinkingLevel, at } } }`，只存元数据（不读会话正文，N-07）。写入口径与 `OriginStore` 一致：临时文件 + rename（**原子写**）、**200ms 防抖**合并写（attach / 每轮状态变化都会刷新，不能每条都落盘）、进程退出同步兜底一次；启动 `loadSync()` 一次，文件不存在 / 读失败 / 格式错 → 空表 + `warn session_memory_load_failed`（不影响启动，坏记录逐条跳过）。**桥重启后第一次认领也命中记忆**：`claimEngine` 拿到引导引擎时先查记忆，命中即记 `session_memory_hit{via:"bootstrap-adopt"}` 并 `scheduleEngineRestore()`（同一个 `clientId` 才能接回）。恢复失败且 `code=NOT_FOUND`（文件已删/被移）→ 广播 `session_attach_failed` + 日志 `engine_restore_failed`，并**移除该条**（`session_memory_cleared{reason:"session-file-missing"}`）——避免下次重连反复撞同一失败。

**恢复时序**（`claimEngine` 新建引擎时）：查记忆 → 用**原会话的 cwd** 起引擎（`restoreCwdFor()`：优先记忆里的 cwd，缺失时读会话 header；不是目录 → 回退 `INITIAL_CWD`）→ `scheduleEngineRestore()`（`setImmediate`，不阻塞认领响应）→ 等 `idle`/`failed`（≤45s）→ `switch_session` → `get_state` 校验 `sessionFile` 与记忆一致（不一致 → `RESTORE_MISMATCH`）→ `applySessionCwd(readSessionCwd(...))` 回写 cwd 真相 → `restoreModelAndThinking()`（`set_model` / `set_thinking_level`；失败只 `warn engine_restore_model_failed` / `engine_restore_thinking_failed`，**不回退会话**）→ 广播 `session_attached{restored:true}` + 日志 `engine_restored`（`client / engine / sessionFile / cwd / sessionId / ms`）。

**失败不静默**：广播 `session_attach_failed{code}` + 日志 `engine_restore_failed`。`NOT_FOUND`（文件已删/被移）、`RESTORE_MISMATCH`、`CONFLICT`（cwd 不存在）等；除 `PI_NOT_READY` 外，记忆跟随引擎真实身份（避免后续重连反复撞同一个失败）。与用户显式 `session/open` **共用 `engine.extra.attachToken`**：恢复完成前用户自己打开了别的会话 → 本次恢复作废、不广播噪音。

**前端兜底**（`web/src/column.js`）：

- 新连接一律把 `bridgeSessionId` 置 `null`（缓存里的是**上一个引擎**的身份，拿它判 = 事故复现），以本次连接现发的 `bridge_state` 快照为准；1.5s 无快照 → 按「身份不可信」兜底试一次。
- `maybeAutoRestore()` 命中即 `openSession({path, cwd})` 重新接管；`starting` / `not_started` / `streaming` 不抢；`restoreTriedFor` 闩锁保证**同一次连接只自动接管一次**，用户点「重试」重置。
- 成功：`session_attached` 回执 → 列头持久「已恢复上次会话」+ `applyWanted()` 把模型/思考跟回；失败：notice + 断线提示条，可点重试。
- `ensureSessionIdentity()`：身份未知且有会话路径 → 先 `restoreSession("identity")` 一次；仍未知 → **拦发**并提示「未能确认当前会话」，输入框内容保留。

**与 S1 pin / S3 adopt 的分工**（三种现场，按顺序判）：

1. 引擎还在（`pool.find(clientId)` 命中；pin 中的流式引擎也算）→ 直接复用，**不需要恢复**。
2. 引擎已被 `sweep` 回收 → 按 `lastSessionByClient` **恢复**（本节）。
3. 会话被**别的引擎**占着、无 SSE 且静默 ≥30s → 走 **S3 adopt**（先 `release` 再 `own()`，§13.5），不是恢复。

**已知边界**：同一 `clientId` 才命中（标签页身份自愈会换 clientId）；第一条消息落盘前没有会话文件，无法恢复（H-5）。

### 13.8 接管时的初始 entries：桥直读（v1.5.5）

**事故**（2026-11-25）：一个大会话（8.7MiB，87% 是 base64 图片，且还在涨）「内容能看、接管失败」——看走的是桥直读文件，接管却要为了一条 `leafId` 拉全量 `get_entries`，而该 RPC 的响应是**一行装下全部 entries**，被单行上限整行丢弃 → 桥等 30s 判 TIMEOUT。v1.5.4 把上限 8MiB→32MiB 只是保险丝；会话继续长还会再撞。

**口径**：**引擎只供状态，内容一律桥直读文件**。

- 引擎侧只保留 `get_state`（`sessionId` / `sessionFile` / `cwd`）；`leafId`、初始 entries 由 `readSessionEntries`（与「只读浏览」同一个解析器，`bridge/src/sessions.mjs`）直读会话文件得到。
- `get_entries` **保留但不用于接管**：只剩两种用途——`GET /api/session/entries?since=<entryId>` 的增量补齐，和 `since` 失效时的全量重载（`resync` 帧）。
- 五条路径都改直读（`bridge/src/index.mjs`）：
  1. `attachSession`（首次/切换接管）：`readAttachLeafId()` 只取 `leafId`；
  2. `restoreEngineSession`（§13.7 重连恢复、桥重启后 bootstrap-adopt）：同上；
  3. `handleEngineRestart`（MCP 切换 / 换 cwd 后的引擎重启）：同上；
  4. `adoptOrphanEngine`（§13.5 孤儿接管）：`entries` + `leafId` 都直读；
  5. `handleSessionOpen` 的复用路径（同会话文件已附着，也是 S4 权威重载的落点）：`entries` + `leafId` 都直读。
- **一条 `leafId` 不许把接管判死**：直读失败只 `warn attach_leafid_read_failed` 并回 `leafId:null`（`state` 已来自 `get_state`，内容渲染走 `open` 的直读路径），接管结果照常广播。
- 日志标记来源：`session_attached{entries, entriesVia:"file"}`、`session_open_reused{entriesVia:"file"}`、`session_open_adopted{entriesVia:"file"}`。
- **与 v1.5.4 的 32MiB 口径的关系（两层）**：
  - **解耦**：接管不再依赖任何「单响应装全部 entries」的 RPC，接管成功率与会话体积无关（`get_entries` 的响应体随会话无限增长，直读按行解析不存在这个问题）；
  - **保险丝**：32MiB 单行上限（`PI_SHELL_MAX_LINE_BYTES` 可覆盖）仍是文件层的最后防线——超限丢该行、不中断解析；它不再是「接管能否成功」的前提。
- 代价/边界：接管每次都完整解析一遍会话文件（与只读浏览同量级，11MiB ≈ 60ms）；**增量**仍走 `get_entries`，那条路上限仍是 32MiB，超限需调大 `PI_SHELL_MAX_LINE_BYTES`。
- 证据：`scripts/evidence/fileread-attach.mjs`（11MiB 会话 + `PI_SHELL_MAX_LINE_BYTES=1MiB` → 接管成功，对照改动前 30s TIMEOUT）、`bridge/test/attach-fileread.test.mjs`（假 pi 的 `get_entries` 一律失败，接管/重连仍成功）。

### 13.9 限制（照实写）

- **桥进程重启仍会丢回合**：优雅退出会 `releaseAll` 全部引擎（SIGKILL 时 pi 子进程可能变孤儿，老问题）。v1.5 只解决「标签页关闭 / 断线 / 切走」。
- 后台回合若恰好卡在扩展权限确认：无 SSE 10s 后自动 `cancelled:true`（`EXT_CANCEL_AFTER_MS`，未改）。
- 回放补的是「未落盘的尾巴」；超过缓冲上限的极长输出只能看到 `truncated` 提示 + 已落盘部分。
- 接管需要静默 ≥30s：关掉后**约 30 秒内**回来会仍拿 409（活跃标签的 409 语义不放宽）。
- `adoptable` 不判断「旧页面是不是真的死了」：旧页 30s 后网络抖动回来会拿到 409（保持只读）。

---

## 14. 相关文档

| 想了解 | 看哪里 |
|---|---|
| 契约 / 端点 / 错误码（单一事实来源） | `docs/03-design.md`（§5 端点表；版本号落后于代码时以代码为准） |
| 怎么用（面向用户） | `docs/USER-GUIDE.md` |
| 每个版本你感受到的变化 | `docs/WHATS-NEW.md` |
| 运行 / 排障 / 发布 / 回滚 | `docs/RUNBOOK.md` |
| 视觉与组件规范 | `docs/DESIGN-SYSTEM.md`、`docs/design/LAYOUT.md`、`docs/design/TREE-DISPLAY.md` |
| 变更明细与批次账本 | `CHANGELOG.md`、`RELEASE-NOTES.md`、`docs/DEV-LEDGER.md` |
| 验收证据（截图/脚本/数值） | `docs/screenshots/` |

---

## 15. 计划协议（v1.6）

计划在窗口内可见、可批：**不写 pi 扩展、不装提示词模板、不改 pi 内核**。全链路三条通路，卡片状态完全派生（无新存储、无新 SSE 事件）：

```
① 用户发 `/plan 做个 X`
   → 前端原样发出（会话里显示的就是这条；INPUT 文本不被改）
   → 桥识别 message 等于 `/plan` 或以 `/plan ` 开头 → 改写为「计划阶段」指令后发给 pi（日志 prompt_rewritten {kind:"plan"}）
② agent 只做调研/计划（提示词约束，无工具级拦截）
   → 计划 Markdown 写入 <engine.cwd>/.pi/plans/<slug>.md
   → 回复正文**最后单独一行**输出 `PLAN_READY: .pi/plans/<slug>.md`
③ 前端渲染
   → 扫当前轮 assistant 正文，命中标记 → 隐藏该行 → 在该轮末尾渲染计划卡片
   → 卡片内容经 GET /api/plan?path= 读取（沙箱校验）
   → 「开始实施」发普通消息「计划已批准：<path>。请按计划实施。」
   → 「要求修改」带意见回传 → agent 覆盖同一文件 → 前端按 mtimeMs 变化原地升版（旧版可切回）
```

### 15.1 标记派生（前端，`web/src/column.js`）

- 标记正则 `^\s*PLAN_READY:\s*(\S.*)$`，取**最后一个**匹配；该行不渲染，卡片挂在**该轮正文末尾**（思考折叠 → 正文 → 卡片，不新建消息、不产生新轮）。
- 同一路径在本列**只保留一个 DOM 卡片节点**；`mtimeMs` 变化 → 版本 +1（内存保留最近 5 版，不回写文件）；`PLAN_POLL_MS=2000` 轮询原地更新。
- 状态派生：`exists:false` → 缺失态；该轮 streaming 且尚无标记 → 生成中骨架；已批准/修改中各有独立态；超长正文默认折叠。
- 计划模式条：最后一条用户消息以 `/plan` 开头（或会话里存的是桥改写后的「[pi-shell 计划阶段]」提示词）→ 显示；`×` 只写内存 `dismissed`，发非 `/plan` 消息后自动退出。

### 15.2 `GET /api/plan` 沙箱白名单（桥，`bridge/src/index.mjs`）

- `path` 允许相对（按调用方那一列的 `engine.cwd` 解析）或绝对；**`realpath` 归一后再判**（目标不存在时用「父目录 realpath + 文件名」兜底，父目录是符号链接也挡得住）。
- 白名单三根：`engine.cwd` 子树 / `<agentDir>/plans` / `~/.claude/plans`；只允许 `.md/.markdown/.txt`；单文件 ≤2 MiB（`PLAN_MAX_BYTES`）。
- 响应 200：`{path, relPath, title, content, bytes, mtimeMs, exists:true}`；不存在 → 200 + `{exists:false}`（前端「文件缺失」态，不是错误弹窗）。
- 越界/非法扩展名 → `403 PLAN_PATH_FORBIDDEN`（记 `plan_denied` warn，含原因）；超限 → `413 PLAN_TOO_LARGE`。

### 15.3 桥侧 `/plan` 改写的三条通路

1. **改写**（`POST /api/prompt`）：`rewritePlanPrompt()` 仅当 `message.trim()` 等于 `/plan` 或以 `/plan ` 开头时生效——注入「只做计划 / 计划文件路径 / `PLAN_READY` 标记 / 写完即停」四段；`用户请求：<原参数>`（空则请先问用户）。改写只影响发给 pi 的文本，会话里显示的用户消息仍是原文。
2. **幂等**：改写后的文本以「[pi-shell 计划阶段]」开头，不再命中 `/plan` 前缀，不会被二次改写。
3. **命令清单**（`GET /api/commands`）：`withBuiltinPlanCommand()` 在 pi 返回的清单后追加 `{name:"plan", description:"只做计划，不改文件（pi-shell 内置）", source:"builtin"}`；pi 侧已有同名命令则不追加（不重复、不覆盖）。

### 15.4 边界（照实写）

- **无权限门禁**：「只做计划、不改文件」只靠提示词约束（2026-11-26 裁决 A only），不拦工具调用。
- **只在 pi-shell 内有效**：终端里的 pi 不会有 `/plan`（改写发生在桥的 `POST /api/prompt` 之前）；也不要求用户安装任何模板/扩展。
- 计划文件只读：不做编辑保存、不做计划库/历史列表/跨会话聚合/分享。
- 证据：`scripts/evidence/plan-api.mjs`（桥侧 `/api/plan` + 改写 + 内置命令）、`plan-card.mjs`（前端卡片与七态）、`slash-inline.mjs`（斜杠面板）、`v16-coexist.mjs`（两功能共存）、`bridge/test/plan-api.test.mjs`（协议单测）。


---

## 16. 现代工作台（v1.7.0）

本版是「交互 + 视觉 + 移动端」的一次性重做，机制上只新增三个端点与两个模块，其余全是前端派生与样式体系。

### 16.1 会话自定义标题（`bridge/src/titles.mjs` + `/api/sessions/title`）

- **为什么不改进会话文件**：`.jsonl` 归 pi 所有，桥改了会被下一条 message 覆写，也破坏溯源（与 §0「不改会话文件」不变量一致）。
- **存哪**：sidecar `<agentDir>/sessions-titles.json`，结构 `{ "<会话根名>/<编码 cwd 目录>/<文件名>": { title, updatedAt } }`——键口径与 `origins.mjs` / `sessions.mjs` 完全一致，直接复用 `SessionIndex.fileRelPath`，不引入第二套定位规则。
- **写盘铁律**：同目录 `.tmp-<pid>` → `rename` 原子写；损坏 JSON → 空表 + warn（不崩桥）；`title.trim()` 为空串 = **删除记录**（回默认摘要）；上限 120 字（超长由端点回 `400`）；写盘失败只告警，不拖垮删除/列表端点。
- **端点**：`POST /api/sessions/title`、`PATCH /api/sessions/title`（`{session, title}`）；删除会话时同步 `deleteTitle()`，不留孤儿记录。
- **前端**：侧栏行内编辑（铅笔 / 双击 / `F2`），`Enter` 保存、`Esc` 取消、清空保存=恢复默认；列头标题同步；搜索同时匹配自定义标题与原始摘要。

### 16.2 双轨目录选择（`bridge/src/dir-browser.mjs`）

```
GET  /api/fs/dirs?path=<abs>        内置浏览器（纯 HTTP，手机/Tailscale 通用）
  → { path, parent, entries:[{name, path, accessible}], shortcuts:{drives|home}, nativePickerAvailable }

POST /api/fs/pick-dir               本机原生文件夹弹窗（只有 loopback 能用）
  → { path, cancelled }   |  403 非回环 / 501 非 Windows / 409 并发 / 120s 超时
```

- **只列子目录**：普通文件一律不出现在响应里（这是目录选择器，不是文件浏览器）；符号链接指向目录仍算目录。
- **不抛 500**：当前目录本身无权限 → `403`；子项读不到 → 该项 `accessible:false`（列表照常返回）。
- **`nativePickerAvailable` 只对 loopback 为真**：判断只认 **TCP 对端地址**（不信 `X-Forwarded-For`），否则远程客户端能把弹窗弹到用户桌面上（骚扰 + 钓鱼面）。
- **弹窗实现**：PowerShell 进程**异步 spawn**（不阻塞事件循环）+ 120s 硬超时 + 同一时刻只允许一个（第二个 `409`）；`pickNativeDirImpl` 依赖注入，单测**绝不弹真窗口**。
- **前端**：弹窗固定尺寸两态（`最近项目` ↔ `选择目录`），内置浏览器用合一地址栏 + 面包屑 + 盘符/主目录快跳 + 单击进入、零过滤框；多/少/空目录弹窗高度差 ≤1px。本机额外给「系统窗口…」入口，远程/手机自动隐藏。

### 16.3 面板按列隔离（`resolvePanelContext(req)`）

- 旧实现有一个全局写死首引擎的 `workspaceFiles`，多列多项目时会串台（B 列面板显示 A 列项目的文件）。
- 现在文件 / 预览 / 树 / 统计 / Diff / Changes / Plan / fork / clone **全部**经 `resolvePanelContext(req)`：按请求头 `X-Pi-Shell-Client` 找活动列 → 找该列引擎 → 用该引擎的 `cwd`。
- **禁止静默落回其他项目引擎**：活动列没绑定引擎时返回 `409 ENGINE_NOT_BOUND`，页面给明确提示而不是拿别列数据充数。
- 面板标题展示所属项目名；切列 / 切会话 / 切目录自动刷新（前端每个面板请求都显式带当前活动列的 clientId，不再有裸 `fetch`）。

### 16.4 树三档（前端派生）

见 §5 的「三档展示口径」：`user` / `dialog` / `raw` 三档全部是前端过滤 + 中文化，**不新增桥接口、不改会话文件**；切换条常驻，面板内容区改为「档位条固定 + 列表内部滚动」的 flex 列。

### 16.5 单槽文件预览（前端）

- 列表与预览**两段独立滚动**；点另一个文件 → 预览**原位替换**（不叠加 DOM）、滚动归零、列表高亮当前行。
- `×` 显式关闭预览；`Esc` 分层：**先关预览 → 再关面板 → 才轮到中止回答**。
- 切目录自动清空旧预览，避免显示上一个项目的文件。

### 16.6 视觉体系（`web/src/tokens.css` / `web/src/icons.js`）

- **四层明度阶梯**：亮/暗各 4 层表面色 + 克制微渐变；暗色画布压深至 `#090b10`。所有面板背景走同一套 token，不再逐处写死颜色。
- **图标体系**：`web/src/icons.js` 39 枚统一线性内联 SVG，静态 `data-icon` 占位由 `hydrateIcons()` 替换——零外部资源、零 emoji/字符图标混用。
- **排版**：正文与输入框严格共宽 `776px`；用户消息右对齐气泡、AI 正文左对齐满宽；**旧版左侧时间竖轨（turn-rail）已移除**。
- **顶栏**：品牌槽与工作区胶囊分离；空闲态零文字（只一个绿点指示），流式中/异常才出文字。分栏按钮 **1 列 / 2 列**两枚，图标造型必须互不相同（`column-single` 单栏矩形 / `columns` 两格），选中态由 `aria-pressed` 控制底（v1.7.1 起）。
- **画布氛围光**（v1.7.1 修）：`.main` 与**每个 `.column`** 各自承接 `--grad-canvas`（双列时两列顶部都有氛围光）；`.col-head` / `.composer` 必须 `background: transparent`——任何纯色都会把顶部渐变二次盖死（这正是 v1.7.0 实测「整块纯色」的根因）。判据由 `v171-polish-ui.mjs` 的 A4 像素采样守住（亮/暗顶部与中下部 RGB 距离 ∈ [4,32]）。

### 16.7 移动端（`≤768px`）

- 顶栏收编为 **5 个直接子元素**，次级入口进底部 Bottom Sheet（可横向滑动的菜单条）。
- `100dvh` + `env(safe-area-inset-*)`；触控热区 44×44；顶栏控件内收聚焦环（不被视口裁切）。
- 375 / 390 双视口判据：**零横向溢出、零元素重叠**（`scripts/evidence/mobile-touch-ui.mjs`）。

### 16.8 正文时间戳（v1.7.1）

- **同一套格式化，两处渲染**：历史条目走 `render.js` 的 `renderEntry()`（`entryTime()` → `fmtClockTime()` 出可见文本、`fmtFullTime()` 进 `title`）；直播态走 `stream.js` 的 `createTranscript()` 带 `timestamp`，再由 `column.js` 的 `syncLiveClock()` 在每次 `paintLive()` 时把时间位与 `title` 同步过去（刷新页面后由历史链路接管，视觉不跳）。
- **格式三档**：当天 `HH:mm`；跨天 `MM-DD HH:mm`；跨年 `YYYY-MM-DD HH:mm`；`title` 一律 `YYYY-MM-DD HH:mm:ss`（本地时间）。
- **几何**：用户消息头 `15:28 [我]`（时间在头像左侧、气泡右缘以左）；AI `[AI] 15:28 · 1.0s`（时间在头像右侧，与耗时用 `·` 连接）；时间与耗时任一缺失都不留孤立点号；垂直中心偏差 ≤2px（A5.1–A5.6 断言）。
- **不伪造**：会话里没有时间戳的极老消息不显示时间位（`hidden`），不做假值。

### 16.9 证据与边界

- 证据：`scripts/evidence/v17-features-ui.mjs`（F49 重命名 / F50 双轨目录 / F51 面板隔离 / F52 树三档 / F53 单槽预览，**25/25 PASS**）；v1.7.1 细节精修另立 `scripts/evidence/v171-polish-ui.mjs`（**36/36 PASS**：分栏图标互异与 3→2 钳制、会话按钮在框内与尺寸一致、四按钮居中与间距、发送按钮真渐变、画布像素级渐变、历史+直播时间戳几何、移动端 390）；移动端/排版走门禁套件 `mobile`（`scripts/evidence/mobile-ui.mjs`，含 375 与 390 双视口、顶栏零重叠、零横向溢出、Bottom Sheet、44×44 触控）与 `layout`、`treeView`。
- 单测：`bridge/test/titles.test.mjs`、`bridge/test/dir-browser.test.mjs`（弹窗走注入替身）、`bridge/test/rpc-silence-timeout.test.mjs`（静默保活 / 弹窗豁免 / 迟到对账 / 迟到帧不入回放）。
- 边界（照实写）：原生文件夹窗口**只有本机 loopback 可用**；标题只存元数据（丢文件即回默认摘要）；树三档只是展示口径。

---

## 17. 目录改名/移动后的会话重定位（v1.7.2）

**一句话**：会话的「目录身份」写死在两处（文件所在的编码目录名 + 文件第 1 行 header 的 `cwd`），项目文件夹改名后两者都失效 —— v1.7.2 把失效**标出来**（`cwdMissing`），并给用户一个**受控入口**把文件搬到新编码目录、把 `header.cwd` 改成新路径，其余字节一个不动。

### 17.1 为什么必须显式动作（不能“自动猜”）

- 文件路径 `<sessionsRoot>/--<编码 cwd>--/*.jsonl` 由 pi 的 `getDefaultSessionDirPath` 规则决定；`header.cwd` 是创建时快照。目录改名后二者同时指向不存在的路径，桥侧无法判断「这是改名」还是「目录被删了、用户在另一个位置重建了同名项目」——**自动搬会写坏真实会话**，因此只标记，不自动动。
- 顺带修的可感知体验：`visibilitychange`/`focus` 时静默刷新列表，外部改名/新增会话切回窗口就能看到（§17.5）。

### 17.2 识别：`SessionIndex.list()` 的 `cwdMissing`

- `bridge/src/sessions.mjs` 的 `_markCwdMissing(groups)` 在 `list()` 返回前统一处理：收集分组 `cwd` 与会话 `cwd`（**只收绝对路径**，相对/空值无法判定一律 `false`），按平台规范化键（Windows 小写）去重后 `Promise.all` 并行 `stat`，同一 cwd 一次 list 只查一次。
- 输出：分组与每条会话都带 `cwdMissing: boolean`（目录不存在或不是目录 → `true`）。**分组与会话都标**是刻意的：AGENT 会话跨目录板块、扁平根（`--session-dir` 直落）也要各自准确。
- 前端消费：`web/src/list.js` 分组 `cwdMissing` → 标题旁「目录缺失」徽标 + 组内「重定位」按钮（`data-role=group-relocate`）；行级 `cwdMissing` 且未 `attached` → 状态文字「目录缺失」（`data-cwd-missing="true"`）。

### 17.3 迁移：`bridge/src/session-relocate.mjs`

`relocateSessions({oldCwd, files, newCwd, roots, backupRoot, activeFiles, now})` 的顺序是硬约定：

1. **入参**：`newCwd` 必填、`path.resolve` 后必须存在且是目录；与原目录相同 → 400。`files` 优先（逐条校验在根内），否则按 `oldCwd` 在 `roots` 里扫 `header.cwd === oldCwd` 的文件；找不到 → 404。
2. **越界防护**：`isInside` + `realpath`（符号链接逃逸也拦）→ 403；非 `.jsonl` → 400。
3. **占用保护**：任一目标在 `activeFiles` 里（引擎 `lastGetState.sessionFile`、streaming 中的 `sessionFile` / `extra.claim`）→ **整体 409，一个字节都不动**。
4. **整批 header 校验**：每份文件第 1 行必须能解析为 `type === "session"`，否则整体中止（不建备份、不写任何目标）。同时预先算出目标路径与冲突后缀（同名已存在 → `-1` / `-2`，`taken` 集合连本次批次内部同名也去重，绝不覆盖）。
5. **备份 → 原子写 → 删源**：原始字节逐份写到 `backups/relocated-sessions/<stamp>/<相对会话根路径>`（stamp 冲突自动 `-1`）；新内容 = `{...header, cwd: newCwd}` + 「从原始 `\n` 起的剩余字节」（**正文逐字节不变**）；先写 `.tmp-<pid>-<seq>` 再 `rename` 到位；写成功后才 `unlink` 源文件，并对源目录 `rmdir`（非空失败无所谓，只清空壳）。
6. **扁平根特例**：`--session-dir` 直落的扁平文件不分目录，`flat` 计划**原地原子覆写**（文件名不变），不删不改路径，因此 `oldRelKey === newRelKey`。

返回值：`{ oldCwd, newCwd, count, relocated: [{from, to, sessionId, oldRelKey, newRelKey, backup}] }`。

**编码口径**：`encodeSessionDirName(cwd)` = `"--" + resolve(cwd)` 去前导分隔符、把 `/` `\` `:` 换成 `-` + `"--"`，与 pi 1.9.1 `getDefaultSessionDirPath` 完全一致（例：`C:\work\user\pi-shell` → `--C--work-user-pi-shell--`）。

### 17.4 端点与 sidecar 同步：`POST /api/sessions/relocate`

- body 两种形态：`{oldCwd, newCwd}`（整组）或 `{files: [...], newCwd}`（单条/若干条）；`roots` 固定 `[SCAN_DIR, AGENT_SESSIONS_DIR]`，`backupRoot` 为 `backups/relocated-sessions`，`activeFiles` 由 `activeSessionFiles()` 从引擎池实时收集。
- 迁移成功后按 `relocated[].from → to` 做四件事（顺序固定）：`moveSidecarKeys()` 搬 `sessions-titles.json` / `sessions-origins.json` 的键（后者用新增的 `OriginStore.delete()` 作废旧键）；`lastSessionByClient.relocatePaths()` 同时按「文件路径命中」和「旧 cwd 命中」对齐 `pi-shell-last-sessions.json`；把打开失败留下的**只读占位** `engine.extra.claim` 跟着搬到新路径（不算占用）；`sessionIndex.invalidate()` + 三份 sidecar `flush()`。
- 响应：`200 {ok:true, ...result}`；错误按 `err.status` 归一（400 / 403 / 404 / 409 / 502），并落 `sessions_relocated` / `sessions_relocate_failed` 日志（不记正文）。

### 17.5 前端：两处入口 + 静默刷新 + 接管竞态

- **入口**：侧栏组「重定位」→ `requestRelocate({oldCwd})`（整组）；列内横幅「重定位目录…」→ `requestRelocate({sessionPath})`（单条）。两者共用 `pickProjectDir(col, {mode:"relocate", oldCwd, sessionPath})`：标题「重定位项目目录」、提示原目录、确认按钮「迁移到此目录」，打开时 `probeDir` 取**原目录最近的现存祖先**（`/api/fs/dirs` 逐级向上），候选剔除失效目录。
- **迁移后**：`relocateInto(cwd)` → `POST /api/sessions/relocate` → 记住最近目录 → 把正在看被迁文件的列换成新路径并 `openSession` 立即接管 → `list.load()` → 展开新分组 → toast「已迁移 N 条会话」。409/404/400 分别给「会话正在使用 / 没找到会话 / 目标目录不合法」的可读提示。
- **静默刷新**：`autoRefreshSessions()`（`main.js`）挂在 `visibilitychange`（转可见）与 `window.focus` 上；节流口径是**两道 5s**（距上次加载 ≥5s、距上次自动刷新 ≥5s），加载中、行内重命名输入中不刷，且走 `list.load(undefined, {silent:true})`（不打断阅读、不闪空态）。
- **接管竞态（本版修）**：`session_attach_failed` 到达时，`column.js` 的归属判定同时看 `c.sessionPath` 与首次 open 期间的 `attachSessionRef.path` ——接管帧**先于** HTTP 响应到达时 `c.sessionPath` 还没回填，只比它会把失败帧当别人的丢掉或错配；reason 命中「项目目录已移动或删除」时改写横幅为可操作文案并补一次静默列表刷新。

### 17.6 不变量与边界（照实写）

- **只改 `header.cwd`**：正文（第 2 行及后的所有字节，含尾部换行）逐字节保留；备份文件是**原始字节**。
- **绝不覆盖**：目标同名自动后缀；备份目录 stamp 也自动后缀。
- **绝不越界**：只动会话根内 `.jsonl`（`realpath` 校验）。
- **在用一个都不动**：整批失败，不留半成品（校验/备份阶段失败时原文件未改动；写入阶段失败时原文件已备份且未删）。
- 目录**被删除**而非改名时仍需人工选目标目录；工具不猜。
- `backups/relocated-sessions/<stamp>/` **不自动清理**（回滚保险）。
- 证据：`node scripts/evidence/v172-relocate-ui.mjs` **40/40 PASS**（R0 徽标与入口 / R4 relocate 弹窗文案与祖先定位 / R5 迁移后分组与行归位 + 当前列自动接管 / R6 磁盘层与备份、无未捕获异常、端口无残留）；单测 `bridge/test/session-relocate.test.mjs` **16 例**（编码口径 / `cwdMissing` 三种布局 / 400·403·404·409 / 备份与原子写 / 同名后缀 / `relocatePaths` / 端点级整组迁移与目标缺失）。

## 18. 慢启动容忍与模型表解耦（v1.7.3）

**一句话**：引擎启动慢（第三方扩展在注册 provider 时联网，如 third-party 的 `extension model probe` 实测 13–26s）不再等于崩溃；壳子也不再把「模型表」当成开箱前置条件——有旧表就先用旧表，引擎就绪后自己换新；`⟳` 遇到「表变了但引擎还没跟上」时自己重启**本列**引擎。

1. **握手**（`bridge/src/rpc.mjs`）：`get_state` 单次窗口 `HANDSHAKE_TIMEOUT_MS`（15s，固定）；超时后若子进程仍存活 → 不 kill、不计 `crashTimes`、状态保持 `starting`，每 `HANDSHAKE_RETRY_MS`（2s）重发一次，直到总截止 `PI_SHELL_HANDSHAKE_DEADLINE_MS`（默认 120000，非法值回退默认并 warn）。迟到应答经 `_timedOut` 对账表被采纳。**判崩溃的唯一依据是 `close`/`exit`**。`snapshot()` 暴露 `starting` / `startingMs` / `handshakeDeadlineMs` / `handshakeAttempts`（排障日志 `pi_handshake_slow` / `pi_handshake_ok` attempt/elapsedMs）。
2. **模型表**（`bridge/src/models-api.mjs`）：`handleModels` 在引擎未就绪时返回 200 + 该引擎上次成功清单（`engine.extra.modelsCache`）+ `stale:true` + `engineState` + `starting`；就绪时 `stale:false` 并回写缓存。`handleModelsReload` 按调用方 `client` 选引擎（未知回落主引擎，与 B1/T5 同口径），`needsEngineRestart` 且引擎空闲（非 streaming、无在途请求）→ 自动 `restart()` 本列引擎并等就绪后重取，返回 `restarted:true`；忙则 `busy:true` 不重启。（**v1.8.0 `#81` 起改为磁盘清单 + `loaded` 标，`⟳` 永不重启 —— 见 §21.3；本节描述的自动重启行为已不再是当前行为**，`engine.extra.modelsCache` 仅作引擎表缓存保留。）
3. **前端**（`web/src/main.js`）：`modelsStaleByClient` 记录每列 stale 状态；`paintModelsHint()` 顶栏一行（v1.7.3 文案「引擎启动中…（显示上次模型表）」；**v1.8.0 起改为「引擎启动中…（模型表读自磁盘，待引擎加载后才能用）」**）；`maybeRefreshStaleModels()` 在本列状态离开 `starting/crashed/failed/stopping` 后**只补刷一次**（不做定时轮询）；`⟳` 后按 `added/removed/pending` 给提示（v1.8.0 起不再有 `restarted` / `busy` 分支）。
4. **测试不变量**：`bridge/test/rpc-handshake-slow.test.mjs`（慢启动 20s 不 kill / 永不应答到截止才 kill+计 1 次 crash / 启动中退出立即计 crash / 迟到应答被采纳）、`bridge/test/models-ready.test.mjs`（未就绪 200+stale / 上次清单回放 / reload 空闲自动重启一次 / 忙不重启）、证据套件 `scripts/evidence/engine-start-api.mjs`（`engineStart`，http 7895，12 项）。

## 19. 结构化门禁证据与失败套件复验（v1.7.4）

**问题**：旧判据只看「最新一份 gate 日志的最后一行 22/22」。一次测试竞态（flake）失败 → 只能整轮重跑（16 分钟），而产品代码并没有变。

**机制**（`scripts/gate-evidence.mjs` + `scripts/test-gate.mjs` + `scripts/merge-check.mjs`）：

1. 每次 test-gate 运行写 `.dev/logs/gate-<runId>.json`：`mode`、`productHash`、逐套件 `{name,ok,ms,port}`、起止时间、`gitHead`。
2. `productHash` = `bridge/src` + `web/src` 下 **git 跟踪文件**的内容哈希（换行归一化）；测试脚本、文档、截图变化不改变它。
3. 合并判定：取该哈希下**最后一次 FULL 运行**为基线。
   - 基线全绿 → 通过；
   - 基线有个别失败 → 这些套件在基线之后**连续 3 次通过**即可（`RECONFIRM_PASSES=3`），其余套件沿用基线结论；
   - 没有该哈希的证据 → 拒绝（`PI_SHELL_EVIDENCE_STRICT=1` 强制；兼容期允许退回旧日志并在输出里提示）。
4. 并行：`--jobs N` 为显式选项（默认 1）；每个套件独占端口，截图输出由 `PI_SHELL_EVIDENCE_DIR` 指到 `%TEMP%\pi-shell-gate-evidence\<runId>\<suite>`，不再写仓库 `docs/evidence`（22 个证据脚本统一走 `_evidence-dir.mjs`）。
5. 第一次失败记录必须保留（不覆盖、不删除）；同一套件跨批次累计 flake ≥2 次应立「去 flake」项。

## 20. 可恢复性：状态快照 / 引擎探活 / 网页看门狗 / 托盘非阻塞（v1.7.4）

**事故模型**：机器睡眠 → pi 子进程管道断，桥里引擎仍 `streaming` 且被 pin（2h）→ 页面永远等不到输出；托盘在 UI 线程同步 HTTP，桥无响应时菜单卡死。

1. **扩展状态快照**（`bridge/src/ext-status.mjs`）：按引擎维护 `statusKey → text`；新 SSE 连接在 `bridge_state` 之后逐条补发（**只发给该连接**，不进广播、不进尾巴缓冲）。`CONTROL_FRAME_TYPES` 不变——回放仍禁止，快照是「现发当前值」。
2. **引擎探活**（`bridge/src/index.mjs`）：SSE 连接建立时对已有引擎发 `get_state`（5s，`PI_SHELL_RECOVERY_PROBE_TIMEOUT_MS`）；最近 60s 有 stdout 或真有在途请求（长工具）则跳过；超时 → `engine_unresponsive_restart`，只换该列子进程。
3. **网页看门狗**（`web/src/watchdog.js` 纯函数 + `column.js` 接线）：`streaming` 且 45s 无数据帧（控制帧与 `: ping` 不算）→ 顶栏提示 + 自动恢复一次（30s 冷却）；长工具静默的代价是最多多一次重连。
4. **重试语义**：桥不可达 → 5s 真探 health（不再靠 EventSource 退避）；桥活引擎死 → 重连触发上面第 2 条；控制类 fetch 统一超时（15s，会话打开/新建 65s）。
5. **托盘非阻塞**（`scripts/tray-pi-shell.ps1`）：健康轮询在 runspace（`Invoke-WebRequest -TimeoutSec 1`），WinForms Timer 只读结果；菜单动作 `Start-Process` 独立 worker（命名 Mutex 互斥），流程 = 端口 owner → 父链 `taskkill /T /F` → 拉起 → 等健康。
6. **证据**：`scripts/evidence/startup-recovery.mjs`（真实 pi：空表 0.8s 出模型 / 刷新 0.5s 两灯 / 杀引擎 1.1s 自愈）、`recovery-ux.mjs`（mute 引擎 3s 内提示并恢复；卡死桥下重启 3.9–14.4s）、`bridge/test/web-watchdog.test.mjs`。

## 21. 交互升级 · 内置命令 · 引擎不自动回收 · 模型表只读磁盘（v1.8.0）

**一句话**：把 pi 的 26 条内置命令接回网页壳（桥侧一行 `Map.get` 拦截，引擎启动零开销）；通知与扩展交互改成「贴 composer 的列内卡片」（不遮发送按钮、长列表可滚可搜可键盘、多请求排队）；引擎**默认不再按空闲时间自动回收**，池满也不淘汰；模型清单改读磁盘，`⟳` 永不重启引擎。设计原文见 `docs/design/v1.8-interaction-upgrade.md`。

### 21.1 引擎池：默认不自动回收 + 池满不淘汰（`#80`）

- 策略由 `resolveIdlePolicy(process.env.PI_SHELL_IDLE_MS)` 决定：**未设 / 空串 → `never`**（默认）；显式 `>0` → `timed`。`EnginePool.idlePolicy` / `idleMs` 进 `/api/health`、`/api/engines/stats`、`/api/engines/stats` 的 `snapshot()`。
- `isAlive()` 口径：`never` → 池内记录即活着（不存在「过了 idleMs 就算死」）；`timed` → 按 `idleMs` 判。`pinned` / `streaming`（S1 pin）/ 有 SSE 在两种策略下都算活着。
- **容量**：`liveCount() >= max`（默认 4）→ `503 PI_NOT_READY`，文案「引擎池已满（4/4）。可在右上「资源」面板释放不用的列…」。**不存在自动淘汰/静默 kill 别人回合的路径**。
- 关哪个引擎由用户在「资源」面板点「释放」（`POST /api/engine/release`，`kind=manual`），或关标签页后自行决定。

### 21.2 回收：`sweep()` 只在 `timed` 下生效

- `sweep()` 每 5s 一轮：先跳过 `stopping` / `pinned` / `streaming` / 有 SSE；`idlePolicy="never"` 到此为止（`continue`）；`timed` 才继续判 `idleMs` → `release(engine,"idle-sweep")`。
- 每次 `release` 记 `engine_recycled{id, reason, kind, idleSec, rssMB, pid}`；`kind` 归一为 `idle`（含 `idle-sweep` / `pin-expired`）/ `capacity` / `manual`。
- 观测字段（`snapshot()`，`/api/health` 与 `/api/engines/stats` 同口径）：`idlePolicy`、`idleMs`（`never` → `null`）、`idleSec`（距上次活动）、`ageSec`（引擎创建至今）、`recycleCount`、`lastRecycleReason`。计数按**列**累计（引擎换进程后仍跟在同一 clientId 上，`recycleHistory` 上限 256 条）。
- S1 pin 不变：`streaming` 超过 `MAX_PIN_MS`（2h）仍允许强收并记 `warn engine_pin_expired`（兜底，防卡死占槽）。

### 21.3 模型表：清单来源 = 磁盘，引擎表只打 `loaded` 标（`#81`）

- **清单**：`bridge/src/models-config.mjs#listDiskModels()` 读 `models-store.json` + `models.json`（兼容数组 / `{models:[]}` / `{models:{}}`），∩ 凭据（`auth.json` / `credentials.env`）；坏 JSON → 空数组 + `warn models_store_unreadable`，端点仍 200。
- **`loaded` 标**：引擎 `get_available_models` 命中的 provider/id → `loaded:true`，其余 `loaded:false`（**不从清单里删**）。引擎未就绪 / 取表失败 / 空表 → 全部 `false` + `stale:true` + `sources.engine="not-ready"`，照样 200。
- **响应**：`GET /api/models` 增 `sources:{disk:[文件], engine:"ok"|"not-ready"}`；`POST /api/models/reload` 回 `{reloaded, added, removed, engine}`，**结构上没有 `restartEngine` 依赖 → 永不重启**（`restarted` 恒 `false`）。
- **`needsEngineRestart`** 保留为纯判定（`models-api.mjs` 唯一实现），不再驱动重启。
- **唯一显式重启入口**：`POST /api/engine/restart {client, force:true}`（`force` 默认 `false`，既有调用语义不变）。前端在 `loaded:false` 的模型真正被使用且引擎回 `model not found` 时，弹一次确认「这个模型需要重启本列引擎才能用。现在重启？」（同模型 10s 内只提示一次），确认后重启并重发该条；取消 → 撤气泡 + 内容退回输入框 + `modelUnavailable` 标注。
- 顶栏 stale 提示文案随之为「引擎启动中…（模型表读自磁盘，待引擎加载后才能用）」。

### 21.4 扩展交互：列内 `.ext-card`（`#modal` 只留给 `confirmModal`）

- 容器：每列 `.ext-stack`（`data-role=ext-stack`，**故意不用 id**——列模板克隆会造重复 id）；卡片 `.ext-card` 贴在 composer 上方，无全屏遮罩。
- 四种 dialog：`select`（≤6 平铺；>6 过滤框自动聚焦 + 列表内部滚动 `min(50vh,440px)` + `1–9` 直选按**当前过滤结果**重排 + 长选项折行）、`confirm`（危险语义 → `danger` 变体 + 按钮文案「允许」）、`input`、`editor`（等宽 + 行号 + `Tab` 两空格 + `Ctrl+Enter`，`wrap=off` 防行号错位）。
- 焦点：只有**活动列**接管焦点（`isActiveColumn`），非活动列照渲染不抢焦点；列切走卡片保留（列头亮红点）。
- 队列：一次只答一个，其余排队（`还有 N 个待处理`），**绝不覆盖**；回执仍走 `POST /api/ext-ui-response`（桥协议零改动）。
- 补上 `setTitle`（只改列头，不写 titles sidecar；`titleFromExt` 防止 `agent_settled` 被会话标题改回）与 `set_editor_text`（追加到 composer，不清空已有内容时提示「已追加」）。
- timeout：前端倒计时环只做展示，到期自动收起并提示；判据仍由 pi 侧兜底（前端不发回执）。

### 21.5 通知：`#toast-stack` 锚 composer 之上

- 容器 `#toast-stack.toast-stack`：`bottom: calc(var(--dock-h, var(--composer-h, 96px)) + 12px)`；`--composer-h` 与 `--dock-h`（贴近 `.log-wrap` 底部边界，自动包入 `.col-status`、`.attach-bar`、`.ext-stack` 与 `.edit-bar`）由 `toast.js` 的 ResizeObserver 写入，并按水平重叠计算 `--jump-toast-offset` 让居中 `#jump-bottom` 自动避让；`pointer-events:none` 兜底（单条 `auto`）。
- 单条 `.toast-item`：语义色左边条、正文 `-webkit-line-clamp:4` + 「展开」、右上 `×` 24×24（移动端 44×44）；三路关闭（`×` / 点卡片 / `Esc` 由外壳分层链调 `closeTop()`）；同文案 1.5s 内合并 `×N`；同屏 ≤3 条排队；悬停暂停 + 进度条；移动端整宽 `max-height:36dvh`。
- `#toast` 退化为兼容镜像（保留 `hidden` / `data-kind` / `textContent` 语义），画面由 `#toast-stack` 承担。

### 21.6 内置命令路由（26 条 + `/api/builtin/exec`）

- 真源 `bridge/src/commands.mjs`：26 条静态表（`name/cls/desc/acceptsArgs/needsRestart/busy/piVersion`，C4 带 `reason`）+ 纯函数 `parseBuiltin` / `routeBuiltin` / `builtinCommandList` / `getBuiltinCommand`；**模块加载零 import / 零 IO / 零进程**，不进热路径（单测有静态断言钉住）。
- 分类实测分布：**C1 直通 9 / C2 壳内 13（其中 `needsRestart` 3）/ C3 外部进程 3 / C4 不移植 1**；面板行尾标「直通 / 壳内 / 重启生效 / 需外部 / 不移植」，`busy=deny` 且在跑时追加「· 跑着时不可用」，标题显示 `25/26 可执行`。
- 拦截：`POST /api/prompt` 在 `rpc.request("prompt")` **之前**做一次 `Map.get`；命中 → 派发层（rpc / local / ui / external / unsupported）→ 回 `{handled:true, kind, result|ui}`，前端只显示结果卡，**不等 `agent_settled`、不进 streaming、不留假用户气泡**；`busy=deny` 且流式中 → `409 COMMAND_BUSY`（输入框内容原样退回）。**未知命令仍当普通文本发出**（不误伤 `/xxx` 正文）；`/plan` 仍走既有改写。
- `/api/commands` 合并内置组（`source:"builtin"`，同名以内置为准，桥追加的 `plan` 保留）。
- C3 外部进程走 `POST /api/builtin/exec`（**本批唯一新增端点**，白名单 8：`login` / `logout` / `settings-set` / `scoped-models-set` / `trust` / `changelog` / `bug` / `share`）；按需 + `detached` + 超时 + 单例（login 180s / logout 20s / share 60s），失败只影响那一条命令。
- `/trust` / `/settings` / `/scoped-models` 这类「下次启动生效」的命令统一给「应用并重启本列」，不静默假装立即生效；`pi-config.mjs` 是 pi 配置写盘唯一实现（settings 白名单 + 备份留 5 份 + 原子 rename；`trust.json` 落盘**布尔**，与 pi `trust-manager.js` 的 `readTrustFile` 一致）。

### 21.7 崩溃封顶：5 分钟窗口第 4 次 → `failed`（刻意保留，不改）

- `bridge/src/rpc.mjs`：`CRASH_WINDOW_MS=5min`、`MAX_CRASHES_IN_WINDOW=3`；窗口内第 4 次崩溃 → `state=failed`（`via=crash-limit`）+ `pi_crash_limit_reached`，**最多自动重起 3 次**。
- 这是刻意的封顶机制（防「无限重启掩盖真故障」）：转 `failed` 后需手动重启桥。v1.8.0 明确**不改**此项；慢启动容忍（§18）只放宽握手窗口，不改变崩溃计数口径（判崩溃的唯一依据仍是进程 `close`/`exit`）。

### 21.8 证据（本版新增/重写）

| 项 | 脚本 | 结果 |
|---|---|---|
| 命令表 / 拦截 / 忙碌 / 未知放行 | `bridge/test/builtin-commands.test.mjs`(11) + `scripts/evidence/cmd-builtin-api.mjs` | 单测全绿；证据 9/9 |
| 命令面板 / 结果卡 / C2 动作 | `scripts/evidence/cmd-builtin-ui.mjs` | 21/21 |
| login / logout / settings / trust | `bridge/test/builtin-exec.test.mjs` + `scripts/evidence/cmd-builtin-auth.mjs` | 17 例；7/7 |
| `/share` `/changelog` `/bug` | 同上（+11 例）+ `scripts/evidence/cmd-builtin-extra.mjs` | 17/17 |
| 通知栈 v2 | `scripts/evidence/toast-ui.mjs` | 21/21 |
| 扩展交互 v2 | `scripts/evidence/ext-ui-v2.mjs` | 48/48（S1–S14） |
| 重发 / 编辑 | `scripts/evidence/resend-edit-ui.mjs` | 16/16 |
| 新建会话链路 | `bridge/test/*pick*` + `scripts/evidence/new-session-error-ui.mjs` | 6/6 + 2/2；22/22 |
| 引擎不回收 | `bridge/test/idle-off.test.mjs`(14) + `scripts/evidence/idle-off-api.mjs` | 全绿；13/13 |
| 模型表只读磁盘 | `bridge/test/models-disk.test.mjs`(10) + `scripts/evidence/models-disk-api.mjs` | 全绿；9/9 |

门禁：FULL `gate-<runId>.json` **20/22**（`unit` 400/400）+ `origin` / `sessionHeader` 各 **3 连 11/11** → `merge-check` PASS；`#80` / `#81` 两张治理卡按 maintainer 2026-12-12 决定留 targeted 证据（见 `CHANGELOG.md` v1.5.0 的豁免说明）。

## 22. 资源交互优化 · ile:/// 解析 · 任务防休眠 · 结果卡收口（v1.5.1）

### 22.1 引擎资源入口统一与释放零盲等

- **桥侧观测**（bridge/src/index.mjs）：/api/engines/stats 优先取 	itleStore 自定义标题（回落 .jsonl 首条摘要），sessionFile 兜底取 claimedSessionFile，并增量返回 isCustomTitle、sseCount、cwd。
- **统一纯函数与动作**（web/src/engines-ui.js）：顶栏 #engines 浮层、满池引导 #capacity-modal 与「资源」面板共用同一套排序（  标签页已关且非流式 → 1 其它标签页/后台流式 → 2 当前页列）与释放广播（BroadcastChannel("pi-shell-engines") + localStorage 兜底）。
- **零盲等唤醒**：释放后立即清除本地阻塞并触发重认领（本页释放 / 跨标签页广播 / 页面切回可见 / health 看到空位）；已释放列发起新会话/打开会话前先 claim，不再误报忙碌或请求 404 的 session/view。

### 22.2 ile:/// 链接短标签与双向路由

- web/src/markdown.js 新增 parseFileUri() 与 ileLinkDisplayLabel()：解析 ile:/// 与 ile://localhost/，解码 %20 等百分号编码（Windows 路径去掉盘符前 / 并转 \），保留 #L... 行号锚点，收成文件名短标签并把解码后的真实路径写入 	itle 与 dataset.filePath。
- web/src/main.js 拦截 .md-file-link 点击：命中当前列工作区内的相对路径 → 打开右侧文件面板并调用 previewFile() 原位预览；工作区外路径 → 调用 copyText() 复制真实本地路径并 toast 提示。

### 22.3 Windows 任务运行防休眠

- 模块：bridge/src/wake-lock.mjs（零第三方依赖），仅在 process.platform === "win32" 且未设 PI_SHELL_WAKE_LOCK=0 时启用。
- **激活条件**：countActiveEngines() 仅统计 streaming / starting / usy 引擎，**idlePolicy=never 的闲置引擎不占锁**。
- **零孤儿与省电边界**：按需拉起单个隐藏 PowerShell 进程，调用 SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED = 0x80000001)，**严禁传 ES_DISPLAY_REQUIRED（ x00000002）** 以允许熄屏锁屏；辅助进程阻塞在 [Console]::In.ReadLine()，桥空闲去抖（PI_SHELL_WAKE_LOCK_DELAY_MS 默认 5000ms）或桥崩溃/被杀造成 stdin EOF 时，在 inally 中调用 SetThreadExecutionState(0x80000000) 并退出。
- **可见性**：/api/health 与 /api/engines/stats 增量返回 wakeLock 快照；web/src/main.js 的 #engines.title 与 scripts/tray-pi-shell.ps1（遵守 NotifyIcon.Text 63 字符上限）展示防休眠状态。

### 22.4 命令结果卡关闭与自动消失

- web/src/column.js showResultCard()：所有 .cmd-result 头部右侧固定渲染关闭按钮 [data-role=cmd-result-close]，点击通过 dismissResultCard() 清理计时器、移出 esultCards 并移除 DOM；支持 utoDismissMs（mouseenter 暂停、mouseleave 按剩余时间恢复），/reload（ction==="restart"）传入 6000ms。

---

## 23. 2.0 重构精简与单一真源地图（v2.0.0）

> 2.0 将全部产品代码从 `32,950` 行精简至 **`17,605` 行（`-46.6%`）**，消除历史重复实现与多层样式覆写。后续开发必须遵守下列单一真源契约：

### 23.1 单一真源模块表

| 职责 | 唯一真源 | 约束 |
|---|---|---|
| HTTP 响应 / JSON 解析 / 超时 | `bridge/src/http-utils.mjs` | 统一走公共 helper，不重复写响应包装 |
| 原子 JSON 持久化（tmp+rename） | `bridge/src/json-store.mjs` | 所有配置/记忆/标题持久化共用 |
| 前端 DOM / 路径 / 复制 / API 请求 | `web/src/dom.js` | 各前端模块共享，不再各自复制 |
| 右侧抽屉面板（树 / 文件 / Diff / 变更） | `web/src/panels.js` | 独立于 `main.js` |
| 新会话 / 重定位双轨目录选择器 | `web/src/picker.js` | 独立于 `main.js` |
| 工具命令摘要（实时与历史共用） | `web/src/render.js#toolCommand` | 实时流与历史渲染复用同一摘要逻辑 |
| 扩展状态灯与引擎资源排序/释放 | `bridge/src/ext-status.mjs`、`web/src/engines-ui.js` | 顶栏浮层 / 满池弹窗 / 资源面板共用 |
| 样式层（零重复覆写） | `web/src/tokens.css` + `web/src/style.css` | 按单一组件段落原地维护，严禁硬编码色值 |

### 23.2 性能 10× 治理清单

1. **桥零流式写盘风暴**：`bridge/src/index.mjs` 使用 `createBufferedLogger()` 异步批量刷盘，跳过高频流式 `message_update` 逐条日志与正常 200 `/api/health` 日志（500 条日志事件循环 `447ms → 1.16ms`，**386× 加速**）。
2. **托盘零 WMI 轮询风暴**：`scripts/tray-pi-shell.ps1` 改轮询轻量 `/api/health`（2.5s），彻底消除后台每 5s 拉起 PowerShell 扫全机进程导致的整机卡顿；`engine-stats.mjs` 进程树按快照单次 O(N) 建图复用。
3. **Markdown 线性扫描**：`web/src/markdown.js#renderInline()` 改单遍扫描 + 粘性正则 + 文本段合并，消除 O(N²) 切片与逐字符建节点（15KB 富文本 DOM 节点 **9,711 → 921，缩减 10.5×**）。
4. **流式合帧渲染 + 懒折叠**：`column.js` 用 `requestAnimationFrame`（后台 50ms 节流）合帧刷新直播节点；`render.js` 对折叠块懒序列化；v2.1.1 起移除 `.entry` 的 `content-visibility: auto` 占位估算（由 `LAZY_CHUNK=100` 控节点数）确保首屏贴底精确。
5. **消除布局抖动**：`toast.js` 移除 100ms 周期 `getBoundingClientRect` 测量；`main.js` 健康轮询在隐藏空闲时降频至 10s，视口变化由 `ResizeObserver` 瞬时响应。

### 23.3 通用三层长等待保活

把**传输存活**、**引擎进程存活**与**回合输出进度**彻底解耦：

1. **传输层（SSE `event: ping`）**：桥每 15s 下发命名事件 `event: ping`（不进 `es.onmessage`、`SseTail` 与 `seq`）；前端 `watchdog.js` 独立追踪 `lastTransportAt`。只要传输存活，任何合法长等待（扩展定时唤醒、长命令、慢思考、子任务等待）均不触发重连或「连接中断」横幅。
2. **引擎层（桥侧静默探活 + `engine_health: ok` 闭环）**：`engineSweep` 对 `streaming` 且静默 ≥90s 且无挂起交互弹窗的引擎静默探活 `get_state`（60s 冷却），存活即刷新 `lastActivityAt` 并广播 `engine_health { verdict: "ok" }`。
3. **前端零锁死**：`es.onopen`（非 `stalled`）与 `engine_health { verdict: "ok" }` 立即清零恢复状态并收起横幅，杜绝横幅卡死。

### 23.4 交互与视觉升级

- **桌面通知宽度修复**：从 `@media (hover: none)` 移除 `.toast-stack` 整屏宽覆写，仅在 `@media (max-width: 768px)` 移动端整宽；桌面端恒定紧凑（`380px`）。
- **输入框拖拽调高**：`.composer-card` 顶部新增 `.composer-resizer` 手柄（`64px–55vh`、双击恢复默认与 `localStorage` 持久化）。
- **侧栏可拖拽 + 可收起**：新增 `#collapse-sidebar` 收起/展开按钮与 `Ctrl+B` 快捷键（状态持久化）。

---

## 24. 2.1 对称工作区、Diff 视图、树定位与 60s 断连回收（v2.1.0）

### 24.1 顶栏收敛与对称推挤双侧栏

- **顶栏收敛**：移除 `pi-shell` 文字、顶栏 `#changes` 按钮与 `#overflow-menu`（`⋯`）；`#brand-home` 仅展示蓝调 π LOGO 作为新建会话入口；`#ws-toggle` 合并工作区名、单状态点 `#state-dot` 与左侧栏开关；`#engines` 改为统一圆角按钮；`#open-workspace` 一步打开右侧工作区侧栏。
- **对称推挤布局与自动收起**：桌面端左右侧栏均通过 flex 布局推挤 `#main-area` 而不遮盖正文，支持拖拽调宽（`localStorage` 持久化）与 `📌` 图钉固定；点击 `#main-area` 自动收起未固定侧栏，设置弹窗支持点击背景或 `Esc` 关闭。
- **一体式工作区侧栏**：上半部集成 `MCP 服务`、`引擎资源`、`命令面板`、`偏好设置` 四宫格与独立样式的「重启后台服务」按钮；下半部为 `会话树`（默认）、`文件`、`改动` 三标签页。

### 24.2 树懒加载定位、文件主从预览与彩色 Git Diff

- **会话树**：过滤条简化为单行（`仅我 / 完整对话 / 全部节点`）；`web/src/column.js#revealEntry(entryId)` 自动回填 `c.lazy.entries`（`LAZY_CHUNK = 100`）并对齐 `agent_settled` 后的真实 ID 滚动高亮。
- **文件主从切换**：`web/src/panels.js` 采用「目录列表 ↔ 全高预览」单槽切换，预览顶部带「← 目录」返回按钮。
- **彩色 Git Diff 与残留状态修复**：`bridge/src/git.mjs` 补充读取未跟踪新文件正文；`web/src/diff-view.js` 渲染双行号红绿对比 Diff；`handleNewSession()` 与 `TurnChanges` 清除新会话时的旧回合改动残留。

### 24.3 60s 断连回收与无缝跨页接管

- **断连计时与上报**：前端 `pagehide` 通过 `sendBeacon("/api/engine/detach", …)` 上报断连；`EnginePool.sweep()` 对 `sseCount === 0` 且空闲满 `DEFAULT_DETACH_IDLE_MS`（60,000ms）的引擎自动回收；正在 `streaming` 的引擎先完成回合再计时 60s；活跃页面连接期间仍常驻不回收。
- **即时跨页接管**：`EnginePool.adoptable()` 对 `explicitlyDetached || hadSse` 且 `sseCount === 0` 的已关标签页引擎免除 30s 误锁；仍有活跃 SSE 的打开页签继续保持只读保护不强抢。

### 24.4 品牌与用词统一

- 更新 `web/favicon.svg`、`scripts/make-icon.mjs`、`web/icons/pi-shell*.ico` 为新版蓝调 LOGO；`scripts/setup-windows.ps1` 精简为只创建 `pi-shell.lnk`；全站界面与提示文案将「桥」统一替换为「服务 / 后台服务」。

### 24.5 贴底稳态、唯一状态条与气泡/回到底部避让（v2.1.1）

- **打开存量会话稳稳贴底**：移除 `.entry` 的 `content-visibility: auto; contain-intrinsic-size: auto 100px;`（由 `LAZY_CHUNK=100` 控制首屏条目数）；`openSession()` 先同步状态栏再调用 `renderSession()` 并附加下一帧 `requestAnimationFrame` 补齐；新增 `pinObserver`（`ResizeObserver` 监听 `#log` / `.entries` / `.live`）在 `c.pinned === true` 时跟随异步高度变化；`scrollMemory` 升级为 `{ pinned, top }`，区分贴底态与手动上翻位置。
- **统一列内状态条 `.col-status`**：将 `#reconnect`、`#attach-banner` 与 `#notice` 合并到与正文同宽（`max-width: var(--content-max)`）的 `.col-status` 容器，由 `syncStatusStrip()` 按 `Connection > Attach > Notice` 互斥显示；一次性轻提示全部改走 `shell.toast()`。
- **居中「回到底部」与气泡自动避让**：`#jump-bottom` 移至 `.log-wrap` 底部居中；`createToaster()` 通过 `dockBoundaryOf` 计算 `--dock-h`、通过 `jumpZoneOf` 计算 `--jump-toast-offset`，在窄屏或水平重叠时自动抬高 `#jump-bottom`；`main.js` 在 `activeColumn()?.state === "streaming"` 时让 `Esc` 优先中止生成。


### 24.6 Android PWA、消息推送、快速跳轮与移动增强（v2.2.0）

- **PWA 静态资产**：web/manifest.webmanifest、三档自适应图标（icon-192 / icon-512 / icon-maskable-512）与最小 web/sw.js（仅处理同源非 /api/ GET 网络优先，离线导航兜底）。
- **后端新增端点与模块**：GET /api/file/raw（32MiB 工作区沙箱直出）、GET/POST /api/notifications/config、POST /api/notifications/test 与 bridge/src/webhook-notify.mjs（企微/飞书/钉钉/Bark/通用 JSON Webhook + 深链接）。
- **前端新增模块**：web/src/turn-nav.js（双端跳轮 + Alt+↑/↓）、web/src/notify-ui.js、web/src/mobile.css / web/src/mobile.js（PWA 引导、全屏草稿纸、长消息折叠、智能文件查看与软换行）。

### 24.7 通用会话模型一致性守卫、串行切换与文件直开（v2.2.0）

- **单引擎串行会话切换（bridge/src/session-open-coordinator.mjs）**：所有 switch_session 入口收口至 attachCoordinator.runSwitch()，同一引擎最多 1 个切换在飞，同目标复用等待。
- **通用模型核对与追回（bridge/src/session-model-guard.mjs）**：零特定 provider/扩展硬编码。切换前解析期望模型，切换后比对并最多重试 1 次 set_model 追回；失败时记录并广播 session_model_fallback、保护原期望模型不被覆写。
- **前端回退保护与防盲跑（web/src/column.js / web/src/main.js）**：回退态禁止覆盖 c.wantModel，.col-status 显示醒目告警条，点击发送弹出一次确认；思考级别变更不误清告警，会话复用透传回退态。
- **可观测性（bridge/src/index.mjs / bridge/src/rpc.mjs）**：extension_error 记录 extensionPath、event 与截断 error 摘要；stderr 命中 Could not restore model 记录 pi_model_fallback_stderr。
- **本地文件打开、模型徽标与 Markdown 列表（bridge/src/file-open.mjs / web/src/markdown.js）**：本机回环支持通过系统默认应用打开文件链接；对话流与两行会话树展示模型徽标；递归解析松散/嵌套列表并保留 <ol start>。

### 24.8 新建会话串行化、重启期拦截与侧栏即时同步（v2.2.1）

- **桥端全程重启锁与串行化（bridge/src/index.mjs）**：handleNewSession 在跨目录重启与 new_session 全程保持 engine.extra.restarting = true、递增 attachToken 并经 attachCoordinator.runSwitch 串行化；handleSessionOpen 在入口及异步读盘前后拦截 restarting 返回 503 PI_NOT_READY；bridge_state 帧透出 restarting 标志并在收尾补发权威状态。
- **前端防误恢复、漂移拦截与列表同步（web/src/column.js）**：needsRestore / maybeAutoRestore / backfill / authoritativeReload / resync 在 cwdPending 或 engineRestarting 时短路；createSession 递增 openSeq、清掉 restoreCheckTimer、写入 bridgeSessionId 并立即静默刷新侧栏列表；空新会话遇到异常 session_attached 记录 bridgeDriftFile 并在发送前硬拦截。
- **回归测试**：bridge/test/new-session-race.test.mjs 覆盖跨目录重启并发 open 拦截、同目录在途慢 switch_session 串行作废与前端契约断言。
