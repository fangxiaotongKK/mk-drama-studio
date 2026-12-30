from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .config import DATA_DIR, FFMPEG_BIN
from .database import init_db
from .routers import assets, automation, canvases, exports, projects, providers, shots, system, tasks
from .services.seed import seed_initial_data
from .services.task_runner import task_manager


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    seed_initial_data()
    # Auto-clean orphaned deleted canvas files older than 3 days on startup (never touches active nodes/versions/assets)
    try:
        canvases.cleanup_canvas_orphan_files(min_age_sec=3 * 86400)
    except Exception:
        pass
    task_manager.start()
    yield
    await task_manager.stop()


app = FastAPI(
    title="MK 短剧工坊 API",
    version="2.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/media", StaticFiles(directory=str(DATA_DIR)), name="media")

app.include_router(providers.router)
app.include_router(projects.router)
app.include_router(automation.router)
app.include_router(assets.router)
app.include_router(shots.router)
app.include_router(tasks.router)
app.include_router(exports.router)
app.include_router(canvases.router)
app.include_router(system.router)


@app.get("/api/health")
def health():
    return {"status": "ok", "ffmpeg": FFMPEG_BIN}


# Optional: serve built frontend dist with SPA fallback if present
FRONTEND_DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"
if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="frontend-assets")

    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        if full_path.startswith("api/") or full_path.startswith("media/"):
            raise HTTPException(status_code=404, detail="Not found")
        candidate = FRONTEND_DIST / full_path
        if full_path and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(FRONTEND_DIST / "index.html")
