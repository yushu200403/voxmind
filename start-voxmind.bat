@echo off
chcp 65001 >nul
title VoxMind 控制面
cd /d %~dp0

if not exist ".env" (
  echo [VoxMind] 缺少 .env 文件（模型密钥）。请参考 INIT.md 配置后重试。
  pause
  exit /b 1
)

echo [VoxMind] 正在启动控制面...
echo [VoxMind] 网页管理界面: http://127.0.0.1:7860 （4 秒后自动打开浏览器）
echo [VoxMind] 提醒: AI 玩家要连的 Minecraft 服务器需要另行开启（默认 127.0.0.1:25565）
echo [VoxMind] 关闭本窗口 = 停止整套系统（AI 进度已自动保存，下次启动自动恢复）
echo.

start "" cmd /c "timeout /t 4 >nul & start http://127.0.0.1:7860"
"D:\MainProgram\NodeJS\node.exe" --env-file=.env --import tsx apps\control-plane\src\main.ts
pause
