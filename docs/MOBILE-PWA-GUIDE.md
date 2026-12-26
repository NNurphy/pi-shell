# pi-shell 手机端无地址栏 App（PWA）与消息推送指南

把 **pi-shell** 安装到 Android 手机主屏幕，像原生 App 一样全屏打开、自动直达会话，并在长任务完成或等待确认时收到实时推送提醒。

> **安全提醒**：pi-shell 本身没有账号登录，**网络边界就是访问边界**。推荐优先使用 **Tailscale Serve**，仅对你自己的设备加密开放。

---

## 1. 为什么手机浏览器默认会带地址栏？

Android 上的 Chrome / Edge 有严格的安全规则：**只有同时满足以下条件，网站才能安装为无地址栏的独立 App（Standalone PWA）**：

1. **受信任的 HTTPS 地址**（浏览器认可的有效证书）；
2. **Web App Manifest**（应用名称、图标、`display: standalone` 等清单信息，pi-shell 已内置）；
3. **Service Worker**（满足安装校验并处理离线兜底，pi-shell 已内置，且不拦截 `/api/` 与实时流）。

因此，直接访问 `http://100.x.y.z:7788` 这类明文 HTTP 地址时，手机浏览器点「添加到主屏幕」只会生成一个**带地址栏的网页书签**。把同一端口套上合法的 HTTPS 后，即可直接安装为全屏独立 App。

---

## 2. 推荐方案（零成本 · 3 分钟）：Tailscale Serve

如果你已经通过 Tailscale 在手机上访问电脑，用 **Tailscale Serve** 即可零配置获取受信任的 HTTPS 证书，无需购买域名、无需开放公网端口。

### 第 1 步：在 Tailscale 网页管理后台开启 MagicDNS 和 HTTPS 证书

1. 在浏览器登录 Tailscale **网页管理后台**：`https://login.tailscale.com/admin/dns`（**注意：这两个开关不在手机或电脑的 Tailscale 客户端软件内，必须在网页端设置**）；
2. 开启 **MagicDNS**；
3. 向下找到 **HTTPS Certificates**，点击 **Enable HTTPS**。

### 第 2 步：在电脑上开启 Tailscale Serve 转发

在运行 pi-shell 的电脑终端执行：

```bash
tailscale serve --bg 7788
```

确认运行状态：

```bash
tailscale serve status
```

输出中会出现类似下面的地址（仅你的 tailnet 内设备可访问）：

```text
https://<your-machine>.<your-tailnet>.ts.net (tailnet only)
|-- / proxy http://127.0.0.1:7788
```

> **随时关闭**：执行 `tailscale serve --https=443 off` 即可撤回转发，不影响本机 `http://127.0.0.1:7788`。

### 第 3 步：在 Android Chrome / Edge 安装为独立 App

> **浏览器提醒**：vivo、小米、OPPO、华为自带浏览器及夸克等国产系统内置浏览器，通常**不支持**无框独立 PWA 安装（也不会触发 `beforeinstallprompt` 安装按钮）。请务必使用 **Android Chrome** 或 **Microsoft Edge** 打开 HTTPS 地址完成安装。

1. 确保手机 Tailscale 已连接且与电脑处于同一个账号/网络；
2. 在 Android 的 **Chrome** 或 **Microsoft Edge** 中打开 `https://<your-machine>.<your-tailnet>.ts.net`；
3. 任选一种方式安装：
   - **应用内入口**：手机端轻点顶部栏标题（`新会话` / 当前会话标题）→ **「手机 / PWA」**，或点右上角 **工作区** 图标 → **「偏好设置 → 手机端 / PWA」**，再点「安装到主屏幕」；
   - **浏览器菜单**：点击浏览器右上角 `⋮` → **「安装应用 / Install app」**（部分版本显示为「添加到主屏幕」并在弹窗中提示安装为应用）。

安装完成后，桌面会出现独立的 **π pi-shell** 图标，打开即无地址栏全屏工作台；电脑端更新后直接重开或刷新即可生效，不会被旧缓存卡住。

---

## 3. 备选方案（不使用 Tailscale 的用户）

如果你不使用 Tailscale，也可以任选以下方式为本机 `http://127.0.0.1:7788` 提供受信任 HTTPS：

- **Caddy（自动 HTTPS 反向代理）**：如果你有自己的域名并能解析到主机，在 `Caddyfile` 中配置反代到 `127.0.0.1:7788`（Caddy 会自动申请与续期 TLS 证书），同时强烈建议加上访问认证或仅限内网网段。
- **Cloudflare Tunnel**：安装 `cloudflared` 后可快速启动临时 HTTPS 隧道用于测试：
  ```bash
  cloudflared tunnel --url http://127.0.0.1:7788
  ```
  > 临时隧道域名会随重启变化，且公网可达；正式长期使用请配置固定域名并务必在前面启用 **Cloudflare Access** 等身份验证。

---

## 4. 配置单向 Webhook 推送提醒

长任务在电脑上后台运行时，不必一直盯着屏幕。配置单向 Webhook 后，pi-shell 会在 **长任务完成** 或 **等待人工确认（扩展交互）** 时向你的手机推送提醒。

### 配置步骤

1. 在工作台打开 **「工作区 → 偏好设置 → 消息推送」**；
2. 选择推送渠道并填入你自己的 Webhook 地址：
   - **企业微信（群机器人）**：填写企业微信群机器人 Webhook 地址（形如 `https://<webhook-host>/...`）；
   - **飞书（自定义机器人）**：填写飞书群自定义机器人 Webhook 地址；
   - **钉钉（自定义机器人）**：填写钉钉群自定义机器人 Webhook 地址；
   - **Bark**：填写你的 Bark 推送地址；
   - **通用 JSON Webhook**：填写任意接受 JSON POST 的接收端地址（如自建通知网关 / ntfy 代理等）。
3. 填写 **「外部访问地址（Public Base URL）」**：
   - 填入手机可访问的 HTTPS 地址，例如 `https://<your-machine>.<your-tailnet>.ts.net`；
   - 填写后，推送消息会附带对应会话的深链接，**在手机上点通知即可直接跳进那个会话**（若已安装 PWA，会直接唤起对应体验）。
4. 先点击 **「发送测试」**，确认手机收到测试提醒后，再点击保存。

> **安全与隐私**：Webhook 地址通常包含密钥 Token，请勿提交到公开仓库或发给他人；推送内容仅包含必要的事件摘要与会话跳转信息。

---

## 5. 手机端高效推进长任务技巧

- **全屏草稿纸**：在手机上口述或写长指令时，可展开全屏草稿纸，支持 **语音输入 + 二次编辑 + 上文速览**，并自动保存草稿防意外丢失，确认满意后再发出。
- **长对话快速跳轮**：对话太长时使用快速跳轮导航一键跳到任意一轮提问（手机与桌面双端可用；桌面端还支持快捷键 **`Alt+↑` / `Alt+↓`**）。
- **文件格式智能查看**：在工作区文件预览中，针对不同文件自动适配最顺手的查看方式：
  - **HTML 文件**：支持原生浏览器渲染查看效果；
  - **代码 / 文本**：提供一键软换行开关，窄屏阅读长行更轻松；
  - **二进制文件**（如图片、PDF、压缩包等）：支持直接下载到手机本地打开。

---

## 6. 常见问题

| 现象 | 排查方式 |
|---|---|
| 菜单没有「安装应用」或「安装到主屏幕」按钮灰色 | 确认使用的是 **Android Chrome** 或 **Microsoft Edge**（vivo/小米/OPPO/华为自带浏览器与夸克等通常不支持无框 PWA 安装），且访问的是 `https://...` 地址 |
| 安装后仍显示浏览器地址栏 | 确认是通过 `https://...` 访问而非 `http://100.x.y.z:7788`；卸载旧书签后在 **Chrome / Edge** 中用 HTTPS 地址重新安装 |
| 在 Tailscale 客户端里找不到 MagicDNS / HTTPS 开关 | 这两个开关**不在**手机/电脑客户端软件内，请在浏览器打开 `https://login.tailscale.com/admin/dns` 网页管理后台开启 |
| `tailscale serve` 报证书未启用 | 回到 Tailscale 网页管理后台 `https://login.tailscale.com/admin/dns`，确认 MagicDNS 与底部 **HTTPS Certificates → Enable HTTPS** 均已开启 |
| 手机上找不到「手机端 / PWA」设置入口 | 轻点顶部栏标题（`新会话` / 会话标题）→ **「手机 / PWA」**，或点右上角工作区图标 → **「偏好设置 → 手机端 / PWA」** |
| 打开 PWA 显示「后台服务暂时不可达」 | 确认电脑未关机、pi-shell 正在运行、手机与电脑的 Tailscale 均在线，然后点击页面上的「重新加载」 |
| 收不到推送通知 | 在「工作区 → 偏好设置 → 消息推送」点击「发送测试」排查地址与网络；企业微信/飞书/钉钉机器人需确认未开启拦截关键词限制 |
| 点通知打开的链接连不上 | 检查「外部访问地址（Public Base URL）」是否填成了 `127.0.0.1`（应填手机能访问的 `https://<your-machine>.<your-tailnet>.ts.net`） |
