# ARCHITECTURE · 架构与代码地图

> 适用范围：**pi-shell 1.4.4**（bridge + 原生 ESM 前端，运行于本机官方 pi 1.9.1）
> 最后更新：2026-12-12（慢启动容忍、模型表不门禁、状态灯快照、引擎探活、网页看门狗、托盘非阻塞，§13.14–§13.17）
> 维护者：开发 Agent（下一任）
>
> **维护约定**：每次小版本发版（`x.Y.0`）必须更新本文的版本号与新增机制小节（见 `docs/RUNBOOK.md` §3）。
>
> 契约与实测事实以 `docs/03-design.md` 为准；本文只做"人读版"地图，不复制契约。
> 两者冲突时：**代码 > 本文 > 设计文档**。

---

## 0. 一页速览

| 层 | 是什么 | 关键文件 | 不变量 |
|---|---|---|---|
| 浏览器 | 一套原生 ESM 网页，零构建、零远程资源 | `web/index.html`、`web/src/*.js` | 每列一个 `clientId = <tab>#cN`，一列 = 一个会话 = 一份 SSE |
| 桥 | Node ESM，零第三方依赖，只绑回环（可选 Tailscale 双栈） | `bridge/src/*.mjs` | 不改会话文件（**唯一显式例外**：用户主动「重定位」，仅改第 1 行头里的 `cwd`，正文逐字节不动，§13.13）；只读 git；日志不记正文 |
| 引擎池 | 一到多个 `pi --mode rpc` 子进程，按列归属 | `bridge/src/engines.mjs` | 上限 4、**60s 空闲回收（流式中 pin，2h 兜底）**、同会话不得双开（无人看管的孤儿引擎可接管） |
| 引擎 | 官方 pi 1.9.1，用同一份 `~/.pi/agent` | `bridge/src/rpc.mjs` | JSONL over stdio，stdout 只放协议数据；启动慢只要进程活着就不算崩溃（§13.15） |

当前并发口径：**并发 = 列**（单列 / 双列，最多 2 列 / 页），**引擎 = 列 + 引导引擎**（上限 4，`PI_SHELL_MAX_ENGINES` 可改）。
一个标签页默认 1 列（「每个浏览器标签页一个引擎」的用法自然成立）；同一标签页里开 2 列就等于 2 个引擎。

---

## 1. 三层结构与数据流

```
┌──────────────── 浏览器（http://127.0.0.1:7788，桌面；Tailscale 模式另有 http://100.x:7788）────────────────┐
│ web/index.html + 原生 ESM                                                                    │
│   main.js    外壳编排：建/关列、活动列、顶栏跟随、命令面板、设置、MCP 面板、重启桥、健康轮询(2s)   │
│   column.js  一列的全套状态：会话流 / Composer / 滚动 / SSE / 列表打开 / 本轮改动 / 列头          │
│   list.js    会话列表：cwd 分组 + AGENT 板块 + 虚拟化 + 内存过滤                                  │
│   render.js  条目 → DOM：thinking/工具折叠、工具耗时与嵌套、图片                                    │
│   markdown.js / stream.js  MD 子集渲染 / 流式增量状态                                             │
└──▲────────────────────────┬──────────────────────────────┬──────────────────────────────────────┘
   │ ① SSE（每列一条）        │ ② HTTP /api/*（带 X-Pi-Shell-Client） │ ③ 静态 /src/*（CSP 在响应头）
   │ GET /api/events?client=  │                                       │
┌──┴────────────────────────▼───────────────────────────────────────▼──────────────────────────────┐
│ bridge（Node ESM，零依赖）                                                                        │
│   index.mjs       路由 / 静态 / SSE 广播 / 会话打开两段式编排 / 引擎重启 / 本轮改动接线 / 日志       │
│   engines.mjs     引擎池：getOrCreate · own(claim) · release · sweep(60s) · sessionOwner(409)       │
│   rpc.mjs         spawn(process.execPath, cli.js) + JSONL 请求配对 + 崩溃退避重启                    │
│   framing.mjs     只按 \n 切分 + 半行缓冲 + 32MiB 单行上限（PI_SHELL_MAX_LINE_BYTES 可调）        │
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

- **① SSE 按引擎路由**：`broadcast(engine, payload)` 只写给 `engine.extra.sseClients`——也就是只写给"这一列"的那条 `EventSource`。帧里带 `engine`（= 该列的 clientId），列与列之间不会串流。**已落盘的历史不缓存**，补齐靠 `session/open` + `GET /api/session/entries?since=<最后 entryId>`（`resync` 帧要求全量重载）；**未落盘的尾巴**（`sse-tail.mjs`）按 `?since=` / `Last-Event-ID` 回放，先发一帧 `resume={from,to,truncated}`（见 §13.4）。
- **② HTTP**：38 条路由（`bridge/src/index.mjs` 实点；1.4.0 新增 `POST|PATCH /api/sessions/title`、`GET /api/fs/dirs`、`POST /api/fs/pick-dir`），契约以 `docs/03 §5` 为单一事实来源。
- **③ 静态**：仅 `web/`，禁目录列表，越界/符号链接 403。

---

## 2. 引擎池（`bridge/src/engines.mjs`）

一个 `Engine = {id, rpc, owner, mcp[], pinned, createdAt, lastSeenAt, extra}`；`extra` 挂桥侧状态（`cwd`、`claim`、`sseClients`、`pendingExtDialogs`、`restarting`）。池只做**生命周期**，协议仍由 `rpc.mjs` 负责。

| 动作 | 触发 | 口径 |
|---|---|---|
| 创建 | `POST /api/engine/claim`、`/api/events`、任一"操作型"端点首次带新 clientId | `getOrCreate(clientId)`：先 `sweep()` 清僵尸 → `find()` 命中就复用 → 否则 `full()` 判上限 → 新建 |
| 上限 | `PI_SHELL_MAX_ENGINES`（默认 **4**） | `liveCount() >= max` → `503 PI_NOT_READY`「已达并行上限（N）：关闭一个标签页再试」 |
| 活引擎口径 | `isAlive()` | `pinned` 引导引擎算活着；`stopping` 不算；**`streaming` 算活着（S1：pin，超过 `MAX_PIN_MS`=2h 才不算）**；有 SSE 连接算活着；`idleMs` 内有请求算活着。**不数池内全部记录**（旧实现把僵尸算活，导致关掉标签页后 60s 内重开被误判超限） |
| 认领 | 标签页第一次来（`X-Pi-Shell-Client` 或 `?client=`） | `own(engine, clientId)`：池内键与 `id` 同步改名（SSE 帧/health 里显示的就是列标识），`pinned=false` → 从此参与空闲回收。启动即拉起的**引导引擎**被第一个来认领的列拿走，不额外起进程 |
| 回收 | `sweep()`，每 **5s** 一轮 | 先跳过 `stopping` / `pinned` / **`streaming`（S1）** / 有 SSE / 未过 `idleMs`；命中 → `release(engine, "idle-sweep")`：先 `rpc.stop()`，再 `onRemove(engine)`（MCP shim 的临时目录就在这里删） |
| S1 pin | 状态变化钩子（`bridge/src/index.mjs` `noteEngineState()`） | `streaming` → `noteStreaming()` 记本轮起点（`streamStartedAt`）；`idle`（含 `agent_settled`）→ `noteSettled()` 清起点 + `touch()`，再按 `idleMs` 回收。流式超过 `MAX_PIN_MS`（2h）→ 允许回收并记 `warn engine_pin_expired`（兜底，防卡死占槽）。`PI_SHELL_IDLE_MS` 可调 `idleMs` |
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
- **交互层**（PIX-2）：单击=选中（`aria-selected`，全局唯一，不动主对话）；双击或 `Enter`=在主对话中定位（`.is-located`）；`f`/「从此处继续」= `POST /api/session/fork`；「复制消息」= 剪贴板；`j`/`k` 上下选、`/` 聚焦搜索；「仅看分支点」只留 user 节点 / 分叉点 / 叶子。
- **三档展示口径**（1.4.0，`web/src/main.js`）：顶部常驻切换条 `user`（仅我的消息，默认）/ `dialog`（完整对话）/ `raw`（全部原始节点）。`user` 与 `dialog` 都是**前端过滤派生**——隐去 `model_change` / `thinking_level_change` / `toolResult` 等技术噪音，补轮次号 / 时间 / 中文角色 / 工具数；`raw` 走既有主干 / 折叠 / 分页底盘，技术节点名中文化。切档**不改会话文件、不新增桥接口**，面板内部滚动时切换条置顶常驻。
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
| 日志 | 只记动作（方法/路径/状态/耗时/事件名），**不记消息正文**，`sk-` / `tvly-` 类密钥兜底脱敏；按大小轮转（`PI_SHELL_LOG_MAX_MB=5` × `PI_SHELL_LOG_KEEP=5`），启动时顺带整理 launcher/notify/mcp | `log.mjs`、`index.mjs` log() |
| 静态 | 仅 `web/`，禁目录列表，越界/符号链接 403，CSP 走响应头 | `index.mjs` |

---

## 8. 模块地图（模块 → 职责 → 关键入口）

### 8.1 桥（`bridge/src/`）

| 模块 | 职责 | 关键导出 / 入口 |
|---|---|---|
| `index.mjs` | HTTP 路由、静态、SSE 广播与尾巴回放、会话打开两段式编排（含孤儿接管）、会话视图、新会话选目录、引擎重启、本轮改动接线、绑定启动、日志、**面板上下文路由（`resolvePanelContext(req)` 按 `X-Pi-Shell-Client` 定位活动列）**、**自定义标题端点**、**超时窗口 env 单入口解析 + 迟到回执对账广播**、**会话重定位端点（`POST /api/sessions/relocate`）** | `main()`、`broadcast(engine, payload)`、`resolvePanelContext()`、`resolveOpEngine()`、`handleEngineRestart()`、`handleSessionView()`、`handleNewSession()`、`handleSessionTitle()`、`handleSessionsRelocate()`、`activeSessionFiles()`、`moveSidecarKeys()`、`handleFsDirs()`、`handleFsPickDir()`、`restartEngineForCwd()`、`adoptOrphanEngine()`、`resetSseTail()`、`onLateResponse()` |
| `titles.mjs` | **会话自定义标题 sidecar**（1.4.0）：`<agentDir>/sessions-titles.json` 原子写、损坏降级空表、空串=删除记录（恢复默认摘要）、120 字上限 | `TITLES_FILE_NAME`、`TITLE_MAX_CHARS`、`readTitles()` / `setTitle()` / `deleteTitle()`（键口径与 `origins.mjs` / `sessions.mjs` 的 sidecar 一致） |
| `dir-browser.mjs` | **双轨目录选择**（1.4.0）：内置浏览器只列子目录 + 盘符 / 主目录快捷位；原生文件夹弹窗仅 loopback、Windows、并发 409、120s 硬超时 | `listDirs()` / `pickNativeDir()`、`NATIVE_PICK_TIMEOUT_MS=120000`、`HIDDEN_DIR_NAMES`、`pickNativeDirImpl`（单测注入，绝不弹真窗） |
| `log.mjs` | 日志按大小轮转：写前检查、启动整理其它日志、手动脚本共用同一套实现 | `rotateIfNeeded()` / `rotateIfNeededAsync()` / `appendWithRotation()` / `resolveLogLimits()` / `DEFAULT_ROTATE_FILES` |
| `engines.mjs` | 引擎池与生命周期（pin / busy / 接管） | `EnginePool`（`getOrCreate/own/release/sweep/sessionOwner/adoptable/adopt/liveCount`）、`Engine.noteStreaming/noteSettled/beginBusy/endBusy`（`busy` 期间 `isAlive` 为真、不参与 `sweep`）、`MAX_PIN_MS`、`DEFAULT_ADOPT_GRACE_MS`、`resolveMaxEngines()`、`DEFAULT_MAX_ENGINES=4`、`DEFAULT_IDLE_MS=60000` |
| `rpc.mjs` | spawn + JSONL 请求配对 + 握手 + 崩溃退避重启；**请求超时 = 活跃度静默检测**（stdout / 解析后的记录 / 回执都算活动），交互式扩展对话框挂着时暂停计时，另有绝对上限安全网；已超时请求的迟到回执进对账表（有界 + TTL）；**握手超时≠崩溃**（存活即等待到总截止）；**停机先宽限**（§13.15 / §13.16） | `PiRpc`（`request()`：`timeoutMs` / `maxTimeoutMs` / `fixedTimeout` / `stop()`）、`REQUEST_TIMEOUT_MS=30000`、`MAX_REQUEST_TIMEOUT_MS=3600000`、`HANDSHAKE_TIMEOUT_MS=15000`、`HANDSHAKE_RETRY_MS=2000`、`HANDSHAKE_DEADLINE_MS=120000`、`STOP_GRACE_MS=8000`、`args()`：`--mode rpc` / `--session-dir` / `--no-mcp`、`env()`：`PI_CODING_AGENT_DIR` |
| `models-api.mjs` | **模型表不门禁 + `⟳` 自动对齐**（1.4.4）：引擎未就绪时回上次成功清单（`stale`），reload 按调用方 `client` 选引擎、空闲才自动重启本列；`needsEngineRestart` 只认“引擎真的跟不上表”，改凭据不算（§13.15） | `respondModels()` / `reloadModelsForEngine()` / `needsEngineRestart()` / `modelsSignature()` / `noteModelsSnapshot()`、`MODELS_NOT_READY_STATES` |
| `ext-status.mjs` | **扩展状态灯快照**（1.4.4）：按引擎维护 `statusKey → text`，新连接逐条补发当前灯表（不进广播、不进回放），`statusText` 缺省 = 删除该 key（§13.16） | `updateExtStatus()` / `snapshotFrames()` / `statusKeyOf()` / `statusTextOf()` / `isSetStatus()`、`DEFAULT_STATUS_KEY` |
| `mcp-project-memory.mjs` | **MCP 名单按项目记忆**（1.4.4）：sidecar `<agentDir>/pi-shell-mcp-projects.json`（原子写 / 去抖 / LRU），key 按 cwd 归一（Windows 大小写不敏感），空名单 = 显式全关；目录迁移时随 `relocate` 搬家（§13.14） | `McpProjectStore`（`loadSync/get/set/delete/flush/flushSync/relocate`）、`resolveMcpProjectsFile()`、`normalizeCwdKey()`、`MCP_PROJECTS_MAX=64` |
| `framing.mjs` | 只按 `\n` 切分、半行缓冲、单行上限 32MiB 丢弃（`PI_SHELL_MAX_LINE_BYTES` 覆盖，非法值回退默认并记 warn） | `parseRecord()` / `FrameSplitter` / `parseMaxLineBytes()` |
| `sse-tail.mjs` | SSE 尾巴缓冲：按 seq 保存未落盘帧，供断线/接管回放（不重复、不乱序） | `SseTail`（`push/reset/since`）、`DEFAULT_MAX_BYTES=2MB`、`DEFAULT_MAX_FRAME_BYTES=512KB` |
| `session-view.mjs` | 会话视图纯解析（B1）：`cwd/sessionFile/model/thinkingLevel/mcp` + 按 client 选引擎 | `buildSessionView()` / `normalizeModel()` / `pickSessionEngine()` / `pickReadEngine()` |
| `project-dir.mjs` | 新会话目录校验与归一（A1） | `normalizeProjectDir()` / `resolveProjectDir()` / `sameProjectDir()` |
| `mcp-config.mjs` | MCP 按需配置 + shim 构建；名单优先级「本次勾选 > 项目记忆（§13.14）> `rules` > `default`」 | `loadShellMcpConfig()` / `validateShellMcpConfig()` / `writeShellMcpConfig()` / `resolveMcpServers()` / `createMcpShim()` / `listAvailableServers()` |
| `origins.mjs` | 会话来源分类 + 工具窗口 + 元数据文件 | `classifyOrigin()` / `ToolWindowTracker` / `OriginStore`（含 `delete()`，重定位后作废旧键） |
| `session-memory.mjs` | 「每个 client 最后打开的会话」持久化元数据文件（原子写 / 去抖 / LRU）；重定位后按 `from → to` + 旧 cwd 对齐 | `SessionMemoryStore`（`loadSync/get/set/delete/flush/flushSync/relocatePaths`）、`resolveLastSessionsFile()`、`SESSION_MEMORY_MAX=64` |
| `sessions.mjs` | 会话扫描与摘要（只读）、读文件先渲染；**分组 / 会话 `cwdMissing` 标记**（并行 `stat`、同一 cwd 每次加载只查一次） | `SessionIndex`（`list()` → `_markCwdMissing()`）、`messageText()` |
| `turn-changes.mjs` | 本轮快照与 diff | `TurnChanges`、`TURN_LIMITS`、`isWriteTool()` |
| `models-config.mjs` | 只列已配置模型（`auth.json` / `credentials.env`） | `getModelsConfig()` / `invalidateModelsConfig()` / `annotateModels()` |
| `session-delete.mjs` | 真删除（先移到 `backups/deleted-sessions/<ts>/`） | `deleteSession()` |
| `session-relocate.mjs` | **目录改名 / 移动后的会话迁移**（1.4.2）：编码目录名与 pi 同规则、整批校验（越界 / 在用 / 会话头非法全拒）、原字节备份 → 原子写 → 写完才删源；**只改第 1 行头里的 `cwd`** | `encodeSessionDirName()` / `relocateSessions({oldCwd,files,newCwd,roots,backupRoot,activeFiles})`、`backupStamp`（复用 `session-delete.mjs`）、`isInside` |
| `files.mjs` | 工作区只读文件 | `listDir()` / `readFileSafe()` |
| `git.mjs` | 只读 git（status / diff --stat / diff） | `gitStatus()` / `gitDiff()` |
| `bind.mjs` | 绑定地址解析与横幅 | `resolveBind()` / `bindHosts()` / `bindBannerLines()` |

### 8.2 前端（`web/`）

| 模块 | 职责 | 关键入口 |
|---|---|---|
| `index.html` | 结构：顶栏（含 `⋯` 菜单）、侧栏、`#columns`、Composer、设置/MCP/面板/模态/遮罩 | `#column-1`、`#overflow-menu`、`#mcp-panel`、`#panel` |
| `src/main.js` | 外壳：建/关列（**上限 2 列：单列 / 双列**）、活动列、顶栏跟随、命令面板、设置、MCP 面板、重启桥、健康轮询（2s，兼作布局自愈时钟）、会话列表编排、全局快捷键；**1.4.0 新增**：会话重命名（铅笔 / 双击 / `F2`）、双轨目录选择弹窗、面板请求统一出口（显式带 `X-Pi-Shell-Client`）、树三档切换条、单槽文件预览（列表 / 预览独立滚动 + `×` + `Esc` 分层）、移动端底部抽屉；**1.4.2**：目录选择器 `relocate` 模式（自动定位最近现存祖先）、重定位确认（迁后换路径立刻重开接管 + 展开新分组）、`visibilitychange` / `focus` 节流静默刷新；**1.4.4**：模型表 `stale` 提示与就绪后自动补刷一次、`⟳` 按 `restarted` / `busy` 分文案、MCP 面板显示“本项目已记住” | `setColumnCount()`、`claimEngineFor()`、`pollHealth()`、`restartBridge()`、`openMcpPanel()`、`treeModeTabs()`、`panelFetch()`、`autoRefreshSessions()`、`requestRelocate()`、`relocateInto()`、`paintModelsHint()`、`maybeRefreshStaleModels()`、`AUTO_REFRESH_MIN_MS=5000` |
| `src/icons.js` | **统一线性内联 SVG 图标体系**（1.4.0 起，1.4.1 新增单列图标）：39 枚图标，零外部资源，静态 `data-icon` 占位替换为内联 SVG | `ICON_NAMES`、`xIcon(name, opts)`、`hydrateIcons(root)` |
| `src/column.js` | 一列的全部状态与请求（会话流 / Composer / 滚动 / SSE / 打开会话 / 本轮改动 / 列头）；斜杠候选面板（行内锚定、选中只插入不发送）与计划渲染（`PLAN_READY` 标记 → 计划卡片、原地升版、计划模式条）；**直播态消息头时间位**（与历史态同源）与 `rpc_reconciled` 处理（撤掉过期超时提示）；**1.4.2**：`session_attach_failed` 归属判定同时看 `c.sessionPath` 与首次 open 期间的 `attachSessionRef.path`（接管帧先于 HTTP 响应到达的竞态），目录失效时横幅改写为可操作文案 + 「重定位目录…」（`data-role=attach-relocate`） | `createColumn({key, clientId})`、`connect()`、`postJson()`、`openCommandPanel()`、`mountPlanCard()`、`splitPlanMarker()`、`syncPlanMode()` |
| `src/list.js` | 会话列表：cwd 分组 + AGENT 独立板块 + 虚拟化（>200 项）+ 内存过滤；分组 `cwdMissing` → 「目录缺失」徽标 + 组内「重定位」按钮，`cwdMissing` 行状态写「目录缺失」（1.4.2） | 折叠键 `AGENT_SECTION`、`data-cwd-missing`、`data-role=group-relocate` |
| `src/render.js` | 条目 → DOM：折叠、工具耗时（`durationMs` 优先）、嵌套（`parentToolCallId`）、图片、**正文消息头时间戳**（历史渲染，`HH:mm` / `MM-DD HH:mm` / 跨年全写；hover 到秒） | `renderEntries()`、`toolMeta`、`fmtClockTime()`、`fmtFullTime()` |
| `src/watchdog.js` | **SSE 看门狗纯函数**（1.4.4）：`streaming` 且 45s 无数据帧 → 静默超时；控制帧（`bridge_state` / `resume` / `turn_changes` 等）不算数据帧；恢复有 30s 冷却，数据帧到达即消警（§13.16） | `evaluateSilence()` / `silenceSince()` / `isDataFrame()` / `createWatchdog()`、`STREAM_IDLE_MS=45000`、`RECOVER_COOLDOWN_MS=30000`、`CONTROL_FRAME_TYPES` |
| `src/markdown.js` | 最小 GFM 子集 → DOM（全 `textContent`/DOM API） | — |
| `src/stream.js` | 实时事件 → 文本状态（增量 + `*_end` 覆盖）；消息条目带 `timestamp`（优先事件/消息自带，缺失用本地时钟），供直播态消息头渲染时间 | — |
| `src/tokens.css` / `style.css` | 设计 token 单一来源（light / dark **四层明度阶梯** + 克制微渐变，1.4.0）/ 全部布局规则（`≤900px` 单列 + 切换器；`≤768px` 移动：顶栏 5 个直接子元素、`100dvh` + 安全区、44×44 触控热区） | `body[data-cols]`、`body[data-theme]` |

### 8.3 脚本（`scripts/`）

| 脚本 | 用途 |
|---|---|
| `start-pi-shell.cmd` | 控制台入口（调试）：单实例、Tailscale 自动双栈、崩溃自愈（1s/2s/4s，5 分钟 3 次）、3s 后开浏览器 |
| `tray-pi-shell.ps1` | 托盘程序（v1.1.0）：隐藏控制台、托盘右键控制（打开/重启/停止）、tooltip 实时引擎数、单实例 Mutex、浅/深色图标随主题 |
| `setup-windows.ps1` | 桌面快捷方式安装器（v1.1.0）：创建/更新 `pi-shell.lnk`（托盘入口）与「重启 pi-shell.lnk」，幂等，`-Remove` 一键移除 |
| `make-icon.mjs` | favicon.svg → 两个 .ico（浅/深色，16/32/48/256），Edge headless 截图 + PNG-in-ICO 拼装，零 npm 依赖 |
| `restart-pi-shell.cmd` / `.ps1` | 桌面「重启 pi-shell」快捷方式 |
| `tailscale-setup.ps1` | 打印 `100.x` 地址与排查清单；`-Apply` 只加一条仅 100.64.0.0/10 的入站规则 |
| `test-gate.mjs` | 分层发版门（`--tier patch` = 轻量健康集 / `--tier full` = 全量；需开发期 E2E 套件，公仓不含） |
| `smoke-check.mjs` | 照妖镜（A-01~A-08 + N） |
| `evidence/*.mjs` | 证据脚本（截图 + 断言）；全部用 78xx/79xx 端口 + 夹具会话，**不碰真实桥 7788** |

---

## 9. 一次请求的生命周期（每列独立）

1. 列提交 → `POST /api/prompt`（带该列 `X-Pi-Shell-Client`）。
2. 桥 `rpc.request("prompt")`：pi 回 `{disposition}` → `started/queued` 置 `streaming`，`handled` **立即**置 `idle`。
3. pi 在 stdout 输出事件 → `framing` 切分 → `rpc` 解析 → 桥加 `seq` → **只广播给该引擎的 SSE 连接**。
4. `stream.js` 消费 `assistantMessageEvent` 增量 → 文本气泡；`message_end` 由 `render.js` **就地富渲染**（替换同一气泡，不新增）。
5. `agent_settled` → `idle`；页面刷新列表、`/api/stats`、`/api/turn-changes`（Changes 计数）。
6. **超时与迟到回执**：`rpc.request()` 的计时器只盯「活跃度」（默认 30s 无活动才算超时，§13.11）。请求报超时后 pi 又回了回执 → 桥按对账表识别为**迟到回执**：校准 `get_state` / `prompt` 的引擎状态，并广播一帧 `rpc_reconciled`（控制帧，不进尾巴回放）；页面据此撤掉已过期的 504 / 超时提示，再做一次轻量顶栏同步。
7. 断线：SSE 每 15s 重试（不再 3 次弃疗）→ 横幅；重连带 `?since=<本列 lastSeq>`，桥先回 `resume` 帧再回放未落盘尾巴；已经落盘的部分由 `entries?since=<最后 entryId>` 补齐（`resync` 帧 = 全量重载）。`agent_settled` 后做一次权威重载，把回放合成的 live 节点换成正式 entry 节点。

---

## 10. 不变量（人读版）

1. **同会话不得双开**：`sessionOwner()` 命中即 `409`——但 pi 本身不加锁，终端与网页同开**拦不住**（桥只能提示 + 备份）。
2. **默认不带 MCP**：新引擎一律 `--no-mcp`；要 MCP 必须显式勾选或命中 cwd 规则（名单在建引擎时决定，改名单 = 换子进程）。
3. **一列 = 一个引擎 = 一条 SSE = 一个会话**：`clientId = <tabId>#cN`；引擎池按 clientId 归属，SSE 按引擎广播。
4. **引擎上限 4 是硬约束**（`PI_SHELL_MAX_ENGINES`）；列上限 2 是 UI 约束；两者都靠 `liveCount()` 判，不数僵尸。
5. **默认分组收起**：每次打开页面侧栏分组不自动展开；同 cwd 的 agent 分组与主组合并，不出现两个同名分组。
6. **新会话不落盘**：发第一条消息前没有 `.jsonl`（列表里不会出现，`fork/clone` 也会被 pi 拒绝）。
7. **"看"走读文件，"接管"才 `switch_session`**：读文件渲染零副作用；接管才碰引擎（默认无 MCP 时 ≈0.2s，勾了 MCP 回退到 1–3s）。
8. **JSONL 只按 `\n` 切分**（禁 `readline`，U+2028/2029 会误判）；单行上限 32MiB（`PI_SHELL_MAX_LINE_BYTES` 可调），超限丢弃不中断。**接管/重连的初始 entries 不看这条上限**：`attachSession` / `restoreEngineSession` / `handleEngineRestart` / 孤儿接管 / 复用路径一律由桥直读会话文件（§13.8），`get_entries` 只留给 `?since=` 增量与回合结束的权威重载。
9. **不能 `spawn("pi")`**：Windows 下必须 `spawn(process.execPath, [cli.js, …])`；`.cmd` 退路不实现。
10. **stdout 只放协议数据**；日志写文件，仅 TTY 时镜像 stderr（非 TTY 不写，避免 Windows 管道同步写阻塞）。
11. **文件和 Git 只读**，路径 `resolve`+`realpath` 双校验，不写 `index.lock`。
12. **证据脚本零真实会话写入**：全部用 78xx/79xx 端口 + 夹具会话/夹具 agentDir，真实桥（7788）与 `~/.pi/agent` 全程不碰（这类脚本属于开发期工具，不随公仓发布）。
13. **`0.0.0.0` 默认拒绝**；Tailscale 模式必须双栈（只绑 `100.x` 会让 `127.0.0.1` 失效，这是 Q2 修过的回归）。
14. **fork 仅 user 节点**；嵌套工具调用（`parentToolCallId`）不进会话文件，历史会话无法重建嵌套。
15. **`health.engines[].mcp` 是 server 名单数组**（如 `["codegraph"]`）。
16. **流式中的引擎不被空闲回收**（S1）：只要 `state==="streaming"` 就算活着；只有超过 `MAX_PIN_MS`（2h）才允许强收（日志 `engine_pin_expired`）。显式 `abort` / `release` / 切会话 / 新建会话 / 改 MCP **不受 pin 保护**。
17. **SSE 尾巴只回放未落盘部分**：回放起点 = `max(since, baseSeq)+1`；`message_end` 落盘即 `reset`；只缓冲 `streaming` 期间的内容帧，控制帧（`bridge_state` / `resync` / `session_attached*` / `extension_ui_request`）与启动期帧不进缓冲；超 `PI_SHELL_TAIL_MAX_BYTES`（2MB）或单帧 >512KB → `truncated`。
18. **接入（adopt）不 reset 尾巴、不重建 MCP shim**；且必须**先 release 再 own**（同 clientId 覆盖会静默丢旧引擎）。
19. **接管/恢复期间引擎算「忙」**（`Engine.beginBusy/endBusy`）：忙碌期间 `isAlive` 为真、不被 `sweep` 回收（否则 `switch_session` 在飞时看起来 idle 又无 SSE，会被当僵尸 SIGTERM → `engine_restore_failed code=PI_NOT_READY`）。可嵌套计数，`endBusy` 不会减成负数，结束时刷新 `lastSeenAt` 重新起算空闲窗口。
19. **会话 cwd 的真相是会话 header**：`attach` / `new_session` / 引擎重启后回写到 `engine.extra.cwd`；顶栏只读 `GET /api/session/view?client=<本列>`，不再拼四个端点。

---

## 11. 版本与兼容

> 版本号即对外发布口径；契约与行为变更记录在 `CHANGELOG.md` / `RELEASE-NOTES.md`，用户可感知的变化在 `docs/WHATS-NEW.md`。

| 版本 | 主题 | 说明 |
|---|---|---|
| v1.4.4 | 慢启动容忍 / 模型表不门禁 / 状态灯与探活 / 托盘非阻塞 | 运行目标升到 pi 1.9.1；握手超时不再当崩溃（存活即等待，总截止 `PI_SHELL_HANDSHAKE_DEADLINE_MS` 默认 120s），停机先宽限（`PI_SHELL_STOP_GRACE_MS` 默认 8s）；`GET /api/models` 未就绪时改为 **200 + `stale`/`engineState`**；`⟳` 空闲时自动重启本列一次（`restarted`/`busy`）；新增 MCP 按项目记忆 sidecar、扩展状态灯快照、连接时引擎探活、网页 45s 看门狗；`bridge` 单测 351/351 |
| v1.4.2 | 目录改名 / 移动后可重定位 | 会话列表分组与会话新增 `cwdMissing`（并行存在性检测）；侧栏「目录缺失」徽标 + 组内「重定位」、只读失效横幅「重定位目录…」；新增 `POST /api/sessions/relocate` 与 `session-relocate.mjs`（整批校验 + 原字节备份 + 原子写 + sidecar / 记忆同步）；切回窗口静默刷新；接管竞态修复；`bridge` 单测 294/294 |
| v1.4.1 | 长任务不再误超时 | 请求超时改为**活跃度静默超时**（30s 无任何 pi 活动才算，`PI_SHELL_REQUEST_TIMEOUT_MS` 可调，1h 绝对上限），交互式扩展弹窗暂停计时；超时请求的迟到回执进对账表并广播 `rpc_reconciled`；正文消息头新增本地时间戳（历史 + 直播同源）；分栏上限收到 2 列；`bridge` 单测 278/278 |
| v1.4.0 | 现代工作台 | 会话自定义标题（sidecar 元数据）、新会话双轨目录选择（内置浏览器 + 本机原生窗口）、面板按列严格隔离、会话树三档、单槽可关闭文件预览、四层明度阶梯视觉与移动端重做；`bridge` 单测 268/268 |
| v1.3.1 | 接管连发合并 | 同一引擎同一时刻只派发一次 `switch_session`，被顶替请求立即返回 `superseded`；`bridge` 单测 242/242 |
| v1.2.0 | 接管与会话体积解耦 | 接管/重连/恢复的初始 entries 改桥直读会话文件（`entriesVia=file`），`get_entries` 只留给 `?since=` 增量与权威重载；接管/恢复期间引擎标记 `busy` 不被空闲回收；`bridge` 单测 226/226 |
| v1.1.0 | 桌面化 + 超大会话接管修复 | LOGO 图标与快捷方式安装器（`setup-windows.ps1`）、系统托盘模式（`tray-pi-shell.ps1`）、JSONL 单行上限 8MiB→32MiB（`PI_SHELL_MAX_LINE_BYTES` 可调）；`bridge` 单测 223/223 |
| v1.0.0 | 首个公开发布 | 多列并行、SSE 断线重连与恢复、后台不中断、会话记忆持久化、MCP 按需、树视图与本轮改动面板、模型配置 UI；`bridge` 单测 216/216 |

口径必读（v1.0.0 的几条约定）：

1. **「并发 = 列」**：一个标签页开 2 列 = 2 个引擎（单列 / 双列，上限 2）；「复制标签页」会共享 `clientId`（刻意取舍，避免悄悄多占进程）。
2. **Tailscale 默认开（脚本启动时）**：用 `scripts\start-pi-shell.cmd` 启动时，本机装了 Tailscale 且拿到 `100.x` 就自动加绑；`PI_SHELL_NO_TAILSCALE=1` 关，直接 `node bridge\src\index.mjs` 不自动绑。
3. **模型只认配置文件**（`auth.json` / `credentials.env`），环境变量里的假 key 不再被当真。
4. **默认无 MCP**：codegraph / mcp-obsidian 不会自动在；需要时逐列勾选或写规则文件。
5. **新会话先选目录**：点「新会话」会先弹项目选择层；脚本直接调 `POST /api/session/new` 不传 `cwd` 仍然可用（沿用当前运行时 cwd）。
6. **关标签不再中止本轮**：引擎会在后台跑完（pin）；但**桥进程重启**（含界面内「重启桥」）仍会释放全部引擎，正在跑的回合会丢。

---

## 12. 运行时：标签页身份、引擎统计、日志轮转

### 12.1 标签页身份（tab-identity.js）
- `sessionStorage` 里的 clientId **会被"复制标签页"复制**；两个页面若共用同一个 clientId，会认领同一个引擎（互相顶掉、误报上限）。
- 解决：启动时用 `BroadcastChannel('pi-shell')` 广播 `hello`，300ms 内收到同 id 的 `here` → 判定被复制，**重新生成 clientId**；另有 `localStorage` 心跳表（30s TTL）兜底。
- 换 id 后重新 `claim` 并 `open` 原 sessionFile；若该会话已被旧页占用 → 409，页面保持只读并提示。

### 12.2 引擎统计（engine-stats.mjs）
- `GET /api/engines/stats` 返回每个引擎的 `{client, tab, state, sessionId, sessionTitle, mcp, piPid, rssMB, idleSec, pinned, live}`；`live` 取 `pool.isAlive()`（`streaming` 算 `true`）。
- RSS 为**整棵进程树**（pi + MCP 子进程）之和；用一次 `Get-CimInstance Win32_Process` 批量取，**5 秒缓存**，不进入 health 热路径。
- `POST /api/engine/release`：只回收指定 client 的引擎（会话文件不动）。

### 12.3 日志轮转（log.mjs）
- `appendWithRotation`：写入前检查大小，超 `PI_SHELL_LOG_MAX_MB`（默认 5）→ `name` → `name.1` … → 删最旧，保留 `PI_SHELL_LOG_KEEP`（默认 5）份；轮转行记 `log_rotated`。
- 桥启动时对 `bridge.log / launcher.log / notify.log / mcp.log` 执行一次 `rotateIfNeededAsync`（不阻塞启动）。
- 手动：`node scripts/rotate-logs.mjs --max-mb 5 --keep 5 [--dry-run]`。

---

## 13. 会话即项目 + 后台不中断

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
agent_settled / idle → noteSettled() 清起点 + touch() → 再 linger 一个 idleMs（默认 60s）才回收
streaming 超过 MAX_PIN_MS（2h）→ 允许回收并记 warn engine_pin_expired（兜底，防「永远卡住」占死槽位）
```

- 只有 `idleMs` 可调（`PI_SHELL_IDLE_MS`，默认 60000）。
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
- 代价：孤儿流式引擎计入 `MAX_ENGINES`（默认 4），4 条孤儿 → 新列 503（不新增「静默 kill 用户回合」的路径）。

### 13.6 前端「真相」（S4，`web/src/column.js`）

- `lastSeq` 游标：重连带 `?since=`；接管 / 换引擎后清空（两条引擎的 seq 空间不同）。
- `resume.truncated` → 明确提示「部分输出未能补齐」，并在回合结束强制一次权威重载。
- 有回放窗口也重载：`agent_settled` 后把回放合成的 live 节点换成正式 entries（顺带修正 fork 锚点）。
- **`agent_settled` 一律走 `authoritativeReload()`**（不再只在「回放 / `truncated`」时）：直播态的思考块是展开的、且顺序以帧到达为准，只有落盘 entries 才是权威顺序（`thinking` → `text`）；重画后思考折叠成 `<details data-collapse="thinking" open=false>`、正文在其下方。在途重载中再来一次 → `reloadPending` 保留并在结束后补一次。
- 代价：每轮多一次 `POST /api/session/open`（走桥的 `session_open_reused` 复用路径：同会话文件直接复用引擎，不换会话、不重启引擎），换一次条目读取。
- 断线重连从「1/2/4s ×3 次弃疗」改为**每 15s 一直重试**；`visibilitychange` 回可见且 SSE 非 OPEN → 立刻重试一次（手机锁屏 / suspend）。
- 发送前 `ensureSessionIdentity()`：`attached` 且桥侧会话 ≠ 本列会话 → 先 `openSession` 再允许发送（防 prompt 进空会话）；**身份未知也先尝试恢复一次，仍未知则拦发（§13.7）**。
- 文案改真话：关列「关闭不会中止，会继续在后台运行」；切会话「这一轮未落盘的部分不会保留」。

### 13.7 重连恢复

**事故**（2026-11-14）：离开电脑 → 引擎被 60s 空闲回收 → 页面自动重连 → 桥新建空引擎 + 空会话（cwd 回到 `INITIAL_CWD`），页面仍显示旧历史 → 看似连续、实际 AI 失忆，模型退回默认。根因三条：① 桥没记住「这个 client 上次开的是哪个会话文件」，重建用 `INITIAL_CWD` 且不 `switch_session`；② 断线重试是「无限静默重试」，错误状态不可见；③ `ensureSessionIdentity()` 在引擎 `sessionId` 未知时直接放行，prompt 落进空会话。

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

### 13.8 接管初始 entries 走桥直读（v1.2.0）

**问题**：接管原本需要一次 `get_entries` 全量 RPC——它的响应是「一行装下全部 entries」，受 JSONL 单行上限约束。会话一大（长历史 + 图片 base64）就超限被整行丢弃 → 桥等 30s 判 `TIMEOUT` → 「列表里能看见、点进去接不上」；而「只读浏览」因为本来就直读文件，始终能看——这就是「内容能看、接管失败」的根因。

**口径**：

| 路径 | 内容来源 |
|---|---|
| `open`（view + 后台接管） | `get_state` 只供状态；entries / leafId 直读会话文件 |
| 孤儿接管（adopt） | 直读会话文件（与只读浏览同一解析器 `readSessionEntries`） |
| 复用路径（已附着同一文件，S4 权威重载也走它） | 直读会话文件 |
| 重连恢复（`restoreEngineSession`） | leafId 直读会话文件 |
| 引擎重启（`handleEngineRestart`） | leafId 直读会话文件 |
| `?since=` 增量 / 重放 / 回合结束权威重载 | 仍用 `get_entries`（增量小，不装全会话） |

**失败不判死**：直读取不到 leafId 时只记 `warn attach_leafid_read_failed` 并回 `leafId:null`——接管本身已成功（`get_state` 已换会话），不因一条 leafId 回退到 30s 全量 RPC。日志带 `entriesVia:"file"` 便于确认走的哪条路。

### 13.9 面板按列隔离（1.4.0，`resolvePanelContext`）

**问题**：旧实现有一个全局写死「首引擎」的文件上下文，多列 / 多项目时右侧面板会串台——这一列点开「树 / 文件」看到的却是另一列项目的目录。

**口径**：

| 项 | 规则 |
|---|---|
| 归属判定 | 面板类只读端点（files / file / git diff / session tree / stats / turn-changes / plan / fork / clone）一律按请求头的 `X-Pi-Shell-Client` 找到**该列的引擎**，取其 cwd |
| 显式 client 未绑定引擎 | 回 `409 ENGINE_NOT_BOUND`，**不静默回落**到主引擎或其他列 |
| 未带 client（curl / 单列脚本） | 沿用主引擎，保持旧客户端可用 |
| 附带的 `?cwd=` | 仍受白名单校验（只能是各列已绑定引擎的 cwd），其他目录 `403` |
| 响应标识 | 面板响应额外带当前项目的 `cwd` / 项目名，前端把它显示在面板标题上 |

前端所有面板请求走同一个出口（显式带活动列的 `X-Pi-Shell-Client`）；切列 / 切会话 / 换目录时面板重新取数，因此不会把上一个项目的列表与预览留在界面上。

### 13.10 单槽文件预览与标题 sidecar（1.4.0）

- **单槽预览**（`web/src/main.js`）：文件列表与预览是**两个独立滚动容器**；选中文件 = 原位替换预览 DOM 并把预览滚动归零，列表自身滚动位置不动、只同步高亮行。预览头部有显式 `×`；`Esc` 分层——先关预览，再按一次才关整块面板；切目录时清空预览，避免残留上一个项目的文件内容。
- **会话自定义标题**（`bridge/src/titles.mjs`）：`<agentDir>/sessions-titles.json` 是**独立 sidecar**，键口径与 `origins.mjs` 的会话键一致；原子写（临时文件 + rename）、损坏 JSON 降级为空表、空串表示删除记录（回落到自动摘要）、上限 120 字。**会话 `.jsonl` 一个字节不改**，删会话时同步清理记录；搜索同时匹配自定义标题与原始摘要。

### 13.11 活跃度静默超时与迟到回执对账（1.4.1）

**问题**：旧实现的 `request()` 是「发出去就开一个固定 30s 定时器」，到点就 reject `TIMEOUT`。慢模型、大图片回传、长输出的真实回合经常超过 30s，于是「明明在干活」却被判死；反过来，超时之后 pi 真的把活干完了，回执因为 `_pending` 里已经没有这个 id，被当成「陌生响应」丢掉（只留一条 `pi_response_unmatched`）——页面就永远停在那条已经过期的超时提示上。

**口径**：

| 项 | 规则 |
|---|---|
| 默认窗口 | `REQUEST_TIMEOUT_MS = 30000`：**30s 无任何活动**才算超时（不是固定 30s 到点就炸） |
| 活跃来源 | stdout 数据块（`_onStdoutData`）、任何解析后的 JSON-RPC 记录（`record:<type>`）、回执本身（`response:<command>`）——三者都刷 `lastActivityAt` 并按完整窗口重启静默计时 |
| 交互豁免 | `select` / `confirm` / `input` / `editor` 四类扩展 UI 请求挂在 `_openUiRequests` 里期间暂停静默计时；`notify` / `setStatus` 等纯通知只算活跃、不暂停（否则真卡死会被通知掩盖） |
| 恢复计时 | 弹窗回执（`sendUiResponse`）让挂起集合归零 → 在途请求**按完整窗口重新计时**（不按暂停前的剩余） |
| 绝对上限 | `MAX_REQUEST_TIMEOUT_MS = 3600000`（1h）安全网，只防永久死锁；日志 `reason=max_timeout` |
| 握手固定超时 | `fixedTimeout: true`（`HANDSHAKE_TIMEOUT_MS = 15000`）：子进程刚起就假死不能被 stdout 噪声掩盖，也不参与活跃度延期 |
| env 单入口 | `PI_SHELL_REQUEST_TIMEOUT_MS`（正整数毫秒）只在 `index.mjs` 解析一次，经 `createRpc` 显式传入（`rpc.mjs` 自身不读 env，与单行上限同一口径）；非法值记 `warn pi_request_timeout_invalid` 并回退默认 |
| 超时登记 | 超时请求进 `_timedOut` 对账表（上限 64 条、TTL 15min、按插入顺序淘汰最旧） |
| 迟到对账 | 回执命中对账表 → `prompt` / `get_state` 成功后异步校准状态，并 emit `late_response`；`index.mjs` 再广播 `rpc_reconciled{id, command, ok, error}`（控制帧，不进尾巴回放） |
| 前端 | `column.js` 收到 `rpc_reconciled` → 若提示条是 504 / 「超时」则撤掉，再做一次轻量统计与顶栏同步（不碰输入区、不动会话内容） |

**不重发**：超时永远只报错，不自动重试（与旧口径一致）；对账只负责「状态校准 + 撤掉过期提示」，丢掉的那次命令要用户自己重发。

**正文消息时间戳渲染链**（同一版）：`stream.js` 给直播条目带 `timestamp`（优先 `event.message.timestamp` / `event.timestamp`，缺失才用本地时钟；用户气泡被 `message_start` 认领时用真实时间覆写本地回显时间）→ `column.js` 的直播消息头按 `谁 / 时间 / · / 耗时` 分段渲染，`time.hidden` 与 `.sep.hidden` 按有无时间 / 耗时分算（不留孤立点号）→ 回合落定后由 `render.js` 的 `.entry-head` 同构渲染（`fmtClockTime` 当天 `HH:mm`、同年跨天 `MM-DD HH:mm`、跨年全写；`fmtFullTime` 作 `title`）。两侧共用同一组格式化函数，避免直播态与历史态时间样式不一致。

**双列上限**：`MAX_COLUMNS = 2`，所有列数入口（顶栏 / `setColumnCount` / `addColumn` / 恢复）都经 `1..MAX_COLUMNS` 钳制；遗留的 3 会被静默钳回 2 并给明确上限提示。顶栏两枚分栏按钮图标必须互不相同（`column-single` 整栏矩形 / `columns` 左右两格）。

### 13.12 限制（照实写）

- **桥进程重启仍会丢回合**：优雅退出会 `releaseAll` 全部引擎（SIGKILL 时 pi 子进程可能变孤儿，老问题）。当前版本只解决「标签页关闭 / 断线 / 切走」。
- **1h 绝对上限是安全网，不是探测器**：真死锁时最长可能等满 1h 才报（静默 30s 会先报）；超时不自动重发，迟到的回执只用来校准状态与撤提示。
- 后台回合若恰好卡在扩展权限确认：无 SSE 10s 后自动 `cancelled:true`（`EXT_CANCEL_AFTER_MS`，未改）。
- 回放补的是「未落盘的尾巴」；超过缓冲上限的极长输出只能看到 `truncated` 提示 + 已落盘部分。
- 接管需要静默 ≥30s：关掉后**约 30 秒内**回来会仍拿 409（活跃标签的 409 语义不放宽）。
- `adoptable` 不判断「旧页面是不是真的死了」：旧页 30s 后网络抖动回来会拿到 409（保持只读）。

### 13.13 目录改名 / 移动后的会话识别与重定位（1.4.2）

**一句话**：会话的「目录身份」写死在两处（文件所在的编码目录名 + 文件第 1 行头里的 `cwd`），项目文件夹改名后两者同时失效。1.4.2 把失效**标出来**（`cwdMissing`），并给用户一个**受控入口**把文件搬到新编码目录、把 `cwd` 改成新路径，其余字节一个不动。

**为什么必须显式动作（不能“自动猜”）**

- 文件路径 `<sessionsRoot>/--<编码 cwd>--/*.jsonl` 由 pi 的 `getDefaultSessionDirPath` 规则决定；头里的 `cwd` 是创建时快照。目录改名后二者同时指向不存在的路径，桥侧无法判断「这是改名」还是「目录被删了、用户在另一个位置重建了同名项目」——**自动搬会写坏真实会话**，因此只标记，不自动动。
- 顺带修的可感知体验：`visibilitychange` / `focus` 时静默刷新列表，外部改名 / 新增会话切回窗口就能看到。

**识别：`SessionIndex.list()` 的 `cwdMissing`**

- `bridge/src/sessions.mjs` 的 `_markCwdMissing(groups)` 在 `list()` 返回前统一处理：收集分组 `cwd` 与会话 `cwd`（**只收绝对路径**，相对 / 空值无法判定一律 `false`），按平台规范化键（Windows 小写）去重后 `Promise.all` 并行 `stat`，同一 cwd 一次加载只查一次。
- 输出：分组与每条会话都带 `cwdMissing: boolean`（目录不存在或不是目录 → `true`）。**分组与会话都标**是刻意的：AGENT 会话跨目录板块、扁平根（`--session-dir` 直落）也要各自准确。
- 前端消费：`web/src/list.js` 分组 `cwdMissing` → 标题旁「目录缺失」徽标 + 组内「重定位」按钮（`data-role=group-relocate`）；行级 `cwdMissing` 且未 `attached` → 状态文字「目录缺失」（`data-cwd-missing="true"`）。

**迁移：`bridge/src/session-relocate.mjs`**

`relocateSessions({oldCwd, files, newCwd, roots, backupRoot, activeFiles, now})` 的顺序是硬约定：

1. **入参**：`newCwd` 必填、`path.resolve` 后必须存在且是目录；与原目录相同 → 400。`files` 优先（逐条校验在根内），否则按 `oldCwd` 在 `roots` 里扫 `header.cwd === oldCwd` 的文件；找不到 → 404。
2. **越界防护**：`isInside` + `realpath`（符号链接逃逸也拦）→ 403；非 `.jsonl` → 400。
3. **占用保护**：任一目标在 `activeFiles` 里（引擎 `lastGetState.sessionFile`、streaming 中的 `sessionFile` / `extra.claim`）→ **整体 409，一个字节都不动**。
4. **整批会话头校验**：每份文件第 1 行必须能解析为 `type === "session"`，否则整体中止（不建备份、不写任何目标）。同时预先算出目标路径与冲突后缀（同名已存在 → `-1` / `-2`，`taken` 集合连本次批次内部同名也去重，绝不覆盖）。
5. **备份 → 原子写 → 删源**：原始字节逐份写到 `backups/relocated-sessions/<stamp>/<相对会话根路径>`（stamp 冲突自动 `-1`）；新内容 = `{...header, cwd: newCwd}` + 「从原始 `\n` 起的剩余字节」（**正文逐字节不变**）；先写 `.tmp-<pid>-<seq>` 再 `rename` 到位；写成功后才 `unlink` 源文件，并对源目录 `rmdir`（非空失败无所谓，只清空壳）。
6. **扁平根特例**：`--session-dir` 直落的扁平文件不分目录，`flat` 计划**原地原子覆写**（文件名不变），不删不改路径，因此 `oldRelKey === newRelKey`。

返回值：`{ oldCwd, newCwd, count, relocated: [{from, to, sessionId, oldRelKey, newRelKey, backup}] }`。

**编码口径**：`encodeSessionDirName(cwd)` = `"--" + resolve(cwd)` 去前导分隔符、把 `/` `\` `:` 换成 `-` + `"--"`，与 pi 1.9.1 `getDefaultSessionDirPath` 完全一致（例：`C:\projects\demo` → `--C--projects-demo--`）。

**端点与 sidecar 同步：`POST /api/sessions/relocate`**

- body 两种形态：`{oldCwd, newCwd}`（整组）或 `{files: [...], newCwd}`（单条 / 若干条）；`roots` 固定 `[SCAN_DIR, AGENT_SESSIONS_DIR]`，`backupRoot` 为 `backups/relocated-sessions`，`activeFiles` 由 `activeSessionFiles()` 从引擎池实时收集。
- 迁移成功后按 `relocated[].from → to` 做四件事（顺序固定）：`moveSidecarKeys()` 搬 `sessions-titles.json` / `sessions-origins.json` 的键（后者用新增的 `OriginStore.delete()` 作废旧键）；`lastSessionByClient.relocatePaths()` 同时按「文件路径命中」和「旧 cwd 命中」对齐 `pi-shell-last-sessions.json`；把打开失败留下的**只读占位** `engine.extra.claim` 跟着搬到新路径（不算占用）；`sessionIndex.invalidate()` + 三份 sidecar `flush()`。
- 响应：`200 {ok:true, ...result}`；错误按 `err.status` 归一（400 / 403 / 404 / 409 / 502），并落 `sessions_relocated` / `sessions_relocate_failed` 日志（不记正文）。

**前端：两处入口 + 静默刷新 + 接管竞态**

- **入口**：侧栏组「重定位」→ `requestRelocate({oldCwd})`（整组）；列内横幅「重定位目录…」→ `requestRelocate({sessionPath})`（单条）。两者共用 `pickProjectDir(col, {mode:"relocate", oldCwd, sessionPath})`：标题「重定位项目目录」、提示原目录、确认按钮「迁移到此目录」，打开时 `probeDir` 取**原目录最近的现存祖先**（`/api/fs/dirs` 逐级向上），候选剔除失效目录。
- **迁移后**：`relocateInto(cwd)` → `POST /api/sessions/relocate` → 记住最近目录 → 把正在看被迁文件的列换成新路径并 `openSession` 立即接管 → `list.load()` → 展开新分组 → toast「已迁移 N 条会话」。409 / 404 / 400 分别给「会话正在使用 / 没找到会话 / 目标目录不合法」的可读提示。
- **静默刷新**：`autoRefreshSessions()`（`main.js`）挂在 `visibilitychange`（转可见）与 `window.focus` 上；节流口径是**两道 5s**（距上次加载 ≥5s、距上次自动刷新 ≥5s），加载中、行内重命名输入中不刷，且走 `list.load(undefined, {silent:true})`（不打断阅读、不闪空态）。
- **接管竞态**：`session_attach_failed` 到达时，`column.js` 的归属判定同时看 `c.sessionPath` 与首次 open 期间的 `attachSessionRef.path`——接管帧**先于** HTTP 响应到达时 `c.sessionPath` 还没回填，只比它会把失败帧当别人的丢掉或错配；reason 命中「项目目录已移动或删除」时改写横幅为可操作文案并补一次静默列表刷新。

**不变量与边界（照实写）**

- **只改第 1 行头里的 `cwd`**：正文（第 2 行及后的所有字节，含尾部换行）逐字节保留；备份文件是**原始字节**。
- **绝不覆盖**：目标同名自动后缀；备份目录 stamp 也自动后缀。
- **绝不越界**：只动会话根内 `.jsonl`（`realpath` 校验）。
- **在用一个都不动**：整批失败，不留半成品（校验 / 备份阶段失败时原文件未改动；写入阶段失败时原文件已备份且未删）。
- 目录**被删除**而非改名时仍需人工选目标目录；工具不猜。
- `backups/relocated-sessions/<stamp>/` **不自动清理**（回滚保险）。
- 单测：`bridge/test/session-relocate.test.mjs`（编码口径 / `cwdMissing` 三种布局 / 400·403·404·409 / 备份与原子写 / 同名后缀 / `relocatePaths` / 端点级整组迁移与目标缺失）。

### 13.14 MCP 名单按项目记忆（1.4.4）

**一句话**：在某个项目里勾过哪些 MCP，这个项目以后就默认带着它——新会话 / 刷新页面 / 桥重启都不用重勾；各项目互不影响。

- **存储**（`bridge/src/mcp-project-memory.mjs`）：sidecar `<agentDir>/pi-shell-mcp-projects.json`（`PI_SHELL_MCP_PROJECTS_FILE` 可换路径，未设则按 `PI_SHELL_SESSIONS_DIR` 旁 / `agentDir` 顺序解析），原子写 + 去抖落盘 + `flushSync` 立即落盘；上限 `MCP_PROJECTS_MAX=64`（LRU）；坏记录 / 非 JSON / 缺 `projects` 一律降级空表，不抛错。
- **键口径**：`normalizeCwdKey(cwd)` 按平台归一（Windows 小写 + 反斜杠归正），因此同一个目录的不同写法命中同一条记忆。
- **空名单有意义**：`servers: []` = 显式全关，与「没有记忆」严格区分（设了全关就不该被 `default` 重新打开）。
- **优先级**（`resolveMcpServers`）：**本次勾选（override）> 项目记忆 > `rules` 通配 > `default`**。手动动过的项目不再跟随后续 `rules` / `default` 的修改（手动意图更新）。
- **面板口径**：`⋯ → MCP` 副标题直说当前生效的是哪一层（`本项目已记住：…` / `本项目已记住：全关` / `本项目未记住（跟随默认/规则）`）；`⋯ → 资源` 里的「关 MCP」只省内存、不改记忆。
- **与重定位联动**：目录迁移（§13.13）时记忆随新旧 cwd 一起搬，不会丢。
- 单测：`bridge/test/mcp-project-memory.test.mjs`（路径口径 / key 归一 / 空名单 / 去抖与立即落盘 / 损坏容错 / LRU / relocate / 优先级）。

### 13.15 慢启动容忍与模型表解耦（1.4.4）

**事故模型**：第三方扩展在注册 provider 时联网（实测十余到二十几秒）→ 引擎启动越过桥的 15 秒握手线 → 被判崩溃、连杀 4 次后永久放弃，用户看到的是「页面打开了但用不了」。

1. **握手（`bridge/src/rpc.mjs`）**：`get_state` 单次窗口 `HANDSHAKE_TIMEOUT_MS`（15s，固定，不受活跃度影响）；超时后若子进程仍存活 → **不 kill、不计 `crashTimes`**，状态保持 `starting`，每 `HANDSHAKE_RETRY_MS`（2s）重发一次，直到总截止 `PI_SHELL_HANDSHAKE_DEADLINE_MS`（默认 120s，非法值回退默认并 warn）。迟到应答经对账表被采纳。**判崩溃的唯一依据是子进程真的 `close`/`exit`**。`snapshot()` 额外暴露 `starting` / `startingMs` / `handshakeDeadlineMs` / `handshakeAttempts`。
2. **模型表（`bridge/src/models-api.mjs`）**：引擎未就绪时 `GET /api/models` 返回 **200 + 该引擎上次成功清单**（`stale:true` + `engineState`，空表按「预热中」处理并给 `warming:true`），就绪时 `stale:false` 并回写缓存。
3. **`⟳` 自动对齐**：`POST /api/models/reload` 按调用方 `client` 选引擎；`needsEngineRestart` 命中且该列空闲（非 streaming、无在途请求）→ 自动重启本列引擎一次并等就绪后重取（`restarted:true`）；忙则 `busy:true` 不重启。**只改凭据（pi 改写模型目录）不算“表变了”**，不再无谓重启。
4. **前端（`web/src/main.js`）**：按列记录 `stale` 状态，顶栏一行「引擎启动中…（显示上次模型表）」；本列状态离开 `starting/crashed/failed/stopping` 后**只补刷一次**（不做定时轮询）。
5. **停机**：先关 stdin → `PI_SHELL_STOP_GRACE_MS`（默认 8s）宽限 → 终止信号 → 2s → 强制；崩溃路径不变。
6. 单测：`bridge/test/rpc-handshake-slow.test.mjs`、`rpc-stop-grace.test.mjs`、`models-ready.test.mjs`、`models-warmup.test.mjs`、`models-restart-criterion.test.mjs`。

### 13.16 可恢复性：状态快照 / 引擎探活 / 网页看门狗 / 托盘非阻塞（1.4.4）

**事故模型**：机器睡眠 → pi 子进程管道已断，桥里引擎仍 `streaming` 且被 pin（2h）→ 页面永远等不到输出；托盘在界面线程同步发 HTTP，桥无响应时菜单卡死。

1. **扩展状态快照**（`bridge/src/ext-status.mjs`）：按引擎维护 `statusKey → text`；新 SSE 连接在 `bridge_state` 之后逐条补发（**只发给该连接**，不进广播、不进尾巴缓冲）；`statusText` 缺省 = 删除该 key（不是发空串）。回放仍禁止输出 `extension_ui_request`，快照是「现发当前值」。
2. **引擎探活**（`bridge/src/index.mjs`）：SSE 连接建立时对已有引擎发 `get_state`（5s，`PI_SHELL_RECOVERY_PROBE_TIMEOUT_MS`）；最近 60s 有 stdout 或真有在途长工具则跳过；超时 → `engine_unresponsive_restart`，**只换该列**子进程并广播 `bridge_state`。只在连接建立时探一次，不做定时轮询。
3. **网页看门狗**（`web/src/watchdog.js` + `column.js`）：`streaming` 且 45s 无**数据帧**（控制帧与 `: ping` 不算）→ 顶栏提示「引擎无响应」并自动恢复一次（30s 冷却）；数据帧到达即消警。
4. **重试语义**：桥不可达 → 每 5s 真探 `/api/health`（不靠 EventSource 退避）；桥活引擎假 → 靠重连触发第 2 条；控制类请求统一 15s 超时（会话打开 / 新建 65s）。
5. **托盘非阻塞**（`scripts/tray-pi-shell.ps1`）：健康轮询在独立 runspace（1s 超时），界面计时器只读结果；重启 / 停止由独立 worker 执行（命名 Mutex 互斥），流程 = 端口 owner → 父链结束 → 拉起 → 等健康。桥卡死时菜单仍可点、可重启、可退出。
6. 单测：`bridge/test/ext-status-snapshot.test.mjs`、`web-watchdog.test.mjs`。

### 13.17 发版前怎么验（面向读者）

本仓只带**单测**（`cd bridge && npm test`，纯夹具会话与临时目录，不碰真实 `~/.pi/agent`）。完整发版还有两层，属于开发期工具，**不随公仓发布**：

1. **端到端套件**：真起桥 + 无头浏览器，按“首屏可交互 / 真实点击与键盘 / 窄屏 / 多列 / 会话视图”分组跑，每套自报 `N/N PASS`，任一 FAIL 不发版。
2. **真实引擎冒烟**：用本机真 pi + 真模型跑启动、恢复、模型面板等关键路径（模型不可用会假失败，排查先看余额与凭证）。

证据口径（避免“报个数字就算过”）：

- 每次运行落一份**结构化记录**（模式、逐套件结果与耗时、起点代码状态），并绑定**产品代码哈希**——测试脚本 / 文档 / 截图变动不会让旧结论失效，改了 `bridge/src` 或 `web/src` 则必须重新取证。
- 基线全绿即通过；基线中失败的套件，之后**连续通过 3 次**即可合并（比整轮重跑便宜），其余套件沿用基线结论；没有对应哈希的证据则拒绝合并。
- 第一次失败的记录必须保留（不覆盖、不删除）；同一套件跨批次反复 flake 就要立“去 flake”项。
- 套件的截图与产物写到临时目录，**不污染仓库**；并行执行是显式选项（默认串行），因为并发下少数套件有已知时序假红。

---

## 14. 相关文档

| 想了解 | 看哪里 |
|---|---|
| 契约 / 端点 / 错误码（单一事实来源） | `docs/03-design.md`（§5 端点表；版本号落后于代码时以代码为准） |
| 怎么用（面向用户） | `docs/USER-GUIDE.md` |
| 每个版本你感受到的变化 | `docs/WHATS-NEW.md` |
| 运行 / 排障 / 发布 / 回滚 | `docs/RUNBOOK.md` |
| 视觉与组件规范 | `docs/DESIGN-SYSTEM.md`、`docs/design/LAYOUT.md`、`docs/design/TREE-DISPLAY.md` |
| 变更明细 | `CHANGELOG.md`、`RELEASE-NOTES.md` |
| 验收 | `cd bridge && npm test`（单测，纯夹具）；端到端套件与证据脚本为开发期工具，不随公仓发布 |

