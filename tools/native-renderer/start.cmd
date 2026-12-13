@echo off
setlocal
REM Keep the legacy entry point, but route it through the same one-click launcher.
REM The launcher starts the service, passes its credentials to the editor, and opens the page.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0open-designer.ps1"
if errorlevel 1 (
    echo.
    echo Designer startup failed. See the error dialog for details.
    pause
)
