$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$rendererRoot = Join-Path $PSScriptRoot ''
$cacheRoot = 'D:\douyinCover-cache'

try {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        throw '未找到 Node.js。请安装 Node.js 20 或更高版本后重试。'
    }
    $nodeVersion = & node --version
    if ($nodeVersion -notmatch '^v(?<major>\d+)\.' -or [int]$Matches.major -lt 20) {
        throw "需要 Node.js 20 或更高版本，当前版本：$nodeVersion"
    }
    if (-not (Test-Path 'D:\')) {
        throw '未找到 D: 盘。为避免占用 C: 盘，缓存固定放在 D:\douyinCover-cache。'
    }

    foreach ($name in @('npm','browsers','tmp')) {
        New-Item -ItemType Directory -Force -Path (Join-Path $cacheRoot $name) | Out-Null
    }
    $env:TEMP = Join-Path $cacheRoot 'tmp'
    $env:TMP = Join-Path $cacheRoot 'tmp'
    $env:npm_config_cache = Join-Path $cacheRoot 'npm'
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $cacheRoot 'browsers'

    Push-Location $rendererRoot
    try {
        if (-not (Test-Path (Join-Path $rendererRoot 'node_modules\playwright\package.json'))) {
            Write-Host '首次启动：正在安装 Chromium 渲染依赖…'
            & npm install --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw 'Playwright 依赖安装失败。' }
        }
        Write-Host '正在检查 Chromium…'
        & npm exec -- playwright install chromium
        if ($LASTEXITCODE -ne 0) { throw 'Chromium 检查/安装失败。' }

        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = (Get-Command node).Source
        $psi.Arguments = 'server.mjs'
        $psi.WorkingDirectory = $rendererRoot
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.CreateNoWindow = $true
        $service = New-Object System.Diagnostics.Process
        $service.StartInfo = $psi
        if (-not $service.Start()) { throw '本机 Chromium 服务启动失败。' }

        $readyLine = $service.StandardOutput.ReadLine()
        if (-not $readyLine) {
            if (-not $service.HasExited) { $service.Kill() }
            throw '本机 Chromium 服务没有返回启动凭证。'
        }
        $ready = $readyLine | ConvertFrom-Json
        if ($ready.event -ne 'native-renderer-ready' -or -not $ready.port -or -not $ready.token) {
            if (-not $service.HasExited) { $service.Kill() }
            throw '本机 Chromium 服务启动响应无效。'
        }

        $indexPath = Join-Path $projectRoot 'index.html'
        $fileUrl = ([System.Uri]::new($indexPath)).AbsoluteUri
        $launchUrl = $fileUrl + $ready.clientQuery
        Start-Process -FilePath $launchUrl
        Write-Host '设计器已打开。关闭设计器页面后，本机服务会在 3 分钟内自动退出。'
        $service.WaitForExit()
    }
    finally {
        Pop-Location
    }
}
catch {
    Add-Type -AssemblyName PresentationFramework -ErrorAction SilentlyContinue
    [System.Windows.MessageBox]::Show($_.Exception.Message, '抖音封面设计器启动失败', 'OK', 'Error') | Out-Null
    exit 1
}
