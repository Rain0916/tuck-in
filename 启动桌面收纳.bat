@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "ELECTRON_BIN=%~dp0node_modules\electron\dist\electron.exe"
if exist "%ELECTRON_BIN%" goto :launch

where npm >nul 2>&1
if errorlevel 1 (
  echo.
  echo ========================================================================
  echo   [Tuck In] 你当前下载的是「开发者源码包（Source code）」，缺少运行环境！
  echo.
  echo   普通用户无需安装 Node.js / npm，请前往 Releases 页面下载：
  echo     1. 绿色免安装便携版：Tuck.In-Portable-x.x.x-win-x64.zip（解压双击 Tuck In.exe）
  echo     2. 标准安装版：      Tuck.In-Setup-x.x.x.exe（双击直接安装）
  echo.
  echo   下载地址：https://github.com/Rain0916/tuck-in/releases/latest
  echo ========================================================================
  echo.
  pause
  exit /b 1
)

echo [Tuck In] 未检测到 Electron 运行环境，正在自动执行 npm install ...
call npm install
if exist "%~dp0node_modules\electron\dist\electron.exe" (
  set "ELECTRON_BIN=%~dp0node_modules\electron\dist\electron.exe"
  goto :launch
)

echo [Tuck In] 未能定位 electron.exe，请先在此目录手动运行 "npm install"。
pause
exit /b 1

:launch
start "" "%ELECTRON_BIN%" "%~dp0."
exit /b 0
