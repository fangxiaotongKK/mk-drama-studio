import uuid
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from ..config import get_project_dir, to_media_url
from ..database import db_session
from ..services.media_service import concat_videos_ffmpeg, package_episode_export, sanitize_filename

router = APIRouter(prefix="/api/projects/{project_id}/episodes/{episode_id}/export", tags=["exports"])


class CustomExportItem(BaseModel):
    shot_id: str
    version_id: str | None = None


class CustomExportRequest(BaseModel):
    items: list[CustomExportItem] = Field(default_factory=list)
    include_script_table: bool = False
    include_audio: bool = False
    target_dir: str | None = None
    skip_zip: bool = False
    zip_only: bool = False
    target_zip_path: str | None = None


def _resolve_export_items(conn, project_id: str, episode_id: str, selected: list[CustomExportItem]):
    shots = conn.execute(
        "SELECT * FROM shots WHERE project_id = ? AND episode_id = ? AND deleted_at IS NULL ORDER BY order_index ASC",
        (project_id, episode_id),
    ).fetchall()
    shot_map = {s["id"]: s for s in shots}
    resolved = []

    if selected:
        for item in selected:
            s = shot_map.get(item.shot_id)
            if not s:
                continue
            ver = None
            if item.version_id:
                ver = conn.execute(
                    "SELECT * FROM shot_versions WHERE id = ? AND shot_id = ?",
                    (item.version_id, s["id"]),
                ).fetchone()
            if ver:
                media_path = ver["media_path"]
                ver_num = ver["version_number"]
                label = ver["label"]
                dur = ver["duration"] or s["duration"]
            else:
                media_path = s["video_path"]
                ver_num = 1
                label = "当前版本"
                dur = s["duration"]
            if media_path and Path(media_path).exists():
                resolved.append(
                    {
                        "shot_id": s["id"],
                        "order_index": s["order_index"],
                        "scene_code": s["scene_code"],
                        "scene_title": s["scene_title"],
                        "version_number": ver_num,
                        "label": label,
                        "media_path": media_path,
                        "audio_path": s["audio_path"],
                        "prompt": s["prompt"],
                        "duration": dur,
                    }
                )
    else:
        for s in shots:
            if s["video_path"] and Path(s["video_path"]).exists():
                resolved.append(
                    {
                        "shot_id": s["id"],
                        "order_index": s["order_index"],
                        "scene_code": s["scene_code"],
                        "scene_title": s["scene_title"],
                        "version_number": 1,
                        "label": "当前版本",
                        "media_path": s["video_path"],
                        "audio_path": s["audio_path"],
                        "prompt": s["prompt"],
                        "duration": s["duration"],
                    }
                )
    return resolved


@router.post("/package")
def export_episode_package(project_id: str, episode_id: str, body: CustomExportRequest):
    with db_session() as conn:
        proj = conn.execute("SELECT name FROM projects WHERE id = ?", (project_id,)).fetchone()
        ep = conn.execute(
            "SELECT * FROM episodes WHERE id = ? AND project_id = ?",
            (episode_id, project_id),
        ).fetchone()
        if not ep:
            raise HTTPException(status_code=404, detail="分集不存在")
        items = _resolve_export_items(conn, project_id, episode_id, body.items)
    if not items:
        raise HTTPException(status_code=400, detail="没有可导出的已生成视频片段，请先生成至少一个分镜视频。")
    return package_episode_export(
        project_id=project_id,
        episode_number=ep["episode_number"],
        episode_title=ep["title"],
        items=items,
        include_script_table=body.include_script_table,
        include_audio=body.include_audio,
        target_dir=body.target_dir,
        skip_zip=body.skip_zip,
        project_name=proj["name"] if proj else "",
        zip_only=body.zip_only,
        target_zip_path=body.target_zip_path,
    )


@router.post("/concat-preview")
def export_episode_concat(project_id: str, episode_id: str, body: CustomExportRequest):
    with db_session() as conn:
        ep = conn.execute(
            "SELECT * FROM episodes WHERE id = ? AND project_id = ?",
            (episode_id, project_id),
        ).fetchone()
        if not ep:
            raise HTTPException(status_code=404, detail="分集不存在")
        items = _resolve_export_items(conn, project_id, episode_id, body.items)
    if not items:
        raise HTTPException(status_code=400, detail="没有可拼接的已生成视频片段。")

    out_dir = get_project_dir(project_id) / "exports"
    out_path = out_dir / f"EP{ep['episode_number']:02d}_{sanitize_filename(ep['title'])}_粗剪_{uuid.uuid4().hex[:6]}.mp4"
    concat_videos_ffmpeg([Path(it["media_path"]) for it in items], out_path)
    total_duration = sum(int(it.get("duration") or 0) for it in items)
    return {
        "video_url": to_media_url(out_path),
        "file_path": str(out_path),
        "clip_count": len(items),
        "total_duration": total_duration,
    }
