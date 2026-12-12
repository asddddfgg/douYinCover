$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$rendererRoot = Join-Path $projectRoot 'tools\native-renderer'
$cacheRoot = 'D:\douyinCover-cache'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw '未找到 Node.js。请先安装 Node.js 20 或更高版本。'
}
$nodeVersion = & node --version
if ($nodeVersion -notmatch '^v(?<major>\d+)\.' -or [int]$Matches.major -lt 20) {
    throw "需要 Node.js 20 或更高版本，当前版本：$nodeVersion"
}
if (-not (Test-Path 'D:\')) {
    throw '未找到 D: 盘。为避免占用 C: 盘，渲染器缓存固定放在 D:\douyinCover-cache。'
}

# npm、Playwright 浏览器、临时文件全部放在 D 盘；不清理、不覆盖用户已有素材。
New-Item -ItemType Directory -Force -Path (Join-Path $cacheRoot 'npm') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $cacheRoot 'browsers') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $cacheRoot 'tmp') | Out-Null
$env:TEMP = Join-Path $cacheRoot 'tmp'
$env:TMP = Join-Path $cacheRoot 'tmp'
$env:npm_config_cache = Join-Path $cacheRoot 'npm'
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $cacheRoot 'browsers'

if (-not (Test-Path (Join-Path $rendererRoot 'node_modules\playwright\package.json'))) {
    Write-Host '首次启动：正在安装本地渲染依赖（项目文件写入项目目录，缓存写入 D 盘）…' -ForegroundColor Cyan
    npm --prefix $rendererRoot install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw '渲染依赖安装失败。未删除任何文件，请检查网络后重试。' }
}

Write-Host '正在检查 Chromium 浏览器…' -ForegroundColor Cyan
npm --prefix $rendererRoot exec -- playwright install chromium
if ($LASTEXITCODE -ne 0) { throw 'Chromium 安装或检查失败。未删除任何文件，请检查 D 盘空间和网络后重试。' }

Set-Location $projectRoot
Write-Host '正在启动本机 Chromium 渲染服务。保持此窗口运行；关闭窗口即可停止服务。' -ForegroundColor Cyan
npm --prefix $rendererRoot start
