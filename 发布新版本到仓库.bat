@echo off
chcp 65001 >nul
setlocal
title MK 短剧工坊 · 发布新版本到仓库

set "ROOT=%~dp0"
cd /d "%ROOT%"

if not exist "%ROOT%.git" (
    echo [错误] 当前目录尚未初始化 Git 仓库。
    pause
    exit /b 1
)

echo [1/3] 检查改动文件（本机 data/ 剧本与 API 密钥已被 .gitignore 自动屏蔽）...
git status -s
echo.

set /p MSG=请输入本次更新说明（直接回车默认"更新 MK 短剧工坊"）: 
if "%MSG%"=="" set "MSG=更新 MK 短剧工坊"

echo.
echo [2/3] 正在提交改动...
git add -A
git commit -m "%MSG%"

echo.
echo [3/3] 正在推送到远程仓库...
git push
if errorlevel 1 (
    echo [错误] 推送失败！请确认已绑定远程仓库（git remote -v）且有推送权限。
    pause
    exit /b 1
)

echo.
echo ========================================================
echo   发布成功！同事双击「一键更新并启动.bat」即可自动升级。
echo ========================================================
pause
