**简体中文** · [English](README.en.md)

> [!IMPORTANT]
> **📣 公测预览分支 `preview/mobile-pwa-v2.2`（暂未合入 `main`）——欢迎协作者测试体验 & 提单！**
>
> 本分支包含面向手机与桌面长任务的新一轮体验升级，现开放给协作者与用户先行体验，**遇到任何界面细节、交互手感、兼容问题或功能建议，欢迎直接 [提交 Issue](https://github.com/NNurphy/pi-shell/issues/new) 反馈！**
>
> **本次预览重点变化（基于 `v2.1.1`）**：
> - **Android 移动端体验重塑 & 无地址栏独立 PWA**：新增 `manifest.webmanifest` / `sw.js` / 自适应图标；非全屏抽屉、紧凑高密度阅读排版、超长用户消息自动折叠、双模式输入 + 适配软键盘的全屏草稿纸（语音输入 + 二次编辑 + 上文速览 + 草稿自动缓存）、顶栏标题快捷面板（模型 / 思考强度 / 会话操作）。安装指南见 [`docs/MOBILE-PWA-GUIDE.md`](docs/MOBILE-PWA-GUIDE.md)。
> - **单向 Webhook 消息推送提醒**：在「工作区 → 偏好设置 → 消息推送」可视化配置企业微信 / 飞书 / 钉钉 / Bark / 通用 JSON Webhook，支持长任务完成 / 等待确认提醒与深链接直达对应会话。
> - **双端长对话快速跳轮 & Markdown 有序列表修复**：桌面与手机均支持一键跳轮（桌面支持 `Alt+↑` / `Alt+↓`）；修复松散列表、嵌套列表与代码块打断有序列表编号的问题。
> - **文件格式智能查看与本机打开**：新增 `/api/file/raw`（HTML 浏览器渲染预览、代码软换行、二进制文件直接下载）；本机访问支持系统应用打开文件链接与悬停快捷条；消息流与会话树展示模型徽章。
>
> **快速切到本分支体验**：
> ```bash
> git fetch origin preview/mobile-pwa-v2.2
> git checkout preview/mobile-pwa-v2.2
> ```

<p align="center"><img src="web/favicon.svg" width="96" alt="pi-shell"></p>

# pi-shell

> 给本机的 **pi 编码代理**加一层轻薄的浏览器壳——不装第二套引擎、不复制数据、卸载就是删目录。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node: ≥22.19](https://img.shields.io/badge/node-%E2%89%A522.19-green.svg)](https://nodejs.org)
[![Tests: 490/490](https://img.shields.io/badge/tests-490%2F490-brightgreen.svg)](bridge/test)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-success.svg)](bridge/package.json)
[![Platform: Windows 11](https://img.shields.io/badge/platform-Windows%2011-tested-informational.svg)](#常见问题)

![pi-shell：单列会话流（亮色）](docs/screenshots/desktop-light.png)

## 截图

| 单列 · 亮色 | 单列 · 暗色 |
|:---:|:---:|
| ![单列亮色](docs/screenshots/desktop-light.png) | ![单列暗色](docs/screenshots/desktop-dark.png) |

| 命令面板（原生 26 条） | 扩展选择卡（12 项） | 通知浮层（3 条） |
|:---:|:---:|:---:|
| ![命令面板](docs/screenshots/command-palette.png) | ![扩展选择卡](docs/screenshots/ext-select-12.png) | ![通知浮层](docs/screenshots/toasts.png) |

以上均为**真实运行截图**（由本机夹具会话驱动生成，非设计稿）；视觉规格见 [`docs/DESIGN-SYSTEM.md`](docs/DESIGN-SYSTEM.md)。

## 它解决什么问题

在终端里用 pi 干活，这些时刻最难受：

1. **想接着聊三天前的对话**：终端里 `pi --resume` 能找回历史会话，但要在文本列表里翻、一次进一个，上下文靠向上滚屏回看。pi-shell：侧栏会话列表点击即达，整段对话以树形结构展开，2 秒内看清全貌；点「接管」，约 3 秒后就能继续发消息。
2. **人一走任务就断**：终端窗口关了、断网了，正在跑的回合就没了。pi-shell：切走或关掉标签页，**正在跑的回合继续执行**，回来时未落盘的输出自动补齐。
3. **一次只能盯一件事**：终端一个窗口一个任务，排队等。pi-shell：一页单列或双列并行 + 多标签页，每个会话独立引擎，同时跑互不阻塞。
4. **出门在外抓瞎**：想看 AI 跑到哪了，但电脑不在手边。pi-shell + Tailscale：手机浏览器直连家里电脑（走 tailnet 加密通道，不出公网）。
5. **大会话变成文字瀑布**：几千条消息的会话在终端里没法导航。pi-shell：树形视图定位到任意分支；每轮的「变更面板」直接看这轮改了哪些文件。

## 为什么值得试

- **clone 即用**：桥是纯 Node ESM——没有 `node_modules`、没有框架、没有构建步骤；前端是原生 ESM 网页——没有打包器、没有 CDN、零远程资源。
- **默认不出本机**：只监听 `127.0.0.1`；要绑 `0.0.0.0` 直接拒绝启动。手机访问走 Tailscale 双栈（同一端口同时监听 `127.0.0.1` + `100.x`，只走 tailnet 加密通道）。
- **真正的多列 / 多标签页并行**：
  - **多列**：一个页面单列或双列（最多 2 列），每列一个独立会话、独立引擎，可同时生成互不打断；
  - **多标签页**：还可以再开标签页，**各页布局独立、互不干扰**——2 列只是单页布局上限，不是总量上限；
  - **共享引擎池**：所有标签页的所有列共享一个引擎池，默认上限 4 个并发引擎；机器性能好可以调大——设置环境变量 `PI_SHELL_MAX_ENGINES=8` 再启动即可；
  - **活跃常驻 + 离页 60s 回收**：页面打开期间常驻不回收；关闭标签页且空闲满 60 秒后自动释放内存（后台正在跑的任务等跑完后再计时 60 秒），重开即可立即无缝接管；池满 4/4 时提示去「引擎资源」面板手动释放。
- **断线不丢流**：每列一条 SSE 事件流，断线自动重试、按序号回放未落盘的尾巴；重启桥后也能自动接回上次的会话（含模型与思考级别），接不回来会明确提示并拦住发送。
- **卸载 = 删目录**：不修改 `~/.pi/agent`（pi 自身运行期写入的 `settings.json` / `models-store.json` / `state/` / `sessions/` / `logs/` 除外）。

## 先认识 pi

pi-shell 是壳，先有 pi。**[pi](https://pi.dev)**（npm 包 [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)，源码 [earendil-works/pi](https://github.com/earendil-works/pi)，MIT 协议）是一个跑在终端里的 AI 编码代理：在任意项目目录运行 `pi`，模型就能读代码、改文件、执行命令；还支持 extensions / skills / themes 自定义。

pi-shell 与 pi 的关系——**同一份 `~/.pi/agent`**（配置、扩展、技能、模型、会话全部复用）：

```
浏览器 (http://127.0.0.1:7788)
   │  HTTP 命令          GET /api/events (SSE 事件流)
   ▼
bridge（Node ESM，零依赖）
   │  stdin/stdout JSONL
   ▼
pi --mode rpc           ← 使用你的 ~/.pi/agent（扩展/技能/模型/会话）
```

**为什么必须先装好 pi**：pi-shell 只做「浏览器 ↔ pi」之间的翻译层，不内置也不代装引擎。pi 没装好，pi-shell 无从工作。

## 安装（从零到浏览器可用，每步带验证）

### Step 0 · 检查 Node.js

```bash
node -v
```

版本 ≥ **22.19** 即可。没有 Node？去 <https://nodejs.org> 安装（pi 的官方安装器在需要时也可以代装 Node）。

> 本仓库只发布运行时（`bridge/`、`web/`、启动脚本）与单测。开发期的端到端套件与证据脚本不上公仓——`bridge/test/` 下的单测是自带的，`cd bridge && npm test` 可复跑。

### Step 1 · 安装 pi

macOS / Linux：

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

Windows（PowerShell）：

```powershell
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

或者任一平台（已有 Node 时）：

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

之后升级 pi 用 `pi update`。详见 <https://pi.dev>。

✓ **验证**：在任意目录运行 `pi`，能进入 pi 的交互界面。

### Step 2 · 配置模型

进入 pi 后输入 `/login`：选择内置 provider 一键连接，或填入你自己的 API key。

✓ **验证**：在 pi 里发一句话（比如打个招呼），能得到模型回复。

### Step 3 · 启动 pi-shell

```bash
git clone https://github.com/NNurphy/pi-shell
cd pi-shell
node bridge/src/index.mjs
```

浏览器打开 <http://127.0.0.1:7788>。

✓ **验证**：页面加载后，侧栏列出你 pi 的会话（按项目分组）。

**Windows 一键方式（推荐）**：进入 clone 目录后双击或运行启动脚本：

```powershell
scripts\start-pi-shell.cmd
```

- 保留一个启动窗口，可看实时日志与 Tailscale 提示行；**关窗即全部停止**；
- 启动约 3 秒后自动打开浏览器；
- 桥崩溃自动重启（1s / 2s / 4s 退避，5 分钟内最多 3 次）；
- 端口被占用时设置环境变量 `PI_SHELL_PORT`（如 `7790`）再启动。

**重启**：关掉启动窗口 / `Ctrl+C` 后重新启动即可；Windows 也可以运行 `scripts\restart-pi-shell.cmd`（会连守护窗口一起换掉）。

## 手机访问（Tailscale）

前提：本机与手机都安装 [Tailscale](https://tailscale.com) 并用**同一账号**登录。

- **路径 A（推荐）**：用 `scripts\start-pi-shell.cmd` 启动——脚本检测到本机在 tailnet 上就自动双栈监听（`127.0.0.1` + `100.x` 同端口）。手机浏览器打开启动窗口里 `mobile over Tailscale:` 提示的地址即可。
- **路径 B（任意平台 / 排查）**：跑 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tailscale-setup.ps1`——默认只读（dry-run），打印本机 tailnet 地址与排查清单；确认需要时加 `-Apply` 才会添加防火墙入站规则（仅放行 `100.64.0.0/10` 到桥端口，可一键回滚）。

**安全边界**：手机流量只走 tailnet 加密通道，不出公网；pi-shell 默认只绑 `127.0.0.1`，`0.0.0.0` 监听被直接拒绝（除非显式设置 `PI_SHELL_ALLOW_LAN=1`）。

## 本版要点（1.5.1）

- **顶栏「引擎 N/4」点击管理与满池引导**：点击顶栏「引擎 N/4」直接展开下拉浮层，已关闭标签页且闲置的引擎排在最前、支持一键清理；4/4 满池再开新会话时弹窗引导「释放并继续」，释放后立即重认领、不再干等。
- **ile:/// 链接短标签与预览/复制**：自动解码 %20 与保留 #L... 行号收成文件名短标签（悬停显示完整本地路径）；点击工作区内文件直接在右侧面板预览，工作区外则自动复制本地路径。
- **Windows 任务运行防休眠（允许熄屏锁屏）**：池内有引擎正在生成或启动时自动阻止系统休眠（不传 ES_DISPLAY_REQUIRED，屏幕照常可熄灭与锁屏），空闲后去抖释放、零残留进程；顶栏悬停与托盘提示同步显示状态，可用 PI_SHELL_WAKE_LOCK=0 关闭。
- **/reload 结果卡可关闭并自动消失**：所有命令结果卡右上角新增 × 关闭按钮；/reload 重启结果卡约 6 秒后自动收起（悬停暂停倒计时）。

### 1.5.0 核心能力

- **pi 原生 26 条命令可用**：输入 `/` 后命令面板顶部是「内置命令」组，行尾标「直通 / 壳内 / 重启生效 / 需外部 / 不移植」，25/26 可执行；`/llama` 不移植并给出终端入口。
- **通知浮层 v2**：贴在你输入框上方，`×` / 点卡片 / `Esc` 三路关闭，不再压住发送按钮；同屏最多 3 条，多的排队。
- **扩展交互 v2**：选择 / 确认 / 输入 / 编辑器改成列内卡片；选项 >6 自动出过滤框，`1–9` 直选；同时来两个请求会排队。
- **消息重发 / 编辑**：鼠标移到自己的消息上出现两个按钮；编辑更早的一条会从那条重新分叉（旧分支留在树里）。
- **引擎默认不自动回收**：池满 4/4 不淘汰，提示去「资源」面板释放。**`⟳` 只重读磁盘、不重启引擎**；真正用到「未加载」的模型时才问一次是否重启这一列。
- **新建会话失败可见**：目录不存在 / 无权限 / 正在跑 / 引擎启动中分别提示，并提供「重试」「复制诊断」。

## 上手要点（先知道，少踩坑）

- **多列与后台**：顶栏点「双列」开列（列最多 2、引擎默认最多 4）。**切走窗口或关掉标签页不会中止**正在跑的回合——回来接着看，未落盘的输出自动补齐。
- **多开标签页是受支持的用法**：2 列只是单页布局上限——再开（或复制）一个标签页就是一套独立布局，互不干扰；需要更多并发引擎时，启动前设 `PI_SHELL_MAX_ENGINES=<数>`（默认 4）。
- **能看 ≠ 能发**：打开一个会话，先读文件渲染（≤2 秒、零副作用）；点「接管」后才能发送（约 3 秒，因为 pi 每次切换会话要重启 MCP）。
- **不要和终端同开同一个会话**：pi 没有会话锁，pi-shell 检测不到，只能提示 + 备份（见 `docs/03-design.md` §9）。
- **脚本方式启动请忽略 stdio**：桥的日志只在 TTY 上镜像到 stderr；用管道接管 stdio 又不消费，会卡死（H-15）。

## 常用命令

```bash
cd bridge && npm test                  # 单测：459/459（纯夹具会话与临时目录）
node scripts/rotate-logs.mjs --dry-run # 查看日志占用（去掉 --dry-run 才落盘）
```

## 常见问题

<details>
<summary><b>端口被占了（7788）</b></summary>

启动前把环境变量 <code>PI_SHELL_PORT</code> 设成别的端口（如 7790）再启动；<code>scripts\start-pi-shell.cmd</code> 同样识别该变量。

</details>

<details>
<summary><b>一页最多 2 列，引擎却默认 4 个，数字对不上？</b></summary>

对得上——单页双列 × 多标签页 → 同时活跃的会话数，由引擎池上限决定（默认 4，可通过 <code>PI_SHELL_MAX_ENGINES</code> 调大）。引擎默认常驻；觉得占内存就去 <code>⋯</code> →「资源」面板点「释放」。

</details>

<details>
<summary><b>打开超大历史会话，一直「接管中」最后超时</b></summary>

从 v1.2.0 起，打开 / 接管 / 断线恢复都直接读会话文件，会话多大都不影响接管速度（十几 MB 的老会话也在百毫秒级接上）。升级后仍卡在「接管中」的，先看桥日志有没有 <code>pi_line_skipped reason=overlong</code>：这只剩「单行超过 32MiB」一种可能，启动前设 <code>PI_SHELL_MAX_LINE_BYTES</code>（字节数，如 <code>67108864</code> = 64MiB）再启动即可。

</details>

<details>
<summary><b>斜杠面板选中之后，为什么消息没发出去？</b></summary>

有意为之：选中只是把 <code>/命令名 </code> 插进输入框（光标停在名字后面），方便你先补参数、确认无误再发。补完参数按 <code>Ctrl+Enter</code> 发送；不想发了按 <code>Esc</code> 关面板，已输入的文字不会丢。

</details>

<details>
<summary><b>点 ⟳ 会不会打断正在跑的回答？</b></summary>

不会。`⟳` 只重读磁盘上的模型清单，**不重启引擎**，正在跑的回合不受影响。真正用到某个「未加载」的模型、且引擎回 `model not found` 时，才会问一次是否重启这一列。

</details>

<details>
<summary><b>如何更新 pi-shell</b></summary>

在 clone 目录里 <code>git pull</code>，然后重启桥（关掉启动窗口 / <code>Ctrl+C</code> 后重新启动）并刷新浏览器。桥无状态，升级即换新。

</details>

<details>
<summary><b>如何卸载</b></summary>

停掉桥（关窗口 / <code>Ctrl+C</code> / 结束 node 进程），然后删除整个 clone 目录。<code>~/.pi/agent</code> 属于 pi，不受影响。

</details>

<details>
<summary><b>支持什么平台</b></summary>

开发与实测环境为 Windows 11 + Node 24；桥与前端均为跨平台的纯 Node / 浏览器代码。手机访问与文件夹选择等便利功能主要面向 Windows。

</details>

## 文档地图

| 我想… | 去哪 |
|---|---|
| **会用**（界面/快捷键/常见问题） | [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md) |
| **知道它怎么设计**（三层/端点/不变量） | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| **排障 / 发布 / 回滚** | [`docs/RUNBOOK.md`](docs/RUNBOOK.md) |
| **这个版本有什么** | [`CHANGELOG.md`](CHANGELOG.md)、[`RELEASE-NOTES.md`](RELEASE-NOTES.md)、[`docs/WHATS-NEW.md`](docs/WHATS-NEW.md) |
| **视觉系统** | [`docs/DESIGN-SYSTEM.md`](docs/DESIGN-SYSTEM.md) |
| **契约与实测事实** | [`docs/03-design.md`](docs/03-design.md) |
| **断言“真跑过”** | [`bridge/test/`](bridge/test)（单测全部用夹具会话，`cd bridge && npm test` 应 **459/459**） |
| **坏了怎么退** | 停进程 → 删 clone 目录 → 重新 `git clone` → `cd bridge && npm test`（应 459/459） |

## 反馈

- pi-shell 自身的问题（界面、桥、文档）：欢迎提 Issue → <https://github.com/NNurphy/pi-shell/issues>
- pi 引擎本身的问题（模型行为、RPC 协议、安装）：请到上游 <https://github.com/earendil-works/pi>

## License

MIT · Copyright (c) 2026 NNurphy · 见 [LICENSE](LICENSE)
