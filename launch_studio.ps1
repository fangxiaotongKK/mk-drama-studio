$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Backend = Join-Path $Root 'backend'
$VenvPy = Join-Path $Backend '.venv\Scripts\python.exe'
$Url = 'http://127.0.0.1:8765'

function Test-StudioPort {
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect('127.0.0.1', 8765, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
        if ($ok -and $client.Connected) {
            $client.EndConnect($iar)
            $client.Close()
            return $true
        }
        $client.Close()
    } catch {}
    return $false
}

if (Test-StudioPort) {
    Start-Process $Url
    exit 0
}

Write-Host '========================================================' -ForegroundColor Cyan
Write-Host '  MK 短剧工坊 · AI 漫剧全流程本地工作台' -ForegroundColor Cyan
Write-Host '========================================================' -ForegroundColor Cyan
Write-Host ''

if (-not (Test-Path $VenvPy)) {
    Write-Host '[首次运行] 正在检测本机 Python 环境...' -ForegroundColor Yellow
    $sysPy = $null
    $sysArgs = @()
    if (Get-Command py -ErrorAction SilentlyContinue) {
        & py -3 --version *> $null
        if ($LASTEXITCODE -eq 0) { $sysPy = 'py'; $sysArgs = @('-3') }
    }
    if (-not $sysPy -and (Get-Command python -ErrorAction SilentlyContinue)) {
        & python --version *> $null
        if ($LASTEXITCODE -eq 0) { $sysPy = 'python'; $sysArgs = @() }
    }
    if (-not $sysPy) {
        Write-Host '[错误] 未检测到 Python 3.10+！' -ForegroundColor Red
        Write-Host '请前往 https://www.python.org/downloads/ 安装 Python（勾选 Add Python to PATH）后重试。'
        Read-Host '按回车键退出'
        exit 1
    }

    Write-Host '[首次运行] 正在创建独立虚拟环境并安装依赖（约需 1-2 分钟，仅首次执行）...' -ForegroundColor Yellow
    Push-Location $Backend
    try {
        & $sysPy @sysArgs -m venv .venv
        if ($LASTEXITCODE -ne 0) { throw '创建虚拟环境失败' }
        & $VenvPy -m pip install --upgrade pip -i https://pypi.tuna.tsinghua.edu.cn/simple
        & $VenvPy -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
        if ($LASTEXITCODE -ne 0) {
            Write-Host '[提示] 清华镜像受阻，正在尝试官方源...' -ForegroundColor Yellow
            & $VenvPy -m pip install -r requirements.txt
            if ($LASTEXITCODE -ne 0) { throw '依赖安装失败，请检查网络连接后重试' }
        }
    } catch {
        Write-Host "[错误] $_" -ForegroundColor Red
        Read-Host '按回车键退出'
        exit 1
    } finally {
        Pop-Location
    }
    Write-Host '[完成] 环境初始化成功！' -ForegroundColor Green
    Write-Host ''
}

Write-Host '[启动] 正在启动 MK 短剧工坊本地服务 (http://127.0.0.1:8765)...' -ForegroundColor Green
Start-Process -FilePath $VenvPy `
    -ArgumentList '-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8765' `
    -WorkingDirectory $Backend `
    -WindowStyle Minimized

for ($i = 0; $i -lt 50; $i++) {
    if (Test-StudioPort) { break }
    Start-Sleep -Milliseconds 200
}

Start-Process $Url