"""
手动检查更新与一键拉取更新接口（仅在用户点击「检查更新」时触发，启动时不自动拉取）。
支持双模式：
1. Git 模式（本机已安装 Git 且存在 .git）：使用 git fetch / git pull --ff-only 增量同步；
2. 免 Git 直连模式（同事电脑没装 Git 也能用）：通过 GitHub 公开 API 比对最新提交，并下载源码 ZIP 精准覆盖更新；
两种模式均严守隐私边界：绝不触碰 backend/app/data/（剧本、资产图、成片与 API 密钥）和 .venv/。
"""

import asyncio
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter
from pydantic import BaseModel

from ..config import subprocess_no_window_kwargs

router = APIRouter(prefix="/api/system", tags=["system"])

REPO_ROOT = Path(__file__).resolve().parents[3]
GITHUB_OWNER = "fangxiaotongKK"
GITHUB_REPO = "mk-drama-studio"
GITHUB_BRANCH = "main"
VERSION_FILE = REPO_ROOT / ".version.json"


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
            **subprocess_no_window_kwargs(),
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


def _read_local_version_file() -> dict[str, str] | None:
    if not VERSION_FILE.is_file():
        return None
    try:
        data = json.loads(VERSION_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("hash"):
            return {
                "hash": str(data.get("hash") or "")[:7],
                "full_hash": str(data.get("full_hash") or data.get("hash") or ""),
                "message": str(data.get("message") or "本地版本"),
                "date": str(data.get("date") or ""),
            }
    except Exception:
        pass
    return None


def _write_local_version_file(commit: dict[str, str]) -> None:
    try:
        VERSION_FILE.write_text(json.dumps(commit, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def _install_requirements() -> bool:
    req_file = REPO_ROOT / "backend" / "requirements.txt"
    if not req_file.is_file():
        return False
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
        **subprocess_no_window_kwargs(),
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
            **subprocess_no_window_kwargs(),
        )
    return True


def _fetch_github_commits_public(client: httpx.Client) -> list[dict[str, str]]:
    """Fetch recent commits via GitHub's public Atom feed (no 60/hr api.github.com rate limit)."""
    headers = {"User-Agent": "MK-Drama-Studio/1.0"}
    r = client.get(
        f"https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}/commits/{GITHUB_BRANCH}.atom",
        headers=headers,
    )
    if r.status_code == 200 and r.text.strip():
        root = ET.fromstring(r.text)
        ns = {"a": "http://www.w3.org/2005/Atom"}
        out: list[dict[str, str]] = []
        for entry in root.findall("a:entry", ns)[:20]:
            raw_id = entry.findtext("a:id", "", ns) or ""
            sha = raw_id.rsplit("/", 1)[-1].strip()
            raw_title = (entry.findtext("a:title", "", ns) or "").strip()
            title = raw_title.splitlines()[0].strip() if raw_title else ""
            upd = (entry.findtext("a:updated", "", ns) or "").replace("T", " ")[:16]
            if sha:
                out.append({"hash": sha[:7], "full_hash": sha, "message": title, "date": upd})
        if out:
            return out

    # Fallback to REST API if Atom feed unavailable
    r2 = client.get(
        f"https://api.github.com/repos/{GITHUB_OWNER}/{GITHUB_REPO}/commits",
        params={"sha": GITHUB_BRANCH, "per_page": 20},
        headers={**headers, "Accept": "application/vnd.github+json"},
    )
    r2.raise_for_status()
    items = r2.json() or []
    out2: list[dict[str, str]] = []
    for it in items:
        sha = str(it.get("sha") or "")
        cm = it.get("commit") or {}
        msg = str(cm.get("message") or "").splitlines()[0].strip()
        dt = str((cm.get("committer") or {}).get("date") or "").replace("T", " ")[:16]
        if sha:
            out2.append({"hash": sha[:7], "full_hash": sha, "message": msg, "date": dt})
    return out2


def _check_update_via_github_api() -> dict[str, Any]:
    local_v = _read_local_version_file()
    local_full = (local_v or {}).get("full_hash", "")
    local_short = (local_v or {}).get("hash", "")
    try:
        with httpx.Client(timeout=20.0, follow_redirects=True) as client:
            items = _fetch_github_commits_public(client)
    except Exception as exc:
        return {
            "ok": False,
            "git_available": False,
            "remote_configured": True,
            "current_commit": local_v,
            "has_update": False,
            "behind_count": 0,
            "commits": [],
            "message": f"连接 GitHub 检查更新失败：{exc}",
        }

    if not items:
        return {
            "ok": True,
            "git_available": False,
            "remote_configured": True,
            "current_commit": local_v,
            "has_update": False,
            "behind_count": 0,
            "commits": [],
            "message": "远端暂无新版本",
        }

    latest = items[0]
    pending: list[dict[str, str]] = []
    matched = False
    for f in items:
        if (local_full and f["full_hash"] == local_full) or (local_short and f["hash"] == local_short):
            matched = True
            break
        pending.append({"hash": f["hash"], "message": f["message"], "date": f["date"]})

    if not local_v:
        pending = [{"hash": latest["hash"], "message": latest["message"], "date": latest["date"]}]

    has_update = len(pending) > 0 if matched or not local_v else (latest["hash"] != local_short)
    behind = len(pending) if has_update else 0

    return {
        "ok": True,
        "git_available": False,
        "remote_configured": True,
        "remote_url": f"https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}",
        "branch": GITHUB_BRANCH,
        "current_commit": local_v or {"hash": "local", "message": "本地绿色版", "date": ""},
        "latest_commit": {"hash": latest["hash"], "message": latest["message"], "date": latest["date"]},
        "has_update": has_update,
        "behind_count": behind,
        "commits": pending if has_update else [],
        "message": f"发现 {behind} 条新版本更新" if has_update else "当前已是最新版本",
    }


def _apply_update_via_github_zip() -> dict[str, Any]:
    headers = {"User-Agent": "MK-Drama-Studio/1.0"}
    try:
        with httpx.Client(timeout=120.0, follow_redirects=True) as client:
            latest_commit = None
            try:
                commits = _fetch_github_commits_public(client)
                if commits:
                    latest_commit = commits[0]
            except Exception:
                pass

            zip_r = client.get(
                f"https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}/archive/refs/heads/{GITHUB_BRANCH}.zip",
                headers=headers,
            )
            if zip_r.status_code >= 400:
                return {"ok": False, "message": f"下载更新包失败 ({zip_r.status_code})，请稍后重试。"}
            raw_zip = zip_r.content
    except Exception as exc:
        return {"ok": False, "message": f"下载更新包失败：{exc}"}

    protected_prefixes = ("backend/app/data/", "backend/.venv/", "runtime/", "frontend/node_modules/", ".git/")
    old_req = (REPO_ROOT / "backend" / "requirements.txt").read_bytes() if (REPO_ROOT / "backend" / "requirements.txt").is_file() else b""
    backend_changed = False
    frontend_changed = False
    written = 0

    with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            parts = info.filename.split("/", 1)
            if len(parts) < 2 or not parts[1]:
                continue
            rel = parts[1]
            if any(rel.startswith(p) for p in protected_prefixes) or rel.endswith((".db", ".db-shm", ".db-wal")):
                continue
            target = (REPO_ROOT / rel).resolve()
            if not str(target).startswith(str(REPO_ROOT.resolve())):
                continue
            data = zf.read(info)
            if target.is_file():
                try:
                    if target.read_bytes() == data:
                        continue
                except Exception:
                    pass
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            written += 1
            if rel.startswith("backend/app/") and rel.endswith(".py"):
                backend_changed = True
            if rel.startswith("frontend/dist/"):
                frontend_changed = True

    new_req = (REPO_ROOT / "backend" / "requirements.txt").read_bytes() if (REPO_ROOT / "backend" / "requirements.txt").is_file() else b""
    req_installed = False
    if new_req != old_req:
        req_installed = _install_requirements()

    if latest_commit:
        _write_local_version_file(latest_commit)

    if written == 0:
        msg = "当前已是最新版本，无需更新。"
    elif backend_changed:
        msg = f"已更新 {written} 个文件！本次包含后端改动，点击下方「重启服务并刷新」即可自动生效。"
    else:
        msg = f"已更新 {written} 个文件！点击下方「立即刷新页面」即可使用新版。"

    return {
        "ok": True,
        "changed_count": written,
        "current_commit": latest_commit,
        "requirements_installed": req_installed,
        "backend_changed": backend_changed,
        "frontend_changed": frontend_changed,
        "message": msg,
    }


def _check_update_sync() -> dict[str, Any]:
    # Prefer native Git when both Git and .git are available; otherwise seamlessly use public GitHub HTTP API
    if not shutil.which("git") or not (REPO_ROOT / ".git").exists():
        return _check_update_via_github_api()

    rc_b, branch_out, _ = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], timeout=10)
    branch = branch_out if rc_b == 0 and branch_out else "main"
    current_commit = _get_commit_info("HEAD")

    rc_r, remote_url, _ = _run_git(["remote", "get-url", "origin"], timeout=10)
    if rc_r != 0 or not remote_url:
        return _check_update_via_github_api()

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
            "message": f"拉取远端版本信息失败：{err_f or '请检查网络或代理设置'}",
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
        return _apply_update_via_github_zip()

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
        requirements_installed = _install_requirements()

    backend_changed = any(f.startswith("backend/app/") and f.endswith(".py") for f in changed_files)
    frontend_changed = any(f.startswith("frontend/dist/") for f in changed_files)

    if not changed_files:
        msg = "当前已是最新版本，无需更新。"
    elif backend_changed:
        msg = "更新完成！本次包含后端代码改动，点击下方「重启服务并刷新」即可自动生效。"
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


@router.post("/restart")
async def restart_server():
    """静默重启本地后端服务（无黑框），用于后端代码更新后一键生效。"""
    launcher_exe = REPO_ROOT / "MK短剧工坊.exe"
    ps1 = REPO_ROOT / "launch_studio.ps1"
    creation_flags = 0
    if os.name == "nt":
        creation_flags = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        )
    if launcher_exe.is_file():
        cmd = [str(launcher_exe), "--restart", "--no-browser", "--delay", "600"]
    elif ps1.is_file():
        cmd = [
            "powershell.exe",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            str(ps1),
            "-Restart",
            "-NoBrowser",
            "-DelayMs",
            "600",
        ]
    else:
        return {"ok": False, "message": "未找到启动程序"}
    subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
        creationflags=creation_flags,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
    )
    return {"ok": True, "message": "正在静默重启本地服务..."}


class PickFolderBody(BaseModel):
    title: str = "选择导出文件夹"
    initial_dir: str = ""


class PickSaveFileBody(BaseModel):
    title: str = "另存为 ZIP 压缩包"
    default_name: str = "export.zip"
    initial_dir: str = ""
    filter_spec: str = "ZIP 压缩包 (*.zip)|*.zip|所有文件 (*.*)|*.*"


class OpenFolderBody(BaseModel):
    path: str


def _pick_folder_dialog_sync(title: str, initial_dir: str) -> str:
    if os.name != "nt":
        return ""
    cs_source = """
using System;
using System.Runtime.InteropServices;

public static class ModernFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialog {}

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex();
        void Advise(); void Unadvise();
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler(); void GetParent();
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
        void GetAttributes(); void Compare();
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, out IShellItem ppv);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    public static string Pick(string title, string initialDir) {
        var dlg = (IFileOpenDialog)new FileOpenDialog();
        uint opts;
        dlg.GetOptions(out opts);
        dlg.SetOptions(opts | 0x20 | 0x40);
        if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
        if (!string.IsNullOrEmpty(initialDir) && System.IO.Directory.Exists(initialDir)) {
            Guid iid = typeof(IShellItem).GUID;
            IShellItem folder;
            if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out folder) == 0 && folder != null) {
                dlg.SetFolder(folder);
            }
        }
        int hr = dlg.Show(GetForegroundWindow());
        if (hr != 0) return "";
        IShellItem item;
        dlg.GetResult(out item);
        string path;
        item.GetDisplayName(0x80058000, out path);
        return path ?? "";
    }
}
"""
    safe_title = (title or "选择导出文件夹").replace("'", "''")
    safe_init = (initial_dir or "").replace("'", "''")
    ps_script = (
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n"
        f"Add-Type -TypeDefinition @'\n{cs_source}\n'@\n"
        f"$p = [ModernFolderPicker]::Pick('{safe_title}', '{safe_init}')\n"
        "if ($p) { Write-Output $p }\n"
    )
    encoded = base64.b64encode(ps_script.encode("utf-16-le")).decode("ascii")
    res = subprocess.run(
        ["powershell.exe", "-NoProfile", "-STA", "-EncodedCommand", encoded],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="ignore",
        timeout=300,
        **subprocess_no_window_kwargs(),
    )
    return (res.stdout or "").strip()


@router.post("/pick-folder")
async def pick_folder(body: PickFolderBody):
    picked = await asyncio.to_thread(_pick_folder_dialog_sync, body.title, body.initial_dir)
    return {"path": picked, "cancelled": not bool(picked)}


def _pick_save_file_dialog_sync(
    title: str, default_name: str, initial_dir: str, filter_spec: str
) -> str:
    if os.name != "nt":
        return ""
    safe_title = (title or "另存为").replace("'", "''")
    safe_name = (default_name or "export.zip").replace("'", "''")
    safe_init = (initial_dir or "").replace("'", "''")
    safe_filter = (filter_spec or "ZIP 压缩包 (*.zip)|*.zip|所有文件 (*.*)|*.*").replace("'", "''")
    cs_owner = """
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class MkFgOwner : IWin32Window {
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    private readonly IntPtr _hwnd;
    public MkFgOwner() { _hwnd = GetForegroundWindow(); }
    public IntPtr Handle { get { return _hwnd; } }
}
"""
    ps_script = (
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n"
        "Add-Type -AssemblyName System.Windows.Forms\n"
        f"Add-Type -TypeDefinition @'\n{cs_owner}\n'@ -ReferencedAssemblies System.Windows.Forms\n"
        "$dlg = New-Object System.Windows.Forms.SaveFileDialog\n"
        f"$dlg.Title = '{safe_title}'\n"
        f"$dlg.FileName = '{safe_name}'\n"
        f"$dlg.Filter = '{safe_filter}'\n"
        "$dlg.OverwritePrompt = $true\n"
        "$dlg.AddExtension = $true\n"
        "$dlg.RestoreDirectory = $true\n"
        f"if ('{safe_init}' -and (Test-Path -LiteralPath '{safe_init}')) {{ $dlg.InitialDirectory = '{safe_init}' }}\n"
        "$owner = New-Object MkFgOwner\n"
        "if ($owner.Handle -ne [IntPtr]::Zero) {\n"
        "    $dr = $dlg.ShowDialog($owner)\n"
        "} else {\n"
        "    $dr = $dlg.ShowDialog()\n"
        "}\n"
        "if ($dr -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.FileName }\n"
    )
    encoded = base64.b64encode(ps_script.encode("utf-16-le")).decode("ascii")
    res = subprocess.run(
        ["powershell.exe", "-NoProfile", "-STA", "-EncodedCommand", encoded],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="ignore",
        timeout=300,
        **subprocess_no_window_kwargs(),
    )
    return (res.stdout or "").strip()


@router.post("/pick-save-file")
async def pick_save_file(body: PickSaveFileBody):
    picked = await asyncio.to_thread(
        _pick_save_file_dialog_sync,
        body.title,
        body.default_name,
        body.initial_dir,
        body.filter_spec,
    )
    return {"path": picked, "cancelled": not bool(picked)}


@router.post("/open-folder")
async def open_folder(body: OpenFolderBody):
    p = Path(body.path.strip())
    if not p.exists():
        return {"ok": False, "message": "文件夹不存在"}
    if os.name == "nt":
        subprocess.Popen(
            ["explorer.exe", str(p)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    return {"ok": True}
