$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$rendererRoot = Join-Path $projectRoot 'tools\native-renderer'
$cacheRoot = 'D:\douyinCover-cache'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw '未找到 Node.js。请先安装 Node.js 20 或更高版本。'
}
if (-not (Test-Path (Join-Path $rendererRoot 'node_modules\playwright\package.json'))) {
    throw '尚未安装渲染服务依赖。请先按 README.md 的“安装”步骤执行 npm install。'
}

New-Item -ItemType Directory -Force -Path (Join-Path $cacheRoot 'npm') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $cacheRoot 'browsers') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $cacheRoot 'tmp') | Out-Null
$env:TEMP = Join-Path $cacheRoot 'tmp'
$env:TMP = Join-Path $cacheRoot 'tmp'
$env:npm_config_cache = Join-Path $cacheRoot 'npm'
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $cacheRoot 'browsers'

Set-Location $projectRoot
Write-Host '正在启动本机 Chromium 渲染服务。保持此窗口运行；关闭窗口即可停止服务。' -ForegroundColor Cyan
npm --prefix tools/native-renderer start
