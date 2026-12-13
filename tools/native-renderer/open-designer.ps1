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
        Write-Host '正在检查 Chromium…'
        $chromiumLog = Join-Path $cacheRoot ('logs\chromium-install-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
        $chromiumOutput = @(& $npmCommand.Source exec -- playwright install chromium 2>&1 | ForEach-Object { $_.ToString() })
        $chromiumExitCode = $LASTEXITCODE
        $chromiumOutput | Set-Content -Path $chromiumLog -Encoding UTF8
        if ($chromiumExitCode -ne 0) {
            $details = ($chromiumOutput | Select-Object -Last 12) -join [Environment]::NewLine
            throw ('Chromium 检查/安装失败（npm exit code: ' + $chromiumExitCode + '）。日志：' + $chromiumLog + [Environment]::NewLine + '最后输出：' + [Environment]::NewLine + $details)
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

        $launchUrl = 'http://127.0.0.1:' + [int]$ready.port + '/index.html' + $ready.clientQuery
        $expectedQuery = '^\?nativeExportPort=' + [int]$ready.port + '&nativeExportToken=[A-Fa-f0-9]{64}$'
        if ([int]$ready.port -lt 1 -or [int]$ready.port -gt 65535 -or $ready.clientQuery -notmatch $expectedQuery) {
            if (-not $service.HasExited) { $service.Kill() }
            throw '启动参数格式无效，已停止打开未配置的编辑器页面。'
        }

        # Serve the editor and renderer API from the same loopback origin.
        # This avoids file:// opaque-origin/CORS behavior while keeping the bearer token one-time.
        Start-Process -FilePath $launchUrl
        Write-Host '设计器已通过本机安全连接打开。启动参数已自动传递；关闭设计器页面后，本机服务会在 3 分钟内自动退出。'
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
} -or
            [int]$ready.port -lt 1 -or [int]$ready.port -gt 65535 -or
            $ready.clientQuery -notmatch ('^\?nativeExportPort=' + [int]$ready.port + '&nativeExportToken=[A-Fa-f0-9]{64}
            if (-not $service.HasExited) { $service.Kill() }
            throw '启动参数格式无效，已停止打开未配置的编辑器页面。'
        }

        # Use ShellExecute directly for the file URL, avoiding command-interpreter parsing:
        # Query-string ampersands remain URL data and are never parsed as shell syntax.
        Start-Process -FilePath $launchUrl
        Write-Host '设计器已打开。启动参数已自动传递；关闭设计器页面后，本机服务会在 3 分钟内自动退出。'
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
})) {
            if (-not $service.HasExited) { $service.Kill() }
            throw '启动参数格式无效，已停止打开未配置的编辑器页面。'
        }

        # Use ShellExecute directly for the file URL, avoiding command-interpreter parsing:
        # Query-string ampersands remain URL data and are never parsed as shell syntax.
        Start-Process -FilePath $launchUrl
        Write-Host '设计器已打开。启动参数已自动传递；关闭设计器页面后，本机服务会在 3 分钟内自动退出。'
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