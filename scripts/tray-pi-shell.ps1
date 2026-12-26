<#
  pi-shell · 托盘程序（v1.5.4 · PLAN §2 #43 卡 2；#71 恢复交互重做）
  ------------------------------------------------------------------
  双击桌面快捷方式（pi-shell.lnk 指向本脚本）后：
    - 无常驻终端窗口（自隐藏宿主控制台；supervisor cmd 以 Hidden 拉起）
    - 右下角托盘 LOGO（web\icons\pi-shell.ico，随系统浅/深色主题切换）
    - tooltip 实时显示引擎数（GET /api/health 轻量只读轮询，2.5s，零子进程）
    - 右键菜单：引擎数信息项 / 打开页面 / 重启 / 停止

  #71（2026-12-11 睡眠恢复事故）三条硬口径：
    1. **UI 线程零阻塞**：健康轮询搬进后台 runspace（1s 超时的 HTTP + 写日志都在后台线程），
       WinForms 定时器只读一个 Synchronized 哈希表更新图标文本。桥卡死时菜单照样秒开。
    2. **重启/停止不在托盘进程里执行**：菜单点「重启 / 停止」与命令行 `-Action …` 都是
       `Start-Process powershell -File <本脚本> -Action …` 后**立即返回**并给「重启中…」反馈；
       托盘进程里再没有同步 WaitHealthy。
    3. **桥卡死/不存在也能重启**：worker = 端口 owner → 父链 `taskkill /T /F` → 等端口释放
       → 拉起 scripts/start-pi-shell.cmd → 等健康（-HealthTimeoutSec）→ 结果写回信号文件，
       托盘弹气泡。全程托盘可用，第二次点「重启」不会排队死锁（有 worker 锁 + 立即返回）。

  停止口径（与 scripts/restart-pi-shell.ps1 同源）：
    health → pi pid → 父链（pi → node(bridge) → cmd(supervisor)）→ taskkill /T /F。
    引擎尚未 spawn（pid=null）的窗口期，用「端口 LISTENING owner → 父链」兜底，
    保证停止无残留。只杀 node 会被自愈循环 1 秒内拉起，必须连 cmd 树一起结束。

  单实例：
    - 已有托盘进程（命名 Mutex Global\pi-shell-tray-<port>）→ 第二个直接干净退出；
    - 端口已活（别人先起的桥）→ 不起第二个 cmd，托盘转监控态并打开页面。

  信号文件（logs\tray.signal，格式 `name|epoch|arg`，30s 外视为陈旧）：
    restart         —— worker 开工（托盘据此显示「重启中…」）
    restart-result  —— arg = `ok:<ms>` / `fail:<ms>`（托盘据此弹气泡结果）
    stop            —— 停止（托盘据此退出；杀树由 worker 负责）

  崩溃自愈保留在 start-pi-shell.cmd 的 1s/2s/4s 循环里（隐藏窗口运行），
  give-up（cmd 退出且桥不可达）→ 托盘气泡提示一次，托盘本身继续存活。

  零第三方依赖：PowerShell 5.1 + WinForms NotifyIcon（Windows 专属，其他平台不涉及）。
  控制台调试入口保留：scripts\start-pi-shell.cmd。

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tray-pi-shell.ps1            # 托盘模式
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tray-pi-shell.ps1 -Port 7788
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tray-pi-shell.ps1 -Action restart
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tray-pi-shell.ps1 -Action stop
  环境变量（透传给 supervisor cmd → 桥）：PI_SHELL_PORT / PI_SHELL_SESSIONS_DIR /
    PI_SHELL_NO_BROWSER / PI_SHELL_MAX_ENGINES 等，含义同 start-pi-shell.cmd。
#>
#requires -Version 5.1
param(
  [ValidateRange(1, 65535)]
  [int]$Port = 7788,
  [ValidateSet('menu', 'restart', 'stop')]
  [string]$Action = 'menu',
  # 动作 worker 等桥健康的上限（秒）。真机挂重扩展（启动期联网）时握手要 13–19s，别设太小。
  [ValidateRange(5, 300)]
  [int]$HealthTimeoutSec = 30
)

$ErrorActionPreference = 'Stop'

# ---------- 0. 位置与常量 ----------
$RepoRoot = Split-Path -Parent $PSScriptRoot
$LogDir = Join-Path $RepoRoot 'logs'
$LogFile = Join-Path $LogDir 'tray.log'
$SignalFile = Join-Path $LogDir 'tray.signal'
$SelfPath = $PSCommandPath
$MutexName = "Global\pi-shell-tray-$Port"
$IconLight = Join-Path $RepoRoot 'web\icons\pi-shell.ico'
$IconDark = Join-Path $RepoRoot 'web\icons\pi-shell-on-dark.ico'
$SignalFreshMs = 30000

if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Path $LogDir | Out-Null }

# ---------- 1. 日志（ASCII 行；>5MB 时轮转保留一份 .old，防长期采样写爆盘） ----------
function Log([string]$msg) {
  try {
    if ((Test-Path -LiteralPath $LogFile) -and ((Get-Item -LiteralPath $LogFile).Length -gt 5MB)) {
      Move-Item -LiteralPath $LogFile -Destination "$LogFile.old" -Force
    }
    $ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    Add-Content -LiteralPath $LogFile -Value "$ts | $msg" -Encoding ASCII
  } catch { }
}

# 写信号（给常驻托盘做 UI 反馈用；不参与「谁执行动作」的决策 —— 动作永远在独立 worker 里跑）
function Write-Signal([string]$name, [string]$arg = '') {
  try {
    $epoch = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    Set-Content -LiteralPath $SignalFile -Value "$name|$epoch|$arg" -Encoding ASCII
  } catch { Log "signal write failed: $($_.Exception.Message)" }
}

# ---------- 2. 桥探活 / 端口探测（**只在后台线程或 worker 里调用**，绝不进 UI 线程） ----------
function Get-HealthBody {
  try { return (Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 "http://127.0.0.1:$Port/api/health").Content } catch { return $null }
}

# 端口上有没有 LISTENING（TCP connect 成功即算「有人在听」）。超时 300ms，不阻塞
function Test-PortOpen {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(300)) { return $false }
    $client.EndConnect($iar)
    return $true
  } catch { return $false } finally { try { $client.Close() } catch { } }
}

function Wait-Healthy([int]$seconds = 30) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (Get-HealthBody) { return $true }
    Start-Sleep -Milliseconds 300
  }
  return $false
}

function Open-Page {
  if ($env:PI_SHELL_NO_BROWSER) { return }
  try { Start-Process "http://127.0.0.1:$Port" } catch { Log "open page failed: $($_.Exception.Message)" }
}

# ---------- 3. 树杀 / 拉起（与 scripts/restart-pi-shell.ps1 同口径） ----------
# 主路径：health.pid(pi 引擎) → node(bridge/index.mjs) → cmd(supervisor) → taskkill /T /F
# 兜底：引擎未就绪（pid=null）/ 桥卡死不答 health 时，按「端口 LISTENING owner」走父链，保证无残留。
function Get-TreeRootPid {
  $body = Get-HealthBody
  if ($body) {
    $piPid = ([regex]::Match($body, '"pid"\s*:\s*(\d+)')).Groups[1].Value
    if ($piPid) {
      $pi = Get-CimInstance Win32_Process -Filter "ProcessId=$piPid" -ErrorAction SilentlyContinue
      if ($pi -and $pi.ParentProcessId) {
        $bridge = Get-CimInstance Win32_Process -Filter "ProcessId=$($pi.ParentProcessId)" -ErrorAction SilentlyContinue
        if ($bridge -and $bridge.CommandLine -match 'index\.mjs') {
          $sup = Get-CimInstance Win32_Process -Filter "ProcessId=$($bridge.ParentProcessId)" -ErrorAction SilentlyContinue
          if ($sup -and $sup.Name -match 'cmd\.exe') {
            return @{ pid = [int]$sup.ProcessId; via = 'health-pid-chain' }
          }
          return @{ pid = [int]$bridge.ProcessId; via = 'bridge-parent' }
        }
      }
    }
  }
  # 兜底：端口 → owner（node 桥 / 卡死的假服务）→ 父链
  try {
    $lines = netstat -ano -p TCP | Select-String ":$Port\s+.*LISTENING"
    foreach ($line in $lines) {
      $parts = ($line.ToString().Trim() -split '\s+')
      $listenPid = [int]$parts[-1]
      if ($listenPid -le 0) { continue }
      $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$listenPid" -ErrorAction SilentlyContinue
      if ($proc -and $proc.Name -match '^node\.exe$') {
        $sup = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)" -ErrorAction SilentlyContinue
        if ($sup -and $sup.Name -match 'cmd\.exe') {
          return @{ pid = [int]$sup.ProcessId; via = 'port-fallback-chain' }
        }
      }
      return @{ pid = $listenPid; via = 'port-fallback' }
    }
  } catch { }
  return $null
}

# taskkill 包装：native 命令的 stderr 在 $ErrorActionPreference='Stop' 下会被当成终止性错误
# （2026-12-11 实测：一条 stderr 就让整个 worker 以 exit 1 死掉）。这里显式降级 + 记原始退出码/输出，
# 失败不装作成功，但也不许把重启流程带崩。
function Invoke-Taskkill([int]$targetPid) {
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'taskkill.exe'
    $psi.Arguments = "/PID $targetPid /T /F"
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $proc = [System.Diagnostics.Process]::Start($psi)
    $text = $proc.StandardOutput.ReadToEnd() + $proc.StandardError.ReadToEnd()
    $null = $proc.WaitForExit(15000)
    $code = $proc.ExitCode
    Log ("taskkill pid={0} rc={1} :: {2}" -f $targetPid, $code, (($text -replace '\s+', ' ').Trim()))
    return $code -eq 0
  } catch {
    Log ("taskkill pid={0} threw: {1}" -f $targetPid, $_.Exception.Message)
    return $false
  }
}

# 按端口 owner → 父链结束整棵树；返回 @{killed=bool; pid=..; via=..}
# 二次确认：自愈循环（start-pi-shell.cmd）会在 1s 内把桥拉回来 —— 一次没打干净就再来一次，
# 否则「停止 / 重启」会留下一个刚被拉起的 listener（2026-12-11 证据 E3 实测到过）。
function Stop-BridgeTree([int]$attempts = 2) {
  for ($a = 1; $a -le $attempts; $a++) {
    $root = Get-TreeRootPid
    if (-not $root) {
      Log 'stop: nothing listening (already stopped)'
      return @{ killed = ($a -gt 1); pid = 0; via = 'none' }
    }
    Log ("stop tree attempt={0} pid={1} via={2}" -f $a, $root.pid, $root.via)
    $ok = Invoke-Taskkill ([int]$root.pid)
    # 等端口真正释放（最多 3s）
    for ($i = 0; $i -lt 15; $i++) {
      if (-not (Test-PortOpen)) { return @{ killed = $ok; pid = [int]$root.pid; via = $root.via } }
      Start-Sleep -Milliseconds 200
    }
    Log "stop: port still open after attempt $a (self-heal loop relaunched?)"
  }
  return @{ killed = $false; pid = 0; via = 'still-open' }
}

function Start-ShellHidden {
  $cmdPath = Join-Path $RepoRoot 'scripts\start-pi-shell.cmd'
  $inner = 'set PI_SHELL_PORT=' + $Port + '&& call "' + $cmdPath + '"'
  return Start-Process -FilePath $env:ComSpec -ArgumentList '/c', $inner -WindowStyle Hidden -PassThru
}

# worker 锁：同一个端口不并发重启（连点两次 / 两个调用方同时来，只有一个真的干活）。
# 用命名 Mutex（与单实例托盘同一个套路）：原子、跨进程、不会留下陈锁文件。
# 为什么不用锁文件：2026-12-11 实测两个 worker 同时抢文件锁会双双「成功」（一个被当陈锁删掉），
# 结果是两个 supervisor 抢同一个端口 → 健康恢复拖到 25s。Mutex 没这个窗口。
function Enter-RestartLock {
  if (-not $script:restartLockMutex) {
    $script:restartLockMutex = New-Object System.Threading.Mutex($false, "Global\pi-shell-restart-$Port")
  }
  try {
    return $script:restartLockMutex.WaitOne(0)
  } catch [System.Threading.AbandonedMutexException] {
    return $true   # 上一个持有者崩了：接手
  } catch {
    Log "restart lock error: $($_.Exception.Message)"
    return $false
  }
}

function Exit-RestartLock {
  try {
    if ($script:restartLockMutex) {
      $script:restartLockMutex.ReleaseMutex()
      $script:restartLockMutex.Dispose()
      $script:restartLockMutex = $null
    }
  } catch { }
}

# ---------- 4. 动作 worker（restart / stop）：**独立进程**里同步执行，托盘进程不参与 ----------
function Invoke-ActionRestart {
  $t0 = Get-Date
  if (-not (Enter-RestartLock)) {
    Log "restart worker skip (another restart in progress) pid=$PID"
    return @{ ok = $false; skipped = $true; ms = 0 }
  }
  try {
    Log "restart worker begin pid=$PID port=$Port"
    Write-Signal 'restart'   # 托盘据此显示「重启中…」（只是 UI 提示，不决定谁执行）
    $killed = Stop-BridgeTree
    # 等端口真正释放（卡死的 listener 也可能有 TIME_WAIT / 子进程残余）：最多 8s
    for ($i = 0; $i -lt 40; $i++) {
      if (-not (Test-PortOpen)) { break }
      Start-Sleep -Milliseconds 200
    }
    if (Test-PortOpen) { Log 'restart warn: port still open after kill (continue anyway)' }
    Start-Sleep -Milliseconds 400
    $proc = Start-ShellHidden
    $cmdPid = if ($proc) { [int]$proc.Id } else { 0 }
    Log "restart launched supervisor cmd pid=$cmdPid"
    if (Wait-Healthy $HealthTimeoutSec) {
      $ms = [int]((Get-Date) - $t0).TotalMilliseconds
      Log "restart ok (health restored) ms=$ms"
      Write-Signal 'restart-result' "ok:$ms"
      Open-Page
      return @{ ok = $true; skipped = $false; ms = $ms; killed = $killed }
    }
    $ms = [int]((Get-Date) - $t0).TotalMilliseconds
    Log "restart failed (health timeout ${HealthTimeoutSec}s) ms=$ms"
    Write-Signal 'restart-result' "fail:$ms"
    return @{ ok = $false; skipped = $false; ms = $ms; killed = $killed }
  } finally {
    Exit-RestartLock
  }
}

function Invoke-ActionStop {
  Write-Signal 'stop'   # 常驻托盘据此自行退出（不需要它执行任何阻塞动作）
  $killed = Stop-BridgeTree
  # 等端口释放（≤6s）
  for ($i = 0; $i -lt 30; $i++) {
    if (-not (Test-PortOpen)) { break }
    Start-Sleep -Milliseconds 200 }
  # 等常驻托盘退出（≤10s）：Mutex 释放即算退出
  for ($i = 0; $i -lt 33; $i++) {
    if (-not (Test-TrayAlive)) { Log 'stop ok (tray exited)'; break }
    Start-Sleep -Milliseconds 300
  }
  Remove-Item -LiteralPath $SignalFile -Force -ErrorAction SilentlyContinue
  return @{ ok = $true; killed = $killed }
}

# ---------- 5. 单实例 Mutex（探测不持有；menu 模式持有到进程退出） ----------
function Test-TrayAlive {
  $m = $null
  try {
    $m = New-Object System.Threading.Mutex($false, $MutexName)
    try {
      $got = $m.WaitOne(0)
      if ($got) { try { $m.ReleaseMutex() } catch { } ; return $false }  # 没人持有 → 托盘不在
      return $true
    } catch { return $false }  # AbandonedMutex：持有者已死
  } finally { if ($m) { $m.Dispose() } }
}

# ---------- 6. `-Action` 分支：本进程就是 worker（托盘/调用者立即拿到退出码，不排队） ----------
if ($Action -ne 'menu') {
  Log "tray action begin: $Action port=$Port pid=$PID"
  try {
    if ($Action -eq 'restart') {
      $r = Invoke-ActionRestart
      if ($r.skipped) { exit 0 }
      if ($r.ok) { exit 0 } else { exit 1 }
    }
    $null = Invoke-ActionStop
    exit 0
  } catch {
    Log "tray action error: $Action — $($_.Exception.Message)"
    exit 1
  }
}

# ---------- 7. menu 模式：常驻托盘 ----------
$script:trayMutex = New-Object System.Threading.Mutex($false, $MutexName)
$ownsMutex = $false
try { $ownsMutex = $script:trayMutex.WaitOne(0) } catch { $ownsMutex = $true }  # abandoned → 接手
if (-not $ownsMutex) {
  Log "tray second-instance exit (mutex held: $MutexName)"
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# 隐藏宿主 powershell 的控制台窗口（任务栏不留按钮；窗口由 .lnk「最小化」规避闪黑框）
try {
  Add-Type -Name Win -Namespace PiShellNative -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);'
  $hwnd = [PiShellNative.Win]::GetConsoleWindow()
  if ($hwnd -ne [IntPtr]::Zero) { [void][PiShellNative.Win]::ShowWindow($hwnd, 0) }
} catch { Log "console hide failed: $($_.Exception.Message)" }

$script:ownCmdPid = 0
$script:gaveUp = $false
$script:pendingUntil = 0
$script:pendingLabel = ''
$script:lastIconText = ''
$script:lastInfoText = ''
$script:lastSignalSeq = 0

$body = Get-HealthBody
if ($body) {
  Log "tray monitor (bridge already up on port $Port, pid=$PID)"
  Open-Page
} else {
  $proc = Start-ShellHidden
  if ($proc) { $script:ownCmdPid = [int]$proc.Id }
  Log "tray start (launched supervisor cmd pid=$($script:ownCmdPid) port=$Port pid=$PID)"
}

# ---------- 8. 后台轮询（runspace）：HTTP + 日志都在这里；UI 线程只读结果 ----------
# 状态字段：ok / count / max / at / latencyMs / signalName / signalArg / signalSeq。
# 注意：这一段代码运行在**另一个线程**，不要在里面碰 $script: 变量与 WinForms。
$script:pollState = [hashtable]::Synchronized(@{
  ok = $false; count = -1; max = -1; wakeLock = $false; at = 0; latencyMs = 0;
  signalName = ''; signalArg = ''; signalSeq = 0; samples = 0;
})

$pollScript = @'
param($state, $Port, $SignalFile, $LogFile, $FreshMs)
function PLog([string]$msg) {
  try {
    if ((Test-Path -LiteralPath $LogFile) -and ((Get-Item -LiteralPath $LogFile).Length -gt 5MB)) {
      Move-Item -LiteralPath $LogFile -Destination "$LogFile.old" -Force
    }
    $ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    Add-Content -LiteralPath $LogFile -Value "$ts | $msg" -Encoding ASCII
  } catch { }
}
PLog 'poller running'
$lastSig = ''
$lastLogAt = 0L
while ($true) {
  try {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $ok = $false; $count = -1; $max = -1; $wake = $false
  try {
    $resp = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 "http://127.0.0.1:$Port/api/health"
    $j = $resp.Content | ConvertFrom-Json
    $count = [int]$j.engineCount; $max = [int]$j.maxEngines; $ok = $true
    if ($null -ne $j.wakeLock -and $j.wakeLock.active -eq $true) { $wake = $true }
  } catch { $ok = $false }
  $sw.Stop()
  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $state.ok = $ok; $state.count = $count; $state.max = $max; $state.wakeLock = $wake
  $state.latencyMs = [int]$sw.ElapsedMilliseconds
  $state.at = $nowMs
  $state.samples = [int]$state.samples + 1
  # 信号文件（30s 外视为陈旧；消费即删）
  try {
    if (Test-Path -LiteralPath $SignalFile) {
      $raw = ''
      try { $raw = (Get-Content -LiteralPath $SignalFile -Raw -ErrorAction Stop).Trim() } catch { $raw = '' }
      Remove-Item -LiteralPath $SignalFile -Force -ErrorAction SilentlyContinue
      if ($raw) {
        $parts = $raw -split '\|'
        if ($parts.Length -ge 2) {
          $age = $nowMs - [long]$parts[1]
          if ($age -ge 0 -and $age -lt $FreshMs) {
            $state.signalName = [string]$parts[0]
            $state.signalArg = if ($parts.Length -ge 3) { [string]$parts[2] } else { '' }
            $state.signalSeq = [int]$state.signalSeq + 1
          } else {
            PLog "tray signal ignored (stale): $raw"
          }
        }
      }
    }
  } catch { }
  $sig = "$ok|$count|$max|$wake"
  if ($sig -ne $lastSig -or ($nowMs - $lastLogAt) -ge 60000) {
    $lastSig = $sig
    $lastLogAt = $nowMs
    if ($ok) { PLog ("tray sample engines={0}/{1} wake={2} health=ok" -f $count, $max, ([int]$wake)) }
    else { PLog ("tray sample engines=-/- health=down latency={0}ms" -f $state.latencyMs) }
  }
  } catch {
    # 后台线程绝不允许「静默死掉」：死了托盘就再也不更新、也不读信号（等于回到 #71 的病态）
    try { PLog ("poller error: " + $_.Exception.Message) } catch { }
  }
  Start-Sleep -Milliseconds 2500
}
'@

$pollRs = [runspacefactory]::CreateRunspace()
$pollRs.ApartmentState = 'MTA'
$pollRs.ThreadOptions = 'ReuseThread'
$pollRs.Open()
$pollPs = [powershell]::Create()
$pollPs.Runspace = $pollRs
$null = $pollPs.AddScript($pollScript)
$null = $pollPs.AddParameter('state', $script:pollState)
$null = $pollPs.AddParameter('Port', $Port)
$null = $pollPs.AddParameter('SignalFile', $SignalFile)
$null = $pollPs.AddParameter('LogFile', $LogFile)
$null = $pollPs.AddParameter('FreshMs', $SignalFreshMs)
$pollHandle = $pollPs.BeginInvoke()
Log "tray poller started (background runspace, 1s http timeout)"

# ---------- 9. 托盘图标 + 右键菜单 ----------
$script:notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$script:currentIconPath = ''

function Update-TrayIconFromTheme {
  try {
    $light = $true
    $prop = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -Name AppsUseLightTheme -ErrorAction SilentlyContinue
    if ($null -ne $prop -and $null -ne $prop.AppsUseLightTheme) {
      if ([int]$prop.AppsUseLightTheme -eq 0) { $light = $false }
    }
    $path = if ($light) { $IconLight } else { $IconDark }
    if ($script:currentIconPath -ne $path) {
      if (Test-Path -LiteralPath $path) {
        $old = $script:notifyIcon.Icon
        $script:notifyIcon.Icon = New-Object System.Drawing.Icon($path)
        if ($old -and $old -ne [System.Drawing.SystemIcons]::Application) { $old.Dispose() }
        $script:currentIconPath = $path
      } else {
        Log "theme icon missing: $path"
        if (-not $script:notifyIcon.Icon) {
          $script:notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
        }
      }
    }
  } catch {
    Log "theme icon switch failed: $($_.Exception.Message)"
    if (-not $script:notifyIcon.Icon) {
      $script:notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
    }
  }
}
Update-TrayIconFromTheme
$script:notifyIcon.Text = 'pi-shell · 启动中'
$script:notifyIcon.Visible = $true

# 启动一个动作 worker（独立进程）：立即返回，绝不在 UI 线程等结果
function Start-ActionWorker([ValidateSet('restart', 'stop')][string]$name) {
  try {
    $argList = @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', ('"' + $SelfPath + '"'),
      '-Port', "$Port", '-Action', $name
    )
    Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -WindowStyle Hidden | Out-Null
    Log "tray dispatch action=$name (detached worker)"
    return $true
  } catch {
    Log "tray dispatch action=$name failed: $($_.Exception.Message)"
    return $false
  }
}

function Show-Balloon([string]$text, [string]$kind = 'Info') {
  try {
    $icon = [System.Windows.Forms.ToolTipIcon]::$kind
    $script:notifyIcon.ShowBalloonTip(5000, 'pi-shell', $text, $icon)
  } catch { }
}

function Set-Pending([string]$label, [int]$ms = 30000) {
  $script:pendingLabel = $label
  $script:pendingUntil = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $ms
}

function Invoke-TrayExit {
  try {
    $script:notifyIcon.Visible = $false; $script:notifyIcon.Dispose()
  } catch { }
  [System.Windows.Forms.Application]::Exit()
}

$menu = New-Object System.Windows.Forms.ContextMenu
$script:infoItem = New-Object System.Windows.Forms.MenuItem('引擎 · 启动中')
$script:infoItem.Enabled = $false
$menu.MenuItems.Add($script:infoItem) | Out-Null
$menu.MenuItems.Add((New-Object System.Windows.Forms.MenuItem('-'))) | Out-Null
$openItem = New-Object System.Windows.Forms.MenuItem('打开页面(&O)')
$openItem.Add_Click({ Open-Page }) | Out-Null
$menu.MenuItems.Add($openItem) | Out-Null
$restartItem = New-Object System.Windows.Forms.MenuItem('重启(&R)')
$restartItem.Add_Click({
  # #71：点击 = 派一个 worker 就返回（不再在本进程里 WaitHealthy，桥卡死也不影响菜单）
  $ok = Start-ActionWorker 'restart'
  Set-Pending '重启中…' 45000
  if ($ok) { Show-Balloon '正在重启 pi-shell…（菜单仍可用）' } else { Show-Balloon '派发重启失败：请托盘右键「停止」后再双击桌面「pi-shell」' 'Error' }
}) | Out-Null
$menu.MenuItems.Add($restartItem) | Out-Null
$stopItem = New-Object System.Windows.Forms.MenuItem('停止(&S)')
$stopItem.Add_Click({
  $ok = Start-ActionWorker 'stop'
  Set-Pending '停止中…' 20000
  if ($ok) { Show-Balloon '正在停止 pi-shell…' } else { Show-Balloon '派发停止失败：请用任务管理器结束 pi-shell' 'Error' }
}) | Out-Null
$menu.MenuItems.Add($stopItem) | Out-Null
$script:notifyIcon.ContextMenu = $menu

# ---------- 10. UI 定时器：只读后台状态 → 更新图标/菜单/气泡。零 HTTP、零 CIM ----------
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
  try {
    $st = $script:pollState
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

    # 10.1 信号（命令行动作 / worker 结果）→ 只做 UI 反馈
    $seq = [int]$st.signalSeq
    if ($seq -ne $script:lastSignalSeq) {
      $script:lastSignalSeq = $seq
      $name = [string]$st.signalName
      $arg = [string]$st.signalArg
      switch ($name) {
        'stop' {
          Log 'tray signal: stop (exit)'
          Invoke-TrayExit
          return
        }
        'restart' {
          Log 'tray signal: restart (worker is handling it)'
          Set-Pending '重启中…' 45000
          Show-Balloon '正在重启 pi-shell…'
        }
        'restart-result' {
          $ms = 0
          try { $ms = [int]((($arg -split ':') | Select-Object -Last 1)) } catch { $ms = 0 }
          if ($arg -like 'ok:*') {
            Log "tray restart result: ok ms=$ms"
            Set-Pending "已恢复" 1500
            Show-Balloon ("pi-shell 已重启（{0:N1}s）" -f ($ms / 1000))
          } else {
            Log "tray restart result: fail ms=$ms"
            Set-Pending '' 0
            Show-Balloon '重启失败：查看 logs\tray.log / logs\launcher.log，或运行 scripts\restart-pi-shell.cmd' 'Error'
          }
        }
        default { Log "tray signal ignored: $name" }
      }
    }

    # 10.2 图标 / 菜单文案（只读快照；NotifyIcon.Text 硬上限 63 字符）
    $wakeSuffix = if ($st.ok -and $st.wakeLock) { ' · 防休眠' } else { '' }
    $text = if ($script:pendingUntil -gt $now) { "pi-shell · $($script:pendingLabel)" }
      elseif ($st.ok) { "pi-shell · 引擎 $($st.count)/$($st.max)$wakeSuffix" }
      else { 'pi-shell · 已停止（重连中）' }
    if ($text.Length -gt 63) { $text = $text.Substring(0, 63) }
    $info = if ($script:pendingUntil -gt $now) { $script:pendingLabel }
      elseif ($st.ok) { "引擎 $($st.count)/$($st.max)$(if ($st.wakeLock) { ' · 防休眠中（允许熄屏）' } else { '' })" }
      else { '引擎 · 已停止（点「重启」恢复）' }
    if ($text -ne $script:lastIconText) {
      $script:notifyIcon.Text = $text
      $script:lastIconText = $text
    }
    if ($info -ne $script:lastInfoText) {
      $script:infoItem.Text = $info
      $script:lastInfoText = $info
    }

    # 10.3 自愈 give-up（自己拉起的 supervisor cmd 退出且桥不可达）→ 气泡提示一次，托盘继续存活
    if ($script:ownCmdPid -gt 0 -and -not $script:gaveUp) {
      $cmdAlive = [bool](Get-Process -Id $script:ownCmdPid -ErrorAction SilentlyContinue)
      if (-not $cmdAlive -and -not $st.ok) {
        $script:gaveUp = $true
        Log 'tray give-up detected (supervisor exited, bridge down)'
        Show-Balloon 'pi-shell 自愈已放弃：后台服务多次崩溃后退出。查看 logs\bridge.log 后点「重启」。' 'Error'
      }
    }
  } catch { Log "tick error: $($_.Exception.Message)" }
})
$timer.Start()

# ---------- 11. 主题切换（浅/深色图标随系统切换，失败不崩） ----------
try {
  [Microsoft.Win32.SystemEvents]::add_UserPreferenceChanged({
    param($sender, $e)
    if ($e.Category -eq 'Color') { Update-TrayIconFromTheme }
  })
} catch { Log 'tray theme event unavailable' }

Log "tray running pid=$PID port=$Port"
try { [System.Windows.Forms.Application]::Run() }
finally {
  $timer.Stop(); $timer.Dispose()
  try { if ($menu) { $menu.Dispose() } } catch { }
  try { $pollPs.Stop(); $pollPs.Dispose(); $pollRs.Close(); $pollRs.Dispose() } catch { }
  try { $script:notifyIcon.Visible = $false; $script:notifyIcon.Dispose() } catch { }
}
Log 'tray process exit'
exit 0
