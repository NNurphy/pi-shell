# RUNBOOK · 运行 / 排障 / 升级 / 回滚

> 适用范围：pi-shell **v1.5.1**（对外版本号）· Windows 11 + Node 24 + 官方 pi 1.9.1
> 最后更新：2026-12-14
> 维护者：pi-shell maintainers
>
> 本文只写公仓运行时（`bridge/`、`web/`、`scripts/`）能直接执行的内容。开发期的端到端套件与证据脚本不随公仓发布。

---

## 1. 日常命令与耗时

| 目的 | 命令（clone 目录执行） | 耗时（实测） |
|---|---|---|
| 启动（控制台） | `node bridge/src/index.mjs`，浏览器开 `http://127.0.0.1:7788` | 1–2s 就绪 |
| 启动（Windows 守护） | `scripts\start-pi-shell.cmd`（崩溃自愈 1s/2s/4s，5 分钟最多 3 次） | 1–2s 就绪 |
| 完全重启（Windows） | `scripts\restart-pi-shell.cmd`（连守护窗口一起换掉） | 3–8s |
| 单元测试 | `cd bridge && npm test` | < 60s（**449 例**，纯夹具） |
| 日志占用检查 | `node scripts/rotate-logs.mjs --dry-run` | < 1s |
| 日志整理 | `node scripts/rotate-logs.mjs`（默认 5MB × 保留 5 份） | < 1s |
| 手机访问自检 | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tailscale-setup.ps1` | < 5s（只读） |

> 长时任务（2 小时稳定性等）属于开发期工具，不随公仓发布。

---

## 2. 排障（每条 ≤3 步）

### 2.1 页面打不开 / 端口被占

1. 确认桥在跑：`http://127.0.0.1:7788/api/health` 应返回 JSON。
2. 端口冲突：启动前设 `PI_SHELL_PORT=7790`（`scripts\start-pi-shell.cmd` 同样识别）。
3. 仍失败：看 `logs\launcher.log` 与 `logs\bridge.log` 的最后 50 行。

### 2.2 页面开了，但会话列表空 / 引擎一直「启动中」

1. 确认 `pi` 能单独运行，且 `~/.pi/agent` 已登录（`pi` → `/login`）。
2. 看顶栏是否显示「引擎启动中…」：慢启动最长等 2 分钟（`PI_SHELL_HANDSHAKE_DEADLINE_MS`）。
3. 仍失败：看 `logs\bridge.log` 的 `pi_handshake_failed` / `engine_start_failed` 行。

### 2.3 模型列表空 / 缺模型

1. 模型清单来源是磁盘（`~/.pi/agent/models-store.json` + `models.json`）∩ 凭据（`auth.json` / `credentials.env`）。
2. 在 pi 里 `/login` 配好 provider，再点页面上的 `⟳`（只重读磁盘，不重启引擎）。
3. 行尾标「未加载」表示磁盘有、当前引擎没加载；真正使用时才会问一次是否重启这一列。

### 2.4 超大历史会话一直「接管中」

1. 从 v1.2.0 起接管直接读会话文件，会话大小不影响速度。
2. 若桥日志有 `pi_line_skipped reason=overlong`：单行超过 32MiB；启动前设 `PI_SHELL_MAX_LINE_BYTES=67108864`（64MiB）再试。
3. 仍失败：确认会话文件未被其它进程写坏；备份后可在终端 `pi --resume` 验证文件本身。

### 2.5 手机打不开

1. 本机与手机登录同一 Tailscale 账号；`tailscale ip -4` 有 `100.x`。
2. 用 `scripts\start-pi-shell.cmd` 启动（自动双栈），手机开启动窗口里 `mobile over Tailscale:` 的地址。
3. 仍失败：跑 `scripts\tailscale-setup.ps1` 看检查清单；必要时 `-Apply` 添加防火墙规则（只放行 `100.64.0.0/10`）。

### 2.6 桥反复崩溃

1. 看 `logs\launcher.log` 的 `bridge exit rc=... crash` 行。
2. 常见原因：Node 版本过低（要求 ≥ 22.19）、`PI_SHELL_PORT` 被占用、`bridge/src` 文件不完整（重新 `git clone`）。
3. 自愈放弃（5 分钟内 4 次）后不会无限重启；修好原因再手动启动。

---

## 3. 日志与磁盘

- 日志目录：clone 目录下 `logs/`；默认单文件上限 5MB、保留 5 份历史。
- 可调环境变量：`PI_SHELL_LOG_MAX_MB`、`PI_SHELL_LOG_KEEP`、`PI_SHELL_LOG_DIR`。
- 手动整理：`node scripts/rotate-logs.mjs --dry-run` 先看，再去掉 `--dry-run` 落盘。
- 会话文件属于 pi（`~/.pi/agent/sessions/`），pi-shell 只读；「重定位」是唯一显式写操作（只改 header 的 `cwd`，迁移前有备份）。

---

## 4. 升级

1. 停桥（关窗口 / `Ctrl+C` / 结束 node 进程）。
2. 在 clone 目录 `git pull`。
3. 重新启动；浏览器刷新一次。
4. 升级后跑一次 `cd bridge && npm test`（应 449/449）。

桥无状态；`~/.pi/agent` 不动。升级 pi 本身用 `pi update`。

---

## 5. 回滚

1. 停桥（关窗口 / `Ctrl+C`；Windows 可按端口/PID 结束进程）。
2. 删除当前 clone 目录，重新 clone 上一个可用 tag：

   ```bash
   git clone --branch <上一个可用 tag> https://github.com/NNurphy/pi-shell
   ```

3. `cd bridge && npm test`（应 449/449）。
4. 重新启动；浏览器刷新。
5. `~/.pi/agent` 无需恢复（pi-shell 不写；pi 自身写 `settings.json` / `models-store.json` / `state/` / `sessions/` / `logs/`）。

---

## 6. 手机访问（Tailscale）

> 目标：在手机上打开本机这台 PC 上跑的 pi-shell。

1. 本机与手机都装 [Tailscale](https://tailscale.com) 并用同一账号登录。
2. 本机能跑 `tailscale status`，`tailscale ip -4` 有 `100.x` 地址。
3. 用 `scripts\start-pi-shell.cmd` 启动：检测到 tailnet 就自动双栈监听（`127.0.0.1` + `100.x` 同端口）。
4. 手机浏览器打开 `http://<100.x 地址>:7788`。
5. 想关闭自动绑定：启动前 `set PI_SHELL_NO_TAILSCALE=1`；外露只走 tailnet，不开公网、不做端口转发、不绑 `0.0.0.0`。

---

## 7. MCP 按需

- 引擎默认带 `--no-mcp` 启动（单引擎整棵树约 90MB）。
- 页面 `⋯` → MCP 面板按列勾选；勾选后该列引擎用临时 agentDir shim 只挂选中的 server。
- 配置文件：`~/.pi/agent/pi-shell-mcp.json`，支持 `{default: [], rules: [{cwd, servers}]}`；按 cwd 通配匹配，首条命中优先。
- 某个项目勾选过的名单会按项目记住（sidecar `<agentDir>/pi-shell-mcp-projects.json`）；优先级：本次勾选 > 项目记忆 > `rules` > `default`。

---

## 8. 安全边界

- 默认只监听 `127.0.0.1`；`0.0.0.0` 拒绝启动（除非 `PI_SHELL_ALLOW_LAN=1`）。
- 无账号体系；Tailscale 模式下 tailnet 即边界。
- 日志只记动作（方法 / 路径 / 状态 / 耗时 / 事件名），不记消息正文，并对 API key / token 类值做兜底脱敏。
- 文件树与预览限制在项目目录内；越界与符号链接返回 403。
- git 只读（不写 `index.lock`）。
