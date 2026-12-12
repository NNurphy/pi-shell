# CHANGELOG

> 适用范围：pi-shell 发布记录
> 最后更新：2026-12-12（v1.8.0）
> 维护者：开发 Agent（下一任）

格式：`## vX.Y.Z · YYYY-MM-DD`，只记"能力 / 限制 / 不兼容变更"，细节见 `RELEASE-NOTES.md` 与 `docs/DEV-LEDGER.md`。

## v1.8.0 · 2026-12-12

<!--GATE-->

**交互升级 + pi 原生 26 条命令接管 + 引擎不再自动回收**（对外版本号 **1.5.0**：`0.x` = 大的功能性改动）。含 `#74`–`#81`（设计见 `docs/design/v1.8-interaction-upgrade.md`）：

1. **`#74` 新建会话链路 P0**（提交 `840f7bc` / `4c0b875` / `8c5fe8a`，合并 `2a8a0bd`；`bridge/src/dir-browser.mjs`、`bridge/src/index.mjs`、`web/index.html`、`web/src/main.js`）：系统文件夹弹窗脚本改 **UTF-8 BOM + 主路径 `-EncodedCommand`（base64 UTF-16LE，超 30000 字符回落文件）**；stderr 只取首行进 `bridge.log`（`dir_pick_ps_stderr`）；`#pkErr` 移出「浏览目录」视图到弹窗 footer 上方（两种视图都可见）+ 文案分级 400/403/409/503 + 「重试」「复制诊断」+ toast + 桥侧 `session_new_failed{client,cwd,code,status,ms}`。证据：编码单测 6/6 + 失败日志单测 2/2、`new-session-error-ui.mjs` **22/22**（400/409/503/断网四态）、`bridge npm test` 361/361。
2. **`#75` 通知浮层 v2**（`a6ca0a2` / `df1eaf9`，合并 `82654db`；新增 `web/src/toast.js`，改 `web/index.html` / `web/src/style.css` / `web/src/main.js`）：`#toast-stack` 锚在 composer 之上（`--composer-h` 由 ResizeObserver 写入，缺省 96px）+ `pointer-events:none` 兜底；`×` / 点卡片 / `Esc` 三路关闭；多行保真（4 行 + 展开）；同文案 1.5s 内合并 `×N`；同屏 ≤3 条排队；悬停暂停 + 进度条；移动端整宽、热区 44×44；`#toast` 退化为 1px 兼容镜像（`hidden` / `textContent` 语义保留）。证据：`toast-ui.mjs` **21/21**（含 `elementFromPoint` 命中发送按钮、1440/1024 两档、切列锚点重算）。
3. **`#76a`/`#76b` 扩展交互 v2**（`e621632` / `67f0dd1` / `8854781` + `fbe2d1c` / `9d152c5` / `fe29ae5`，合并 `3ae7246` / `77d8abe`；新增 `web/src/ext-dialog.js`，改 `web/src/column.js` / `style.css` / `main.js`）：四种 dialog 从居中模态 `#modal` 改成**列内 `.ext-card`**（贴 composer、无遮罩、跟随列，只在活动列抢焦点）；`select` ≤6 平铺 / >6 过滤框 + 内部滚动 + `1–9` 直选 + 长选项折行；`confirm` 危险语义走 `danger` 变体（文案「允许」）；`input`；`editor`（行号 + `Tab` 两空格 + `Ctrl+Enter`）；补 `setTitle` / `set_editor_text`；**队列化不覆盖**；timeout 倒计时环；移动端底部 sheet + `--ext-h` 让 toast 避让。`#modal` 只留给 `confirmModal`。证据：`ext-ui-v2.mjs` **27/27 → 48/48**（S1–S14，含 200 字长选项零横向溢出、50 项滚底可点、两帧队列三侧对账、S13 确认按钮 `elementFromPoint` 命中）。
4. **`#77a`–`#77d` pi 原生命令接管**（`dfabc51`→合并 `88cc30b`；`8a27abd`→`57af530`；`37ea2fd`→`08ba7b3`；`1ec7600`→`02e0c4d`；新增 `bridge/src/commands.mjs`（**26 条静态表 + 零 import**）、`bridge/src/builtin-exec.mjs`、`bridge/src/pi-config.mjs`，改 `bridge/src/index.mjs` 与 `web/src/column.js` / `main.js` / `style.css`）：`/api/prompt` 先查表（拦截只一次 `Map.get`）→ C1 直通 RPC / C2 壳内 / C3 外部进程 / C4 不移植；`/api/commands` 合并 `source:"builtin"`；**新增唯一端点 `POST /api/builtin/exec`（白名单 8 个 action：`login` / `logout` / `settings-set` / `scoped-models-set` / `trust` / `changelog` / `bug` / `share`）**；面板标「直通 9 / 壳内 10 / 重启生效 3 / 需外部 3 / 不移植 1」（`25/26 可执行`），C4（`/llama`）灰显并给原因；结果卡（可复制 / 打开路径 / 多段折叠）。未知命令仍当普通文本。证据：`cmd-builtin-api.mjs` 9/9、`cmd-builtin-ui.mjs` 21/21（含 `/reload` pid `26152→27700`、会话文件同一条）、`cmd-builtin-auth.mjs` 7/7、`cmd-builtin-extra.mjs` 17/17、`builtin-commands` 11 例 + `builtin-exec` 17+11 例、`bridge npm test` 依次 372 → 389 → 400。
5. **`#78` 用户消息「重发 / 编辑」**（`d52ce2f`，合并 `77f2957`；`web/src/column.js` / `main.js` / `icons.js` / `style.css` / `index.html`、`scripts/evidence/_fake-engine.mjs`）：气泡右上角两个 24×24 按钮（hover 出现、`@media (hover:none)` 常显）。重发＝原样追加（流式中禁用、附件不重发且在 tooltip 说明）；编辑末尾条＝只回填；编辑前序条＝先 `fork(entryId)` 回到该条之前（旧分支留在树里），fork 失败/取消/超时→**降级为只回填**并说明原因；`Esc` 还原。证据：`resend-edit-ui.mjs` **16/16**（含 hover 尺寸零变化、800ms 连点只发一条、fork 失败 409 降级、流式中 `aria-disabled`）。
6. **`#80` 引擎默认不自动回收**（`9e9e014` / `7a6f838`，合并 `0e34fb2`；`bridge/src/engines.mjs`、`bridge/src/index.mjs`、`bridge/test/idle-off.test.mjs`、`scripts/evidence/idle-off-api.mjs`）：`idlePolicy` 默认 `never` → `sweep()` 不做空闲回收；只有显式 `PI_SHELL_IDLE_MS=<ms>` 才回到 `timed`（旧语义，测试/低配）；池满 4/4 **不淘汰任何在用引擎**，回 503 + 可操作文案（去「资源」面板释放）；观测新增 `idlePolicy` / `idleMs`（never 下 `null`）/ `idleSec` / `ageSec` / `recycleCount` / `lastRecycleReason` 与 `engine_recycled{reason,kind,idleSec,rssMB,pid}` 日志。证据：单测 14 例、`idle-off-api.mjs` **13/13**（N1 pid `43396→43396`）、`bridge npm test` 414/414。
7. **`#81` 模型表只读磁盘、`⟳` 永不重启引擎**（`416df97` / `6dd9ded` / `eb2f163` / `cd343aa`，合并 `9e08366`；`bridge/src/models-config.mjs`、`bridge/src/models-api.mjs`、`bridge/src/index.mjs`、`web/src/main.js`）：清单来源＝磁盘（`models-store.json` + `models.json`）∩ 凭据，引擎表**只用于 `loaded` 标**；`GET /api/models` 加 `sources:{disk,engine}`；`POST /api/models/reload` 结构上**没有 `restartEngine` 依赖**，返回 `{reloaded,added,removed,engine}`；`/api/engine/restart` 增 `force:true` 作为唯一显式重启入口；`loaded:false` 照常可选、行尾标 `未加载`，真正用到且引擎回 `model not found` 时才问一次「重启并重试」。证据：单测 10/10（含 ⟳ 重启桩计数 = 0）、`models-disk-api.mjs` **9/9**（M3 pid `34116→34116`、M5b 确认重启后 `34116→50580`）、`bridge npm test` 408/408。

**门禁证据（FULL）**：`.dev/logs/gate-20261212095002517-5296.json`，`mode=FULL`、`jobs=1`、`gitHead=77f2957`、`productHash=0370bf106ef5…`（43 个产品文件）→ **20/22 套件通过**（`unit` 400/400；耗时 ≈737s）。两个失败套件按 AGENTS §2.4 复验：`origin` 基线 6/11 → **3 连 11/11**、`sessionHeader` 基线 10/11 → **3 连 11/11**（`.dev/logs/v18-gate-2.origin-{1,2,3}.log` / `v18-gate-2.sessionHeader-{1,2,3}.log`，基线与首次失败记录保留未删改）→ `merge-check` **PASS（结构化证据，base `82654db`..`77f2957`）**。本次发版在 master 上补跑 `bridge npm test` → **422/422**（400 + `#81` 8 + `#80` 14）。

**豁免说明（记录在案，不是漏检）**：本批 `#80` `#81` 两张紧急治理卡经 Murphy 2026-12-12 决定**不重复 FULL**，只留 targeted 证据（`#80`：`multi` **15/15** + `unit/bgContinue/sessionView` **3/3** + `bridge npm test` **414/414**，`.dev/logs/gate-20261212125036092-7120.json` / `gate-20261212125117266-19320.json`；`#81`：`models/modelsApi/sessionView/firstLoad` **4/4** + `npm test` **408/408**，`.dev/logs/gate-20261212111916489-42580.json`）。

**行为变化**：
- 引擎**默认不再按空闲时间回收**（`idlePolicy=never`）；`PI_SHELL_IDLE_MS` 显式设置才启用 `timed`；池满时 `503 PI_NOT_READY` + 「去资源面板释放」文案，**不淘汰**在用引擎。
- `GET /api/models` 的 `models` 改为**磁盘清单**（带 `loaded` 标 + `sources:{disk,engine}`），`stale:true` 语义变为「引擎未就绪、`loaded` 标暂定」；`POST /api/models/reload` **永不重启引擎**（`restarted` 恒为 `false`）；`/api/engine/restart` 新增 `force`（默认 `false`，既有调用不变）。
- `/api/commands` 合并 26 条内置（`source:"builtin"`）；`/api/prompt` 命中内置表时**不再发给 pi**，返回 `{handled:true,kind,result|ui}`，流式中按 `busy` 回 `409 COMMAND_BUSY`。
- 扩展 `select` / `confirm` / `input` / `editor` 的呈现面从 `#modal` 换成列内 `.ext-card`（DOM 选择器变化；`#modal` 仍服务 `confirmModal`）。
- 新增 env：`PI_SHELL_PICK_PS_FILE`、`PI_SHELL_PI_CLI`、`PI_SHELL_PI_CHANGELOG`、`PI_SHELL_GH_CLI`、`PI_SHELL_LOGIN_TIMEOUT_MS` / `PI_SHELL_LOGIN_POLL_MS` / `PI_SHELL_LOGOUT_TIMEOUT_MS`。

**不兼容变更**：无。会话文件格式、既有端点响应字段语义不变（只见新增字段/端点）。

**限制（本版不承诺）**：
- `/llama` 不移植（面板灰显 + 原因 + 终端入口）。
- `/login` 是长轮询（最长 180s），断线后无「取消/查询」端点，期间重试会拿到 409（按停手条件未做第二个端点）。
- `/share` 只用 `gh` 桩验证（本机未装 `gh`）；`/bug` 脱敏是「值」级（无键名的长随机串不命中）。
- `/copy` 只出结果卡 + 「复制」按钮，不自动写剪贴板。
- `scripts/evidence/m1c-ext-reconnect.mjs` 的 `#modal` UI 断言已过时（不在门禁清单、需真实 pi），本版未改未跑。
- `#80` 资源面板「已占用 X 分钟」用 `ageSec`（创建至今）；「空闲」列单独显示 `idleSec`。

### 发布后修正（同日，覆盖同一版本）

- **`#86` 看门狗只翻译不判断**（`f042ea0`，合并 `f042ea0`）：删掉前端「45s 无数据帧 = 引擎死了」与「重连后 20s 弹请用托盘重启」两条本地推断；引擎事实改由桥的 `/api/health`（每行新增 `lastActivityAt` / `silentMs` / `pending`，零周期开销）与 `engine_health` 广播（`stalled` / `recovered` / `recover_failed`，事件驱动）提供，前端只翻译成人话；SSE 静默只做**传输层重连**（「连接中断，正在重连…」），不再催重启。证据 `watchdog-no-alarm-ui.mjs` **23/23**（W1 连续吐帧 60s 零报警 / W3 传输中断文案不含「引擎」/ W4 桥不可达只说等待 / W5 仅桥广播 `recover_failed` 才催重启 / W6 零 console.error，且 health 仍 2s cadence 未加密）。
- **`#85` `restart-pi-shell` 支持 `PI_SHELL_PORT`**（`f8117ca`）：`-Port` > `PI_SHELL_PORT` > `7788`，`.cmd` 可透传，新增 `-DryRun`（只打印 `port=… source=…`）；`scripts/restart-port-env.test.mjs` **5/5**。不再误停正在用的桥。
- 校验：`bridge npm test` **426/426**；targeted `firstLoad/composer/bgUi/sessionView` **4/4**（`productHash=8ef01ac4…`）。

## v1.7.4 · 2026-12-12

**升级到 Pi 1.9.1，并修掉「空表 / 灯丢 / 卡住」三类问题**（对外版本号 **1.4.4**：`0.0.x` 修复类小版本）。含 #68–#72：

- **运行时**：Pi 1.5.0 → 1.9.1；引擎停机改为「先关 stdin → 8s 宽限 → SIGTERM → 2s → SIGKILL」（`PI_SHELL_STOP_GRACE_MS` 可调），崩溃路径不变。
- **模型表**：引擎就绪但目录暂空时按「预热中」处理（回上次表 + `warming:true`），前端自动重试；`⟳` 不再因凭据变化（pi 改写 `models-store.json`）无谓重启引擎。
- **状态灯**：按 `statusKey` 多灯并存；桥侧按引擎保存快照，新连接/刷新页面后补发（控制帧仍不进回放）。
- **恢复**：SSE 连接时探活（`get_state` 5s）——睡眠后「桥活引擎假活」只重启该列；网页 45s 无数据帧提示「引擎无响应」并自动恢复；「重试」先探活再决定。
- **托盘**：健康轮询移出 UI 线程（runspace），重启/停止走独立 worker；桥卡死时菜单仍可点、可重启、可退出。
- **门禁机制**：结构化证据（`gate-<runId>.json` 绑定 `bridge/src`+`web/src` 的产品哈希）；失败套件在基线 FULL 之后连续 3 次通过即可，**不再整轮重跑**；截图输出隔离（门禁不再弄脏 `docs/evidence`）；`--jobs` 并行仍为显式选项（默认串行）。

**兼容性**：`GET /api/models` 新增 `warming` 字段（旧客户端忽略即可）；其余 API 与会话文件格式不变。
**限制**：网页恢复走「重连触发桥侧探活」，没有显式单列恢复端点；并行门禁并发下仍有 4 个套件时序脆弱，默认关。

## v1.7.3 · 2026-12-11

**慢启动不再被判死，模型表不再挡住开箱**（对外版本号 **1.4.3**：`0.0.x` 小修小改）。含 `#63`（上一批本地未发的 MCP 项目记忆）+ `#64`–`#66`：

1. **引擎启动容忍（`#64`，`bridge/src/rpc.mjs`）**：握手单次超时（15s）后若子进程仍存活，**不再计崩溃、不再杀掉重试**：状态保持「启动中」，每 2s 重发 `get_state`，直到总截止 `PI_SHELL_HANDSHAKE_DEADLINE_MS`（默认 120s）才按崩溃处理。迟到应答会被采纳。判崩溃的唯一依据改为**进程真的退出**。`/api/engines/stats` 与 `/api/health` 新增 `starting` / `startingMs`（`state` 枚举不变）。
2. **模型表不门禁（`#65`，`bridge/src/models-api.mjs` 新增）**：`GET /api/models` 在引擎未就绪时**返回 200**（上次成功清单 + `stale:true` + `engineState`），前端照常可选并给一行「引擎启动中…（显示上次模型表）」，就绪后自动刷新一次（不轮询）。
3. **`⟳` 自动对齐（`#66`）**：`POST /api/models/reload` 按调用方 `client` 解析引擎；命中 `needsEngineRestart` 且该列**空闲**时自动重启该列引擎一次（返回 `restarted:true`），忙则返回 `busy:true` 让用户稍后再点——**不再要求用户手动重启、也绝不重启整桥**。
4. **MCP 按项目记忆（`#63`，随本版发布）**：某项目开过的 MCP 名单跨新会话/刷页/桥重启沿用；优先级「本次勾选 > 项目记忆 > `rules` > `default`」；sidecar `<agentDir>/pi-shell-mcp-projects.json`。
5. **启动脚本环回免代理**：桌面快捷方式入口补 `NO_PROXY=localhost,127.0.0.1,::1`，避免 7788/7420 走 Clash 造成健康态误判。
6. **测试夹具可靠性**：假 pi 「先写事件后回 response」、去抖用长窗口、Windows 临时目录清理统一重试（`rm` `maxRetries`）——此前 `unit`/证据套件的假红主要来自这三类。

**已知遗留**：`unit` 在宿主高负载下仍有少量时序型 flake（master 基线连跑 5 次红 3 次，本版分支红 2 次；本版已消除其中 EBUSY 一类）。


## v1.7.2 · 2026-12-04

**项目目录改名 / 移动后，会话列表自动识别并一键重定位**（对外版本号 **1.4.2**：`0.0.x` 修复小版本）。`#62` 一项，含桥侧识别 + 迁移端点 + 前端两处入口：

1. **失效目录自动识别**（`bridge/src/sessions.mjs`）：`SessionIndex.list()` 末尾对分组与会话的 `cwd` 做**并行存在性检测**（同一次 list 内按平台规范化键去重，`stat` 只打一次；相对/空 cwd 无法判定一律按未失效），给分组和每条会话都标 `cwdMissing`；侧栏分组标题旁出「目录缺失」徽标 + 组内「重定位」按钮，会话行状态文案直接显示「目录缺失」（已附着的行不标）。
2. **只读失效横幅**（`web/src/column.js`）：打开失效目录下的会话必然 `session_attach_failed`，此时不再只留一句通用失败——列头横幅写明「项目目录已移动或删除 — 仍可只读浏览」并给「重定位目录…」按钮，正文照常可读。
3. **重定位入口复用内置目录选择器**（`web/src/main.js`）：弹窗切到 `relocate` 模式（标题「重定位项目目录」、提示原目录路径、确认按钮「迁移到此目录」），打开时**自动定位到原目录最近的现存祖先**、候选里剔除失效目录，选完即迁；迁移成功后关弹窗、把正在看被迁文件的列换成新路径立刻重开接管、刷新列表并展开新分组。
4. **`POST /api/sessions/relocate` + `bridge/src/session-relocate.mjs`**：body `{oldCwd,newCwd}`（整组全部会话）或 `{files:[...],newCwd}`（单条）。`encodeSessionDirName()` 按 pi 1.5.0 同一规则算出新编码目录；迁移前**整批校验**（目标存在且是目录、不得与原目录相同、文件必须在会话根内、每份 header 必须能解析为 `type:"session"`、任一目标正在使用则 **409 一个字节都不动**）→ **原始字节备份**到 `backups/relocated-sessions/<stamp>/<相对路径>` → 原子写目标（同名已存在追加 `-1`/`-2`，绝不覆盖）→ 写完才删源文件、空源目录顺手 `rmdir`；正文逐字节不变，只改 `header.cwd`。
5. **sidecar / 记忆 / 只读占位同步**（`bridge/src/index.mjs` + `session-memory.mjs` + `origins.mjs`）：迁移后按 `from → to` 同步 `sessions-titles.json`、`sessions-origins.json`（`OriginStore.delete()` 新增）、`pi-shell-last-sessions.json`（`relocatePaths()` 同时按文件路径与旧 cwd 对齐）与打开失败留下的只读占位 `engine.extra.claim`；最后 `sessionIndex.invalidate()` 并落盘三份 sidecar。
6. **切回窗口静默刷新 + 接管竞态修复**（`web/src/main.js`、`web/src/column.js`）：`visibilitychange`（转可见）与 `window.focus` 触发一次**静默**列表刷新（`silent:true`，5s 节流；加载中、行内重命名中、刚加载完都不刷），项目目录被外部改名/删除后切回窗口侧栏自己就更新；`session_attach_failed` 归属判定改为同时看 `c.sessionPath` 与首次 open 期间的 `attachSessionRef.path`，避免接管帧先于 HTTP 响应到达时被误当成别的列而丢弃/错配。

**行为变化**：`GET /api/sessions` 的分组与会话对象**新增** `cwdMissing` 布尔字段；新增 `POST /api/sessions/relocate` 端点。

**不兼容变更**：无。会话文件格式不变（只改 `header.cwd`，正文逐字节保留）；既有端点与响应字段语义不变。

**限制（本版不承诺）**：

- 正在使用中的会话（引擎 streaming / 已附着）不迁移：整批 409，请先中止或切走再迁。
- 重定位只认会话根内的 `.jsonl`；越界 403、非 `.jsonl` 400、找不到 404。
- 备份不自动清理：`backups/relocated-sessions/<stamp>/` 原文件由用户自行回收（每个批次一个时间戳目录）。
- 目录被**删除**（而非改名）时，重定位仍需人工选一个现存目录；不会猜目标。

**证据**：`node scripts/evidence/v172-relocate-ui.mjs` **40/40 PASS**（R0 侧栏「目录缺失」徽标与组内「重定位」/ R4 弹窗 relocate 文案与最近现存祖先定位 / R5 迁移后分组与行归位、当前列自动重开接管 / R6 磁盘层：新编码目录、旧路径清空、`header.cwd` 改写、原字节备份、无未捕获异常与端口残留）。单测 `bridge/test/session-relocate.test.mjs`（16 例：编码口径 / `cwdMissing` 三种布局 / 400·403·404·409 整批拒绝 / 备份与原子写 / 同名冲突后缀 / `relocatePaths` 记忆搬家 / 端点级整组迁移后列表·标题·来源·记忆对齐）。

**门禁**：合并后 `cd bridge && npm test` **294/294**；`node scripts/test-gate.mjs --tier full` → **21/21 套件全绿**（日志 `.dev/logs/gate-v172-release.log`，首行 `mode=FULL`，`^FAIL` = 0）；`node scripts/merge-check.mjs v1.7.1` → `tier=FULL`、`✓ merge-check PASS`。

## v1.7.1 · 2026-12-03

**UI 细节精修 + 正文时间戳 + 双列收敛 + 活跃度静默超时**（对外版本号 **1.4.1**：`0.0.x` 小内容迭代）。六项（含四项 UI 缺陷根治与两项能力补齐）：

1. **顶栏分栏按钮修复 + 取消三列**（`web/src/main.js`、`web/src/icons.js`、`web/index.html`）：单列 / 双列各用一枚**造型互异**的线性 SVG（`column-single` 单栏矩形 vs `columns` 两格，选中态由 `aria-pressed` 控底）；`MAX_COLUMNS` 3 → **2**，遗留的 `data-split="3"` 与 `setColumns(3)` 一律钳回 2 并给出「已达列上限（最多 2 列 · 引擎上限 N）」。
2. **会话列表重命名 / 删除收编进卡片**（`web/src/list.js`、`web/src/style.css`）：两个按钮统一进 `.session-title-line` 内的 `.session-actions`（顺序：重命名 → 删除），同尺寸 24×24、同圆角、常态透明底，hover 才显形；AGENT 徽标夹在标题与操作组之间；移动端常显且命中区 44×44；严格落在内收卡片框内（左右 ≥8px、上下 ≥3px），不再越框。
3. **输入框按钮对齐与质感**（`web/src/style.css`）：发送 / 中止 / 图片 / 文件四枚控件统一 `inline-flex` 居中（图标与文字垂直中心偏差 ≤1.5px、图标右缘到文字 ≥4px）；发送按钮恢复 `--grad-accent` 微渐变，与中止按钮同尺寸同圆角（30px / 6px，同位切换零跳动）。
4. **画布氛围渐变真实生效**（`web/src/style.css`）：`.column` 不再用纯色盖住 `.main` 的 `--grad-canvas`（每列各自承接顶部氛围光），`.col-head` / `.composer` 显式 `background: transparent`；像素级证据：亮色顶部与中下部 RGB 距离 **23.34**、暗色 **10.19**（判据区间 [4,32]）。
5. **请求超时改为活跃度静默超时 + 迟到回执对账**（`bridge/src/rpc.mjs`、`bridge/src/index.mjs`、`web/src/column.js`）：固定 30s 硬限 → **只有「完全无 pi 活动 30s」才算超时**（pi 任意 stdout 数据块 / 解析记录把在途请求的静默计时整窗重置）；`select` / `confirm` / `input` / `editor` 这类**等待用户交互的扩展 UI 对话框挂起期间暂停静默计时**（`notify` / `setStatus` 不算），对话框关闭后按完整窗口重新计时；握手仍走 15s **固定**窗口；1h 绝对上限只防死锁；`PI_SHELL_REQUEST_TIMEOUT_MS`（正整数 ms）可覆盖。超时后**迟到回执不丢**：登记有界对账表（`_timedOut`，64 条 / TTL 15min）→ 回执到达时 `late_response` 事件 → `onLateResponse()` 对 `prompt`/`switch_session`/`new_session`/`fork`/`clone`/`set_model`/`set_thinking_level` 异步补一次 `get_state` 校准，并广播 **`rpc_reconciled`** SSE 控制帧（不进尾巴回放），前端据此撤掉 504 提示并补一次状态与顶栏同步。
6. **正文对话补齐时间戳（历史 + 实时）**（`web/src/render.js`、`web/src/stream.js`、`web/src/column.js`）：历史条目与直播态消息头都展示 `HH:mm`（跨天 `MM-DD HH:mm` / 跨年 `YYYY-MM-DD HH:mm`），`title` 为精确到秒的完整本地时间；用户侧 `15:28 [我]`（时间在头像左侧、气泡右缘以左）、AI 侧 `[AI] 15:28 · 1.0s`（时间在头像右侧、与耗时用 `·` 连接）；时间与耗时任一缺失都不留孤立点号，垂直中心偏差 ≤2px；直播时间位与历史共用 `fmtClockTime()` / `fmtFullTime()`（刷新不跳）。

**行为变化**：

- 分栏只剩 **1 列 / 2 列**，三列功能退场；遗留的 3 会被钳到 2 并明确提示。
- 命令回执超时从「30 秒固定」变为「30 秒无 pi 活动」——压缩长上下文、慢响应、扩展弹窗等待不再被误判；极端死锁仍由 1h 绝对上限兜底。

**不兼容变更**：无。`rpc_reconciled` 是**新增** SSE 帧类型（控制帧，不入尾巴回放）、`PI_SHELL_REQUEST_TIMEOUT_MS` 是**新增** env；既有 HTTP 端点、响应字段与会话文件格式不变。

**限制（本版不承诺）**：

- `rpc_reconciled` 只在 pi **真的回了那条迟到回执**时才发；pi 始终不回则 504 提示需手动刷新消失。
- 迟到对账表有界（64 条 / TTL 15min），超期回执只记日志、不再对账（不重发、不改状态）。
- 时间戳不伪造：会话里没有记录时间的极老消息不显示时间位。

**证据**：`node scripts/evidence/v171-polish-ui.mjs` **36/36 PASS**（A1.1–A1.6 分栏图标互异 / 3 列钳制 / 单列回退；A2.1–A2.5 会话按钮在框内与尺寸一致；A3.1–A3.5 四按钮居中、间距、真渐变；A4 亮/暗画布像素采样；A5.1–A5.6 历史 + 直播时间戳几何；A6/A7 移动端 390）；单测 `bridge/test/rpc-silence-timeout.test.mjs`（10 例：常量口径 / 事件与 stdout 保活 / 对话框豁免与恢复 / 真实静默超时 / 迟到对账成功与失败 / 绝对安全网 / 握手固定窗口）。

**门禁**：合并后 `cd bridge && npm test` **278/278**；`node scripts/test-gate.mjs --tier full` → **21/21 套件全绿**（日志 `.dev/logs/gate-v171-release.log`，首行 `mode=FULL`，`^FAIL` = 0）；`node scripts/merge-check.mjs v1.7.0` → `tier=FULL`、`✓ merge-check PASS`。

## v1.7.0 · 2026-12-03

**现代工作台重构 + 会话命名 + 双轨选目录 + 树与文件交互升级**（对外版本号 **1.4.0**：`0.0.x` 修复类小版本与视觉升级）。七项能力与修复：

1. **会话自定义标题**（`bridge/src/titles.mjs`、`bridge/src/index.mjs`、`web/src/list.js`、`web/src/column.js`）：自定义标题存 sidecar 元数据 `<agentDir>/sessions-titles.json`（原子写 + 去抖落盘，**不改会话 `.jsonl`**），新增 `POST|PATCH /api/sessions/title`；侧栏支持铅笔按钮 / 双击 / `F2` 行内重命名，`Enter` 保存、`Esc` 取消、清空则恢复默认摘要；同步列头标题，搜索同时命中自定义标题与原始摘要；删除会话时同步清理标题记录。
2. **新会话双轨目录选择**（`bridge/src/dir-browser.mjs`、`web/src/dir-picker.js`）：新增 `GET /api/fs/dirs`（只列子目录 + 盘符与主目录快捷位 + `nativePickerAvailable`（仅 loopback 为真））与 `POST /api/fs/pick-dir`（仅本机 loopback 允许、并发请求 409、调 PowerShell 原生文件夹窗口）；前端弹窗两态（「最近项目」↔「选择目录」）固定尺寸、内置目录浏览器（合一地址栏 + 面包屑 + 盘符/主目录快跳 + 单击进入 + 零过滤框），本机额外给「系统窗口…」入口。远程/手机走内置浏览器，不依赖本机窗口。
3. **右上角面板彻底按列隔离**（`bridge/src/index.mjs` 的 `resolvePanelContext(req)`）：废除全局写死首引擎的 `workspaceFiles`，文件 / 预览 / 树 / 统计 / Diff / Changes / Plan / fork / clone 全部按当前活动列 `X-Pi-Shell-Client` 严格路由，**禁止静默落回其他项目引擎**；面板标题展示所属项目名，切列 / 切会话 / 切目录自动刷新。
4. **会话树三档重构**（`web/src/tree.js`）：默认进入「仅我的消息」（轮次号 / 时间 / 中文角色 / 工具数，隐藏技术噪音）；顶部常驻三档切换条（`仅我的消息` / `完整对话` / `全部原始节点`）；技术节点全面中文化；长树滚动时切换条置顶常驻；既有主干折叠 / 分页 / fork / 搜索底盘保持不变。
5. **单槽可关闭文件预览**（`web/src/panel.js`）：文件列表与预览两段独立滚动；点击另一个文件**原位替换**预览并归零滚动、高亮当前文件行；头部显式 `×` 关闭；`Esc` 先关预览再关面板；切换目录自动清空旧预览。
6. **整体现代工作台 UI 升级**（`web/src/tokens.css`、`web/src/style.css`、`web/src/icons.js`）：亮暗各四层明度阶梯 + 克制微渐变（暗色画布压深至 `#090b10`）；39 枚统一线性内联 SVG 图标替代 emoji/字符图标；顶栏去重（品牌槽与工作区胶囊分离、空闲态零文字绿点）；正文与输入框严格共宽 `776px`；对话式排版（用户右对齐气泡、AI 左对齐满宽）；**移除旧版左侧时间轨**。
7. **移动端界面全面优化**（`web/src/style.css` 的 `≤768px` 段、`web/src/sheet.js`）：顶栏收编为 5 个直接子元素、次级入口收入底部 Bottom Sheet；`100dvh` + 安全区适配；触控热区 44×44；顶栏内收聚焦环；390 / 375 双视口零横向溢出与零元素重叠。

**顺手修复**：`scripts/mechanism-check.mjs` 修复多行 batch `.status` 末行为 `done` 时被误判成僵尸任务的假阳性（机制层，不影响产品行为）。

**行为变化**：

- 会话树**默认视图改为「仅我的消息」**（旧版直接展示全部原始节点）；要看技术细节请点顶部三档切换条的「完整对话」或「全部原始节点」。
- 顶栏在**空闲态不再显示 `idle` 状态文字**，只留一个绿点指示（运行中或异常时才浮出语义胶囊，鼠标悬停可看全）。
- 旧版左侧时间竖轨（turn-rail）**已移除**，对话按轮次自然排版。

**不兼容变更**：无。`/api/sessions/title`、`/api/fs/dirs`、`/api/fs/pick-dir` 均为**只增不改**的新端点；既有端点响应字段不变；会话文件格式不变（标题走 sidecar 元数据），旧会话照常打开。

**限制（本版不承诺）**：

- **系统文件夹窗口只在本机可用**：`POST /api/fs/pick-dir` 仅接受 loopback 请求（远程/手机调用返回拒绝），远程与移动端走内置目录浏览器；两者能力对齐（都能浏览、进入、选中目录）。
- 自定义标题只存元数据，**不改会话文件内容**；换机器 / 删 `<agentDir>/sessions-titles.json` 即回到默认摘要标题。
- 树的三档只是**展示口径**，不改变会话文件里的原始节点。

**证据**：`scripts/evidence/v17-features-ui.mjs`（F49 重命名 / F50 双轨目录 / F51 面板隔离 / F52 树三档 / F53 单槽预览）**25/25 PASS**；移动端与排版判据由门禁套件 `mobile`（`scripts/evidence/mobile-ui.mjs`：顶栏 ≤5 直接子元素 / Bottom Sheet / 390 与 375 双视口零重叠零溢出 / 触控 44×44）与 `layout`、`treeView` 覆盖。

**门禁**：合并后 `node scripts/test-gate.mjs --tier full` → **21/21 套件全绿**、`^FAIL` 计数 **0**（日志 `.dev/logs/gate-v170-release.log`，首行 `mode=FULL`）+ `node scripts/merge-check.mjs 5196f0c` → `tier=FULL`、`✓ merge-check PASS`；单测 `cd bridge && npm test` **268/268**。

## v1.6.1 · 2026-12-02

**接管连发合并**（对外版本号 **1.3.1**：`0.0.x` 小版本缺陷修复）。同一引擎短时间内连收多次 `POST /api/session/open` 时，`switch_session` 在 pi 侧串行排队，接管延迟会叠成 11–15 秒；本版把连发收成一次派发。

1. **接管连发合并**（`bridge/src/session-open-coordinator.mjs`、`bridge/src/index.mjs`）：同一引擎同一时刻只派发**一次** `switch_session`，连发合并为最新目标；被顶替的请求**立即**返回 `200 { attach: "superseded" }`（仍返回文件直读条目，HTTP 不挂住）。默认 **120ms** 沉降窗口（`PI_SHELL_ATTACH_SETTLE_MS` 可调，设 `0` 关闭、严格 leading-edge，`>200` 截断为 200）。
2. **切换期间发消息的落定屏障**：`handlePrompt` 发送前调用 `flush(engine)` —— 若有待派发 / 在飞的会话切换，立刻跳过剩余沉降窗口并等待切换落定，避免消息落到旧会话；空闲时零额外延迟。
3. **前端渲染序号防覆盖**（`web/src/column.js`，+4 行）：连发打开时只渲染最新一次请求的结果，防止慢响应覆盖新会话。
4. **分段耗时日志**：新增 `attach_phases { switchMs, stateMs, cwdMs, leafMs, totalMs }`，下次「接管慢」可直接看出是 pi 侧 `switch_session` / `get_state` 慢，还是桥侧 `cwd` / `leaf` 读文件慢。

**不兼容变更**：无。`/api/session/open` 响应字段只多一个 `attach:"superseded"` 取值，接口只增不改；会话文件格式不变。

**限制（本版不承诺）**：沉降窗口是「收齐连发」的手段，不是固定延迟优化——单次 open 的 HTTP 响应不经过它；把 `PI_SHELL_ATTACH_SETTLE_MS` 设成 `0` 会关掉合并（每次连发各自排队，等于退回旧行为）。

**证据**：`scripts/evidence/attach-coalesce.mjs`（**17/17 PASS**）；`bridge/test/session-open-coordinator.test.mjs`（协调器语义：合并 / 顶替 / flush 唤醒）。

**门禁**：`node scripts/test-gate.mjs --tier full` → **21/21 套件全绿**、`grep -c '^FAIL' = 0`（日志 `.dev/logs/gate-v161-release.log`，首行 `mode=FULL`）+ `node scripts/merge-check.mjs 56cfd61` → `tier=FULL`、`✓ merge-check PASS`；单测 `cd bridge && npm test` **242/242**。

## v1.6.0 · 2026-11-26

**斜杠命令重做 + 计划协议 + 计划卡片**（对外版本号 **1.3.0**：大的功能性改动）。三项能力：

1. **斜杠命令行内面板**（`web/src/column.js`、`web/src/style.css`、`web/index.html`）：命令面板从居中模态改成**贴 composer 上沿的行内浮层**——输入框空时打 `/` 直接出候选，每键实时过滤（名字 + 描述），`↑/↓`/`Home`/`End`/`PgUp`/`PgDn`/鼠标 hover 共用同一高亮态，`Tab` 补全；分组固定为扩展命令 / 提示词模板 / 技能，组内标注 `可追加内容` / `无参`；三路关闭（`×` / `Esc` / 点面板外）全部接通（`×` 与 `⋯`→「命令面板」此前从未绑定事件，本次一并修复）；无匹配时给空态文案。
2. **计划协议（桥侧 `/plan` 改写 + `GET /api/plan`）**（`bridge/src/index.mjs`）：`POST /api/prompt` 中 `message` 等于 `/plan` 或以 `/plan ` 开头的，桥改写为「计划阶段」指令（只做计划、不改文件、把计划写入 `<cwd>/.pi/plans/<slug>.md`、回复末尾输出 `PLAN_READY: <path>`、写完即停等批准），日志 `prompt_rewritten {kind:"plan"}`，改写文本幂等（不会被二次识别）；会话里显示的用户消息仍是用户原文。新增 `GET /api/plan?path=`：cwd / `<agentDir>/plans` / `~/.claude/plans` 三处白名单（realpath 归一，挡符号链接逃逸），只允许 `.md/.markdown/.txt`、单文件 ≤2MiB，`exists:false` 走 200 的缺失态，越界 403 `PLAN_PATH_FORBIDDEN`、超限 413 `PLAN_TOO_LARGE`。`GET /api/commands` 在 pi 清单后追加内置 `plan`（`source:"builtin"`，pi 侧已有同名则不追加）。
3. **计划卡片与计划模式**（`web/src/column.js`）：扫描 assistant 正文里最后一行 `PLAN_READY: <path>`，隐藏该行、在该轮正文末尾渲染计划卡片（思考折叠 → 正文 → 卡片）；卡片状态由「消息文本 + 文件内容」派生（刷新可重放，不新增会话存储 / SSE 事件类型）；「开始实施」发 `计划已批准：<path>。请按计划实施。`，「要求修改」带意见回传并让 agent 覆盖同一文件，前端按 `mtimeMs` 原地升版（v1→v2，旧版可切回）；计划文件缺失 / 生成中 / 已批准 / 只读各有明确态。`/plan` 消息后 composer 上方出现「计划模式」条，`×` 只关内存、发普通消息后自动退出。

**行为变化（不兼容）**：斜杠面板**选中不再发送**——旧实现是 `input.value = "/"+name; submitPrompt()`，现在是只把 `/name ` 插入输入框、光标停名字后、焦点留在输入框，用户补参后 `Ctrl+Enter` 发送。依赖「选中即发送」的手感/脚本需要改。

**限制（本版不承诺）**：

- **无权限门禁**：`/plan` 的「只做计划、不改文件」只靠提示词约束（Murphy 2026-11-26 裁决 A only），不拦工具调用；agent 仍可能在计划阶段动文件。
- **`/plan` 由桥侧改写，不是 pi 的提示词模板**：不写 pi 扩展、不改 pi 内核、不需要用户安装模板；因此终端里的 pi 不会获得 `/plan`（只有经 pi-shell 桥的 prompt 才改写），`GET /api/commands` 里的 `plan` 是桥追加的内置项。
- 计划文件只读展示（不做编辑保存、不做计划库 / 历史列表 / 跨会话聚合 / 分享）；计划模式条的关闭状态只存内存。

**证据**：`scripts/evidence/slash-inline.mjs`（行内面板 A1–A6，**22/22 PASS**）；`scripts/evidence/plan-card.mjs`（计划卡片 P0–P8 + 七态，**18/18 PASS**）；`scripts/evidence/plan-api.mjs`（`/api/plan` 沙箱 + `/plan` 改写 + 内置命令 E1–E6，**11/11 PASS**）；`scripts/evidence/v16-coexist.mjs`（斜杠面板 × 计划卡片共存 C1–C4，**11/11 PASS**）；`bridge/test/plan-api.test.mjs`（桥侧协议单测）。

**门禁**：`node scripts/test-gate.mjs --tier full` → **21/21 套件全绿**、`grep -c '^FAIL' = 0`（日志 `.dev/logs/gate-v160-release.log`，首行 `mode=FULL`）+ `node scripts/merge-check.mjs 3d93046` → `tier=FULL`、`✓ PASS`；单测 `cd bridge && npm test` **230/230**。

## v1.5.5 · 2026-11-25

**接管与会话体积解耦**：接管/重连的初始 entries 改由桥直读会话文件，不再为一条 `leafId` 拉「一行装下全会话」的 `get_entries` —— 11MiB 会话在 1MiB 单行上限下照样 attach 成功（同量级解析 89ms / 63ms），「大会话接管 30s TIMEOUT」这条根因被整体移除，剩下的单行上限只当保险丝。

1. **接管直读**（`bridge/src/index.mjs`）：引擎只供状态（`get_state`），内容一律桥直读会话文件（复用只读浏览的解析器）——`attachSession`、`restoreEngineSession`、`handleEngineRestart`、`adoptOrphanEngine`、`handleSessionOpen` 复用路径五条全改；直读拿不到 `leafId` 只 `warn` 并回 `leafId:null`，不把接管判死。`get_entries` 保留但不用于接管，只剩 `?since=` 增量补齐与 `resync` 全量重载两种用途。日志带 `entriesVia:"file"`。
2. **发版分级门禁**（`scripts/test-gate.mjs` + `scripts/merge-check.mjs`）：新增 `--tier patch`（轻量健康集 `unit + fakeEngine + firstLoad + sessionView`，实测 **29s** vs 全量 **629s ≈ 21.7×**）；`merge-check` 按 `base..HEAD` 是否含 `bridge/src|web/src` 判级——不含桥核的发版可用 patch，含桥核 / 大版本必须 `--tier full`（≡ `--full`），日志里的 `mode=` 不能替判级。不带 `--tier` 时行为与旧版完全一致。
3. **sessionMemory E2E 时序脆弱修复**（`bridge/src/engines.mjs`）：在飞的 attach / 恢复期间引擎不计入空闲 sweep 回收，消除「引擎刚起就被空闲回收」的偶发 19/23；该套件 5 连跑 **23/23 全绿**。

**证据**：`scripts/evidence/fileread-attach.mjs`（11MiB 会话 + `PI_SHELL_MAX_LINE_BYTES=1MiB` → 接管成功、89ms/63ms；`get_entries` 增量/resync 路径不变）；`bridge/test/attach-fileread.test.mjs`（假 pi 的 `get_entries` 一律失败，接管/重连仍成功）；`scripts/evidence/tier-gate.mjs`（tier 判级 + 含桥核必须 FULL + 互斥参数拒绝）；`scripts/evidence/session-memory-persist-api.mjs`（23/23 ×5 连跑）。

**门禁**：`node scripts/test-gate.mjs --full` → **21/21 套件全绿**、`grep -c '^FAIL' = 0`（日志 `.dev/logs/gate-v155-release.log`，首行 `mode=FULL`）+ `node scripts/merge-check.mjs d70fd68` → `tier=FULL`、`✓ merge-check PASS`；单测 `cd bridge && npm test` **226/226**。

## v1.5.4 · 2026-11-20

**图标与快捷方式**：π 骨架 LOGO（`web/favicon.svg`）落成桌面资产，安装流程一键生成快捷方式——此前文档教用户双击桌面，安装流程却不生成，这个 GAP 补齐。

1. **两个 .ico 图标**：`web/icons/pi-shell.ico`（浅色变体 `#a8461c`，亮背景桌面）与 `web/icons/pi-shell-on-dark.ico`（深色背景变体 `#e3995f`），各含 16/32/48/256 四尺寸。由 `scripts/make-icon.mjs` 从 favicon.svg 栅格化（替换 `<style>` 固定色不依赖系统配色 → Edge headless 截图 → PNG-in-ICO 手工拼装，零 npm 依赖）；重跑幂等，产物入库。
2. **快捷方式安装器** `scripts/setup-windows.ps1`：一键创建/更新桌面 `pi-shell.lnk`（目标 `scripts/start-pi-shell.cmd`）与「重启 pi-shell.lnk」（目标 `scripts/restart-pi-shell.cmd`），`IconLocation` 指向 `web/icons/pi-shell.ico`，`WorkingDirectory` = 仓库根。幂等（重复跑无害）；`-Remove` 删除两个 .lnk；`-DesktopDir <路径>` 重定向目标目录（测试用）。
3. **文档同步**：README 安装节新增「生成桌面快捷方式」步骤；USER-GUIDE §3.1 标注快捷方式来源 = `setup-windows.ps1`。

**范围**：本卡（v1.5.4 批次卡 1）只做图标资产与安装器，**不改任何运行时行为**（`bridge/`、`web/src/` 零改动）；两个 .lnk 的目标行为不变。

**证据**：`scripts/evidence/logo-shortcut.mjs` **18/18 PASS**——A1 make-icon 跑通；A2 两个 .ico 容器解析（reserved=0/type=1/count=4、四条目 16/32/48/256、每条目 PNG magic）；A3 临时目录生成两个 .lnk + WScript.Shell COM 回读 Target/WorkingDirectory/IconLocation 全符口径；A4 幂等连跑两遍退出码均 0 且仍各一个；A5 `-Remove` 后两个 .lnk 消失；A6 真实桌面 .lnk 清单前后一致（证据全程只写临时目录）；A7 `git diff --stat 5a9a681 -- web/src bridge/src` 输出为空。

**门禁**：批末回填（2026-11-25）：`node scripts/test-gate.mjs --full` → **21/21 套件全绿**（含 master 既有 `fakeEngine`；日志 `.dev/logs/gate-20261125-0138.log`；单测 `bridge npm test` **223/223**）

**托盘入口**（卡 2 补）：新增 `scripts/tray-pi-shell.ps1`——双击桌面 `pi-shell.lnk` 后无常驻终端窗口，右下角托盘 LOGO 图标控制一切：

1. **右键菜单**：引擎数信息项（顶部）/ 打开页面 / 重启 / 停止；tooltip 每 2s 轮询 `GET /api/engines/stats` 实时显示引擎数（如 `pi-shell · 引擎 2/4`，桥不在时显示已停止/重连态）。
2. **停止** = 结束整棵进程树（supervisor cmd → node 桥 → pi 引擎，复用 restart 脚本「health→pid→父链→`taskkill /T /F`」口径，引擎未就绪的窗口期用端口 LISTENING owner 兑底）+ 托盘图标消失 + 托盘进程退出，无残留；**重启** = 停止 + 隐藏重拉 + WaitHealthy + 打开页面。
3. **崩溃自愈保留**：桥仍跑在 `start-pi-shell.cmd` 的 1s/2s/4s 循环里（隐藏窗口）；自愈 give-up → 托盘气泡提示。
4. **单实例**：端口已活 → 不起第二个 cmd，托盘转监控态并打开浏览器；已有托盘（Mutex）→ 第二个干净退出。`-Action restart|stop` 命令行与菜单同一条代码路径（信号文件 `logs/tray.signal`）。
5. **入口切换**：`setup-windows.ps1` 生成的 `pi-shell.lnk` 目标改为托盘入口（powershell + tray-pi-shell.ps1，运行方式=最小化）；「重启 pi-shell.lnk」不变。`start-pi-shell.cmd` 控制台模式保留（调试入口）。
6. 零第三方依赖（PowerShell 5.1 + WinForms）；托盘状态日志 `logs/tray.log`（采样/动作/give-up，>5MB 自轮转一份）；图标随系统浅/深色主题切换（加分项）。

**证据**（卡 2）：`scripts/evidence/tray-host.mjs`（夹具端口 7841）**40/40 PASS**——A0 .lnk 指托盘入口 + 真实桌面零写入；S1 冷启动（health ok + cmd 无主窗口）；S2 引擎数采样间隔 ≤5s；S3 已有托盘时第二个干净退出；S4 restart（端口短暂不可达→恢复，旧树死新树起，托盘不退）；S5 stop（cmd/node/pi 全灭 + 托盘退出 + 端口释放）；S6 端口已活时转监控态（不拉第二个 cmd）；S7 监控态托盘 stop 全灭；S8 `git diff --stat <基线> -- bridge/src web/src` 为空（运行时零改动）。

**超大会话接管修复**（卡 3 补，2026-11-25 事故）：JSONL 单行上限 8MiB → 32MiB + `PI_SHELL_MAX_LINE_BYTES` 覆盖：

1. **事故**：boss-assist 会话（8.69MB / 351 行，最大单行 456KB）在 2026-11-25 00:13 的最后一笔写入后，`get_entries` 的 RPC 响应（一行装下全部 entries，8,454,144 字节）超过旧 `DEFAULT_MAX_LINE_BYTES`（8MiB）→ `JsonlDecoder` 按「超限丢弃」丢行 → 桥 30s 等不到应答 → 接管失败 `TIMEOUT pi 请求超时：get_entries`；其余会话全部正常（一直在限内）。
2. **修复**：`DEFAULT_MAX_LINE_BYTES` 8MiB → 32MiB（`bridge/src/framing.mjs`，注释留事故指针）；新增 env **`PI_SHELL_MAX_LINE_BYTES`**（纯数字字节数）覆盖默认值，非法/不可解析 → 回退默认并记 `pi_max_line_bytes_invalid` warn 日志（含原始值，不静默）；env 解析单入口在 `bridge/src/index.mjs`（启动时解析一次，`createRpc` 显式传参给每条 PiRpc）。超限丢弃 + `pi_line_skipped` 日志的保护底线保留（上限只是提高，防失控）。
3. **不碰**：pi 本体、`web/`、SSE 帧上限（`PI_SHELL_TAIL_MAX_BYTES` / 512KB 单帧是另一条链路）。

**证据**（卡 3）：`scripts/evidence/oversize-entries.mjs`（夹具端口 7842）**15/15 PASS**——A 默认 32MiB 下 ~10.5MiB 会话（378 条、含 6 条 420KB 巨行，复刻事故形态）接管成功、二次 open 复用路径原样拿到 10.5MiB 单行 RPC 响应、桥日志无 overlong / 无超时；B `PI_SHELL_MAX_LINE_BYTES=1048576`（1MiB）时同会话 attach 必失败（overlong 丢弃 → 30s 超时 → `session_attach_failed code=TIMEOUT`，无 session_attached）；C 非法值 `abc` → 桥仍启动 + warn 回退记录；D ~34MiB 会话在默认 32MiB 下仍被丢（保护底线在，日志有 overlong bytes>32MiB）。

## v1.5.2 · 2026-11-17

**现象**：有些回合结束后，页面底部是展开的「思考」块，答案正文反而在它上面；刷新页面即恢复（落盘顺序本来就是「思考 → 正文」）。

**根因**：`web/src/stream.js` 收到思考内容时**追加到末尾**；`web/src/column.js` 的 `paintLive` 把思考画成**展开**的大块；回合结束时只有「回放 / `truncated`」才做权威重载 → 错误顺序留在页面上。

**修复**（`5e8ab3b` + `001ac5b`）：

1. **直播态思考保持展开**（Murphy 要在电脑前看过程），但同轮内**强制排在正文节点之前**：`ensureThinkingBeforeTurnText()` 按 DOM 比较，只把 thinking 节点挪到同轮正文前，不动 user / tool 的相对顺序。
2. **`agent_settled` 时一律走 `authoritativeReload()`**（与 S4 回放 / truncated 同一入口）：用落盘 entries 重画——思考折叠（`<details data-collapse="thinking" open=false>`）、正文在其下方；重载在途时又来一次 → `reloadPending` 合并，结束后补一次，不丢。
3. **富渲染含 thinking 时撤掉直播态重复行**；容器重建只清 DOM 映射（`liveView` / `expandedTools`），**不再清 `transcript.items`**（`message_start` 的 assistant 条目不再丢，`paintLive` 也不会漏画）。

**成本（照实）**：每轮结束多一次 `session/open`，走 `session_open_reused` 复用路径（同一会话文件、不换会话、不重启引擎）。

**证据**：`scripts/evidence/thinking-order-ui.mjs`（端口 7840）**10/10 PASS**——A1a/A1b 桥就绪 + 夹具会话 attached；A2 直播态思考展开可见且在同轮正文之前（`thinkingCount=1`、`assistantCount=1`）；A3 `message_end` 富渲染去重、仍折叠；A4 `agent_settled`（无回放/truncated）也做权威重载（`liveKids=0`、`entries=2`、`session_open_reused` 计数增长）；A5 结束后正文收尾、思考折叠；A6 滚到底最后一行=正文（`scrollGap=0`）；A7 反例保护（thinking 在前时顺序不变、不重复插入）；A8 无未捕获 JS 异常；A9 端口释放、无残留进程（按 PID 清理）。

**门禁**：新套件 `thinkingOrder` 已注册（`^web/src/(column|stream|render)\.js` 触发，端口 7840）。

**回归**：`node scripts/test-gate.mjs --full` → **20/20 套件全绿**（`unit` 216/216；E2E 逐套件：firstLoad 12、composer 10、origin 11、del 15、treeFlat 11、treeView 19、models 9、b8 10、mobile 24、multi 14、mcp 27、layout 11、sessionView 12、sseTail 10、bgContinue 12、bgUi 11、sessionHeader 11、sessionMemory 23、thinkingOrder 10）。同一轮门禁内置**端口探测**：每个套件按 `[port] <suite> <preferred> → <chosen>` 打印实际端口，默认端口被占（含被出站临时端口占用）就顺延，本轮 `layout` 7862→7863 仍 11/11。原始输出 `.dev/logs/gate-v152.log`。需**重启桥 + 刷新页面**生效。

## v1.5.1 · 2026-11-14

**修一个真实事故**（boss-assist 会话）：离开电脑 → 引擎被 60s 空闲回收 → 回来页面自动重连 → 桥新建了一个空会话（cwd 退回 `C:\Users\fxw`），页面仍显示旧历史 → 看起来连续、实际 AI 失忆，模型也退回默认。

1. **桥侧记住每个 client 的会话**（`bridge/src/index.mjs`）：新增 `lastSessionByClient`（`path / cwd / model / thinkingLevel`，**只存元数据、上限 64 条按最近使用淘汰**，`release` / `idle-sweep` 都**不清**）。重连认领时用**原会话的 cwd** 起引擎（记忆里的 cwd / 会话 header，不再用 `INITIAL_CWD`）并 `switch_session` 恢复，成功广播 `session_attached{restored:true}` + 日志 `engine_restored`；文件已删/被移/目录不存在 → `session_attach_failed{code}` + 日志 `engine_restore_failed`，引擎留在空会话（**不静默**）。恢复时尽量 `set_model` / `set_thinking_level` 跟回（失败只告警，不回退会话）。
2. **前端重新接管 + 模型跟回 + 身份不明拦发**（`web/src/column.js`）：新连接一律把 `bridgeSessionId` 视为未知（缓存是上一个引擎的身份，拿它判 = 事故复现），以桥每次连接现发的 `bridge_state` 快照判定（1.5s 无快照兜底试一次）；命中即 `openSession` 重新接管，同一次连接只自动接管一次（`restoreTriedFor` 闩锁，用户点「重试」重置），成功在列头留一行「已恢复上次会话」，失败给可点的提示条。恢复后把本列的 `model` / `thinkingLevel` 写回引擎；模型 404/400 → 顶栏标「该模型不可用」并提示（**不静默退回默认**）。`ensureSessionIdentity()` 身份未知时先恢复一次，仍未知 → **拦住发送**、输入框内容保留。
3. **会话记忆持久化**（`bridge/src/session-memory.mjs`，`d44079e`）：记忆不再只活在桥的进程内存里，落盘成桥自己维护的元数据文件 `<agentDir>/pi-shell-last-sessions.json`（`PI_SHELL_LAST_SESSIONS_FILE` 可覆盖；覆盖 `PI_SHELL_SESSIONS_DIR` 时落在夹具同级）。结构 `{ version:1, updatedAt, sessions }`，只存元数据（不读会话正文），**原子写**（tmp + rename）、200ms 防抖合并写、**上限 64 条按 `at` 淘汰最旧**、启动同步加载；文件不存在 / 读失败 / 格式错 → 空表 + `warn session_memory_load_failed`（不影响启动）。于是**桥重启后第一次认领也能接回原会话**（日志 `session_memory_hit` → 恢复成功 `engine_restored`）；恢复失败（如 `NOT_FOUND`）会**移除该条**并记 `engine_restore_failed`，避免下次重连反复撞同一失败。与 `sessions-origins.json` 并列，同为桥维护的元数据文件，**不写 pi 的会话文件**。
4. **根因三条**：① 桥侧没记住「这个 client 上次开的是哪个会话文件」，重建引擎用 `INITIAL_CWD` 且不 `switch_session`；② 前端断线重试从 v1.4 的「3 次失败可见」改成 v1.5 的「无限静默重试」，错误状态不再可见；③ `ensureSessionIdentity()` 在引擎 `sessionId` 未知时直接放行，prompt 落进空会话。

**限制**：会话记忆是**纯元数据文件**（不含会话正文），桥重启后仍能接回；但**新建会话在第一条消息落盘前**没有会话文件，无法恢复（H-5，语义不变）。记忆只在**同一 `clientId`** 上命中（标签页身份自愈会换 clientId → 靠前端兜底）。需要**重启桥**才生效（重启会中断正在跑的那一轮）。

**回归**：`cd bridge && npm test` **216/216**（新增 `reconnect-restore` 5 条 + `session-memory` 7 条）；证据 `reconnect-restore-api`（7837，idleMs=3000）**20/20**、`reconnect-restore-ui`（7838 + CDP 8838）**30/30**、`session-memory-persist-api`（7839）**23/23**；`node scripts/test-gate.mjs --full` → **19/19 套件全绿**（含新套件 `sessionMemory`；原始输出 `.dev/logs/gate-v151.log`）。引擎模型统一取 `bailian-token-plan/deepseek-v4.1-flash-1017`（`scripts/model.json`）。

## v1.5.0 · 2026-11-11

1. **新会话可选项目目录**（A1）：`POST /api/session/new` 接受 `{cwd}`——先 `resolveProjectDir()` 校验（不存在/不是目录 → `400`，**不动进程**），与该列运行时 cwd 不同才重建该列引擎（1–3s，**按新 cwd 重算 MCP 名单**），同目录不重启。前端点「新会话」先弹「选择项目」（桌面居中卡片 / ≤768px 底部抽屉）：候选 = 已有会话目录 + `localStorage['pi-shell.recentDirs']` 最近 5 个 + 「其他目录…」手输；弹层单例。H-5 不变：发第一条消息才落盘。
2. **顶栏配置跟随会话**（B1）：新增 `GET /api/session/view?client=`（`cwd / sessionFile / model / thinkingLevel / mcp[]`，只读；未知 client → `404` 且**不建引擎**）；`/api/models`、`/api/commands` 支持 `?client=` 按列取；前端 `syncHeaderFromSession()` 成为顶栏唯一入口（切列 / 开会话 / 新建会话 / SSE `session_attached` 都走它），模型选项按 client 缓存。cwd 真相统一取会话 header 回写值；顺手修 `git/diff` 因 `C:/a` 与 `C:\a` 不等导致引擎重启窗口误判 403。
3. **后台不中断**（S1–S4）：
   - **S1 pin**：`state=streaming` 的引擎不再被 60s 空闲回收（`isAlive` 认、`sweep` 跳过），`agent_settled` 后 linger 一个 `idleMs` 才回收；超过 `MAX_PIN_MS`（2h）兜底强收并记 `engine_pin_expired`。`PI_SHELL_IDLE_MS` 可调。
   - **S2 尾巴回放**：新模块 `sse-tail.mjs`；`message_end` 落盘即 `reset(baseSeq)`；只缓冲**本轮流式内容帧**（控制帧 / 启动期帧不回放）；重连按 `?since=` 或 `Last-Event-ID` 回放 `max(since, baseSeq)+1..lastSeq`，先发 `resume={from,to,truncated}`；`PI_SHELL_TAIL_MAX_BYTES`（默认 2MB）/ 单帧 512KB 上限。
   - **S3 孤儿接管**：`POST /api/session/open` 命中「同会话 + 无 SSE + 静默 ≥30s（`PI_SHELL_ADOPT_GRACE_MS`）」的引擎 → **先 `release` 本 client 旧引擎再 `own()`**（`adopted:true`），不重建 MCP shim；有活跃标签仍 `409`。
   - **S4 前端真相**：`lastSeq` 重连带 `?since=`；`resume.truncated` → 提示「部分输出未能补齐」+ 回合结束强制权威重载；`agent_settled` / 重连后把 live 合成节点换成正式 entries；断线重试从「3 次弃疗」改为每 15s 一直重试，`visibilitychange` 回来立即重试；发送前 `ensureSessionIdentity()` 防 prompt 进空会话；关列 / 切会话确认文案改成真话。
4. **证据与门禁**：`test-gate` 扩到 **18 套件**，新增 `sessionView` / `sseTail` / `bgContinue` / `bgUi` / `sessionHeader`；独立脚本 `new-session-dir-api|ui`、`cwd-truth-api`、`session-view-api`、`session-header-follow-ui`、`sse-tail-api`、`background-continue-api|ui`。

**限制**（照实）：桥进程重启（界面内「重启桥」/ 关启动窗口 / 崩溃自愈）仍 `releaseAll`，正在跑的回合会丢；关掉标签/列后**约 30 秒内**回来仍 `409`（接管静默门槛），`adoptable` 不判断旧页是否真死；后台回合若卡在扩展权限确认，无 SSE 10s 自动 `cancelled:true`（未改）；尾巴超 2MB / 单帧 >512KB → `truncated`，只能看已落盘部分；孤儿流式引擎计入 `MAX_ENGINES=4`（4 条后台在跑 → 新列 503）。

**回归**：`node scripts/test-gate.mjs --full` → **18/18 套件全绿**（`unit` 204/204 + 其余 17 个 E2E 套件逐项全 PASS；`models` 9/9、`multi` 14/14）。引擎模型统一取 `bailian-token-plan/deepseek-v4.1-flash-1017`（本分支 `test-gate` 尚未带上 master 的 `scripts/model.json` 注入，故门禁以同源值显式注入 `PI_SHELL_PROVIDER/PI_SHELL_MODEL`；`models` 夹具按用例清掉该透传）。原始输出：`.dev/logs/gate-v150c.log`（2026-11-12 复跑，HEAD `9fee02d`）。

## v1.4.0 · 2026-11-10

1. **窗口真正独立**：复制标签页不再抢同一个后台 —— 启动时用 BroadcastChannel + localStorage 心跳锁检测"身份被复制"，撞车自动换新 clientId 并重新认领会话；两个页面可同时 streaming，互不中止（同会话仍 409 保护）。
2. **资源面板**（`⋯` →「资源」）：每列显示 会话/模型/状态/MCP/占用内存/空闲时长；行内可「释放」该列引擎或「关 MCP」；顶部「只留当前列」（带确认）；底部汇总 `共 N 个引擎 · 合计 X MB · 上限 4`。RSS 取整棵进程树（5s 缓存），关 MCP 实测 261.6MB → 90.7MB。
3. **日志自动轮转**：`bridge.log / launcher.log / notify.log / mcp.log` 按 5MB × 保留 5 份滚动（`PI_SHELL_LOG_MAX_MB` / `PI_SHELL_LOG_KEEP` 可调），桥启动时顺带整理历史日志；新增 `scripts/rotate-logs.mjs --dry-run`。

**回归**：`npm test` 148/148 · `tab-independence-ui` 8/8 · `engines-resource-ui` 17/17 · first-load 12/12 · mobile 24/24 · multi-column 14/14。

## v1.3.0 · 2026-11-09 · MCP 按需

1. **默认不带任何 MCP**：引擎一律 `--no-mcp` 启动（单引擎整棵树 **≈90MB**，旧行为全开 ≈544MB；切换会话 ≈0.15s vs ≈2.7s）。需要时在 `⋯` → **MCP** 面板里**按列逐个勾选**（codegraph / mcp-obsidian / bilibili…），切换会重启**本列**引擎（≈1s，**会话不变**）；列头显示 `MCP·N`。
2. **按 cwd 规则自动启用**：`~/.pi/agent/pi-shell-mcp.json`（或 `PI_SHELL_MCP_CONFIG`）支持 `{default:[], rules:[{cwd,servers}]}`，按会话 cwd 通配（`*`、首条命中、大小写不敏感）自动带 server；**手动勾选优先**。
3. **外置 agentDir shim 机制**：pi 1.5.0 没有 `--mcp-config` / `PI_MCP_CONFIG`，选择性加载靠**临时 agentDir**——真实 `agentDir` 的目录走 junction、文件拷贝，只把 `mcp.json` 换成「只含选中项」的生成文件，子进程以 `PI_CODING_AGENT_DIR=<shim>` 启动；引擎回收/换名单时删 shim；空名单不走 shim（直接 `--no-mcp`）。
4. 新接口：`GET /api/mcp/state`、`POST /api/mcp/config`（schema 校验 + 原子写）、`POST /api/engine/restart`（`{client, mcp:[…]}`）；`GET /api/health.engines[].mcp` 现在是 **server 名单数组**（原 boolean）。

**限制**：shim 里 `settings.json` / `auth.json` 是**拷贝**（引擎内设置与 token 写入落临时目录，重启时从真实目录重取，不影响真实配置）；`mcp.json` 的 server 定义仍由用户手改（面板只勾选，不编辑）；`switch_session` 恢复失败会落新会话（UI 有提示）；bilibili 这类自定义 server **未实测**。

**回归**：`node scripts/test-gate.mjs --full` **13/13 套件 · 300 断言全绿**（unit 128 / firstLoad 12 / composer 10 / origin 11 / del 15 / treeFlat 11 / treeView 19 / models 9 / b8 10 / mobile 24 / multi 14 / mcp 26 / layout 11）；`cd bridge && npm test` **128/128**；新证据脚本 `scripts/evidence/mcp-toggle-ui.mjs` **26/26**（含内存实测与真实进程表核对）。

## v1.2.0 · 2026-11-09

1. **会话树图交互（PIX-2）**：树节点可**选中**（`aria-selected` + `.is-selected`，全局唯一，双栏焦点环），单击只选中、不动主对话；底部 sticky **节点信息条**（角色 / 时间 / 耗时 / token / 正文摘要 + 按钮，命中区 ≥32px）；**双击 / Enter = 在对话中定位**（`.is-located` 高亮，跨分支节点也能定位并提示「可用『从此处继续』」）；**「从此处继续」= `POST /api/session/fork`**（只对 user 节点可点，assistant 节点禁用并给 tooltip）、**「复制消息」**写剪贴板；**键盘** `j`/`k` 上下选、`Enter` 定位、`f` 继续、`/` 聚焦搜索；**「仅看分支点」**降噪视图（只留 user / 分叉点 / 叶子，可一键切回全量）；5000 节点仍走懒渲染（首屏 ≤1s、DOM 行不随选中增长）。
2. **工具行耗时 + 嵌套（PIX-3）**：工具行显示**完成耗时**（`data-source=event`，优先事件里的 `durationMs`，运行中 200ms 跳秒，等宽数字 `tabular-nums`）；失败工具耗时固定 + 旁边**「失败」**标记（danger 色，父行不误标）；**嵌套工具调用**按 `parentToolCallId` 默认折叠成父行右侧「+N 个子调用」，点开子行缩进一级。
3. **本轮改动面板（PIX-4）**：桥侧新增 **turn-snapshots**（`backups/turn-snapshots/<sessionId>/<turn>/`，write/edit 类工具在执行前后各抓一份 `before` / `after`），新增 `GET /api/turn-changes?session=&turn=`；顶栏 **Changes** 打开面板默认「本轮」（第 N 轮 · M 个文件，状态 A/M/D + `+A −B` + **内联 diff**，`git diff --no-index --unified=3`），另有「工作区」页对齐 `git status --porcelain`；无改动轮显示空态文案。

**限制**：快照按会话保留最近 **20 轮**（更早的启动时/每轮结束时删）；单轮 ≤50 个文件存内容、单文件 ≤2MiB、总 ≤50MiB，超限只记路径；`before` 快照是事件异步回放，**有竞态**（已在 `toolcall_end` 参数就绪时预抓缓解）；嵌套关系不进会话文件，**历史会话无法重建嵌套**；**fork 只支持 user 节点**。

**回归**：`node scripts/test-gate.mjs --full` **12/12 套件 · 262 断言全绿**（unit 116 / firstLoad 12 / composer 10 / origin 11 / del 15 / treeFlat 11 / treeView 19 / models 9 / b8 10 / mobile 24 / multi 14 / layout 11）；新增证据脚本 `tree-graph-ui.mjs` **27/27**、`turn-changes-ui.mjs` **24/24**（不在 test-gate 内，手动跑）。

## v1.1.0 · 2026-11-08

1. **视觉重设计（B8 / B8.1）**：token 单一来源（`tokens.css`，light/dark 双入口，`style.css` 里不再有十六进制色值；零远程资源）；顶栏 10 个平铺按钮 → **8 个可见入口 + `⋯`**（树/文件/Diff/命令面板/设置/重启/pid/版本/cwd 全进菜单）；状态胶囊（`idle` / `streaming 12s` 跳秒）+ `引擎 1/4` + `Changes N +A −B`；侧栏三行（标题/时间·状态/摘要）+ `AGENT` 文字徽标；消息流 1px 左轨 + CSS counter 序号 + 角色状态点；thinking/工具默认折叠。
2. **移动端**：≤768px 侧栏变抽屉、单列 + `01/02/03` 列切换器（后台列继续 streaming）、Composer 固定、所有命中区 ≥44px。
3. **Tailscale 双栈默认开**：`start-pi-shell.cmd` 检测到 `100.x` 时自动 `PI_SHELL_BIND=tailscale`，同一端口同时监听 `127.0.0.1` + `100.x`（桌面快捷方式照旧可用）；`PI_SHELL_NO_TAILSCALE=1` 关；`0.0.0.0` 仍拒绝。
4. **会话树主干视图**：默认展开当前 leaf 的父链、兄弟折叠；工具条（跳到当前叶子 / 展开全部（分页）/ 折叠全部 / 搜索计数）；949 层嵌套由缩进封顶 + 扁平渲染兜住。
5. **同页多列并行（1–3 列）**：每列一个引擎（`clientId = base#cN`）、一个会话、独立滚动/Composer/SSE，多列同时 streaming；**并发 = 列**（不是标签页）。
6. **模型只列已配置 + ⟳**：`/api/models` 只认 `auth.json` / `credentials.env`（忽略环境变量里的假 key）；顶栏 ⟳ 热刷新，不重启桥。
7. **并行上限默认 4**（原 2）：`PI_SHELL_MAX_ENGINES` 仍可覆盖；超限提示带实际上限。
8. **深色细节**：`select/option` 显式主题色（修白底白字）；状态点、左轨、折叠三角在暗色下都可读。
9. **单列宽度自适应 + 侧栏拖拽**：单列内容与 Composer 统一 `min(100%, 860px)` 居中，**同类同宽**（删掉 assistant 段落 68ch 限宽，正文/thinking/工具块/代码块/用户气泡等宽）；侧栏默认 320、可拖 260–520（双击回默认，宽度存 localStorage）。
10. **布局自愈**：`maybeApplyLayout()` 比对宽度后重算，挂在健康轮询 2s tick / `visibilitychange` / `visualViewport.resize` / 列数变化（修「长时 streaming 的目标收不到 resize → 900px 仍是 2 列」）；引擎计数只数活引擎 + 单列只 claim 1 个 client。

**回归**：`node scripts/test-gate.mjs --full` **12/12 套件 · 253 断言全绿**（unit 107 / firstLoad 12 / composer 10 / origin 11 / del 15 / treeFlat 11 / treeView 19 / models 9 / b8 10 / mobile 24 / multi 14 / layout 11）；基线 6 套件另跑：git-diff-ui 13/13 · new-session-ui 11/11 · switch-confirm-ui 13/13 · m1a 35/35 · m2b 18/18 · m2c 9/9。

## v1.0.4 · 2026-11-08

1. **键盘回退终端习惯**：`Enter` 换行（Shift+Enter 同样换行），**`Ctrl/⌘+Enter` 发送**；输入法组词态不误发；输入框 placeholder 同步。
2. **并行上限默认 4**（原 2）：`PI_SHELL_MAX_ENGINES` 仍可覆盖；超限提示带实际上限。
3. **移除顶部「工作区」按钮**（设计冗余）：新会话继承当前项目目录，左侧会话列表已能直达所有项目；`/api/workspace` 端点保留。
4. **修刷新后思考级别变 off**：`loadThinkingLevels()` 重建选项后回填会话真实级别（此前会落到首项 off）；选项缺失时不再假选首项。新增回归 `composer-e2e` T6b。

回归：`npm test` 76/76 · first-load 11/11 · composer-e2e 10/10 · origin-ui 11/11 · parallel-ui 16/16 · delete-session-ui 15/15 · restart-ui 15/15。

## v1.0.3 · 2026-11-07

1. **会话分类（机制级）**：user / agent / test 三类；规则=手动覆盖 > agent 目录 > **工具执行窗口** > 测试路径 > 默认 user；持久化 `sessions-origins.json`，`/api/sessions` 默认不返回 test；界面顶部「🤖 Agent 会话（N）」独立板块 + `AGENT` 徽标 + 左侧强调边。
2. **真删除会话**：`DELETE /api/session`（白名单 + 活动会话 409 + 先移到 `backups/deleted-sessions/<ts>/` 再删）；列表行「删」+ 确认框。
3. **多会话并行（每标签一引擎，上限 2）**：标签页各自一个 pi 进程，事件带 engine；同会话双开 409；60s 空闲回收；`/api/health.engines` 可见。
4. **界面内「重启」**：`POST /api/restart` → 桥退出 → 启动脚本 1s 内拉起 → 页面遮罩自动恢复；新增桌面快捷方式「重启 pi-shell」（不需要找 cmd 窗口）。
5. **Composer 重排**：输入框卡片化，底部一行工具栏（左：图片/文件，右：中止/发送），同排等高，深浅色都可读。
6. **滚动不被抢**：只有本来在底部才跟随；上滚时右下角「↓ 新消息」。
7. **左侧默认收起**：每次打开页面分组不自动展开；同 cwd 的 agent 分组与主组合并，不再出现两个同名分组。
8. **深色模式下拉**：`select/option` 显式主题色（此前白底白字）。

回归：`npm test` 76/76 · first-load 11/11 · composer-e2e 8/8 · origin-ui 11/11 · delete-session-ui 15/15 · parallel-ui 16/16 · restart-ui 15/15。

## v1.0.2 · 2026-11-07

1. **新会话按钮**（补 03 §5 已写、代码从未实现的 `POST /api/session/new`）：新建会话不落盘（H-5，发第一条消息才出现在列表）；沿用当前 cwd；streaming 中拒绝（409）并给文案。
2. **切换会话前确认**：pi 正在生成时点左侧另一条会话，会先弹「切换会中止当前回答（已生成内容保留）」；取消则完全不动作。此前是**静默中止**（实测 `aborted=true`）。
3. **修占位符**：发送区图片按钮由 `{type:image}` 改为「图片」。

回归：`npm test` 44/44 · `first-load` 11/11 · `composer-e2e` 7/7 · `git-diff-ui` 13/13 · `new-session-ui` 11/11 · `switch-confirm-ui` 13/13。

## v1.0.1 · 2026-11-07（已发布）

**阻断级（已修）**

1. **首屏可用**：`web/src/style.css` 补 `[hidden]{display:none !important}`。此前作者样式的 `display:flex` 覆盖了浏览器默认规则，`el.hidden=true` 只改属性、不改画面，导致「偏好设置」「命令面板」「扩展对话框」全部关不掉（v1.0.0 就是这个状态，**不得分发**）。
2. **双击启动可用**：`scripts/start-pi-shell.cmd` 重写为 CRLF + 纯 ASCII；支持单实例（已在跑则只开浏览器并退出）、启动 3s 后自动开浏览器、node 缺失/端口占用有提示并 `pause`。
3. **Enter 真的发送**：`f056652` 重做 Composer 时把 `#input` 的键盘处理器删了，Enter / Ctrl+Enter 都不发送（只有点「发送」有效），而占位符一直写着「Enter 发送」。已恢复：Enter=发送、Shift+Enter=换行、Ctrl/⌘+Enter=发送；输入法组词态（`isComposing` / keyCode 229）不发送；`send` 禁用时不发送。
4. **用户消息不再显示两遍**：`richifyMessage()` 只匹配 assistant/toolResult，用户消息走 append 分支，`paintLive` 的 live 气泡又没被移除 → 现在把 `user` 纳入同角色就地替换。
5. **每轮不再多一个空「system 原文」块**：`renderEntry()` 对正文为空的 system 条目返回 `null`。
6. **顶部模型显示不再误导**：`loadModels()` 曾把"下拉第一项（anthropic · Claude Fable 5）"写成当前模型，且 SSE 先到、`/api/models` 后到时会永久停在第一项。现在记住最近一次 session state，选项就绪后回填真实模型；回归 T6 用"延迟 800ms 注入"精确复现旧行为。
7. **崩溃自愈**：启动脚本把桥进程包进重启循环——exit 0 / Ctrl+C = 正常停；非 0 = 崩溃，1s/2s/4s 退避重启，5 分钟内最多 3 次，超限提示并停下；全部记到 `logs/launcher.log`。实测 kill 掉桥后 **1s 内恢复**。

**新增验收层**

- `scripts/evidence/first-load.mjs`：首启黄金路径 11 项（`getComputedStyle` + 真实鼠标/键盘 + `elementFromPoint`）；删掉 `[hidden]` 规则时 4/11 FAIL（证明测试不自证）。
- `scripts/evidence/composer-e2e.mjs`：Composer 7 项（Enter / Shift+Enter / Ctrl+Enter / 输入法保护 / 单气泡 / 无空 system / 模型显示与 SSE 一致）。
- `scripts/evidence/product-audit.mjs`：Owner 的产品体检（22 端点 vs 前端入口、能力可达性）。

**已知未修**：Git diff 只有 `/api/git/diff`，**界面上没有入口**（USER-GUIDE 已改成实话）——补 UI 还是改需求，等 Murphy 定。

**回归**：`npm test` 43/43、`smoke-check` 15/15、`first-load` 11/11、`composer-e2e` 7/7、`product-audit` 16 PASS / 2 FAIL（均为 Git diff 与一项自动化未点中）。

**标签**：`v1.0.0`（annotated；tag 对象 66b272b → commit **77883bb**）已改名为 `v1.0.0-broken`（指向同一 commit），勿分发；`v1.0.1` = 当前 HEAD；本条目待在 Murphy 本人走通首屏 + 打字发送后打 `v1.0.1`。

## v1.0.0 · 2026-11-06（⚠️ 坏版本：首屏被遮罩覆盖、双击启动失败，不得分发；tag 已改名 `v1.0.0-broken` → commit 77883bb）

**能力（12）**

1. 会话列表：按 cwd 分组、title/更新时间/末条摘要/attached 标记，>200 项虚拟化，中文标题/摘要过滤。
2. 打开会话：读文件先渲染（≤2s）+ 后台 `switch_session` 接管；只读浏览不碰 pi（零副作用）。
3. 对话渲染：Markdown 子集（标题/列表/行内码/代码块+语言/表格/链接/引用）、图片、thinking 与工具调用默认折叠（展开见原始 JSON）。
4. 折叠与滚动位置跨会话保持；长会话懒加载（先末 100 条，向上追加）。
5. 发送：文本 / 图片（`images`）/ 文件注入（≤200KB，附路径与大小）。
6. 运行控制：中止、steer / followUp、清空队列（Esc = clear_queue → abort）。
7. 命令面板（Ctrl+K）：扩展命令 / 提示词模板 / 技能三类，选中即发送字面量。
8. 分支：fork（指定 user 条目）/ clone / 会话树（leaf 高亮）。
9. 文件树与只读预览（md/代码/图片）；越界/符号链接 403；文本 ≤1MiB、二进制 ≤8MiB。
10. Git 只读 diff（`status`/`diff --stat`/`diff`）；非仓库 `available:false`；patch >2MiB 截断；5s 超时；不写 `index.lock`。
11. 成本与上下文（`get_session_stats` 原样透传）；模型与思考级别切换（直通 `get_state`）。
12. 扩展 UI 桥：select/confirm/input/editor 四对话框 + notify/setStatus/setWidget 三通知；cancelled 路径；无客户端 10s 自动取消；SSE 断线重连 + entry id 游标补齐。

**已知限制（7）**

1. 无会话锁：无法检测终端与网页同开同一会话（提示 + 备份，无技术阻止）。
2. 接管（可发送）约 3s：pi 每次 `switch_session` 重启 MCP（本机 3 个，实测 2.6–2.9s）；内容已先渲染。
3. stderr 管道阻塞（已修，H-15）：桥只在 TTY 时镜像 stderr；脚本启动须 `stdio: "ignore"` 或消费 stderr。
4. fork/clone 需要已落盘会话：新会话未发消息前会被 pi 拒绝（H-5 语义）。
5. `@file` 不可用：文件引用由前端读取注入，限 200KB。
6. 无认证 / 无多用户 / 无远程 / 无移动端 / 无开机自启（卸载 = 删目录 + 删 `.lnk`）。
7. RPC 模式下部分扩展能力为 no-op（`custom()`、`setFooter` 等，见 `docs/03 §16-2`）。
