import shutil
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, HTTPException, Query, UploadFile
from PIL import Image
from pydantic import BaseModel, Field

from ..config import CANVASES_DIR, DATA_DIR, get_canvas_dir, get_project_dir, to_media_url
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
    output_format: str = ""
    count: int = 1
    in_place: bool | None = None
    reference_items: list[CanvasRefItem] = Field(default_factory=list)
    reference_node_ids: list[str] | None = None


class CanvasGenerateVideoBody(BaseModel):
    source_node_id: str
    prompt: str
    provider_id: str | None = None
    model_name: str | None = None
    ratio: str = "9:16"
    resolution: str = "720P"
    duration: int = 5
    in_place: bool | None = None
    reference_items: list[CanvasRefItem] = Field(default_factory=list)
    reference_node_ids: list[str] | None = None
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


def _collect_referenced_canvas_files(conn: Any) -> set[str]:
    """Collect normalized lowercase absolute paths of all files under CANVASES_DIR still referenced
    by any active canvas node, node version history, or running/queued background task."""
    refs: set[str] = set()
    canvases_root = CANVASES_DIR.resolve()

    def _add_candidate(raw_path: str | None, raw_url: str | None) -> None:
        if raw_path:
            try:
                p = Path(str(raw_path)).resolve()
                if canvases_root in p.parents:
                    refs.add(str(p).lower())
            except Exception:
                pass
        if raw_url and "/media/canvases/" in str(raw_url):
            try:
                rel = str(raw_url).split("/media/canvases/", 1)[1].split("?")[0].split("#")[0].lstrip("/")
                p = (canvases_root / rel).resolve()
                if canvases_root in p.parents:
                    refs.add(str(p).lower())
            except Exception:
                pass

    for row in conn.execute("SELECT nodes_json FROM canvases WHERE deleted_at IS NULL").fetchall():
        nodes = loads(row["nodes_json"], [])
        if not isinstance(nodes, list):
            continue
        for n in nodes:
            if not isinstance(n, dict):
                continue
            _add_candidate(n.get("mediaPath"), n.get("mediaUrl"))
            vers = n.get("versions")
            if isinstance(vers, list):
                for v in vers:
                    if isinstance(v, dict):
                        _add_candidate(v.get("mediaPath"), v.get("mediaUrl"))

    # Also protect any file referenced by an in-flight background task
    def _scan_any(obj: Any) -> None:
        if isinstance(obj, str):
            if "/media/canvases/" in obj:
                _add_candidate(None, obj)
            elif "canvases" in obj.lower():
                _add_candidate(obj, None)
        elif isinstance(obj, dict):
            for val in obj.values():
                _scan_any(val)
        elif isinstance(obj, list):
            for val in obj:
                _scan_any(val)

    for trow in conn.execute(
        "SELECT payload_json, result_json FROM tasks WHERE status IN ('running', 'queued')"
    ).fetchall():
        _scan_any(loads(trow["payload_json"], {}))
        _scan_any(loads(trow["result_json"], {}))

    return refs


def _scan_canvas_orphan_files(min_age_sec: float = 0.0) -> tuple[int, int, list[tuple[Path, int]]]:
    if not CANVASES_DIR.exists():
        return 0, 0, []
    with db_session() as conn:
        referenced = _collect_referenced_canvas_files(conn)

    now_ts = time.time()
    total_files = 0
    total_bytes = 0
    orphans: list[tuple[Path, int]] = []
    for p in CANVASES_DIR.rglob("*"):
        if not p.is_file():
            continue
        try:
            st = p.stat()
        except OSError:
            continue
        sz = st.st_size
        total_files += 1
        total_bytes += sz
        key = str(p.resolve()).lower()
        if key not in referenced and (min_age_sec <= 0 or (now_ts - st.st_mtime) >= min_age_sec):
            orphans.append((p, sz))
    return total_files, total_bytes, orphans


def cleanup_canvas_orphan_files(min_age_sec: float = 8.0) -> dict[str, Any]:
    """Safely delete orphaned files under CANVASES_DIR no longer referenced by any active canvas/version/task."""
    total_files, total_bytes, orphans = _scan_canvas_orphan_files(min_age_sec=min_age_sec)
    deleted_files = 0
    freed_bytes = 0
    for p, sz in orphans:
        try:
            p.unlink(missing_ok=True)
            deleted_files += 1
            freed_bytes += sz
        except OSError:
            pass

    remaining_files = max(0, total_files - deleted_files)
    remaining_bytes = max(0, total_bytes - freed_bytes)
    return {
        "ok": True,
        "deleted_files": deleted_files,
        "freed_bytes": freed_bytes,
        "freed_mb": round(freed_bytes / (1024 * 1024), 2),
        "remaining_files": remaining_files,
        "remaining_bytes": remaining_bytes,
        "remaining_mb": round(remaining_bytes / (1024 * 1024), 2),
    }


@router.get("/cache/stats")
def get_canvas_cache_stats():
    total_files, total_bytes, orphans = _scan_canvas_orphan_files(min_age_sec=8.0)
    orphan_bytes = sum(sz for _, sz in orphans)
    return {
        "total_files": total_files,
        "total_bytes": total_bytes,
        "total_mb": round(total_bytes / (1024 * 1024), 2),
        "orphan_files": len(orphans),
        "orphan_bytes": orphan_bytes,
        "orphan_mb": round(orphan_bytes / (1024 * 1024), 2),
    }


@router.post("/cache/cleanup")
def post_cleanup_canvas_cache():
    return cleanup_canvas_orphan_files(min_age_sec=8.0)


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
            _reconcile_canvas_generating_nodes(conn, row)
            row = conn.execute("SELECT * FROM canvases WHERE id = ?", (row["id"],)).fetchone()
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


def _snapshot_node_version(node: dict[str, Any], ts: str | None = None) -> dict[str, Any] | None:
    murl = (node.get("mediaUrl") or "").strip()
    if not murl:
        return None
    return {
        "id": f"ver_{uuid.uuid4().hex[:8]}",
        "mediaUrl": murl,
        "mediaPath": node.get("mediaPath"),
        "naturalWidth": node.get("naturalWidth"),
        "naturalHeight": node.get("naturalHeight"),
        "w": node.get("w"),
        "h": node.get("h"),
        "prompt": node.get("prompt"),
        "modelKey": node.get("modelKey"),
        "modelName": node.get("modelName"),
        "ratio": node.get("ratio"),
        "resolution": node.get("resolution"),
        "duration": node.get("duration"),
        "taskId": node.get("taskId"),
        "createdAt": ts or now_iso(),
    }


def _merge_versions_list(
    base_versions: list[dict[str, Any]] | None,
    extra_versions: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen_urls: dict[str, int] = {}
    for src in (base_versions or [], extra_versions or []):
        if not isinstance(src, list):
            continue
        for v in src:
            if not isinstance(v, dict):
                continue
            murl = (v.get("mediaUrl") or "").strip()
            if not murl:
                continue
            if murl in seen_urls:
                idx = seen_urls[murl]
                prev = out[idx]
                out[idx] = {
                    **v,
                    **{k: prev[k] for k in prev if prev[k] is not None and prev[k] != ""},
                }
            else:
                if not v.get("id"):
                    v = {**v, "id": f"ver_{uuid.uuid4().hex[:8]}"}
                seen_urls[murl] = len(out)
                out.append(v)
    return out[-50:]


def _dedupe_canvas_nodes(nodes: list[dict[str, Any]], ts: str | None = None) -> tuple[list[dict[str, Any]], bool]:
    """Deduplicate nodes sharing the same id, preserving every distinct mediaUrl in versions."""
    by_id: dict[str, int] = {}
    out: list[dict[str, Any]] = []
    changed = False
    stamp = ts or now_iso()

    for n in nodes:
        if not isinstance(n, dict):
            continue
        nid = n.get("id")
        if not nid:
            out.append(n)
            continue
        if nid not in by_id:
            by_id[nid] = len(out)
            out.append(n)
            continue

        changed = True
        idx = by_id[nid]
        prev = out[idx]
        vers = _merge_versions_list(
            prev.get("versions") if isinstance(prev.get("versions"), list) else [],
            n.get("versions") if isinstance(n.get("versions"), list) else [],
        )
        prev_snap = _snapshot_node_version(prev, stamp)
        if prev_snap:
            vers = _merge_versions_list(vers, [prev_snap])
        cur_snap = _snapshot_node_version(n, stamp)
        if cur_snap:
            vers = _merge_versions_list(vers, [cur_snap])

        prev_is_stub = prev.get("type") in ("image_gen", "video_gen") and not prev.get("mediaUrl")
        cur_is_stub = n.get("type") in ("image_gen", "video_gen") and not n.get("mediaUrl")
        winner = prev if (cur_is_stub and not prev_is_stub) else n
        merged_node = {**prev, **winner} if winner is n else {**n, **prev}
        if vers:
            merged_node["versions"] = vers
            active_url = (merged_node.get("mediaUrl") or "").strip()
            active_v = next((v for v in vers if v.get("mediaUrl") == active_url), vers[-1])
            if active_v:
                merged_node["activeVersionId"] = active_v.get("id")
        out[idx] = merged_node

    return out, changed


def _reconcile_canvas_generating_nodes(conn: Any, row: Any) -> bool:
    """Self-heal any 'generating' canvas nodes whose background task already succeeded or failed,
    and deduplicate any stacked duplicate node IDs into version history."""
    nodes: list[dict[str, Any]] = loads(row["nodes_json"], [])
    if not isinstance(nodes, list):
        return False
    ts = now_iso()
    nodes, changed = _dedupe_canvas_nodes(nodes, ts)
    for idx, n in enumerate(nodes):
        if not isinstance(n, dict) or n.get("status") != "generating":
            continue
        tid = n.get("taskId")
        if not tid:
            continue
        trow = conn.execute(
            "SELECT status, result_json, error_message FROM tasks WHERE id = ?",
            (tid,),
        ).fetchone()
        if not trow:
            continue
        tstatus = trow["status"]
        if tstatus == "succeeded":
            res = loads(trow["result_json"], {})
            murl = res.get("media_url") if isinstance(res, dict) else None
            if murl:
                local_p = _resolve_local_media_path(None, murl)
                patch: dict[str, Any] = {
                    "status": "ready",
                    "error": None,
                    "mediaUrl": murl,
                }
                if local_p and local_p.is_file():
                    patch["mediaPath"] = str(local_p)
                    if n.get("type") == "image":
                        nw, nh = _probe_image_dims(local_p)
                        patch["naturalWidth"] = nw
                        patch["naturalHeight"] = nh
                        import math as _math
                        _aspect = max(1, nw) / max(1, nh)
                        _w = _math.sqrt(73000.0 * _aspect)
                        _h = _w / _aspect
                        if _w > 420.0:
                            _w = 420.0
                            _h = _w / _aspect
                        if _h > 420.0:
                            _h = 420.0
                            _w = _h * _aspect
                        patch["w"] = max(80, round(_w))
                        patch["h"] = max(80, round(_h))
                if isinstance(res, dict) and res.get("model_used"):
                    patch["modelName"] = res["model_used"]
                updated_node = {**n, **patch}
                vers = _merge_versions_list(
                    n.get("versions") if isinstance(n.get("versions"), list) else [],
                    [s for s in (_snapshot_node_version(n, ts), _snapshot_node_version(updated_node, ts)) if s],
                )
                if vers:
                    updated_node["versions"] = vers
                    active_v = next((v for v in vers if v.get("mediaUrl") == murl), vers[-1])
                    updated_node["activeVersionId"] = active_v.get("id")
                nodes[idx] = updated_node
                changed = True
        elif tstatus == "failed":
            nodes[idx] = {
                **n,
                "status": "failed",
                "error": (trow["error_message"] or "生成失败")[:260],
            }
            changed = True
    if changed:
        conn.execute(
            "UPDATE canvases SET nodes_json = ?, updated_at = ? WHERE id = ?",
            (dumps(nodes), ts, row["id"]),
        )
    return changed


def _merge_protect_completed_nodes(
    conn: Any, existing_nodes: list[dict[str, Any]], incoming_nodes: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Prevent stale frontend auto-save or Undo snapshots from regressing completed nodes back to 'generating',
    and deduplicate node IDs while preserving version history."""
    deduped_existing, _ = _dedupe_canvas_nodes(existing_nodes)
    deduped_incoming, _ = _dedupe_canvas_nodes(incoming_nodes)
    db_map = {
        n["id"]: n
        for n in deduped_existing
        if isinstance(n, dict) and n.get("id")
    }
    merged: list[dict[str, Any]] = []
    for n in deduped_incoming:
        if not isinstance(n, dict):
            continue
        nid = n.get("id")
        db_n = db_map.get(nid) if nid else None
        if (
            db_n
            and n.get("status") == "generating"
            and db_n.get("status") in ("ready", "failed")
            and db_n.get("taskId") == n.get("taskId")
        ):
            safe = {
                **n,
                "status": db_n.get("status"),
                "error": db_n.get("error"),
                "mediaUrl": db_n.get("mediaUrl") or n.get("mediaUrl"),
                "mediaPath": db_n.get("mediaPath") or n.get("mediaPath"),
                "naturalWidth": db_n.get("naturalWidth") or n.get("naturalWidth"),
                "naturalHeight": db_n.get("naturalHeight") or n.get("naturalHeight"),
                "modelName": db_n.get("modelName") or n.get("modelName"),
            }
            vers = _merge_versions_list(
                db_n.get("versions") if isinstance(db_n.get("versions"), list) else [],
                n.get("versions") if isinstance(n.get("versions"), list) else [],
            )
            if vers:
                safe["versions"] = vers
                safe["activeVersionId"] = db_n.get("activeVersionId") or n.get("activeVersionId")
            if db_n.get("status") == "ready" and db_n.get("h"):
                safe["w"] = db_n.get("w") or n.get("w")
                safe["h"] = db_n.get("h") or n.get("h")
            merged.append(safe)
        else:
            merged.append(n)
    return merged


@router.get("/{canvas_id}")
def get_canvas(canvas_id: str):
    with db_session() as conn:
        row = conn.execute("SELECT * FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")
        if _reconcile_canvas_generating_nodes(conn, row):
            row = conn.execute("SELECT * FROM canvases WHERE id = ?", (canvas_id,)).fetchone()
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
            existing_nodes = loads(row["nodes_json"], [])
            safe_nodes = _merge_protect_completed_nodes(conn, existing_nodes, body.nodes)
            fields.append("nodes_json = ?")
            params.append(dumps(safe_nodes))
        if body.edges is not None:
            fields.append("edges_json = ?")
            params.append(dumps(body.edges))
        params.append(canvas_id)
        conn.execute(f"UPDATE canvases SET {', '.join(fields)} WHERE id = ?", params)
        updated = conn.execute("SELECT * FROM canvases WHERE id = ?", (canvas_id,)).fetchone()
        if _reconcile_canvas_generating_nodes(conn, updated):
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


def _resolve_generation_parent_ids(
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    source_node_id: str,
    reference_node_ids: list[str] | None,
    allow_in_place: bool,
) -> list[str]:
    """Return the exact upstream canvas node IDs that generated node(s) should connect from.

    Golden rule: connect ONLY to the actual reference image node(s) used for this generation—
    never chain sibling #2 off sibling #1, and never invent a wire when no image was referenced.
    """
    node_map = {n.get("id"): n for n in nodes if isinstance(n, dict) and n.get("id")}
    parent_ids: list[str] = []
    seen: set[str] = set()

    if reference_node_ids is not None:
        for rid in reference_node_ids:
            if not rid or rid in seen or rid not in node_map:
                continue
            if allow_in_place and rid == source_node_id:
                continue
            seen.add(rid)
            parent_ids.append(rid)
        return parent_ids

    # Legacy fallback when client does not pass explicit reference_node_ids
    if allow_in_place:
        for e in edges:
            if e.get("target") != source_node_id:
                continue
            sid = e.get("source")
            if not sid or sid == source_node_id or sid in seen:
                continue
            snode = node_map.get(sid)
            if snode and snode.get("type") == "image" and snode.get("mediaUrl"):
                seen.add(sid)
                parent_ids.append(sid)
        return parent_ids

    if source_node_id in node_map:
        return [source_node_id]
    return []


def _append_unique_edges(
    edges: list[dict[str, Any]],
    parent_ids: list[str],
    target_id: str,
) -> list[dict[str, Any]]:
    existing_pairs = {(e.get("source"), e.get("target")) for e in edges}
    added: list[dict[str, Any]] = []
    for pid in parent_ids:
        if not pid or pid == target_id or (pid, target_id) in existing_pairs:
            continue
        edge_obj = {
            "id": f"edge_{uuid.uuid4().hex[:10]}",
            "source": pid,
            "target": target_id,
        }
        edges.append(edge_obj)
        added.append(edge_obj)
        existing_pairs.add((pid, target_id))
    return added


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

        nodes, _ = _dedupe_canvas_nodes(loads(row["nodes_json"], []))
        edges: list[dict[str, Any]] = loads(row["edges_json"], [])
        node_map = {n.get("id"): n for n in nodes if isinstance(n, dict) and n.get("id")}
        src_node = node_map.get(body.source_node_id)

        ref_paths, _ = _resolve_canvas_refs(conn, body.reference_items)
        new_nodes: list[dict[str, Any]] = []
        new_edges: list[dict[str, Any]] = []
        tasks: list[dict[str, Any]] = []

        ratio_str = (body.ratio or "auto").strip()
        if ratio_str.lower() == "auto" and ref_paths:
            from .providers import _match_closest_standard_ratio
            matched_ratios: list[str] = []
            for rp in ref_paths:
                rw, rh = _probe_image_dims(Path(rp))
                if rw > 0 and rh > 0:
                    mr = _match_closest_standard_ratio(rw, rh)
                    if mr not in matched_ratios:
                        matched_ratios.append(mr)
            if len(matched_ratios) == 1:
                ratio_str = matched_ratios[0]
            elif len(matched_ratios) > 1:
                raise HTTPException(
                    status_code=400,
                    detail=f"多张参考图比例不一致（{' / '.join(matched_ratios)}），请先手动选择生成比例",
                )
        is_empty_gen = bool(src_node and src_node.get("type") in ("image_gen", "video_gen"))
        allow_in_place = bool(src_node and (is_empty_gen or body.in_place))
        parent_ids = _resolve_generation_parent_ids(
            nodes, edges, body.source_node_id, body.reference_node_ids, allow_in_place
        )
        parent_nodes = [node_map[pid] for pid in parent_ids if pid in node_map]

        card_w = int(src_node.get("w", 300)) if allow_in_place and src_node else 300
        card_h = (
            int(src_node.get("h", 220))
            if allow_in_place and src_node
            else (380 if ratio_str in ("9:16", "3:4", "2:3") else (220 if ratio_str in ("16:9", "21:9", "3:2", "4:3") else 300))
        )

        # Compute clean vertical fan-out placement so sibling wires never cross through cards
        row_gap = 72.0
        if allow_in_place and src_node:
            sibling_x = float(src_node.get("x", 200))
            col_bottom = float(src_node.get("y", 160)) + card_h
            for n in nodes:
                if n.get("id") == src_node["id"]:
                    continue
                if abs(float(n.get("x", 0)) - sibling_x) < card_w * 0.75:
                    ny_top = float(n.get("y", 0))
                    ny_end = ny_top + float(n.get("h", 220))
                    if ny_top >= float(src_node.get("y", 160)) - 20 and ny_end > col_bottom:
                        col_bottom = ny_end
            base_x = sibling_x
            base_y = col_bottom + row_gap
        else:
            anchor_nodes = parent_nodes if parent_nodes else ([src_node] if src_node else [])
            if anchor_nodes:
                base_x = max(float(n.get("x", 200)) + float(n.get("w", 340)) for n in anchor_nodes) + 96.0
                base_y = min(float(n.get("y", 160)) for n in anchor_nodes)
            else:
                base_x = 620.0
                base_y = 160.0
            # Offset vertically below existing children in the target column
            parent_id_set = set(parent_ids) if parent_ids else {body.source_node_id}
            existing_children = [e.get("target") for e in edges if e.get("source") in parent_id_set]
            child_ys = [
                float(n.get("y", 0)) + float(n.get("h", 240))
                for n in nodes
                if n.get("id") in existing_children and abs(float(n.get("x", 0)) - base_x) < card_w * 1.1
            ]
            if child_ys:
                base_y = max(child_ys) + row_gap

        archived_versions: list[dict[str, Any]] = []
        if allow_in_place and src_node:
            archived_versions = _merge_versions_list(
                src_node.get("versions") if isinstance(src_node.get("versions"), list) else [],
                [s for s in (_snapshot_node_version(src_node),) if s],
            )

        existing_sibling_count = len(
            {e.get("target") for e in edges if e.get("source") in (set(parent_ids) if parent_ids else {body.source_node_id})}
        )

        for idx in range(count):
            in_place = allow_in_place and idx == 0 and src_node is not None
            res_node_id = src_node["id"] if in_place else f"node_{uuid.uuid4().hex[:10]}"
            slot_idx = idx - 1 if allow_in_place else idx
            nx = float(src_node.get("x", 200)) if in_place else base_x
            ny = float(src_node.get("y", 160)) if in_place else base_y + slot_idx * (card_h + row_gap)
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
                    "output_format": body.output_format,
                    "reference_paths": ref_paths,
                },
            )
            node_obj = {
                **(src_node if in_place else {}),
                "id": res_node_id,
                "type": "image",
                "x": round(nx),
                "y": round(ny),
                "w": card_w,
                "h": card_h,
                "title": (src_node.get("title") or "画布生成图") if in_place else f"画布生成图 #{existing_sibling_count + idx + 1}",
                "status": "generating",
                "error": None,
                "taskId": task["id"],
                "prompt": prompt_text,
                "modelKey": body.provider_id or "",
                "ratio": ratio_str,
                "resolution": body.resolution,
            }
            if in_place and archived_versions:
                node_obj["versions"] = archived_versions
            if in_place:
                nodes = [node_obj if n.get("id") == res_node_id else n for n in nodes]
                # Ensure any newly added extra reference nodes also get connected to this node
                added_edges = _append_unique_edges(edges, parent_ids, res_node_id)
                new_edges.extend(added_edges)
            else:
                nodes.append(node_obj)
                # Connect sibling directly from the actual reference node(s) — NEVER from sibling #1
                added_edges = _append_unique_edges(edges, parent_ids, res_node_id)
                new_edges.extend(added_edges)
            new_nodes.append(node_obj)
            tasks.append(task)

        conn.execute(
            "UPDATE canvases SET nodes_json = ?, edges_json = ?, updated_at = ? WHERE id = ?",
            (dumps(nodes), dumps(edges), now_iso(), canvas_id),
        )

    return {
        "ok": True,
        "tasks": tasks,
        "result_nodes": new_nodes,
        "new_edges": new_edges,
        "replaced_in_place": allow_in_place,
    }


@router.post("/{canvas_id}/generate-video")
def generate_canvas_video(canvas_id: str, body: CanvasGenerateVideoBody):
    prompt_text = (body.prompt or "").strip()
    if not prompt_text:
        raise HTTPException(status_code=400, detail="请先输入生视频提示词")

    with db_session() as conn:
        row = conn.execute("SELECT * FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")

        nodes, _ = _dedupe_canvas_nodes(loads(row["nodes_json"], []))
        edges: list[dict[str, Any]] = loads(row["edges_json"], [])
        node_map = {n.get("id"): n for n in nodes if isinstance(n, dict) and n.get("id")}
        src_node = node_map.get(body.source_node_id)

        ref_paths, audio_refs = _resolve_canvas_refs(
            conn,
            body.reference_items,
            excluded_voice_ids=set(body.excluded_voice_asset_ids or []),
        )

        is_empty_gen = bool(src_node and src_node.get("type") in ("image_gen", "video_gen"))
        allow_in_place = bool(src_node and (is_empty_gen or body.in_place))
        parent_ids = _resolve_generation_parent_ids(
            nodes, edges, body.source_node_id, body.reference_node_ids, allow_in_place
        )
        parent_nodes = [node_map[pid] for pid in parent_ids if pid in node_map]

        anchor_nodes = parent_nodes if parent_nodes else ([src_node] if src_node else [])
        if anchor_nodes:
            base_x = max(float(n.get("x", 200)) + float(n.get("w", 360)) for n in anchor_nodes) + 96.0
            base_y = min(float(n.get("y", 160)) for n in anchor_nodes)
        else:
            base_x = 640.0
            base_y = 160.0

        parent_id_set = set(parent_ids) if parent_ids else {body.source_node_id}
        existing_children = [e.get("target") for e in edges if e.get("source") in parent_id_set]
        if existing_children:
            child_ys = [
                float(n.get("y", 0)) + float(n.get("h", 400))
                for n in nodes
                if n.get("id") in existing_children and abs(float(n.get("x", 0)) - base_x) < 360
            ]
            if child_ys:
                base_y = max(child_ys) + 72.0

        res_node_id = src_node["id"] if allow_in_place and src_node else f"node_{uuid.uuid4().hex[:10]}"
        ratio_str = (body.ratio or "9:16").strip()
        card_w = (
            int(src_node.get("w", 290))
            if allow_in_place and src_node
            else (290 if ratio_str in ("9:16", "3:4") else 380)
        )
        card_h = (
            int(src_node.get("h", 400))
            if allow_in_place and src_node
            else (460 if ratio_str in ("9:16", "3:4") else 260)
        )

        archived_versions: list[dict[str, Any]] = []
        if allow_in_place and src_node:
            archived_versions = _merge_versions_list(
                src_node.get("versions") if isinstance(src_node.get("versions"), list) else [],
                [s for s in (_snapshot_node_version(src_node),) if s],
            )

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
            **(src_node if allow_in_place and src_node else {}),
            "id": res_node_id,
            "type": "video",
            "x": round(float(src_node.get("x", 200))) if allow_in_place and src_node else round(base_x),
            "y": round(float(src_node.get("y", 160))) if allow_in_place and src_node else round(base_y),
            "w": card_w,
            "h": card_h,
            "title": (src_node.get("title") or "画布生成视频") if allow_in_place and src_node else f"画布生成视频 #{len(existing_children) + 1}",
            "status": "generating",
            "error": None,
            "taskId": task["id"],
            "prompt": prompt_text,
            "modelKey": body.provider_id or "",
            "ratio": ratio_str,
            "resolution": body.resolution,
            "duration": int(body.duration or 5),
        }
        if allow_in_place and archived_versions:
            node_obj["versions"] = archived_versions
        if allow_in_place and src_node:
            nodes = [node_obj if n.get("id") == res_node_id else n for n in nodes]
            added_edges = _append_unique_edges(edges, parent_ids, res_node_id)
        else:
            nodes.append(node_obj)
            added_edges = _append_unique_edges(edges, parent_ids, res_node_id)
        edge_obj = added_edges[0] if added_edges else None
        conn.execute(
            "UPDATE canvases SET nodes_json = ?, edges_json = ?, updated_at = ? WHERE id = ?",
            (dumps(nodes), dumps(edges), now_iso(), canvas_id),
        )

    return {
        "ok": True,
        "task": task,
        "result_node": node_obj,
        "new_edge": edge_obj,
        "new_edges": added_edges,
        "replaced_in_place": allow_in_place,
    }


class CanvasHdEnhanceBody(BaseModel):
    source_node_id: str
    media_url: str | None = None
    media_path: str | None = None
    title: str | None = None


@router.post("/{canvas_id}/hd-enhance")
def hd_enhance_canvas_node(canvas_id: str, body: CanvasHdEnhanceBody):
    from .providers import _load_hd_enhance_config

    src_file = _resolve_local_media_path(body.media_path, body.media_url)
    if not src_file or not src_file.is_file():
        raise HTTPException(status_code=404, detail="未找到需要高清增强的原图文件")

    hd_cfg = _load_hd_enhance_config()
    with db_session() as conn:
        row = conn.execute("SELECT * FROM canvases WHERE id = ? AND deleted_at IS NULL", (canvas_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="画布不存在")

        nodes: list[dict[str, Any]] = loads(row["nodes_json"], [])
        edges: list[dict[str, Any]] = loads(row["edges_json"], [])
        src_node = next((n for n in nodes if n.get("id") == body.source_node_id), None)
        base_x = float(src_node.get("x", 200)) + float(src_node.get("w", 280)) + 88 if src_node else 600.0
        base_y = float(src_node.get("y", 160)) if src_node else 160.0
        card_w = int(src_node.get("w", 280)) if src_node else 280
        card_h = int(src_node.get("h", 200)) if src_node else 200

        existing_children = [e.get("target") for e in edges if e.get("source") == body.source_node_id]
        if existing_children:
            child_ys = [
                float(n.get("y", 0)) + float(n.get("h", 220))
                for n in nodes
                if n.get("id") in existing_children
            ]
            if child_ys:
                base_y = max(child_ys) + 32.0

        res_node_id = f"node_{uuid.uuid4().hex[:10]}"
        label_src = (body.title or (src_node.get("title") if src_node else "") or "画布图")[:16]
        task = task_manager.enqueue(
            project_id=row["project_id"],
            episode_id=row["episode_id"],
            target_type="canvas_node",
            target_id=res_node_id,
            task_type="hd_enhance_canvas_node",
            title=f"画布高清增强 · {label_src}",
            provider_id=hd_cfg.get("primary_model_key") or None,
            payload={
                "canvas_id": canvas_id,
                "node_id": res_node_id,
                "source_path": str(src_file),
                "primary_model_key": hd_cfg.get("primary_model_key") or "",
                "fallback_model_key": hd_cfg.get("fallback_model_key") or "",
                "use_fallback": bool(hd_cfg.get("use_fallback", True)),
                "ratio": hd_cfg.get("ratio") or "original",
                "resolution": hd_cfg.get("resolution") or "2K",
                "prompt": hd_cfg.get("prompt") or "",
            },
        )
        node_obj = {
            "id": res_node_id,
            "type": "image",
            "x": round(base_x),
            "y": round(base_y),
            "w": card_w,
            "h": card_h,
            "title": "高清",
            "status": "generating",
            "taskId": task["id"],
            "modelKey": hd_cfg.get("primary_model_key") or "",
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
