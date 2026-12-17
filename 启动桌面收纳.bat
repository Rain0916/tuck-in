@echo off
setlocal
cd /d "%~dp0"

set "ELECTRON_BIN=%~dp0node_modules\electron\dist\electron.exe"
if exist "%ELECTRON_BIN%" goto :launch

echo [DeskTag] Electron runtime not found. Installing via npm...
call npm install
if exist "%~dp0node_modules\electron\dist\electron.exe" (
  set "ELECTRON_BIN=%~dp0node_modules\electron\dist\electron.exe"
  goto :launch
)

echo [DeskTag] Failed to locate electron.exe. Please run "npm install" in this folder.
pause
exit /b 1

:launch
start "" "%ELECTRON_BIN%" "%~dp0."
exit /b 0
