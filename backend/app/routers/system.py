"""
手动检查更新与一键拉取更新接口（仅在用户点击「检查更新」时触发，启动时不自动拉取）。
严守隐私边界：仅通过 git fetch / git pull --ff-only 同步代码与预编译前端，绝不触碰 backend/app/data/。
"""

import asyncio
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter

router = APIRouter(prefix="/api/system", tags=["system"])

REPO_ROOT = Path(__file__).resolve().parents[3]


def _run_git(args: list[str], timeout: int = 25) -> tuple[int, str, str]:
    git_bin = shutil.which("git")
    if not git_bin:
        return 127, "", "本机未安装 Git"
    try:
        res = subprocess.run(
            [git_bin, *args],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="ignore",
            timeout=timeout,
        )
        return res.returncode, res.stdout.strip(), res.stderr.strip()
    except subprocess.TimeoutExpired:
        return 124, "", "连接远程仓库超时，请检查网络或代理设置"
    except Exception as exc:
        return 1, "", str(exc)


def _parse_commit_line(line: str) -> dict[str, str] | None:
    parts = [p.strip() for p in line.split("\x1f")]
    if len(parts) < 2 or not parts[0]:
        return None
    date_str = parts[2][:16] if len(parts) >= 3 else ""
    return {"hash": parts[0], "message": parts[1], "date": date_str}


def _get_commit_info(ref: str = "HEAD") -> dict[str, str] | None:
    rc, out, _ = _run_git(["log", "-1", "--format=%h%x1f%s%x1f%ci", ref], timeout=10)
    if rc != 0 or not out:
        return None
    return _parse_commit_line(out)


def _resolve_upstream(branch: str) -> str | None:
    for cand in ("@{u}", f"origin/{branch}", "origin/main", "origin/master"):
        rc, _, _ = _run_git(["rev-parse", "--verify", cand], timeout=10)
        if rc == 0:
            return cand
    return None


def _check_update_sync() -> dict[str, Any]:
    if not shutil.which("git"):
        return {
            "ok": False,
            "git_available": False,
            "remote_configured": False,
            "has_update": False,
            "behind_count": 0,
            "commits": [],
            "message": "本机未安装 Git，无法在线检查更新。",
        }
    if not (REPO_ROOT / ".git").exists():
        return {
            "ok": False,
            "git_available": True,
            "remote_configured": False,
            "has_update": False,
            "behind_count": 0,
            "commits": [],
            "message": "当前目录不是 Git 仓库（若是压缩包解压安装，需通过 git clone 安装后才能一键更新）。",
        }

    rc_b, branch_out, _ = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], timeout=10)
    branch = branch_out if rc_b == 0 and branch_out else "main"
    current_commit = _get_commit_info("HEAD")

    rc_r, remote_url, _ = _run_git(["remote", "get-url", "origin"], timeout=10)
    if rc_r != 0 or not remote_url:
        return {
            "ok": True,
            "git_available": True,
            "remote_configured": False,
            "branch": branch,
            "current_commit": current_commit,
            "latest_commit": current_commit,
            "has_update": False,
            "behind_count": 0,
            "commits": [],
            "message": "尚未绑定远端 Git 仓库（origin），请先绑定私有仓库地址后再检查更新。",
        }

    # Fetch remote refs without modifying working tree
    rc_f, _, err_f = _run_git(["fetch", "origin", "--quiet"], timeout=30)
    if rc_f != 0:
        return {
            "ok": False,
            "git_available": True,
            "remote_configured": True,
            "remote_url": remote_url,
            "branch": branch,
            "current_commit": current_commit,
            "has_update": False,
            "behind_count": 0,
            "commits": [],
            "message": f"拉取远端版本信息失败：{err_f or '请检查网络或仓库访问权限'}",
        }

    upstream = _resolve_upstream(branch)
    if not upstream:
        return {
            "ok": True,
            "git_available": True,
            "remote_configured": True,
            "remote_url": remote_url,
            "branch": branch,
            "current_commit": current_commit,
            "latest_commit": current_commit,
            "has_update": False,
            "behind_count": 0,
            "commits": [],
            "message": "远端仓库目前为空，暂无可拉取版本。",
        }

    rc_cnt, cnt_out, _ = _run_git(["rev-list", "--count", f"HEAD..{upstream}"], timeout=10)
    behind = int(cnt_out) if rc_cnt == 0 and cnt_out.isdigit() else 0
    latest_commit = _get_commit_info(upstream) or current_commit

    commits: list[dict[str, str]] = []
    if behind > 0:
        rc_log, log_out, _ = _run_git(
            ["log", f"HEAD..{upstream}", "--format=%h%x1f%s%x1f%ci", "-n", "20"],
            timeout=10,
        )
        if rc_log == 0 and log_out:
            for ln in log_out.splitlines():
                parsed = _parse_commit_line(ln)
                if parsed:
                    commits.append(parsed)

    return {
        "ok": True,
        "git_available": True,
        "remote_configured": True,
        "remote_url": remote_url,
        "branch": branch,
        "current_commit": current_commit,
        "latest_commit": latest_commit,
        "has_update": behind > 0,
        "behind_count": behind,
        "commits": commits,
        "message": f"发现 {behind} 条新版本更新" if behind > 0 else "当前已是最新版本",
    }


def _apply_update_sync() -> dict[str, Any]:
    if not shutil.which("git") or not (REPO_ROOT / ".git").exists():
        return {"ok": False, "message": "当前目录不支持 Git 在线更新。"}

    rc_b, branch_out, _ = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], timeout=10)
    branch = branch_out if rc_b == 0 and branch_out else "main"
    rc_before, before_head, _ = _run_git(["rev-parse", "HEAD"], timeout=10)
    before_head = before_head.strip() if rc_before == 0 else ""

    rc_pull, pull_out, pull_err = _run_git(["pull", "--ff-only", "origin", branch], timeout=60)
    if rc_pull != 0:
        return {
            "ok": False,
            "message": f"更新拉取失败（可能本地代码有未提交修改或网络异常）：{pull_err or pull_out}",
        }

    rc_after, after_head, _ = _run_git(["rev-parse", "HEAD"], timeout=10)
    after_head = after_head.strip() if rc_after == 0 else ""
    current_commit = _get_commit_info("HEAD")

    changed_files: list[str] = []
    if before_head and after_head and before_head != after_head:
        rc_diff, diff_out, _ = _run_git(["diff", "--name-only", f"{before_head}..{after_head}"], timeout=10)
        if rc_diff == 0 and diff_out:
            changed_files = [ln.strip() for ln in diff_out.splitlines() if ln.strip()]

    requirements_installed = False
    if "backend/requirements.txt" in changed_files:
        req_file = REPO_ROOT / "backend" / "requirements.txt"
        if req_file.is_file():
            pip_res = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "pip",
                    "install",
                    "-r",
                    str(req_file),
                    "-i",
                    "https://pypi.tuna.tsinghua.edu.cn/simple",
                ],
                cwd=str(REPO_ROOT / "backend"),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="ignore",
                timeout=180,
            )
            if pip_res.returncode != 0:
                subprocess.run(
                    [sys.executable, "-m", "pip", "install", "-r", str(req_file)],
                    cwd=str(REPO_ROOT / "backend"),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="ignore",
                    timeout=180,
                )
            requirements_installed = True

    backend_changed = any(f.startswith("backend/app/") and f.endswith(".py") for f in changed_files)
    frontend_changed = any(f.startswith("frontend/dist/") for f in changed_files)

    if not changed_files:
        msg = "当前已是最新版本，无需更新。"
    elif backend_changed:
        msg = "更新完成！本次包含后端代码改动，请关闭黑色后端窗口后重新双击「启动短剧工坊.bat」生效。"
    else:
        msg = "更新完成！点击下方「立即刷新页面」即可使用新版界面。"

    return {
        "ok": True,
        "changed_count": len(changed_files),
        "current_commit": current_commit,
        "requirements_installed": requirements_installed,
        "backend_changed": backend_changed,
        "frontend_changed": frontend_changed,
        "message": msg,
    }


@router.get("/check-update")
async def check_update():
    return await asyncio.to_thread(_check_update_sync)


@router.post("/apply-update")
async def apply_update():
    return await asyncio.to_thread(_apply_update_sync)
