@echo off
setlocal
chcp 65001 >nul
title VoxMind 控制面
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [VoxMind] 未找到 Node.js。请安装 Node.js 24 并确认 node 已加入 PATH。
  pause
  exit /b 1
)

for /f %%V in ('node -p "process.versions.node.split('.')[0]"') do set "NODE_MAJOR=%%V"
if not "%NODE_MAJOR%"=="24" (
  echo [VoxMind] 当前 Node.js 主版本为 %NODE_MAJOR%，本版本仅验证 Node.js 24。
  pause
  exit /b 1
)

where pnpm >nul 2>nul
if errorlevel 1 (
  echo [VoxMind] 未找到 pnpm。请安装 pnpm 11 并确认 pnpm 已加入 PATH。
  pause
  exit /b 1
)

for /f %%V in ('node -p "require('./package.json').packageManager.split('@')[1]"') do set "EXPECTED_PNPM_VERSION=%%V"
for /f %%V in ('pnpm --version') do set "PNPM_VERSION=%%V"
if not "%PNPM_VERSION%"=="%EXPECTED_PNPM_VERSION%" (
  echo [VoxMind] pnpm 版本不匹配：需要 %EXPECTED_PNPM_VERSION%，当前为 %PNPM_VERSION%。
  echo [VoxMind] 请使用 Corepack 或其他方式安装项目声明的 pnpm 版本。
  pause
  exit /b 1
)

set "VOXMIND_NEEDS_ENV_SETUP=0"
if not exist ".env" (
  if not exist ".env.example" (
    echo [VoxMind] 缺少 .env.example，当前源码包不完整。
    pause
    exit /b 1
  )
  copy /y ".env.example" ".env" >nul
  set "VOXMIND_NEEDS_ENV_SETUP=1"
)

if not exist "config\local.json" (
  if not exist "config\global.example.json" (
    echo [VoxMind] 缺少 config\global.example.json，当前源码包不完整。
    pause
    exit /b 1
  )
  copy /y "config\global.example.json" "config\local.json" >nul
  echo [VoxMind] 已从公开模板创建 config\local.json。
)

if "%VOXMIND_NEEDS_ENV_SETUP%"=="1" (
  echo [VoxMind] 已创建 .env 和缺失的本地配置。请填写 Web 管理员密码和模型密钥后重新运行。
  pause
  exit /b 1
)

echo [VoxMind] 正在按锁文件检查并安装依赖...
call pnpm install --frozen-lockfile
if errorlevel 1 (
  echo [VoxMind] 依赖安装失败，请检查网络、pnpm 版本和上方错误信息。
  pause
  exit /b 1
)

echo [VoxMind] 正在构建网页管理界面...
call pnpm run build:web
if errorlevel 1 (
  echo [VoxMind] Web UI 构建失败，请查看上方错误信息。
  pause
  exit /b 1
)

echo [VoxMind] 正在启动控制面...
echo [VoxMind] 网页管理界面: http://127.0.0.1:7860 （4 秒后自动打开浏览器）
echo [VoxMind] 提醒: AI 玩家要连的 Minecraft 服务器需要另行开启（默认 127.0.0.1:25565）
echo [VoxMind] 停止时请按 Ctrl+C，并等待进程完成优雅退出。
echo.

start "" cmd /c "timeout /t 4 >nul & start http://127.0.0.1:7860"
node --env-file=.env --import tsx apps\control-plane\src\main.ts
set "VOXMIND_EXIT_CODE=%ERRORLEVEL%"
echo [VoxMind] 控制面已退出。已提交的数据可在下次启动时恢复。
pause
exit /b %VOXMIND_EXIT_CODE%
