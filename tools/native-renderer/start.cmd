@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
if errorlevel 1 (
    echo.
    echo Chromium 渲染服务启动失败，请查看上方错误信息。
    pause
)
