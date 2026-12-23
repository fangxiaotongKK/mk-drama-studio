from pathlib import Path
import shutil

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
PROJECTS_DIR = DATA_DIR / "projects"
EXPORTS_DIR = DATA_DIR / "exports"
DB_PATH = DATA_DIR / "studio.db"

DATA_DIR.mkdir(parents=True, exist_ok=True)
PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

HOST = "127.0.0.1"
PORT = 8765

def _resolve_ffmpeg() -> str:
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return "ffmpeg"


FFMPEG_BIN = _resolve_ffmpeg()
FFPROBE_BIN = shutil.which("ffprobe") or "ffprobe"


def get_project_dir(project_id: str) -> Path:
    p = PROJECTS_DIR / project_id
    for sub in ("assets", "shots", "frames", "staging", "audio", "uploads", "exports"):
        (p / sub).mkdir(parents=True, exist_ok=True)
    return p


def to_media_url(file_path: Path) -> str:
    rel = file_path.resolve().relative_to(DATA_DIR.resolve())
    return "/media/" + rel.as_posix()
