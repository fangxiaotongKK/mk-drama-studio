import os
from pathlib import Path
import shutil
import subprocess
from typing import Any

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
PROJECTS_DIR = DATA_DIR / "projects"
CANVASES_DIR = DATA_DIR / "canvases"
EXPORTS_DIR = DATA_DIR / "exports"
DB_PATH = DATA_DIR / "studio.db"

DATA_DIR.mkdir(parents=True, exist_ok=True)
PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
CANVASES_DIR.mkdir(parents=True, exist_ok=True)
EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

HOST = "127.0.0.1"
PORT = 8765


def subprocess_no_window_kwargs() -> dict[str, Any]:
    """Ensure child processes (ffmpeg/git/pip/etc.) never flash a black console window on Windows."""
    if os.name == "nt":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 0
        return {
            "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
            "startupinfo": si,
        }
    return {}


def _resolve_ffmpeg() -> str:
    # 1. Prefer bundled ffmpeg inside portable runtime/ if present
    repo_root = BASE_DIR.parent.parent
    bundled = repo_root / "runtime" / "ffmpeg" / ("ffmpeg.exe" if os.name == "nt" else "ffmpeg")
    if bundled.is_file():
        return str(bundled)
    # 2. Prefer bundled imageio-ffmpeg wheel binary (always self-contained, zero external install)
    try:
        import imageio_ffmpeg

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).is_file():
            return exe
    except Exception:
        pass
    # 3. Fallback to system PATH
    found = shutil.which("ffmpeg")
    if found:
        return found
    return "ffmpeg"


FFMPEG_BIN = _resolve_ffmpeg()
FFPROBE_BIN = shutil.which("ffprobe") or "ffprobe"


def get_project_dir(project_id: str) -> Path:
    p = PROJECTS_DIR / project_id
    for sub in ("assets", "shots", "frames", "staging", "audio", "uploads", "exports"):
        (p / sub).mkdir(parents=True, exist_ok=True)
    return p


def get_canvas_dir(canvas_id: str) -> Path:
    p = CANVASES_DIR / canvas_id
    for sub in ("uploads", "generated", "frames", "compressed"):
        (p / sub).mkdir(parents=True, exist_ok=True)
    return p


def to_media_url(file_path: Path) -> str:
    rel = file_path.resolve().relative_to(DATA_DIR.resolve())
    return "/media/" + rel.as_posix()
