import asyncio
import base64
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

from ..adapters import get_llm_adapter
from ..config import DATA_DIR, get_project_dir, to_media_url
from ..database import db_session, dumps, loads, now_iso
from ..services.dialogue_check_service import analyze_shot_dialogue, get_cached_dialogue_check
from ..services.media_service import (
    build_shot_video_label,
    capture_video_frame,
    compress_video_for_preview,
    extract_audio_segment,
    extract_video_frame_bytes,
    sanitize_filename,
    save_uploaded_file,
    sync_character_voice_config,
)
from ..services.task_runner import task_manager

router = APIRouter(prefix="/api/projects/{project_id}", tags=["shots"])


class ShotCreate(BaseModel):
    episode_id: str
    order_index: int | None = None
    scene_code: str = "1-1"
    scene_title: str = "1-1 默认场次 日 内"
    prompt: str = ""
    bound_assets: list[dict[str, Any]] = Field(default_factory=list)
    generation_mode: str = "multi_ref"
    resolution: str = "720P"
    duration: int = 5


class ShotUpdate(BaseModel):
    order_index: int | None = None
    scene_code: str | None = None
    scene_title: str | None = None
    prompt: str | None = None
    bound_assets: list[dict[str, Any]] | None = None
    generation_mode: str | None = None
    first_frame_url: str | None = None
    last_frame_url: str | None = None
    video_model_id: str | None = None
    image_model_id: str | None = None
    resolution: str | None = None
    duration: int | None = None


class GenerateKeyframeBody(BaseModel):
    slot: str = "first_frame"  # first_frame | last_frame
    provider_id: str | None = None
    prompt: str | None = None


class GenerateVideoBody(BaseModel):
    provider_id: str | None = None
    model_name: str | None = None
    prompt: str | None = None
    resolution: str | None = None
    ratio: str | None = None
    duration: int | None = None
    generation_mode: str | None = None
    excluded_voice_asset_ids: list[str] = Field(default_factory=list)


class BatchGenerateShotsBody(BaseModel):
    shot_ids: list[str]
    provider_id: str | None = None
    resolution: str | None = None


class StagingSaveBody(BaseModel):
    image_data_url: str
    config: dict[str, Any] = Field(default_factory=dict)
    bind_to_shot: bool = True
    set_as_first_frame: bool = False
    name: str = "站位构图参考"


class FrameCaptureBody(BaseModel):
    timestamp_sec: float = 0.0
    name: str = ""
    set_as_next_first_frame: bool = False


class SaveLabeledFrameBody(BaseModel):
    image_data_url: str
    name: str = "标人站位帧"
    bind_to_next_shot: bool = True
    set_as_next_first_frame: bool = False


class ExtractVoiceBody(BaseModel):
    start_sec: float = 0.0
    end_sec: float = 5.0
    format: str = "mp3"  # mp3 | wav
    target_asset_id: str | None = None
    voice_name: str = ""
    sync_all_variants: bool = True


class ScheduleVideoCreateBody(BaseModel):
    scope: str = "shot"  # shot | episode
    shot_ids: list[str]
    scheduled_ts: float
    scheduled_label: str
    provider_id: str | None = None
    model_name: str | None = None
    resolution: str | None = None
    interval_sec: int = 0
    excluded_voice_asset_ids: list[str] = Field(default_factory=list)


class AssignAssetToFrameBody(BaseModel):
    slot: str  # first_frame | last_frame
    asset_id: str


def _serialize_shot(conn, row: Any) -> dict[str, Any]:
    vrows = conn.execute(
        "SELECT * FROM shot_versions WHERE shot_id = ? ORDER BY created_at DESC, version_number DESC",
        (row["id"],),
    ).fetchall()
    versions = [
        {
            "id": v["id"],
            "version_number": v["version_number"],
            "kind": v["kind"],
            "label": v["label"],
            "media_url": v["media_url"],
            "prompt": v["prompt"],
            "model_id": v["model_id"],
            "resolution": v["resolution"],
            "duration": v["duration"],
            "is_selected": bool(v["is_selected"]),
            "created_at": v["created_at"],
        }
        for v in vrows
    ]
    bound_assets = loads(row["bound_assets_json"], [])
    if isinstance(bound_assets, list) and bound_assets:
        aids = [ba.get("asset_id") for ba in bound_assets if isinstance(ba, dict) and ba.get("asset_id")]
        if aids:
            placeholders = ",".join("?" for _ in aids)
            arows = conn.execute(
                f"SELECT id, name, image_url FROM assets WHERE id IN ({placeholders})",
                aids,
            ).fetchall()
            amap = {a["id"]: a for a in arows}
            for ba in bound_assets:
                if isinstance(ba, dict) and ba.get("asset_id") in amap:
                    live = amap[ba["asset_id"]]
                    if live["image_url"]:
                        ba["image_url"] = live["image_url"]
                    if live["name"]:
                        ba["name"] = live["name"]
    return {
        "id": row["id"],
        "episode_id": row["episode_id"],
        "project_id": row["project_id"],
        "order_index": row["order_index"],
        "scene_code": row["scene_code"],
        "scene_title": row["scene_title"],
        "prompt": row["prompt"],
        "bound_assets": bound_assets,
        "generation_mode": row["generation_mode"],
        "first_frame_url": row["first_frame_url"],
        "last_frame_url": row["last_frame_url"],
        "staging_image_url": row["staging_image_url"],
        "staging_config": loads(row["staging_config_json"], {}),
        "video_model_id": row["video_model_id"],
        "image_model_id": row["image_model_id"],
        "resolution": row["resolution"],
        "duration": row["duration"],
        "video_url": row["video_url"],
        "audio_url": row["audio_url"],
        "status": row["status"],
        "deleted_at": row["deleted_at"],
        "versions": versions,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


@router.get("/episodes/{episode_id}/shots")
def list_shots(project_id: str, episode_id: str, include_deleted: bool = False):
    with db_session() as conn:
        sql = "SELECT * FROM shots WHERE project_id = ? AND episode_id = ?"
        if not include_deleted:
            sql += " AND deleted_at IS NULL"
        sql += " ORDER BY order_index ASC, created_at ASC"
        rows = conn.execute(sql, (project_id, episode_id)).fetchall()
        return [_serialize_shot(conn, r) for r in rows]


@router.post("/episodes/{episode_id}/split-shots")
def split_episode_shots(project_id: str, episode_id: str, provider_id: str | None = None):
    return task_manager.enqueue(
        project_id=project_id,
        episode_id=episode_id,
        target_type="episode",
        target_id=episode_id,
        task_type="split_shots",
        title="AI 拆解单集分镜脚本",
        provider_id=provider_id,
    )


@router.post("/shots")
def create_shot(project_id: str, body: ShotCreate):
    sid = f"shot_{uuid.uuid4().hex[:10]}"
    ts = now_iso()
    with db_session() as conn:
        max_idx = conn.execute(
            "SELECT COALESCE(MAX(order_index), 0) AS m FROM shots WHERE episode_id = ? AND deleted_at IS NULL",
            (body.episode_id,),
        ).fetchone()["m"]
        insert_idx = body.order_index if body.order_index is not None else int(max_idx) + 1
        if body.order_index is not None:
            conn.execute(
                "UPDATE shots SET order_index = order_index + 1 WHERE episode_id = ? AND deleted_at IS NULL AND order_index >= ?",
                (body.episode_id, insert_idx),
            )
        conn.execute(
            """
            INSERT INTO shots (id, episode_id, project_id, order_index, scene_code, scene_title, prompt,
                               bound_assets_json, generation_mode, resolution, duration, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
            """,
            (
                sid,
                body.episode_id,
                project_id,
                insert_idx,
                body.scene_code,
                body.scene_title,
                body.prompt,
                dumps(body.bound_assets),
                body.generation_mode,
                body.resolution,
                body.duration,
                ts,
                ts,
            ),
        )
        row = conn.execute("SELECT * FROM shots WHERE id = ?", (sid,)).fetchone()
        return _serialize_shot(conn, row)


@router.patch("/shots/{shot_id}")
def update_shot(project_id: str, shot_id: str, body: ShotUpdate):
    ts = now_iso()
    fields = ["updated_at = ?"]
    params: list[Any] = [ts]
    for k, v in body.model_dump(exclude_none=True).items():
        if k == "bound_assets":
            fields.append("bound_assets_json = ?")
            params.append(dumps(v))
        else:
            fields.append(f"{k} = ?")
            params.append(v)
    params.extend([shot_id, project_id])
    with db_session() as conn:
        conn.execute(f"UPDATE shots SET {', '.join(fields)} WHERE id = ? AND project_id = ?", params)
        row = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="分镜不存在")
        return _serialize_shot(conn, row)


@router.delete("/shots/{shot_id}")
def delete_shot(project_id: str, shot_id: str):
    with db_session() as conn:
        conn.execute(
            "UPDATE shots SET deleted_at = ?, updated_at = ? WHERE id = ? AND project_id = ?",
            (now_iso(), now_iso(), shot_id, project_id),
        )
    return {"ok": True}


@router.post("/shots/{shot_id}/restore")
def restore_shot(project_id: str, shot_id: str):
    with db_session() as conn:
        conn.execute(
            "UPDATE shots SET deleted_at = NULL, updated_at = ? WHERE id = ? AND project_id = ?",
            (now_iso(), shot_id, project_id),
        )
        row = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
        return _serialize_shot(conn, row)


@router.post("/shots/{shot_id}/generate-keyframe")
def generate_shot_keyframe(project_id: str, shot_id: str, body: GenerateKeyframeBody):
    with db_session() as conn:
        shot = conn.execute("SELECT order_index, episode_id FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
    slot_cn = "首帧" if body.slot == "first_frame" else "尾帧"
    return task_manager.enqueue(
        project_id=project_id,
        episode_id=shot["episode_id"],
        target_type="shot",
        target_id=shot_id,
        task_type="generate_keyframe",
        title=f"生成片段 {shot['order_index']} {slot_cn}",
        provider_id=body.provider_id,
        payload=body.model_dump(),
    )


@router.post("/shots/{shot_id}/upload-frame")
async def upload_shot_frame(
    project_id: str,
    shot_id: str,
    slot: str = Form("first_frame"),
    file: UploadFile = File(...),
):
    content = await file.read()
    out_path, media_url = save_uploaded_file(project_id, "frames", file.filename or "frame.png", content)
    ts = now_iso()
    col_url = "first_frame_url" if slot == "first_frame" else "last_frame_url"
    col_path = "first_frame_path" if slot == "first_frame" else "last_frame_path"
    with db_session() as conn:
        shot = conn.execute("SELECT * FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
        max_v = conn.execute(
            "SELECT COALESCE(MAX(version_number), 0) AS m FROM shot_versions WHERE shot_id = ? AND kind = ?",
            (shot_id, slot),
        ).fetchone()["m"]
        next_v = int(max_v) + 1
        conn.execute("UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind = ?", (shot_id, slot))
        conn.execute(
            """
            INSERT INTO shot_versions (id, shot_id, version_number, kind, label, media_url, media_path,
                                       prompt, resolution, duration, is_selected, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, '本地导入', 0, 1, ?)
            """,
            (
                f"sv_{uuid.uuid4().hex[:10]}",
                shot_id,
                next_v,
                slot,
                f"{'首帧' if slot == 'first_frame' else '尾帧'}V{next_v:02d}-本地上传",
                media_url,
                str(out_path),
                shot["prompt"],
                ts,
            ),
        )
        conn.execute(
            f"UPDATE shots SET {col_url} = ?, {col_path} = ?, updated_at = ? WHERE id = ?",
            (media_url, str(out_path), ts, shot_id),
        )
        row = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
        return _serialize_shot(conn, row)


@router.post("/shots/{shot_id}/assign-frame-from-asset")
def assign_frame_from_asset(project_id: str, shot_id: str, body: AssignAssetToFrameBody):
    ts = now_iso()
    col_url = "first_frame_url" if body.slot == "first_frame" else "last_frame_url"
    col_path = "first_frame_path" if body.slot == "first_frame" else "last_frame_path"
    with db_session() as conn:
        asset = conn.execute("SELECT * FROM assets WHERE id = ? AND project_id = ?", (body.asset_id, project_id)).fetchone()
        if not asset or not asset["image_url"]:
            raise HTTPException(status_code=400, detail="目标资产尚未有图片")
        conn.execute(
            f"UPDATE shots SET {col_url} = ?, {col_path} = ?, updated_at = ? WHERE id = ? AND project_id = ?",
            (asset["image_url"], asset["image_path"], ts, shot_id, project_id),
        )
        row = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
        return _serialize_shot(conn, row)


@router.post("/shots/{shot_id}/upload-video")
async def upload_shot_video(project_id: str, shot_id: str, file: UploadFile = File(...)):
    content = await file.read()
    out_path, media_url = save_uploaded_file(project_id, "shots", file.filename or "clip.mp4", content)
    ts = now_iso()
    with db_session() as conn:
        shot = conn.execute("SELECT * FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
        label, next_v = build_shot_video_label(conn, shot)
        conn.execute(
            "UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind IN ('video', 'upscale', 'de_subtitle')",
            (shot_id,),
        )
        conn.execute(
            """
            INSERT INTO shot_versions (id, shot_id, version_number, kind, label, media_url, media_path,
                                       prompt, resolution, duration, is_selected, created_at)
            VALUES (?, ?, ?, 'video', ?, ?, ?, ?, '本地视频', ?, 1, ?)
            """,
            (
                f"sv_{uuid.uuid4().hex[:10]}",
                shot_id,
                next_v,
                label,
                media_url,
                str(out_path),
                shot["prompt"],
                shot["duration"],
                ts,
            ),
        )
        conn.execute(
            "UPDATE shots SET video_url = ?, video_path = ?, status = 'ready', updated_at = ? WHERE id = ?",
            (media_url, str(out_path), ts, shot_id),
        )
        row = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
        return _serialize_shot(conn, row)


@router.post("/shots/{shot_id}/generate-video")
def generate_shot_video(project_id: str, shot_id: str, body: GenerateVideoBody):
    with db_session() as conn:
        shot = conn.execute("SELECT order_index, episode_id FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
    return task_manager.enqueue(
        project_id=project_id,
        episode_id=shot["episode_id"],
        target_type="shot",
        target_id=shot_id,
        task_type="generate_video",
        title=f"生成片段 {shot['order_index']} 视频",
        provider_id=body.provider_id,
        payload=body.model_dump(exclude_none=True),
    )


@router.post("/shots/batch-generate")
def batch_generate_shots(project_id: str, body: BatchGenerateShotsBody):
    tasks = []
    with db_session() as conn:
        for sid in body.shot_ids:
            shot = conn.execute("SELECT order_index, episode_id FROM shots WHERE id = ? AND project_id = ?", (sid, project_id)).fetchone()
            if shot:
                tasks.append(
                    task_manager.enqueue(
                        project_id=project_id,
                        episode_id=shot["episode_id"],
                        target_type="shot",
                        target_id=sid,
                        task_type="generate_video",
                        title=f"批量生成片段 {shot['order_index']} 视频",
                        provider_id=body.provider_id,
                        payload={"resolution": body.resolution} if body.resolution else {},
                    )
                )
    return {"count": len(tasks), "tasks": tasks}


@router.post("/shots/{shot_id}/versions/{version_id}/select")
def select_shot_version(project_id: str, shot_id: str, version_id: str):
    ts = now_iso()
    with db_session() as conn:
        ver = conn.execute("SELECT * FROM shot_versions WHERE id = ? AND shot_id = ?", (version_id, shot_id)).fetchone()
        if not ver:
            raise HTTPException(status_code=404, detail="版本不存在")
        kind = ver["kind"]
        if kind in ("video", "upscale", "de_subtitle"):
            conn.execute(
                "UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind IN ('video', 'upscale', 'de_subtitle')",
                (shot_id,),
            )
            conn.execute("UPDATE shot_versions SET is_selected = 1 WHERE id = ?", (version_id,))
            conn.execute(
                """
                UPDATE shots
                SET video_url = ?, video_path = ?,
                    video_model_id = COALESCE(NULLIF(?, ''), video_model_id),
                    resolution = COALESCE(NULLIF(?, ''), resolution),
                    duration = COALESCE(?, duration),
                    status = 'ready', updated_at = ?
                WHERE id = ?
                """,
                (
                    ver["media_url"],
                    ver["media_path"],
                    ver["model_id"],
                    ver["resolution"],
                    ver["duration"],
                    ts,
                    shot_id,
                ),
            )
        elif kind == "first_frame":
            conn.execute("UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind = 'first_frame'", (shot_id,))
            conn.execute("UPDATE shot_versions SET is_selected = 1 WHERE id = ?", (version_id,))
            conn.execute(
                "UPDATE shots SET first_frame_url = ?, first_frame_path = ?, updated_at = ? WHERE id = ?",
                (ver["media_url"], ver["media_path"], ts, shot_id),
            )
        elif kind == "last_frame":
            conn.execute("UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind = 'last_frame'", (shot_id,))
            conn.execute("UPDATE shot_versions SET is_selected = 1 WHERE id = ?", (version_id,))
            conn.execute(
                "UPDATE shots SET last_frame_url = ?, last_frame_path = ?, updated_at = ? WHERE id = ?",
                (ver["media_url"], ver["media_path"], ts, shot_id),
            )
        row = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
        return _serialize_shot(conn, row)


@router.delete("/shots/{shot_id}/versions/{version_id}")
def delete_shot_version(project_id: str, shot_id: str, version_id: str):
    """删除单个分镜版本（如不需要的抽卡或超清版本），同步释放对应本地文件并在需要时自动切换到剩余最新版本。"""
    ts = now_iso()
    file_to_remove: Path | None = None
    with db_session() as conn:
        shot = conn.execute(
            "SELECT * FROM shots WHERE id = ? AND project_id = ?",
            (shot_id, project_id),
        ).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
        ver = conn.execute(
            "SELECT * FROM shot_versions WHERE id = ? AND shot_id = ?",
            (version_id, shot_id),
        ).fetchone()
        if not ver:
            raise HTTPException(status_code=404, detail="版本不存在")

        kind = ver["kind"]
        was_selected = bool(ver["is_selected"])
        mpath = ver["media_path"]

        conn.execute("DELETE FROM shot_versions WHERE id = ?", (version_id,))

        # Only unlink disk file if no other shot_version still references the exact same path
        if mpath:
            still_used = conn.execute(
                "SELECT 1 FROM shot_versions WHERE media_path = ? LIMIT 1",
                (mpath,),
            ).fetchone()
            if not still_used:
                cand = Path(mpath)
                if cand.is_file():
                    file_to_remove = cand

        if was_selected:
            if kind in ("video", "upscale", "de_subtitle"):
                nxt = conn.execute(
                    """
                    SELECT * FROM shot_versions
                    WHERE shot_id = ? AND kind IN ('video', 'upscale', 'de_subtitle')
                    ORDER BY created_at DESC, version_number DESC LIMIT 1
                    """,
                    (shot_id,),
                ).fetchone()
                if nxt:
                    conn.execute("UPDATE shot_versions SET is_selected = 1 WHERE id = ?", (nxt["id"],))
                    conn.execute(
                        """
                        UPDATE shots
                        SET video_url = ?, video_path = ?,
                            video_model_id = COALESCE(NULLIF(?, ''), video_model_id),
                            resolution = COALESCE(NULLIF(?, ''), resolution),
                            duration = COALESCE(?, duration),
                            status = 'ready', updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            nxt["media_url"],
                            nxt["media_path"],
                            nxt["model_id"],
                            nxt["resolution"],
                            nxt["duration"],
                            ts,
                            shot_id,
                        ),
                    )
                else:
                    conn.execute(
                        "UPDATE shots SET video_url = NULL, video_path = NULL, status = 'idle', updated_at = ? WHERE id = ?",
                        (ts, shot_id),
                    )
            elif kind == "first_frame":
                nxt = conn.execute(
                    "SELECT * FROM shot_versions WHERE shot_id = ? AND kind = 'first_frame' ORDER BY created_at DESC, version_number DESC LIMIT 1",
                    (shot_id,),
                ).fetchone()
                if nxt:
                    conn.execute("UPDATE shot_versions SET is_selected = 1 WHERE id = ?", (nxt["id"],))
                    conn.execute(
                        "UPDATE shots SET first_frame_url = ?, first_frame_path = ?, updated_at = ? WHERE id = ?",
                        (nxt["media_url"], nxt["media_path"], ts, shot_id),
                    )
                else:
                    conn.execute(
                        "UPDATE shots SET first_frame_url = NULL, first_frame_path = NULL, updated_at = ? WHERE id = ?",
                        (ts, shot_id),
                    )
            elif kind == "last_frame":
                nxt = conn.execute(
                    "SELECT * FROM shot_versions WHERE shot_id = ? AND kind = 'last_frame' ORDER BY created_at DESC, version_number DESC LIMIT 1",
                    (shot_id,),
                ).fetchone()
                if nxt:
                    conn.execute("UPDATE shot_versions SET is_selected = 1 WHERE id = ?", (nxt["id"],))
                    conn.execute(
                        "UPDATE shots SET last_frame_url = ?, last_frame_path = ?, updated_at = ? WHERE id = ?",
                        (nxt["media_url"], nxt["media_path"], ts, shot_id),
                    )
                else:
                    conn.execute(
                        "UPDATE shots SET last_frame_url = NULL, last_frame_path = NULL, updated_at = ? WHERE id = ?",
                        (ts, shot_id),
                    )

        row = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
        serialized = _serialize_shot(conn, row)

    if file_to_remove:
        try:
            file_to_remove.unlink(missing_ok=True)
        except OSError:
            pass

    return serialized


@router.post("/shots/{shot_id}/staging")
def save_shot_staging(project_id: str, shot_id: str, body: StagingSaveBody):
    header, b64 = body.image_data_url.split(",", 1) if "," in body.image_data_url else ("", body.image_data_url)
    img_bytes = base64.b64decode(b64)
    out_path = get_project_dir(project_id) / "staging" / f"{shot_id}_staging_{uuid.uuid4().hex[:6]}.png"
    out_path.write_bytes(img_bytes)
    media_url = to_media_url(out_path)
    ts = now_iso()

    with db_session() as conn:
        shot = conn.execute("SELECT * FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")

        ep_row = conn.execute("SELECT episode_number FROM episodes WHERE id = ?", (shot["episode_id"],)).fetchone()
        ep_tags_json = dumps([int(ep_row["episode_number"])]) if ep_row else "[]"

        # Also save as a material asset so it appears in the left asset bar
        aid = f"ast_{uuid.uuid4().hex[:10]}"
        mat_name = body.name or f"站位图 · 片段{shot['order_index']}"
        conn.execute(
            """
            INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                episode_tags_json, image_url, image_path, status, created_at, updated_at)
            VALUES (?, ?, 'material', NULL, ?, '本地 Canvas 站位构图参考图', '', ?, ?, ?, 'ready', ?, ?)
            """,
            (aid, project_id, mat_name, ep_tags_json, media_url, str(out_path), ts, ts),
        )
        conn.execute(
            """
            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                        resolution, quality, is_selected, created_at)
            VALUES (?, ?, 1, 'V001-站位原图', ?, ?, '', '原图', '无损原图', 1, ?)
            """,
            (f"av_{uuid.uuid4().hex[:10]}", aid, media_url, str(out_path), ts),
        )

        bound = loads(shot["bound_assets_json"], [])
        if body.bind_to_shot:
            bound = [b for b in bound if not str(b.get("name", "")).startswith("站位图")]
            bound.append(
                {
                    "slot": len(bound) + 1,
                    "asset_id": aid,
                    "name": mat_name,
                    "category": "material",
                    "image_url": media_url,
                }
            )
            for i, b in enumerate(bound, start=1):
                b["slot"] = i

        if body.set_as_first_frame:
            conn.execute(
                """
                UPDATE shots
                SET staging_image_url = ?, staging_config_json = ?, bound_assets_json = ?,
                    first_frame_url = ?, first_frame_path = ?, updated_at = ?
                WHERE id = ?
                """,
                (media_url, dumps(body.config), dumps(bound), media_url, str(out_path), ts, shot_id),
            )
        else:
            conn.execute(
                """
                UPDATE shots
                SET staging_image_url = ?, staging_config_json = ?, bound_assets_json = ?, updated_at = ?
                WHERE id = ?
                """,
                (media_url, dumps(body.config), dumps(bound), ts, shot_id),
            )
        row = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
        return {"shot": _serialize_shot(conn, row), "material_asset_id": aid, "staging_image_url": media_url}


class ExtractFramePreviewBody(BaseModel):
    timestamp_sec: float = 0.0
    enhance: bool = True


@router.post("/shots/{shot_id}/extract-frame-preview")
def extract_shot_frame_preview(project_id: str, shot_id: str, body: ExtractFramePreviewBody):
    with db_session() as conn:
        shot = conn.execute("SELECT * FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot or not shot["video_path"] or not Path(shot["video_path"]).exists():
            raise HTTPException(status_code=400, detail="该片段尚未生成视频，无法截取视频帧。")
        video_path = Path(shot["video_path"])

    png_bytes, actual_ts, fps, dur = extract_video_frame_bytes(
        video_path, body.timestamp_sec, enhance=body.enhance
    )
    # Parse PNG IHDR width/height directly (bytes 16..24) without opening PIL
    width = int.from_bytes(png_bytes[16:20], "big") if len(png_bytes) >= 24 else 0
    height = int.from_bytes(png_bytes[20:24], "big") if len(png_bytes) >= 24 else 0
    b64 = base64.b64encode(png_bytes).decode("ascii")
    return {
        "image_data_url": f"data:image/png;base64,{b64}",
        "timestamp_sec": round(actual_ts, 4),
        "fps": round(fps, 3),
        "duration_sec": round(dur, 3),
        "width": width,
        "height": height,
    }


@router.post("/shots/{shot_id}/capture-frame")
def capture_shot_frame(project_id: str, shot_id: str, body: FrameCaptureBody):
    ts = now_iso()
    with db_session() as conn:
        shot = conn.execute("SELECT * FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot or not shot["video_path"] or not Path(shot["video_path"]).exists():
            raise HTTPException(status_code=400, detail="该片段尚未生成视频，无法截取视频帧。")
        out_path = get_project_dir(project_id) / "frames" / f"{shot_id}_cap_{uuid.uuid4().hex[:6]}.png"
        capture_video_frame(Path(shot["video_path"]), body.timestamp_sec, out_path)
        media_url = to_media_url(out_path)

        ep_row = conn.execute("SELECT episode_number FROM episodes WHERE id = ?", (shot["episode_id"],)).fetchone()
        ep_tags_json = dumps([int(ep_row["episode_number"])]) if ep_row else "[]"

        aid = f"ast_{uuid.uuid4().hex[:10]}"
        ep_prefix = f"EP{int(ep_row['episode_number'])}-" if ep_row else ""
        mat_name = body.name.strip() or f"{ep_prefix}截帧-片段{shot['order_index']}（{body.timestamp_sec:.1f}s）"
        conn.execute(
            """
            INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                episode_tags_json, image_url, image_path, status, created_at, updated_at)
            VALUES (?, ?, 'material', NULL, ?, '从分镜视频截取的关键帧素材', '', ?, ?, ?, 'ready', ?, ?)
            """,
            (aid, project_id, mat_name, ep_tags_json, media_url, str(out_path), ts, ts),
        )
        conn.execute(
            """
            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                        resolution, quality, is_selected, created_at)
            VALUES (?, ?, 1, 'V001-截帧原图', ?, ?, '', '原图', '无损原图', 1, ?)
            """,
            (f"av_{uuid.uuid4().hex[:10]}", aid, media_url, str(out_path), ts),
        )

        next_shot_id = None
        if body.set_as_next_first_frame:
            nxt = conn.execute(
                """
                SELECT id FROM shots
                WHERE episode_id = ? AND deleted_at IS NULL AND order_index > ?
                ORDER BY order_index ASC LIMIT 1
                """,
                (shot["episode_id"], shot["order_index"]),
            ).fetchone()
            if nxt:
                next_shot_id = nxt["id"]
                conn.execute(
                    "UPDATE shots SET first_frame_url = ?, first_frame_path = ?, updated_at = ? WHERE id = ?",
                    (media_url, str(out_path), ts, next_shot_id),
                )

    return {
        "asset_id": aid,
        "name": mat_name,
        "image_url": media_url,
        "applied_to_next_shot_id": next_shot_id,
    }


@router.post("/shots/{shot_id}/save-labeled-frame")
def save_labeled_frame(project_id: str, shot_id: str, body: SaveLabeledFrameBody):
    header, b64 = body.image_data_url.split(",", 1) if "," in body.image_data_url else ("", body.image_data_url)
    img_bytes = base64.b64decode(b64)
    out_path = get_project_dir(project_id) / "frames" / f"{shot_id}_labeled_{uuid.uuid4().hex[:6]}.png"
    out_path.write_bytes(img_bytes)
    media_url = to_media_url(out_path)
    ts = now_iso()

    with db_session() as conn:
        shot = conn.execute("SELECT * FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
        ep_row = conn.execute("SELECT episode_number FROM episodes WHERE id = ?", (shot["episode_id"],)).fetchone()
        ep_tags_json = dumps([int(ep_row["episode_number"])]) if ep_row else "[]"

        aid = f"ast_{uuid.uuid4().hex[:10]}"
        ep_prefix = f"EP{int(ep_row['episode_number'])}-" if ep_row else ""
        mat_name = body.name.strip() or f"{ep_prefix}标人站位-片段{shot['order_index']}"
        conn.execute(
            """
            INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                episode_tags_json, image_url, image_path, status, created_at, updated_at)
            VALUES (?, ?, 'material', NULL, ?, '截帧自动标人站位参考图', '', ?, ?, ?, 'ready', ?, ?)
            """,
            (aid, project_id, mat_name, ep_tags_json, media_url, str(out_path), ts, ts),
        )
        conn.execute(
            """
            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                        resolution, quality, is_selected, created_at)
            VALUES (?, ?, 1, 'V001-标人原图', ?, ?, '', '原图', '无损原图', 1, ?)
            """,
            (f"av_{uuid.uuid4().hex[:10]}", aid, media_url, str(out_path), ts),
        )

        next_shot_id = None
        nxt = conn.execute(
            """
            SELECT * FROM shots
            WHERE episode_id = ? AND deleted_at IS NULL AND order_index > ?
            ORDER BY order_index ASC LIMIT 1
            """,
            (shot["episode_id"], shot["order_index"]),
        ).fetchone()
        if nxt:
            next_shot_id = nxt["id"]
            bound = loads(nxt["bound_assets_json"], [])
            if body.bind_to_next_shot:
                bound.append(
                    {
                        "slot": len(bound) + 1,
                        "asset_id": aid,
                        "name": mat_name,
                        "category": "material",
                        "image_url": media_url,
                    }
                )
                for idx_b, b in enumerate(bound, start=1):
                    b["slot"] = idx_b
            if body.set_as_next_first_frame:
                conn.execute(
                    """
                    UPDATE shots
                    SET bound_assets_json = ?, first_frame_url = ?, first_frame_path = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (dumps(bound), media_url, str(out_path), ts, next_shot_id),
                )
            elif body.bind_to_next_shot:
                conn.execute(
                    "UPDATE shots SET bound_assets_json = ?, updated_at = ? WHERE id = ?",
                    (dumps(bound), ts, next_shot_id),
                )

    return {
        "asset_id": aid,
        "name": mat_name,
        "image_url": media_url,
        "applied_to_next_shot_id": next_shot_id,
    }


@router.post("/shots/{shot_id}/extract-voice")
def extract_shot_voice(project_id: str, shot_id: str, body: ExtractVoiceBody):
    fmt = "wav" if str(body.format).lower() == "wav" else "mp3"
    with db_session() as conn:
        shot = conn.execute("SELECT * FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)).fetchone()
        if not shot or not shot["video_path"]:
            raise HTTPException(status_code=400, detail="该分镜尚无可用视频文件。")
        video_path = Path(shot["video_path"])
        if not video_path.is_file():
            raise HTTPException(status_code=404, detail="视频文件不存在。")
        target_asset = None
        if body.target_asset_id:
            target_asset = conn.execute(
                "SELECT * FROM assets WHERE id = ? AND project_id = ?",
                (body.target_asset_id, project_id),
            ).fetchone()
            if not target_asset:
                raise HTTPException(status_code=404, detail="目标人物资产不存在。")

    label_stem = sanitize_filename(
        body.voice_name.strip()
        or (f"{target_asset['name']}_原声" if target_asset else f"shot{shot['order_index']}_voice")
    )
    out_path = get_project_dir(project_id) / "audio" / f"{uuid.uuid4().hex[:8]}_{label_stem}.{fmt}"
    try:
        extract_audio_segment(video_path, body.start_sec, body.end_sec, out_path)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))

    audio_url = to_media_url(out_path)
    dur = round(max(0.1, float(body.end_sec) - max(0.0, float(body.start_sec))), 2)
    bound_id = None
    bound_name = None

    if target_asset:
        ts = now_iso()
        vname = body.voice_name.strip() or f"{target_asset['name']}·原声音色"
        voice_cfg = {
            "name": vname,
            "mode": "upload",
            "description": f"从片段 {shot['order_index']} ({body.start_sec:.1f}s-{body.end_sec:.1f}s) 提取",
            "sample_audio_url": audio_url,
            "sample_audio_path": str(out_path),
            "sync_all_variants": body.sync_all_variants,
        }
        with db_session() as conn:
            sync_character_voice_config(
                conn,
                project_id=project_id,
                asset_id=target_asset["id"],
                voice_cfg_json=dumps(voice_cfg),
                ts=ts,
                sync_all_variants=body.sync_all_variants,
            )
        bound_id = target_asset["id"]
        bound_name = target_asset["name"]

    return {
        "ok": True,
        "audio_url": audio_url,
        "filename": out_path.name,
        "duration_sec": dur,
        "bound_asset_id": bound_id,
        "bound_asset_name": bound_name,
    }


def _serialize_schedule(row: Any) -> dict[str, Any]:
    return {
        "id": row["id"],
        "project_id": row["project_id"],
        "episode_id": row["episode_id"],
        "scope": row["scope"],
        "shot_ids": loads(row["shot_ids_json"], []),
        "provider_id": row["provider_id"],
        "model_name": row["model_name"],
        "resolution": row["resolution"],
        "interval_sec": int(row["interval_sec"] or 0),
        "scheduled_label": row["scheduled_label"],
        "scheduled_ts": float(row["scheduled_ts"]),
        "status": row["status"],
        "created_at": row["created_at"],
        "triggered_at": row["triggered_at"],
    }


@router.get("/episodes/{episode_id}/schedules")
def list_episode_schedules(project_id: str, episode_id: str):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT * FROM scheduled_video_jobs
            WHERE project_id = ? AND episode_id = ? AND status IN ('pending', 'triggered')
            ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, scheduled_ts ASC
            LIMIT 30
            """,
            (project_id, episode_id),
        ).fetchall()
        return [_serialize_schedule(r) for r in rows]


@router.post("/episodes/{episode_id}/schedules")
def create_episode_schedule(project_id: str, episode_id: str, body: ScheduleVideoCreateBody):
    if not body.shot_ids:
        raise HTTPException(status_code=400, detail="请至少选择一个需要定时生成的分镜。")
    import time as _time
    if float(body.scheduled_ts) < _time.time() - 5:
        raise HTTPException(status_code=400, detail="定时时间必须晚于当前时间。")
    jid = f"sch_{uuid.uuid4().hex[:10]}"
    ts = now_iso()
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO scheduled_video_jobs (
                id, project_id, episode_id, scope, shot_ids_json, provider_id, model_name,
                resolution, interval_sec, excluded_voice_ids_json, scheduled_label, scheduled_ts,
                status, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
            """,
            (
                jid,
                project_id,
                episode_id,
                "episode" if body.scope == "episode" else "shot",
                dumps(body.shot_ids),
                body.provider_id,
                body.model_name,
                body.resolution,
                max(0, int(body.interval_sec or 0)),
                dumps(body.excluded_voice_asset_ids),
                body.scheduled_label.strip(),
                float(body.scheduled_ts),
                ts,
            ),
        )
        row = conn.execute("SELECT * FROM scheduled_video_jobs WHERE id = ?", (jid,)).fetchone()
    return _serialize_schedule(row)


@router.delete("/schedules/{schedule_id}")
def cancel_schedule(project_id: str, schedule_id: str):
    with db_session() as conn:
        conn.execute(
            "UPDATE scheduled_video_jobs SET status = 'cancelled' WHERE id = ? AND project_id = ? AND status = 'pending'",
            (schedule_id, project_id),
        )
    return {"ok": True}


@router.post("/shots/{shot_id}/rewrite-prompt")
async def rewrite_shot_prompt(project_id: str, shot_id: str, prompt: str = Form(...), provider_id: str | None = Form(None)):
    adapter, _ = get_llm_adapter(provider_id)
    rewritten = await adapter.generate_text("请作为AI漫剧导演，优化扩写以下分镜视频生成提示词，保留原有的 @图片N 引用标签。", prompt)
    return {"prompt": rewritten}


class DialogueCheckBody(BaseModel):
    force: bool = False


def _resolve_shot_video_file(shot_row: Any) -> Path | None:
    vp = shot_row["video_path"]
    if vp:
        p = Path(vp)
        if p.is_file():
            return p
    vu = shot_row["video_url"]
    if vu and isinstance(vu, str) and vu.startswith("/media/"):
        cand = DATA_DIR / Path(vu[len("/media/"):].lstrip("/"))
        if cand.is_file():
            return cand
    return None


@router.get("/shots/{shot_id}/dialogue-check")
def get_shot_dialogue_check(project_id: str, shot_id: str):
    with db_session() as conn:
        shot = conn.execute(
            "SELECT * FROM shots WHERE id = ? AND project_id = ?",
            (shot_id, project_id),
        ).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
        ep = conn.execute(
            "SELECT script_content FROM episodes WHERE id = ?",
            (shot["episode_id"],),
        ).fetchone()
    vpath = _resolve_shot_video_file(shot)
    if not vpath:
        return {"cached": False, "has_video": False, "video_url": None, "result": None}
    script_content = (ep["script_content"] if ep else "") or ""
    cached = get_cached_dialogue_check(vpath, script_content, shot["prompt"] or "")
    return {
        "cached": bool(cached),
        "has_video": True,
        "video_url": shot["video_url"],
        "result": cached,
    }


@router.post("/shots/{shot_id}/dialogue-check")
async def run_shot_dialogue_check(project_id: str, shot_id: str, body: DialogueCheckBody):
    with db_session() as conn:
        shot = conn.execute(
            "SELECT * FROM shots WHERE id = ? AND project_id = ?",
            (shot_id, project_id),
        ).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
        ep = conn.execute(
            "SELECT script_content FROM episodes WHERE id = ?",
            (shot["episode_id"],),
        ).fetchone()
    vpath = _resolve_shot_video_file(shot)
    if not vpath:
        raise HTTPException(status_code=400, detail="当前片段尚未生成视频，无法进行语音对词。")
    script_content = (ep["script_content"] if ep else "") or ""
    try:
        result = await asyncio.to_thread(
            analyze_shot_dialogue,
            vpath,
            script_content,
            shot["prompt"] or "",
            body.force,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"语音对词失败：{exc}") from exc
    return {
        "cached": False,
        "has_video": True,
        "video_url": shot["video_url"],
        "result": result,
    }


class CompressShotVideoBody(BaseModel):
    version_id: str | None = None
    short_side: int = 480


@router.post("/shots/{shot_id}/compress-video")
async def compress_shot_video(project_id: str, shot_id: str, body: CompressShotVideoBody):
    """将单个分镜视频压缩为轻量 480P MP4（自动缓存），方便快速上传给 Gemini / AI Studio 参考。"""
    with db_session() as conn:
        shot = conn.execute(
            "SELECT * FROM shots WHERE id = ? AND project_id = ?",
            (shot_id, project_id),
        ).fetchone()
        if not shot:
            raise HTTPException(status_code=404, detail="分镜不存在")
        ep = conn.execute(
            "SELECT episode_number FROM episodes WHERE id = ?",
            (shot["episode_id"],),
        ).fetchone()
        ver = None
        if body.version_id:
            ver = conn.execute(
                "SELECT * FROM shot_versions WHERE id = ? AND shot_id = ?",
                (body.version_id, shot_id),
            ).fetchone()
        if not ver:
            ver = conn.execute(
                "SELECT * FROM shot_versions WHERE shot_id = ? AND kind = 'video' AND is_selected = 1 ORDER BY version_number DESC LIMIT 1",
                (shot_id,),
            ).fetchone()

    vpath: Path | None = None
    if ver:
        mp = ver["media_path"]
        if mp and Path(mp).is_file():
            vpath = Path(mp)
        elif ver["media_url"] and str(ver["media_url"]).startswith("/media/"):
            cand = DATA_DIR / Path(str(ver["media_url"])[len("/media/"):].lstrip("/"))
            if cand.is_file():
                vpath = cand
    if not vpath:
        vpath = _resolve_shot_video_file(shot)
    if not vpath or not vpath.is_file():
        raise HTTPException(status_code=400, detail="当前片段尚未生成视频，无法压缩下载。")

    side = max(240, min(1080, int(body.short_side or 480)))
    orig_size = vpath.stat().st_size
    mtime_tag = int(vpath.stat().st_mtime)
    out_dir = get_project_dir(project_id) / "exports" / "compressed"
    cached_name = f"{sanitize_filename(vpath.stem)}_{mtime_tag}_{side}p.mp4"
    out_path = out_dir / cached_name

    cached = out_path.is_file() and out_path.stat().st_size > 1024
    if not cached:
        try:
            await asyncio.to_thread(compress_video_for_preview, vpath, out_path, side)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    comp_size = out_path.stat().st_size
    ep_num = int(ep["episode_number"]) if ep else 1
    base_label = (ver["label"] if ver and ver["label"] else f"{ep_num}-{shot['order_index']}").strip()
    dl_name = f"{sanitize_filename(base_label)}_{side}P.mp4"
    saved_pct = max(0, round((1.0 - comp_size / max(1, orig_size)) * 100))

    return {
        "ok": True,
        "cached": cached,
        "video_url": to_media_url(out_path),
        "filename": dl_name,
        "short_side": side,
        "original_mb": round(orig_size / (1024 * 1024), 2),
        "compressed_mb": round(comp_size / (1024 * 1024), 2),
        "saved_pct": saved_pct,
    }
