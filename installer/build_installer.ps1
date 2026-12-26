param(
    [string]$AppVersion = '1.5.0',
    [string]$IsccPath = 'F:\反重力项目\手机麦克风\tools\inno\ISCC.exe'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$BuildRoot = Join-Path $Root '.installer_build'
$Stage = Join-Path $BuildRoot 'stage'
$RuntimePy = Join-Path $Stage 'runtime\python'
$VenvPy = Join-Path $Root 'backend\.venv\Scripts\python.exe'
$VenvSite = Join-Path $Root 'backend\.venv\Lib\site-packages'
$Csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

Write-Host '[1/6] 编译原生无窗口启动器 MK短剧工坊.exe...' -ForegroundColor Cyan
$LauncherExe = Join-Path $Root 'MK短剧工坊.exe'
& $Csc /nologo /target:winexe /optimize+ /utf8output /r:System.Windows.Forms.dll `
    "/win32icon:$(Join-Path $Root 'mk_drama_studio_v2.ico')" `
    "/out:$LauncherExe" `
    (Join-Path $Root 'launcher\MKDramaStudioLauncher.cs')
if ($LASTEXITCODE -ne 0) { throw '编译 MK短剧工坊.exe 失败' }

Write-Host '[2/6] 准备干净的打包临时目录...' -ForegroundColor Cyan
if (Test-Path $Stage) {
    Remove-Item -Recurse -Force $Stage
}
New-Item -ItemType Directory -Path $RuntimePy -Force | Out-Null

Write-Host '[3/6] 组装独立便携 Python 3.12 + 全套依赖 + 内置 FFmpeg 运行时...' -ForegroundColor Cyan
$PyBase = (& $VenvPy -c "import sys; print(sys.base_prefix)").Trim()
if (-not (Test-Path $PyBase)) { throw "未找到基础 Python 目录: $PyBase" }

# Core Python executables & DLLs
foreach ($file in @('python.exe', 'pythonw.exe', 'python3.dll', 'python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt')) {
    $src = Join-Path $PyBase $file
    if (Test-Path $src) {
        Copy-Item $src (Join-Path $RuntimePy $file) -Force
    }
}
# Ensure VC++ runtime DLLs required by onnxruntime/numpy are bundled next to pythonw.exe
foreach ($sysDll in @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')) {
    $dst = Join-Path $RuntimePy $sysDll
    if (-not (Test-Path $dst)) {
        $src = Join-Path "$env:SystemRoot\System32" $sysDll
        if (Test-Path $src) { Copy-Item $src $dst -Force }
    }
}

# Copy DLLs/ (exclude Tk/Tcl GUI binaries not needed by headless backend)
$dstDlls = Join-Path $RuntimePy 'DLLs'
New-Item -ItemType Directory -Path $dstDlls -Force | Out-Null
Get-ChildItem (Join-Path $PyBase 'DLLs') -File | Where-Object {
    $_.Name -notmatch '^(tcl|tk|_tkinter|libcrypto-3\.pdb|.*\.pdb)'
} | Copy-Item -Destination $dstDlls -Force

# Copy Python standard library (excluding site-packages, test, tkinter, idlelib, venv, ensurepip, __pycache__)
$dstLib = Join-Path $RuntimePy 'Lib'
$null = robocopy (Join-Path $PyBase 'Lib') $dstLib /E /NFL /NDL /NJH /NJS /NC /NS /NP `
    /XD 'site-packages' 'test' 'tests' 'tkinter' 'idlelib' 'turtledemo' 'venv' 'ensurepip' '__pycache__' `
    /XF '*.pyc' '*.pyo' '*.pdb'
if ($LASTEXITCODE -ge 8) { throw "复制 Python 标准库失败 (robocopy exit=$LASTEXITCODE)" }

# Copy site-packages from backend/.venv (includes fastapi, uvicorn, onnxruntime, pillow, imageio-ffmpeg, pip, etc.)
$dstSite = Join-Path $dstLib 'site-packages'
$null = robocopy $VenvSite $dstSite /E /NFL /NDL /NJH /NJS /NC /NS /NP `
    /XD '__pycache__' 'tests' 'test' `
    /XF '*.pyc' '*.pyo' '*.pdb'
if ($LASTEXITCODE -ge 8) { throw "复制 site-packages 失败 (robocopy exit=$LASTEXITCODE)" }

# Write hermetic python312._pth so runtime ignores host Python / PYTHONPATH / user site-packages
$pthContent = ".`r`nDLLs`r`nLib`r`nLib\site-packages`r`nimport site`r`n"
[System.IO.File]::WriteAllText((Join-Path $RuntimePy 'python312._pth'), $pthContent, [System.Text.Encoding]::ASCII)

# Bundle offline faster-whisper-small model if present so colleagues need zero download
$WhisperSrc = Join-Path $Root 'runtime\models\whisper-small'
if (Test-Path (Join-Path $WhisperSrc 'model.bin')) {
    Write-Host '  -> 内置离线语音对词模型 (whisper-small)...' -ForegroundColor Cyan
    $WhisperDst = Join-Path $Stage 'runtime\models\whisper-small'
    $null = robocopy $WhisperSrc $WhisperDst /E /NFL /NDL /NJH /NJS /NC /NS /NP
    if ($LASTEXITCODE -ge 8) { throw "复制 whisper-small 模型失败 (exit=$LASTEXITCODE)" }
}

Write-Host '[4/6] 校验独立便携运行时自包含完整性...' -ForegroundColor Cyan
$checkCode = @"
import sys, os
import fastapi, uvicorn, httpx, aiosqlite, PIL, docx, pypdf, numpy, onnxruntime, imageio_ffmpeg
ff = imageio_ffmpeg.get_ffmpeg_exe()
assert os.path.isfile(ff), f'missing ffmpeg: {ff}'
assert sys.executable.lower().startswith(r'$($RuntimePy.ToLower())'), sys.executable
print('RUNTIME_VERIFIED', sys.version.split()[0], 'FFMPEG=', os.path.basename(ff))
"@
$envBackupPath = $env:PATH
$env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
try {
    & (Join-Path $RuntimePy 'python.exe') -c $checkCode
    if ($LASTEXITCODE -ne 0) { throw '独立运行时校验失败！' }
} finally {
    $env:PATH = $envBackupPath
}

Write-Host '[5/6] 同步前端与后端纯净代码（严格隔离本地数据与密钥）...' -ForegroundColor Cyan
$dstBackendApp = Join-Path $Stage 'backend\app'
$null = robocopy (Join-Path $Root 'backend\app') $dstBackendApp /E /NFL /NDL /NJH /NJS /NC /NS /NP `
    /XD 'data' '__pycache__' `
    /XF '*.db' '*.db-shm' '*.db-wal' '*.pyc' '*.log'
if ($LASTEXITCODE -ge 8) { throw "复制 backend/app 失败 (exit=$LASTEXITCODE)" }

Copy-Item (Join-Path $Root 'backend\run_server.py') (Join-Path $Stage 'backend\run_server.py') -Force
Copy-Item (Join-Path $Root 'backend\requirements.txt') (Join-Path $Stage 'backend\requirements.txt') -Force

$dstFrontendDist = Join-Path $Stage 'frontend\dist'
$null = robocopy (Join-Path $Root 'frontend\dist') $dstFrontendDist /E /NFL /NDL /NJH /NJS /NC /NS /NP
if ($LASTEXITCODE -ge 8) { throw "复制 frontend/dist 失败 (exit=$LASTEXITCODE)" }

foreach ($topFile in @('MK短剧工坊.exe', 'mk_drama_studio_v2.ico', 'MK短剧拆解_Gem规则.md', 'README.md')) {
    $src = Join-Path $Root $topFile
    if (Test-Path $src) { Copy-Item $src (Join-Path $Stage $topFile) -Force }
}

# Stamp .version.json for in-app one-click updates
Push-Location $Root
try {
    $gitHash = (git rev-parse --short HEAD 2>$null).Trim()
    $gitFull = (git rev-parse HEAD 2>$null).Trim()
    $gitMsg = (git log -1 --format=%s 2>$null).Trim()
    $gitDate = (git log -1 --format=%ci 2>$null).Trim().Substring(0, 16)
} finally {
    Pop-Location
}
$verObj = [ordered]@{
    hash = $gitHash
    full_hash = $gitFull
    message = $gitMsg
    date = $gitDate
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText((Join-Path $Stage '.version.json'), ($verObj | ConvertTo-Json), $utf8NoBom)

# Strict privacy verification
if (Test-Path (Join-Path $Stage 'backend\app\data')) { throw '安全阻断：打包目录中出现 data 目录！' }
$dbFiles = Get-ChildItem $Stage -Recurse -Filter '*.db*' -ErrorAction SilentlyContinue
if ($dbFiles) { throw '安全阻断：打包目录中出现数据库文件！' }

Write-Host '[6/6] 使用 Inno Setup 6 编译标准安装包 EXE...' -ForegroundColor Cyan
if (-not (Test-Path $IsccPath)) { throw "未找到 Inno Setup 编译器: $IsccPath" }
$IssPath = Join-Path $Root 'installer\MKDramaStudio.iss'
& $IsccPath "/DAppVersion=$AppVersion" "/DStageDir=$Stage" "/DOutputDirPath=$(Split-Path -Parent $Root)" $IssPath
if ($LASTEXITCODE -ne 0) { throw "Inno Setup 编译失败 (exit=$LASTEXITCODE)" }

$OutInstaller = Join-Path (Split-Path -Parent $Root) 'MK短剧工坊_安装程序.exe'
$fi = Get-Item $OutInstaller
Write-Host ("INSTALLER_BUILT_OK PATH={0} SIZE={1:N1} MB" -f $fi.FullName, ($fi.Length / 1MB)) -ForegroundColor Green
