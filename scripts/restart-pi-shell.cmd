@echo off
rem Restart the pi-shell bridge (and open the browser). CRLF + ASCII only.
rem Port priority: -Port argument > PI_SHELL_PORT environment variable > 7788 (default).
rem This wrapper never sets PI_SHELL_PORT; the .ps1 resolves it. Just double-click as before.
rem Usage: restart-pi-shell.cmd [port] [--dry-run]
setlocal
set "PSARGS="
if /I "%~1"=="--dry-run" goto dryonly
if /I "%~1"=="-DryRun" goto dryonly
if not "%~1"=="" set "PSARGS=-Port %~1"
if /I "%~2"=="--dry-run" set "PSARGS=%PSARGS% -DryRun"
if /I "%~2"=="-DryRun" set "PSARGS=%PSARGS% -DryRun"
goto run
:dryonly
set "PSARGS=-DryRun"
:run
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-pi-shell.ps1" %PSARGS%
exit /b %ERRORLEVEL%
