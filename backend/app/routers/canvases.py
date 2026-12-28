import shutil
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, HTTPException, Query, UploadFile
from PIL import Image
from pydantic import BaseModel, Field

from ..config import DATA_DIR, get_canvas_dir, get_project_dir, to_media_url
from ..database import db_session, dumps, loads, now_iso
from ..services.media_service import (
    capture_video_frame,
    compress_video_for_preview,
    detect_real_image_ext,
    ensure_asset_baseline_version,
    normalize_image_file_format,
    sanitize_filename,
    sync_asset_references,
)
from ..services.task_runner import task_manager

router = APIRouter(prefix="/api/canvases", tags=["canvases"])


def _resolve_local_media_path(raw_path: str | None, raw_url: str | None) -> Path | None:
    if raw_path:
        p = Path(raw_path)
        if p.is_file():
            return p
    if raw_url and isinstance(raw_url, str):
        clean_url = raw_url.split("?")[0].split("#")[0]
        if clean_url.startswith("/media/"):
            rel = clean_url[len("/media/") :].lstrip("/")
            cand = DATA_DIR / Path(rel)
            if cand.is_file():
                return cand
    return None


def _probe_image_dims(path: Path) -> tuple[int, int]:
    try:
        with Image.open(path) as im:
            return int(im.width), int(im.height)
    except Exception:
        return 1024, 1024


def _serialize_canvas(row: Any, include_body: bool = True) -> dict[str, Any]:
    nodes = loads(row["nodes_json"], [])
    edges = loads(row["edges_json"], [])
    viewport = loads(row["viewport_json"], {"x": 0, "y": 0, "zoom": 1})
    cover_url = None
    for n in reversed(nodes):
        if isinstance(n, dict) and n.get("type") == "image" and n.get("mediaUrl"):
            cover_url = n.get("mediaUrl")
            break
    data: dict[str, Any] = {
        "id": row["id"],
        "name": row["name"],
        "scope": row["scope"],
        "project_id": row["project_id"],
        "episode_id": row["episode_id"],
        "node_count": len(nodes),
        "edge_count": len(edges),
        "cover_url": cover_url,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }
    if include_body:
        data["viewport"] = viewport
        data["nodes"] = nodes
        data["edges"] = edges
    return data


def _serialize_asset_row(conn: Any, row: Any) -> dict[str, Any]:
    vers = conn.execute(
        "SELECT * FROM asset_versions WHERE asset_id = ? ORDER BY version_number DESC",
        (row["id"],),
    ).fetchall()
    return {
        "id": row["id"],
        "project_id": row["project_id"],
        "category": row["category"],
        "parent_id": row["parent_id"],
        "name": row["name"],
        "role_type": row["role_type"],
        "description": row["description"],
        "prompt": row["prompt"],
        "episode_tags": loads(row["episode_tags_json"], []),
        "image_url": row["image_url"],
        "voice_config": loads(row["voice_config_json"], {}),
        "status": row["status"],
        "deleted_at": row["deleted_at"] if "deleted_at" in row.keys() else None,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "versions": [
            {
                "id": v["id"],
                "version_number": v["version_number"],
                "label": v["label"],
                "image_url": v["image_url"],
                "prompt": v["prompt"],
                "model_id": v["model_id"],
                "resolution": v["resolution"],
                "quality": v["quality"],
                "is_selected": bool(v["is_selected"]),
                "created_at": v["created_at"],
            }
            for v in vers
        ],
    }


class CreateCanvasBody(BaseModel):
    name: str = "未命名画布"
    scope: str = "global"  # global | project | episode
    project_id: str | None = None
    episode_id: str | None = None


class UpdateCanvasBody(BaseModel):
    name: str | None = None
    viewport: dict[str, Any] | None = None
    nodes: list[dict[str, Any]] | None = None
    edges: list[dict[str, Any]] | None = None


class CanvasRefItem(BaseModel):
    type: str = "media"  # asset | media
    asset_id: str | None = None
    media_url: str | None = None
    media_path: str | None = None
    name: str | None = None


class CanvasGenerateImageBody(BaseModel):
    source_node_id: str
    prompt: str
    provider_id: str | None = None
    model_name: str | None = None
    ratio: str = "auto"
    resolution: str = "2K"
    quality: str = "标准画质"
    count: int = 1
    reference_items: list[CanvasRefItem] = Field(default_factory=list)


class CanvasGenerateVideoBody(BaseModel):
    source_node_id: str
    prompt: str
    provider_id: str | None = None
    model_name: str | None = None
    ratio: str = "9:16"
    resolution: str = "720P"
    duration: int = 5
    reference_items: list[CanvasRefItem] = Field(default_factory=list)
    excluded_voice_asset_ids: list[str] = Field(default_factory=list)


class CanvasExtractFrameBody(BaseModel):
    media_url: str | None = None
    media_path: str | None = None
    timestamp_sec: float = 0.0
    label: str | None = None


class CanvasCompressVideoBody(BaseModel):
    media_url: str | None = None
    media_path: str | None = None
    short_side: int = 480


class ImportCanvasMediaToAssetBody(BaseModel):
    project_id: str
    media_url: str | None = None
    media_path: str | None = None
    mode: str = "create"  # replace | create
    target_asset_id: str | None = None
    category: str = "material"  # character | scene | prop | material | undefined
    name: str | None = None
    episode_tags: list[int] = Field(default_factory=list)
    prompt: str | None = None


@router.get("")
def list_canvases(
    scope: str = Query("global"),
    project_id: str | None = None,
    episode_id: str | None = None,
):
    with db_session() as conn:
        sql = "SELECT * FROM canvases WHERE deleted_at IS NULL"
        params: list[Any] = []
        if scope and scope != "all":
            sql += " AND scope = ?"
            params.append(scope)
        if project_id:
            sql += " AND project_id = ?"
            params.append(project_id)
        if episode_id:
            sql += " AND episode_id = ?"
            params.append(episode_id)
        sql += " ORDER BY updated_at DESC"
        rows = conn.execute(sql, params).fetchall()
        return [_serialize_canvas(r, include_body=False) for r in rows]


@router.post("")
def create_canvas(body: CreateCanvasBody):
    cid = f"cvs_{uuid.uuid4().hex[:10]}"
    ts = now_iso()
    scope = body.scope if body.scope in ("global", "project", "episode") else "global"
    name = (body.name or "").strip() or "未命名画布"
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO canvases (id, name, scope, project_id, episode_id, viewport_json, nodes_json, edges_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (cid, name, scope, body.project_id, body.episode_id, dumps({"x": 0, "y": 0, "zoom": 1}), "[]", "[]", ts, ts),
        )
        row = conn.execute("SELECT * FROM canvases WHERE id = ?", (cid,)).fetchone()
    get_canvas_dir(cid)
    return _serialize_canvas(row, include_body=True)


@router.get("/scoped")
def get_or_create_scoped_canvas(
    scope: str = Query(...),  # project | episode
    project_id: str = Query(...),
    episode_id: str | None = None,
):
    if scope not in ("project", "episode"):
        raise HTTPException(status_code=400, detail="scope 必须为 project 或 episode")
    if scope == "episode" and not episode_id:
        raise HTTPException(status_code=400, detail="episode 作用域必须提供 episode_id")

    with db_session() as conn:
        if scope == "episode":
            row = conn.execute(
                "SELECT * FROM canvases WHERE deleted_at IS NULL AND scope = 'episode' AND project_id = ? AND episode_id = ? ORDER BY updated_at DESC LIMIT 1",
                (project_id, episode_id),
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT * FROM canvases WHERE deleted_at IS NULL AND scope = 'project' AND project_id = ? ORDER BY updated_at DESC LIMIT 1",
                (project_id,),
            ).fetchone()

        if row:
            return _serialize_canvas(row, include_body=True)

        # Auto-create dedicated scoped canvas with clean human-readable title
        proj = conn.execute("SELECT name FROM projects WHERE id = ?", (project_id,)).fetchone()
        proj_name = proj["name"] if proj else "短剧项目"
        if scope == "episode":
            ep = conn.execute("SELECT episode_number, title FROM episodes WHERE id = ?", (episode_id,)).fetchone()
            ep_label = f"第{ep['episode_number']}集" if ep else "分集"
            canvas_name = f"{proj_name} · {ep_label}专属画布"
        else:
            canvas_name = f"{proj_name} · 资产库画布"

        cid = f"cvs_{uuid.uuid4().hex[:10]}"
        ts = now_iso()
        conn.execute(
            """
            INSERT INTO canvases (id, name, scope, project_id, episode_id, viewport_json, nodes_json, edges_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (cid, canvas_name, scope, project_id, episode_id, dumps({"x": 0, "y": 0, "zoom": 1}), "[]", "[]", ts, ts),
        )
        row = conn.execute("SELECT * FROM canvases WHERE id = ?", (cid,)).fetchone()
    get_canvas_dir(cid)
    return _serialize_canvas(row, include_body=True)


@router.get("/assets-browse")
def browse_all_project_assets(
    project_id: str | None = None,
    episode_number: int | None = None,
    category: str | None = None,
    q: str | None = None,
    limit: int = Query(300, ge=1, le=1000),
):
    """跨项目/按集/按分类/按文件名检索工坊全部资产（支持独立画布与分屏画布）。"""
    with db_session() as conn:
        proj_rows = conn.execute("SELECT id, name, style_name, video_ratio FROM projects ORDER BY updated_at DESC").fetchall()
        proj_map = {r["id"]: r["name"] for r in proj_rows}

        sql = """
            SELECT id, project_id, category, parent_id, name, role_type, description,
                   episode_tags_json, image_url, image_path, voice_config_json, status, created_at, updated_at
            FROM assets
            WHERE deleted_at IS NULL
              AND category NOT IN ('__draft__', 'audio')
              AND image_url IS NOT NULL
              AND image_url != ''
        """
        params: list[Any] = []
        if project_id and project_id != "all":
            sql += " AND project_id = ?"
            params.append(project_id)
        if category and category != "all":
            sql += " AND category = ?"
            params.append(category)
        if q and q.strip():
            sql += " AND (LOWER(name) LIKE ? OR LOWER(description) LIKE ?)"
            like = f"%{q.strip().lower()}%"
            params.extend([like, like])
        sql += " ORDER BY updated_at DESC, created_at DESC LIMIT ?"
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()

        items: list[dict[str, Any]] = []
        for r in rows:
            ep_tags = loads(r["episode_tags_json"], [])
            if episode_number is not None and episode_number > 0:
                if episode_number not in ep_tags:
                    continue
            vc = loads(r["voice_config_json"], {})
            items.append(
                {
                    "id": r["id"],
                    "project_id": r["project_id"],
                    "project_name": proj_map.get(r["project_id"], ""),
                    "category": r["category"],
                    "parent_id": r["parent_id"],
                    "name": r["name"],
                    "role_type": r["role_type"],
                    "episode_tags": ep_tags,
                    "image_url": r["image_url"],
                    "image_path": r["image_path"],
                    "has_voice": bool(isinstance(vc, dict) and vc.get("sample_audio_url")),
                    "voice_name": vc.get("name") if isinstance(vc, dict) else None,
                    "sample_audio_url": vc.get("sample_audio_url") if isinstance(vc, dict) else None,
                    "status": r["status"],
                    "updated_at": r["updated_at"],
                }
            )

        # Also return episodes for selected project so user can filter by episode easily
        episodes: list[dict[str, Any]] = []
        if project_id and project_id != "all":
            ep_rows = conn.execute(
                "SELECT id, episode_number, title FROM episodes WHERE project_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC",
                (project_id,),
            ).fetchall()
            episodes = [
                {"id": e["id"], "episode_number": e["episode_number"], "title": e["title"]}
                for e in ep_rows
            ]

    return {
        "projects": [
            {
                "id": p["id"],
                "name": p["name"],
                "style_name": p["style_name"],
                "video_ratio": p["video_ratio"],
            }
            for p in proj_rows
        ],
        "episodes": episodes,
        "assets": items,
    }


@router.post("/import-to-asset")
def import_canvas_media_to_asset(body: ImportCanvasMediaToAssetBody):
    """将画布中生成或修改的图片无损原图导入到项目资产库（支持替换已有资产并保留历史，或新建资产）。"""
    src_path = _resolve_local_media_path(body.media_path, body.media_url)
    if not src_path or not src_path.is_file():
        raise HTTPException(status_code=404, detail="未找到画布原始图片文件")

    raw_bytes = src_path.read_bytes()
    real_ext = detect_real_image_ext(raw_bytes) or (src_path.suffix.lower() or ".png")
    if real_ext == ".jpeg":
        real_ext = ".jpg"

    ts = now_iso()
    with db_session() as conn:
        proj = conn.execute("SELECT id FROM projects WHERE id = ?", (body.project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="目标项目不存在")

        dest_dir = get_project_dir(body.project_id) / "assets"
        dest_dir.mkdir(parents=True, exist_ok=True)

        if body.mode == "replace":
            if not body.target_asset_id:
                raise HTTPException(status_code=400, detail="替换模式必须指定 target_asset_id")
            target = conn.execute(
                "SELECT * FROM assets WHERE id = ? AND project_id = ?",
                (body.target_asset_id, body.project_id),
            ).fetchone()
            if not target:
                raise HTTPException(status_code=404, detail="目标资产不存在")

            safe_stem = sanitize_filename(target["name"]) or target["id"]
            dest_path = dest_dir / f"{uuid.uuid4().hex[:10]}_{safe_stem}{real_ext}"
            shutil.copy2(src_path, dest_path)
            dest_path = normalize_image_file_format(dest_path)
            media_url = to_media_url(dest_path)

            max_v = ensure_asset_baseline_version(conn, target, fallback_label="原图")
            next_v = int(max_v) + 1
            conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (target["id"],))
            conn.execute(
                """
                INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                            resolution, quality, is_selected, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, '无损原图', '无损原图', 1, ?)
                """,
                (
                    f"av_{uuid.uuid4().hex[:10]}",
                    target["id"],
                    next_v,
                    f"V{next_v:03d}-画布无损导入",
                    media_url,
                    str(dest_path),
                    body.prompt or target["prompt"] or "",
                    ts,
                ),
            )
            old_url = target["image_url"]
            conn.execute(
                "UPDATE assets SET image_url = ?, image_path = ?, status = 'ready', updated_at = ? WHERE id = ?",
                (media_url, str(dest_path), ts, target["id"]),
            )
            sync_asset_references(
                conn,
                project_id=body.project_id,
                asset_id=target["id"],
                new_image_url=media_url,
                new_image_path=str(dest_path),
                old_image_url=old_url,
                new_name=target["name"],
            )
            row = conn.execute("SELECT * FROM assets WHERE id = ?", (target["id"],)).fetchone()
            return {"ok": True, "mode": "replace", "asset": _serialize_asset_row(conn, row)}

        # Create brand-new asset from lossless canvas image
        cat = body.category if body.category in ("character", "scene", "prop", "material", "undefined") else "material"
        clean_name = (body.name or "").strip() or f"画布素材_{uuid.uuid4().hex[:6]}"
        safe_stem = sanitize_filename(clean_name) or "canvas_asset"
        dest_path = dest_dir / f"{uuid.uuid4().hex[:10]}_{safe_stem}{real_ext}"
        shutil.copy2(src_path, dest_path)
        dest_path = normalize_image_file_format(dest_path)
        media_url = to_media_url(dest_path)

        aid = f"ast_{uuid.uuid4().hex[:10]}"
        ep_tags = sorted(set(int(x) for x in (body.episode_tags or []) if int(x) > 0))
        conn.execute(
            """
            INSERT INTO assets (id, project_id, category, parent_id, name, role_type, description, prompt,
                                episode_tags_json, image_url, image_path, voice_config_json, status, created_at, updated_at)
            VALUES (?, ?, ?, NULL, ?, NULL, '画布无损导入', ?, ?, ?, ?, '{}', 'ready', ?, ?)
            """,
            (aid, body.project_id, cat, clean_name, body.prompt or "", dumps(ep_tags), media_url, str(dest_path), ts, ts),
        )
        conn.execute(
            """
            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                        resolution, quality, is_selected, created_at)
            VALUES (?, ?, 1, 'V001-画布无损导入', ?, ?, ?, '无损原图', '无损原图', 1, ?)
            """,
            (f"av_{uuid.uuid4().hex[:10]}", aid, media_url, str(dest_path), body.prompt or "", ts),
        )
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (aid,)).fetchone()
        return {"ok": True, "mode": "create", "asset": _serialize_asset_row(conn, row)}


@router.get("/{canvas_id}")
def get_canvas(canvas_id: str):
    with db_session() as conn:
        row = conn.execute("SELECT * FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")
        return _serialize_canvas(row, include_body=True)


@router.patch("/{canvas_id}")
def update_canvas(canvas_id: str, body: UpdateCanvasBody):
    ts = now_iso()
    with db_session() as conn:
        row = conn.execute("SELECT * FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")
        fields = ["updated_at = ?"]
        params: list[Any] = [ts]
        if body.name is not None and body.name.strip():
            fields.append("name = ?")
            params.append(body.name.strip())
        if body.viewport is not None:
            fields.append("viewport_json = ?")
            params.append(dumps(body.viewport))
        if body.nodes is not None:
            fields.append("nodes_json = ?")
            params.append(dumps(body.nodes))
        if body.edges is not None:
            fields.append("edges_json = ?")
            params.append(dumps(body.edges))
        params.append(canvas_id)
        conn.execute(f"UPDATE canvases SET {', '.join(fields)} WHERE id = ?", params)
        updated = conn.execute("SELECT * FROM canvases WHERE id = ?", (canvas_id,)).fetchone()
        return _serialize_canvas(updated, include_body=True)


@router.delete("/{canvas_id}")
def delete_canvas(canvas_id: str):
    with db_session() as conn:
        row = conn.execute("SELECT id FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")
        conn.execute("UPDATE canvases SET deleted_at = ?, updated_at = ? WHERE id = ?", (now_iso(), now_iso(), canvas_id))
    return {"ok": True}


@router.post("/{canvas_id}/upload")
async def upload_canvas_media(canvas_id: str, file: UploadFile = File(...)):
    with db_session() as conn:
        row = conn.execute("SELECT id FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")

    raw_name = file.filename or "upload.png"
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="上传文件为空")

    ext = Path(raw_name).suffix.lower()
    ctype = (file.content_type or "").lower()
    is_video = ctype.startswith("video/") or ext in (".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v")
    up_dir = get_canvas_dir(canvas_id) / "uploads"
    up_dir.mkdir(parents=True, exist_ok=True)
    safe_stem = sanitize_filename(Path(raw_name).stem) or "media"

    if is_video:
        out_ext = ext if ext in (".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v") else ".mp4"
        out_path = up_dir / f"{uuid.uuid4().hex[:10]}_{safe_stem}{out_ext}"
        out_path.write_bytes(content)
        return {
            "kind": "video",
            "media_url": to_media_url(out_path),
            "media_path": str(out_path),
            "width": 720,
            "height": 1280,
            "filename": raw_name,
        }

    real_ext = detect_real_image_ext(content) or (ext if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif") else ".png")
    if real_ext == ".jpeg":
        real_ext = ".jpg"
    out_path = up_dir / f"{uuid.uuid4().hex[:10]}_{safe_stem}{real_ext}"
    out_path.write_bytes(content)
    out_path = normalize_image_file_format(out_path)
    w, h = _probe_image_dims(out_path)
    return {
        "kind": "image",
        "media_url": to_media_url(out_path),
        "media_path": str(out_path),
        "width": w,
        "height": h,
        "filename": raw_name,
    }


@router.post("/{canvas_id}/extract-frame")
def extract_canvas_video_frame(canvas_id: str, body: CanvasExtractFrameBody):
    src_video = _resolve_local_media_path(body.media_path, body.media_url)
    if not src_video or not src_video.is_file():
        raise HTTPException(status_code=404, detail="未找到视频源文件")
    out_dir = get_canvas_dir(canvas_id) / "frames"
    out_dir.mkdir(parents=True, exist_ok=True)
    ts_str = f"{max(0.0, float(body.timestamp_sec or 0.0)):.2f}s"
    out_path = out_dir / f"frame_{uuid.uuid4().hex[:8]}_{ts_str}.png"
    capture_video_frame(src_video, max(0.0, float(body.timestamp_sec or 0.0)), out_path)
    w, h = _probe_image_dims(out_path)
    return {
        "media_url": to_media_url(out_path),
        "media_path": str(out_path),
        "width": w,
        "height": h,
        "label": (body.label or "").strip() or f"截帧 {ts_str}",
    }


@router.post("/{canvas_id}/compress-video")
def compress_canvas_video(canvas_id: str, body: CanvasCompressVideoBody):
    src_video = _resolve_local_media_path(body.media_path, body.media_url)
    if not src_video or not src_video.is_file():
        raise HTTPException(status_code=404, detail="未找到视频源文件")
    short_side = max(240, min(720, int(body.short_side or 480)))
    out_dir = get_canvas_dir(canvas_id) / "compressed"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{src_video.stem}_{short_side}p.mp4"
    if not out_path.is_file() or out_path.stat().st_mtime < src_video.stat().st_mtime:
        compress_video_for_preview(src_video, out_path, short_side=short_side)
    orig_sz = src_video.stat().st_size
    comp_sz = out_path.stat().st_size
    return {
        "media_url": to_media_url(out_path),
        "filename": out_path.name,
        "original_bytes": orig_sz,
        "compressed_bytes": comp_sz,
    }


def _resolve_canvas_refs(conn: Any, ref_items: list[CanvasRefItem], excluded_voice_ids: set[str] | None = None):
    ref_paths: list[str] = []
    audio_refs: list[dict[str, str]] = []
    seen_img: set[str] = set()
    seen_audio: set[str] = set()
    excluded = excluded_voice_ids or set()

    for item in ref_items:
        p: Path | None = None
        asset_row = None
        if item.asset_id:
            asset_row = conn.execute(
                "SELECT id, name, category, image_path, image_url, voice_config_json FROM assets WHERE id = ?",
                (item.asset_id,),
            ).fetchone()
            if asset_row:
                p = _resolve_local_media_path(asset_row["image_path"], asset_row["image_url"])
        if not p:
            p = _resolve_local_media_path(item.media_path, item.media_url)
        if p and p.is_file():
            key = str(p.resolve()).lower()
            if key not in seen_img:
                seen_img.add(key)
                ref_paths.append(str(p))

        # Auto-sync bound character voice when referencing a character asset
        if asset_row and asset_row["category"] == "character" and asset_row["id"] not in excluded:
            vcfg = loads(asset_row["voice_config_json"], {})
            if isinstance(vcfg, dict):
                ap = _resolve_local_media_path(vcfg.get("sample_audio_path"), vcfg.get("sample_audio_url"))
                if ap and ap.is_file():
                    akey = str(ap.resolve()).lower()
                    if akey not in seen_audio:
                        seen_audio.add(akey)
                        audio_refs.append({"name": vcfg.get("name") or asset_row["name"], "path": str(ap)})

    return ref_paths, audio_refs


@router.post("/{canvas_id}/generate-image")
def generate_canvas_image(canvas_id: str, body: CanvasGenerateImageBody):
    prompt_text = (body.prompt or "").strip()
    if not prompt_text:
        raise HTTPException(status_code=400, detail="请先输入生图提示词")
    count = max(1, min(4, int(body.count or 1)))

    with db_session() as conn:
        row = conn.execute("SELECT * FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")

        nodes: list[dict[str, Any]] = loads(row["nodes_json"], [])
        edges: list[dict[str, Any]] = loads(row["edges_json"], [])
        src_node = next((n for n in nodes if n.get("id") == body.source_node_id), None)
        base_x = float(src_node.get("x", 200)) + float(src_node.get("w", 340)) + 90 if src_node else 620.0
        base_y = float(src_node.get("y", 160)) if src_node else 160.0

        # Offset vertically if previous result nodes already sit on the right of this generator
        existing_children = [e.get("target") for e in edges if e.get("source") == body.source_node_id]
        if existing_children:
            child_ys = [
                float(n.get("y", 0)) + float(n.get("h", 340))
                for n in nodes
                if n.get("id") in existing_children
            ]
            if child_ys:
                base_y = max(child_ys) + 36.0

        ref_paths, _ = _resolve_canvas_refs(conn, body.reference_items)
        new_nodes: list[dict[str, Any]] = []
        new_edges: list[dict[str, Any]] = []
        tasks: list[dict[str, Any]] = []

        ratio_str = (body.ratio or "auto").strip()
        card_w = 300
        card_h = 380 if ratio_str in ("9:16", "3:4", "2:3") else (220 if ratio_str in ("16:9", "21:9", "3:2", "4:3") else 300)

        for idx in range(count):
            res_node_id = f"node_{uuid.uuid4().hex[:10]}"
            nx = base_x + idx * (card_w + 28)
            ny = base_y
            task = task_manager.enqueue(
                project_id=row["project_id"],
                episode_id=row["episode_id"],
                target_type="canvas_node",
                target_id=res_node_id,
                task_type="generate_canvas_image",
                title=f"画布生图 · {row['name'][:18]}",
                provider_id=body.provider_id,
                payload={
                    "canvas_id": canvas_id,
                    "node_id": res_node_id,
                    "model_name": body.model_name,
                    "prompt": prompt_text,
                    "ratio": ratio_str,
                    "resolution": body.resolution,
                    "quality": body.quality,
                    "reference_paths": ref_paths,
                },
            )
            node_obj = {
                "id": res_node_id,
                "type": "image",
                "x": round(nx),
                "y": round(ny),
                "w": card_w,
                "h": card_h,
                "title": f"画布生成图 #{len(existing_children) + idx + 1}",
                "status": "generating",
                "taskId": task["id"],
                "prompt": prompt_text,
                "modelKey": body.provider_id or "",
                "ratio": ratio_str,
                "resolution": body.resolution,
            }
            edge_obj = {
                "id": f"edge_{uuid.uuid4().hex[:10]}",
                "source": body.source_node_id,
                "target": res_node_id,
            }
            nodes.append(node_obj)
            edges.append(edge_obj)
            new_nodes.append(node_obj)
            new_edges.append(edge_obj)
            tasks.append(task)

        conn.execute(
            "UPDATE canvases SET nodes_json = ?, edges_json = ?, updated_at = ? WHERE id = ?",
            (dumps(nodes), dumps(edges), now_iso(), canvas_id),
        )

    return {"ok": True, "tasks": tasks, "result_nodes": new_nodes, "new_edges": new_edges}


@router.post("/{canvas_id}/generate-video")
def generate_canvas_video(canvas_id: str, body: CanvasGenerateVideoBody):
    prompt_text = (body.prompt or "").strip()
    if not prompt_text:
        raise HTTPException(status_code=400, detail="请先输入生视频提示词")

    with db_session() as conn:
        row = conn.execute("SELECT * FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")

        nodes: list[dict[str, Any]] = loads(row["nodes_json"], [])
        edges: list[dict[str, Any]] = loads(row["edges_json"], [])
        src_node = next((n for n in nodes if n.get("id") == body.source_node_id), None)
        base_x = float(src_node.get("x", 200)) + float(src_node.get("w", 360)) + 90 if src_node else 640.0
        base_y = float(src_node.get("y", 160)) if src_node else 160.0

        existing_children = [e.get("target") for e in edges if e.get("source") == body.source_node_id]
        if existing_children:
            child_ys = [
                float(n.get("y", 0)) + float(n.get("h", 400))
                for n in nodes
                if n.get("id") in existing_children
            ]
            if child_ys:
                base_y = max(child_ys) + 36.0

        ref_paths, audio_refs = _resolve_canvas_refs(
            conn,
            body.reference_items,
            excluded_voice_ids=set(body.excluded_voice_asset_ids or []),
        )

        res_node_id = f"node_{uuid.uuid4().hex[:10]}"
        ratio_str = (body.ratio or "9:16").strip()
        card_w = 290 if ratio_str in ("9:16", "3:4") else 380
        card_h = 460 if ratio_str in ("9:16", "3:4") else 260

        task = task_manager.enqueue(
            project_id=row["project_id"],
            episode_id=row["episode_id"],
            target_type="canvas_node",
            target_id=res_node_id,
            task_type="generate_canvas_video",
            title=f"画布生视频 · {row['name'][:18]}",
            provider_id=body.provider_id,
            payload={
                "canvas_id": canvas_id,
                "node_id": res_node_id,
                "model_name": body.model_name,
                "prompt": prompt_text,
                "ratio": ratio_str,
                "resolution": body.resolution,
                "duration": int(body.duration or 5),
                "reference_paths": ref_paths,
                "audio_reference_paths": audio_refs,
            },
        )
        node_obj = {
            "id": res_node_id,
            "type": "video",
            "x": round(base_x),
            "y": round(base_y),
            "w": card_w,
            "h": card_h,
            "title": f"画布生成视频 #{len(existing_children) + 1}",
            "status": "generating",
            "taskId": task["id"],
            "prompt": prompt_text,
            "modelKey": body.provider_id or "",
            "ratio": ratio_str,
            "resolution": body.resolution,
            "duration": int(body.duration or 5),
        }
        edge_obj = {
            "id": f"edge_{uuid.uuid4().hex[:10]}",
            "source": body.source_node_id,
            "target": res_node_id,
        }
        nodes.append(node_obj)
        edges.append(edge_obj)
        conn.execute(
            "UPDATE canvases SET nodes_json = ?, edges_json = ?, updated_at = ? WHERE id = ?",
            (dumps(nodes), dumps(edges), now_iso(), canvas_id),
        )

    return {"ok": True, "task": task, "result_node": node_obj, "new_edge": edge_obj}
