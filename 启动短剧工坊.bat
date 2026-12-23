@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title MK 短剧工坊 · 一键启动器

set "ROOT=%~dp0"
set "BACKEND=%ROOT%backend"
set "VENV_PY=%BACKEND%\.venv\Scripts\python.exe"

echo ========================================================
echo   MK 短剧工坊 · AI 漫剧全流程本地工作台
echo ========================================================
echo.

if not exist "%VENV_PY%" (
    echo [首次运行] 正在检测本机 Python 环境...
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
        echo 请先前往 https://www.python.org/downloads/ 下载安装 Python（安装时务必勾选 Add Python to PATH），再重新双击本脚本。
        pause
        exit /b 1
    )
    echo [首次运行] 正在创建独立虚拟环境并安装依赖（约需 1-2 分钟，仅首次运行执行）...
    cd /d "%BACKEND%"
    !SYS_PY! -m venv .venv
    if errorlevel 1 (
        echo [错误] 创建虚拟环境失败，请检查 Python 安装是否完整。
        pause
        exit /b 1
    )
    "%VENV_PY%" -m pip install --upgrade pip -i https://pypi.tuna.tsinghua.edu.cn/simple
    "%VENV_PY%" -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
    if errorlevel 1 (
        echo [提示] 清华镜像安装受阻，正在尝试官方源...
        "%VENV_PY%" -m pip install -r requirements.txt
        if errorlevel 1 (
            echo [错误] 依赖安装失败，请检查网络连接后重试。
            pause
            exit /b 1
        )
    )
    echo [完成] 环境初始化成功！
    echo.
)

echo [启动] 正在启动 MK 短剧工坊本地服务 (http://127.0.0.1:8765) ...
echo        关闭弹出的黑色后端窗口即可停止服务。
echo.
start "MK-Drama-Backend" cmd /k "cd /d "%BACKEND%" && "%VENV_PY%" -m uvicorn app.main:app --host 127.0.0.1 --port 8765"

timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:8765
