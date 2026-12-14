# 完全重启 pi-shell：连"守护用的 cmd 窗口"一起换掉，确保新脚本/新环境变量生效。
# 背景：只杀 node 桥时，旧的 cmd 守护会用**旧脚本**把它拉起来（旧脚本没有 Tailscale/双栈设置），
#       所以必须同时结束守护进程树，再启动一个新的启动器。
# 端口优先级：-Port（显式参数） > $env:PI_SHELL_PORT > 7788；非法值回落 7788 并警告。
# -DryRun 只解析并打印 port=/source=，不杀进程、不启桥（测试与排障用）。
param($Port, [switch]$DryRun)
$ErrorActionPreference = 'SilentlyContinue'
$repo = Split-Path -Parent $PSScriptRoot

# ---- 端口解析（参数没给 vs 给了非法值要能区分；因此 $Port 用字符串接收再手工校验）----
$resolvedPort = 7788
$portSource = 'default'
function Test-GoodPort([string]$raw) {
  $n = 0
  if ([int]::TryParse($raw, [ref]$n) -and $n -gt 0 -and $n -lt 65536) { return $n }
  return $null
}
if ($PSBoundParameters.ContainsKey('Port') -and "$Port".Trim() -ne '') {
  $p = Test-GoodPort ("$Port".Trim())
  if ($p) { $resolvedPort = $p; $portSource = 'param' }
  else { Write-Warning "restart-pi-shell: invalid -Port '$Port'; falling back to 7788" }
} elseif ("$env:PI_SHELL_PORT".Trim() -ne '') {
  $p = Test-GoodPort ("$env:PI_SHELL_PORT".Trim())
  if ($p) { $resolvedPort = $p; $portSource = 'env' }
  else { Write-Warning "restart-pi-shell: invalid PI_SHELL_PORT '$env:PI_SHELL_PORT'; falling back to 7788" }
}
$Port = $resolvedPort

if ($DryRun) {
  Write-Output "port=$Port source=$portSource"
  exit 0
}

function HealthBody([int]$p) { try { return (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "http://127.0.0.1:$p/api/health").Content } catch { return $null } }
function WaitHealthy([int]$p, [int]$tries = 40) { for ($i=0; $i -lt $tries; $i++) { Start-Sleep -Milliseconds 500; if (HealthBody $p) { return $true } } return $false }

$body = HealthBody $Port
if ($body) {
  $piPid = ([regex]::Match($body, '"pid"\s*:\s*(\d+)')).Groups[1].Value
  if ($piPid) {
    $pi = Get-CimInstance Win32_Process -Filter "ProcessId=$piPid"
    if ($pi -and $pi.ParentProcessId) {
      $bridge = Get-CimInstance Win32_Process -Filter "ProcessId=$($pi.ParentProcessId)"
      if ($bridge -and $bridge.CommandLine -match 'index\.mjs') {
        # 结束守护 cmd 的整棵树（cmd → node → pi）
        $supervisor = Get-CimInstance Win32_Process -Filter "ProcessId=$($bridge.ParentProcessId)"
        if ($supervisor -and $supervisor.Name -match 'cmd\.exe') {
          & taskkill /PID $supervisor.ProcessId /T /F | Out-Null
        } else {
          Stop-Process -Id $bridge.ProcessId -Force
        }
      }
    }
  }
}
Start-Sleep -Milliseconds 800
$cmdPath = Join-Path $repo 'scripts\start-pi-shell.cmd'
$inner = 'set PI_SHELL_PORT=' + $Port + '&& call "' + $cmdPath + '"'
Start-Process -FilePath "$env:ComSpec" -ArgumentList '/c', $inner -WindowStyle Minimized
if (-not (WaitHealthy $Port)) { Write-Host "[pi-shell] restart failed; see logs\launcher.log"; exit 1 }
$h = HealthBody $Port
$bind = ([regex]::Match($h, '"bind"\s*:\s*"([^"]*)"')).Groups[1].Value
Write-Host "[pi-shell] restarted on $Port (bind=$bind)"
Start-Process "http://127.0.0.1:$Port"
