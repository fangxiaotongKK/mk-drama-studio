@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title MK 短剧工坊 · 一键更新并启动

set "ROOT=%~dp0"
set "BACKEND=%ROOT%backend"
set "VENV_PY=%BACKEND%\.venv\Scripts\python.exe"
set "REQ_FILE=%BACKEND%\requirements.txt"
set "REQ_MARK=%BACKEND%\.venv\.req_hash"

echo ========================================================
echo   MK 短剧工坊 · 自动拉取最新版并启动
echo ========================================================
echo.

:: 1. 自动从 Git 仓库拉取最新代码（不影响本机 backend\app\data 中的剧本/视频/密钥）
if exist "%ROOT%.git" (
    where git >nul 2>&1
    if not errorlevel 1 (
        echo [1/3] 正在检查仓库最新版本...
        cd /d "%ROOT%"
        git pull --ff-only
        if errorlevel 1 (
            echo [提示] 拉取更新未成功（可能是网络波动或本地修改了代码），将使用当前本地版本继续启动。
        ) else (
            echo [完成] 已同步至最新版本！
        )
        echo.
    ) else (
        echo [提示] 本机未检测到 Git，跳过自动更新，直接启动本地版本。
        echo.
    )
)

:: 2. 首次运行自动创建虚拟环境，或 requirements.txt 更新时自动补装依赖
if not exist "%VENV_PY%" (
    echo [2/3] 首次运行，正在检测本机 Python 环境...
    set "SYS_PY="
    where py >nul 2>&1 && (
        py -3 --version >nul 2>&1 && set "SYS_PY=py -3"
    )
    if "!SYS_PY!"=="" (
        where python >nul 2>&1 && (
            python --version >nul 2>&1 && set "SYS_PY=python"
        )
    )
    if "!SYS_PY!"=="" (
        echo [错误] 未检测到 Python 3.10+！
        echo 请先前往 https://www.python.org/downloads/ 安装 Python（务必勾选 Add Python to PATH），再双击本脚本。
        pause
        exit /b 1
    )
    echo [2/3] 正在创建虚拟环境并安装依赖（约 1-2 分钟，仅首次运行）...
    cd /d "%BACKEND%"
    !SYS_PY! -m venv .venv
    if errorlevel 1 (
        echo [错误] 创建虚拟环境失败。
        pause
        exit /b 1
    )
    "%VENV_PY%" -m pip install --upgrade pip -i https://pypi.tuna.tsinghua.edu.cn/simple
    "%VENV_PY%" -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
    if errorlevel 1 (
        echo [提示] 清华源受阻，改用官方源重试...
        "%VENV_PY%" -m pip install -r requirements.txt
        if errorlevel 1 (
            echo [错误] 依赖安装失败，请检查网络后重试。
            pause
            exit /b 1
        )
    )
    for /f "skip=1 delims=" %%H in ('certutil -hashfile "%REQ_FILE%" SHA256 ^| findstr /v "CertUtil"') do (
        echo %%H>"%REQ_MARK%"
        goto :req_done
    )
) else (
    :: 检查 requirements.txt 是否有新增依赖
    set "CUR_HASH="
    set "OLD_HASH="
    for /f "skip=1 delims=" %%H in ('certutil -hashfile "%REQ_FILE%" SHA256 ^| findstr /v "CertUtil"') do (
        set "CUR_HASH=%%H"
        goto :got_cur_hash
    )
    :got_cur_hash
    if exist "%REQ_MARK%" set /p OLD_HASH=<"%REQ_MARK%"
    if /i not "!CUR_HASH!"=="!OLD_HASH!" (
        echo [2/3] 检测到依赖更新，正在自动补装...
        cd /d "%BACKEND%"
        "%VENV_PY%" -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
        if errorlevel 1 (
            "%VENV_PY%" -m pip install -r requirements.txt
        )
        echo !CUR_HASH!>"%REQ_MARK%"
    ) else (
        echo [2/3] Python 运行环境已就绪。
    )
)
:req_done

echo.
echo [3/3] 正在启动 MK 短剧工坊 (http://127.0.0.1:8765) ...
echo       关闭弹出的黑色后端窗口即可停止服务。
echo.
start "MK-Drama-Backend" cmd /k "cd /d "%BACKEND%" && "%VENV_PY%" -m uvicorn app.main:app --host 127.0.0.1 --port 8765"

timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:8765
