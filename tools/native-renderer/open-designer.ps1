$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$rendererRoot = Join-Path $PSScriptRoot ''
$cacheRoot = 'D:\douyinCover-cache'
$service = $null

try {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        throw '未找到 Node.js。请安装 Node.js 20 或更高版本后重试。'
    }
    $nodeVersion = & node --version
    if ($nodeVersion -notmatch '^v([0-9]+)\.' -or [int]$Matches[1] -lt 20) {
        throw "需要 Node.js 20 或更高版本，当前版本：$nodeVersion"
    }
    if (-not (Test-Path 'D:\')) {
        throw '未找到 D: 盘。为避免占用 C: 盘，缓存固定放在 D:\douyinCover-cache。'
    }

    foreach ($name in @('npm','browsers','tmp','logs')) {
        New-Item -ItemType Directory -Force -Path (Join-Path $cacheRoot $name) | Out-Null
    }
    $env:TEMP = Join-Path $cacheRoot 'tmp'
    $env:TMP = Join-Path $cacheRoot 'tmp'
    $env:npm_config_cache = Join-Path $cacheRoot 'npm'
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $cacheRoot 'browsers'

    # Use npm.cmd explicitly: npm.ps1 can be blocked by Windows PowerShell execution policy.
    $npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCommand) {
        throw '找到了 Node.js，但没有找到 npm.cmd。请修复 Node.js/npm 安装（确保 npm.cmd 位于 PATH），然后重试。'
    }

    Push-Location $rendererRoot
    try {
        if (-not (Test-Path (Join-Path $rendererRoot 'node_modules\playwright\package.json'))) {
            Write-Host '首次启动：正在安装 Chromium 渲染依赖…'
            $installLog = Join-Path $cacheRoot ('logs\playwright-install-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
            $installOutput = @(& $npmCommand.Source install --no-audit --no-fund 2>&1 | ForEach-Object { $_.ToString() })
            $installExitCode = $LASTEXITCODE
            $installOutput | Set-Content -Path $installLog -Encoding UTF8
            if ($installExitCode -ne 0) {
                $details = ($installOutput | Select-Object -Last 12) -join [Environment]::NewLine
                throw ('Playwright 依赖安装失败（npm exit code: ' + $installExitCode + '）。日志：' + $installLog + [Environment]::NewLine + '最后输出：' + [Environment]::NewLine + $details)
            }
        }
        # Ask the pinned local Playwright package for its exact browser path.
        # Reuse the D-drive cache when present; download Chromium only when that executable is missing.
        $chromiumExecutable = (& node -p "require('playwright').chromium.executablePath()" 2>$null | Out-String).Trim()
        $chromiumProbeExitCode = $LASTEXITCODE
        # Playwright stores the headless shell in its own chromium-headless-shell-<revision> directory.
        # Resolve it from Playwright's pinned registry instead of guessing a sibling path.
        $chromiumHeadlessShell = (& node -p "require('playwright-core/lib/server/registry/index').registry.findExecutable('chromium-headless-shell').executablePath()" 2>$null | Out-String).Trim()
        $headlessShellProbeExitCode = $LASTEXITCODE
        if ($chromiumProbeExitCode -ne 0 -or $headlessShellProbeExitCode -ne 0 -or -not $chromiumExecutable -or -not $chromiumHeadlessShell -or -not (Test-Path -LiteralPath $chromiumExecutable -PathType Leaf) -or -not (Test-Path -LiteralPath $chromiumHeadlessShell -PathType Leaf)) {
            Write-Host '未找到当前 Playwright 版本对应的 Chromium，正在首次安装…'
            $chromiumLog = Join-Path $cacheRoot ('logs\chromium-install-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
            $chromiumOutput = @(& $npmCommand.Source exec -- playwright install chromium 2>&1 | ForEach-Object { $_.ToString() })
            $chromiumExitCode = $LASTEXITCODE
            $chromiumOutput | Set-Content -Path $chromiumLog -Encoding UTF8
            if ($chromiumExitCode -ne 0) {
                $details = ($chromiumOutput | Select-Object -Last 12) -join [Environment]::NewLine
                throw ('Chromium 安装失败（npm exit code: ' + $chromiumExitCode + '）。日志：' + $chromiumLog + [Environment]::NewLine + '最后输出：' + [Environment]::NewLine + $details)
            }

            # Verify that installation produced the executable expected by this pinned Playwright version.
            $chromiumExecutable = (& node -p "require('playwright').chromium.executablePath()" 2>$null | Out-String).Trim()
            $chromiumProbeExitCode = $LASTEXITCODE
            $chromiumHeadlessShell = (& node -p "require('playwright-core/lib/server/registry/index').registry.findExecutable('chromium-headless-shell').executablePath()" 2>$null | Out-String).Trim()
            $headlessShellProbeExitCode = $LASTEXITCODE
            if ($chromiumProbeExitCode -ne 0 -or $headlessShellProbeExitCode -ne 0 -or -not $chromiumExecutable -or -not $chromiumHeadlessShell -or -not (Test-Path -LiteralPath $chromiumExecutable -PathType Leaf) -or -not (Test-Path -LiteralPath $chromiumHeadlessShell -PathType Leaf)) {
                throw ('Chromium 安装命令已结束，但未找到可用浏览器文件。请检查日志：' + $chromiumLog)
            }
        }
        else {
            Write-Host '已找到当前 Playwright 版本对应的 Chromium，跳过安装。'
        }

        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = (Get-Command node).Source
        $psi.Arguments = 'server.mjs'
        $psi.WorkingDirectory = $rendererRoot
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $service = New-Object System.Diagnostics.Process
        $service.StartInfo = $psi
        if (-not $service.Start()) { throw '本机 Chromium 服务启动失败。' }

        # Do not wait forever if Node exits or fails before announcing readiness.
        $readyTask = $service.StandardOutput.ReadLineAsync()
        if (-not $readyTask.Wait([TimeSpan]::FromSeconds(30))) {
            if (-not $service.HasExited) { $service.Kill() }
            $service.WaitForExit()
            $startupError = $service.StandardError.ReadToEnd()
            throw ('本机 Chromium 服务启动超时（30 秒）。' + [Environment]::NewLine + $startupError)
        }
        $readyLine = $readyTask.Result
        if (-not $readyLine) {
            $service.WaitForExit()
            $startupError = $service.StandardError.ReadToEnd()
            throw ('本机 Chromium 服务提前退出，未返回启动凭证。退出代码：' + $service.ExitCode + [Environment]::NewLine + $startupError)
        }
        try { $ready = $readyLine | ConvertFrom-Json } catch { throw ('本机 Chromium 服务返回了无法解析的启动响应。' + [Environment]::NewLine + $readyLine) }
        if ($ready.event -ne 'native-renderer-ready' -or -not $ready.port -or -not $ready.token -or -not $ready.clientQuery) {
            if (-not $service.HasExited) { $service.Kill() }
            throw '本机 Chromium 服务启动响应无效。'
        }

        $port = [int]$ready.port
        $indexPath = Join-Path $projectRoot 'index.html'
        $fileUrl = ([System.Uri]::new($indexPath)).AbsoluteUri
        $launchUrl = $fileUrl + '#' + $ready.clientQuery.TrimStart('?')
        $expectedQuery = "^\?nativeExportPort=$port&nativeExportToken=[A-Fa-f0-9]{64}$"
        if ($port -lt 1 -or $port -gt 65535 -or $ready.clientQuery -notmatch $expectedQuery) {
            if (-not $service.HasExited) { $service.Kill() }
            throw '启动参数格式无效，已停止打开未配置的编辑器页面。'
        }

        # Keep the editor on its existing file:// origin so IndexedDB projects and assets remain available.
        # Resolve a Chromium browser executable and pass the URL as one explicit process argument.
        # ShellExecute on a file:// URL can discard the fragment on some Windows associations.
        $browserCandidates = @(
            (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe'),
            (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Google\Chrome\Application\chrome.exe'),
            (Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Google\Chrome\Application\chrome.exe'),
            (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe'),
            (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Microsoft\Edge\Application\msedge.exe'),
            (Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft\Edge\Application\msedge.exe')
        )
        $browserPath = $browserCandidates |
            Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } |
            Select-Object -First 1
        if (-not $browserPath) {
            throw '未找到 Google Chrome 或 Microsoft Edge。请先安装其中一个浏览器，再双击“打开设计器.vbs”。'
        }

        $browserStart = New-Object System.Diagnostics.ProcessStartInfo
        $browserStart.FileName = $browserPath
        $browserStart.Arguments = '--new-window "' + $launchUrl + '"'
        $browserStart.UseShellExecute = $false
        $browserProcess = [System.Diagnostics.Process]::Start($browserStart)
        if (-not $browserProcess) {
            throw '浏览器启动失败，未能打开已配置的设计器页面。'
        }

        Write-Host '设计器已在原有本地存储环境中打开。启动凭证已自动传递；关闭设计器页面后，本机服务会在 3 分钟内自动退出。'
        $service.WaitForExit()
    }
    finally {
        Pop-Location
    }
}
catch {
    if ($service -and -not $service.HasExited) {
        try { $service.Kill(); $service.WaitForExit(5000) | Out-Null } catch {}
    }
    Add-Type -AssemblyName PresentationFramework -ErrorAction SilentlyContinue
    [System.Windows.MessageBox]::Show($_.Exception.Message, '抖音封面设计器启动失败', 'OK', 'Error') | Out-Null
    exit 1
}
