"""Silent background server entrypoint for MK 短剧工坊 (safe under pythonw.exe with zero console window)."""

from __future__ import annotations

import os
import sys
import traceback
from datetime import datetime
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
DATA_DIR = BACKEND_DIR / "app" / "data"
DATA_DIR.mkdir(parents=True, exist_ok=True)

LOG_PATH = DATA_DIR / "server.log"
PID_PATH = DATA_DIR / "server.pid"

# Keep log file tidy (rotate if > 5 MB)
try:
    if LOG_PATH.is_file() and LOG_PATH.stat().st_size > 5 * 1024 * 1024:
        old_log = DATA_DIR / "server.log.old"
        if old_log.exists():
            old_log.unlink(missing_ok=True)
        LOG_PATH.rename(old_log)
except Exception:
    pass

_log_fh = open(LOG_PATH, "a", encoding="utf-8", errors="replace", buffering=1)
sys.stdout = _log_fh
sys.stderr = _log_fh

os.environ.setdefault("PYTHONUTF8", "1")
os.environ.setdefault("PYTHONIOENCODING", "utf-8")

# Ensure backend directory is importable regardless of embedded ._pth quirks
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def main() -> None:
    try:
        PID_PATH.write_text(str(os.getpid()), encoding="ascii")
    except Exception:
        pass

    print(f"\n=== MK 短剧工坊启动 ({datetime.now().strftime('%Y-%m-%d %H:%M:%S')}, PID={os.getpid()}) ===")
    try:
        import uvicorn

        uvicorn.run(
            "app.main:app",
            host="127.0.0.1",
            port=8765,
            use_colors=False,
            log_level="info",
        )
    except Exception:
        traceback.print_exc()
        raise
    finally:
        try:
            if PID_PATH.is_file() and PID_PATH.read_text(encoding="ascii").strip() == str(os.getpid()):
                PID_PATH.unlink(missing_ok=True)
        except Exception:
            pass


if __name__ == "__main__":
    main()
