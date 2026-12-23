import uuid
import zipfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

from ..adapters import get_llm_adapter
from ..config import get_project_dir, to_media_url
from ..database import db_session, dumps, loads, now_iso
from ..services.media_service import sanitize_filename, save_uploaded_file, sync_asset_references
from ..services.task_runner import task_manager

router = APIRouter(prefix="/api/projects/{project_id}/assets", tags=["assets"])


class AssetCreate(BaseModel):
    category: str  # character | scene | prop | material
    parent_id: str | None = None
    name: str
    role_type: str | None = None
    description: str = ""
    prompt: str = ""
    episode_tags: list[int] = Field(default_factory=list)
    voice_description: str = ""


class AssetUpdate(BaseModel):
    category: str | None = None
    name: str | None = None
    role_type: str | None = None
    description: str | None = None
    prompt: str | None = None
    episode_tags: list[int] | None = None
    reference_images: list[str] | None = None
    voice_config: dict[str, Any] | None = None


class GenerateAssetBody(BaseModel):
    provider_id: str | None = None
    model_name: str | None = None
    prompt: str | None = None
    resolution: str | None = None
    quality: str = "标准画质"
    ratio: str | None = None
    mode: str = "auto"
    reference_asset_ids: list[str] = Field(default_factory=list)


class GenerateVoiceBody(BaseModel):
    provider_id: str | None = None
    voice_name: str = ""
    mode: str = "ai"
    description: str = ""
    sample_text: str = "你好，这是当前角色的专属配音试听。"
    sync_all_variants: bool = True


def _serialize_asset(conn, row: Any, include_versions: bool = True) -> dict[str, Any]:
    versions = []
    if include_versions:
        vrows = conn.execute(
            "SELECT * FROM asset_versions WHERE asset_id = ? ORDER BY version_number DESC",
            (row["id"],),
        ).fetchall()
        versions = [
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
            for v in vrows
        ]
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
        "reference_images": loads(row["reference_images_json"], []),
        "voice_config": loads(row["voice_config_json"], {}),
        "status": row["status"],
        "versions": versions,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


@router.get("")
def list_assets(project_id: str, category: str | None = None, episode: int | None = None):
    with db_session() as conn:
        sql = "SELECT * FROM assets WHERE project_id = ?"
        params: list[Any] = [project_id]
        if category:
            sql += " AND category = ?"
            params.append(category)
        else:
            sql += " AND category != '__draft__'"
        sql += " ORDER BY parent_id IS NOT NULL ASC, created_at ASC"
        rows = conn.execute(sql, params).fetchall()
        items = [_serialize_asset(conn, r) for r in rows]
    if episode is not None:
        items = [
            it
            for it in items
            if (
                episode in it["episode_tags"]
                if it["category"] in ("character", "scene", "prop")
                else (not it["episode_tags"] or episode in it["episode_tags"])
            )
        ]
    return items


@router.post("")
def create_asset(project_id: str, body: AssetCreate):
    aid = f"ast_{uuid.uuid4().hex[:10]}"
    ts = now_iso()
    voice_cfg = {"name": "待上传音色", "mode": "upload", "description": body.voice_description} if body.category == "character" else {}
    prompt = body.prompt.strip() or (
        f"{body.name}，四视图定妆图，{body.description}"
        if body.category == "character"
        else f"{body.name}，{body.description}"
    )
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO assets (id, project_id, category, parent_id, name, role_type, description, prompt,
                                episode_tags_json, voice_config_json, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
            """,
            (
                aid,
                project_id,
                body.category,
                body.parent_id,
                body.name.strip(),
                body.role_type,
                body.description,
                prompt,
                dumps(sorted({int(x) for x in body.episode_tags})),
                dumps(voice_cfg),
                ts,
                ts,
            ),
        )
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (aid,)).fetchone()
        return _serialize_asset(conn, row)


@router.patch("/{asset_id}")
def update_asset(project_id: str, asset_id: str, body: AssetUpdate):
    ts = now_iso()
    fields = ["updated_at = ?"]
    params: list[Any] = [ts]
    for k, v in body.model_dump(exclude_none=True).items():
        if k == "episode_tags":
            fields.append("episode_tags_json = ?")
            params.append(dumps(sorted({int(x) for x in v})))
        elif k == "reference_images":
            fields.append("reference_images_json = ?")
            params.append(dumps(v))
        elif k == "voice_config":
            fields.append("voice_config_json = ?")
            params.append(dumps(v))
        else:
            fields.append(f"{k} = ?")
            params.append(v)
    params.extend([asset_id, project_id])
    with db_session() as conn:
        conn.execute(f"UPDATE assets SET {', '.join(fields)} WHERE id = ? AND project_id = ?", params)
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="资产不存在")
        if body.name:
            sync_asset_references(conn, project_id, asset_id, new_name=row["name"])
        return _serialize_asset(conn, row)


@router.delete("/{asset_id}")
def delete_asset(project_id: str, asset_id: str):
    with db_session() as conn:
        conn.execute("DELETE FROM assets WHERE (id = ? OR parent_id = ?) AND project_id = ?", (asset_id, asset_id, project_id))
    return {"ok": True}


@router.post("/{asset_id}/upload-image")
async def upload_asset_image(
    project_id: str,
    asset_id: str,
    file: UploadFile = File(...),
    label: str = Form(""),
):
    content = await file.read()
    out_path, media_url = save_uploaded_file(project_id, "assets", file.filename or "upload.png", content)
    ts = now_iso()
    ver_suffix = (label or "").strip() or "本地上传"
    with db_session() as conn:
        asset = conn.execute("SELECT * FROM assets WHERE id = ? AND project_id = ?", (asset_id, project_id)).fetchone()
        if not asset:
            raise HTTPException(status_code=404, detail="资产不存在")
        max_v = conn.execute("SELECT COALESCE(MAX(version_number), 0) AS m FROM asset_versions WHERE asset_id = ?", (asset_id,)).fetchone()["m"]
        next_v = int(max_v) + 1
        conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (asset_id,))
        conn.execute(
            """
            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                        resolution, quality, is_selected, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, '本地编辑', '无损原图', 1, ?)
            """,
            (f"av_{uuid.uuid4().hex[:10]}", asset_id, next_v, f"V{next_v:03d}-{ver_suffix}", media_url, str(out_path), asset["prompt"], ts),
        )
        old_image_url = asset["image_url"]
        conn.execute(
            "UPDATE assets SET image_url = ?, image_path = ?, status = 'ready', updated_at = ? WHERE id = ?",
            (media_url, str(out_path), ts, asset_id),
        )
        sync_asset_references(
            conn,
            project_id=project_id,
            asset_id=asset_id,
            new_image_url=media_url,
            new_image_path=str(out_path),
            old_image_url=old_image_url,
            new_name=asset["name"],
        )
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        return _serialize_asset(conn, row)


AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".webm", ".opus"}


@router.post("/upload-material")
async def upload_material_asset(
    project_id: str,
    name: str = Form("本地素材"),
    category: str = Form("material"),
    file: UploadFile = File(...),
):
    content = await file.read()
    raw_filename = file.filename or ("audio.mp3" if category == "audio" else "material.png")
    ext = Path(raw_filename).suffix.lower()
    is_audio = (
        category == "audio"
        or (file.content_type or "").lower().startswith("audio/")
        or ext in AUDIO_EXTS
    )
    aid = f"ast_{uuid.uuid4().hex[:10]}"
    ts = now_iso()

    if is_audio:
        out_path, media_url = save_uploaded_file(project_id, "audio", raw_filename, content)
        raw_name = name.strip() or Path(raw_filename).stem
        clean_name = Path(raw_name).stem if Path(raw_name).suffix.lower() in AUDIO_EXTS else raw_name
        clean_name = clean_name.strip() or "本地音频"
        voice_cfg = {
            "name": clean_name,
            "mode": "upload",
            "sample_audio_url": media_url,
            "sample_audio_path": str(out_path),
        }
        with db_session() as conn:
            conn.execute(
                """
                INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                    image_url, image_path, voice_config_json, status, created_at, updated_at)
                VALUES (?, ?, 'audio', NULL, ?, '独立参考音频', '', NULL, NULL, ?, 'ready', ?, ?)
                """,
                (aid, project_id, clean_name, dumps(voice_cfg), ts, ts),
            )
            row = conn.execute("SELECT * FROM assets WHERE id = ?", (aid,)).fetchone()
            return _serialize_asset(conn, row)

    effective_cat = "material" if category == "audio" else category
    out_path, media_url = save_uploaded_file(project_id, "assets", raw_filename, content)
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                image_url, image_path, status, created_at, updated_at)
            VALUES (?, ?, ?, NULL, ?, '本地导入素材', '', ?, ?, 'ready', ?, ?)
            """,
            (aid, project_id, effective_cat, name.strip() or Path(raw_filename).stem, media_url, str(out_path), ts, ts),
        )
        conn.execute(
            """
            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                        resolution, quality, is_selected, created_at)
            VALUES (?, ?, 1, 'V001-本地导入', ?, ?, '', '原图', '原图', 1, ?)
            """,
            (f"av_{uuid.uuid4().hex[:10]}", aid, media_url, str(out_path), ts),
        )
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (aid,)).fetchone()
        return _serialize_asset(conn, row)


@router.post("/{asset_id}/generate")
def generate_asset_image(project_id: str, asset_id: str, body: GenerateAssetBody):
    ref_paths: list[str] = []
    with db_session() as conn:
        asset = conn.execute("SELECT * FROM assets WHERE id = ? AND project_id = ?", (asset_id, project_id)).fetchone()
        if not asset:
            raise HTTPException(status_code=404, detail="资产不存在")
        for rid in body.reference_asset_ids:
            r = conn.execute("SELECT image_path FROM assets WHERE id = ?", (rid,)).fetchone()
            if r and r["image_path"]:
                ref_paths.append(r["image_path"])
    return task_manager.enqueue(
        project_id=project_id,
        target_type="asset",
        target_id=asset_id,
        task_type="generate_asset_image",
        title=f"{'洗图' if body.mode == 'wash' else '生成资产图'} · {asset['name']}",
        provider_id=body.provider_id,
        payload={
            "model_name": body.model_name,
            "prompt": body.prompt,
            "resolution": body.resolution,
            "quality": body.quality,
            "ratio": body.ratio,
            "mode": body.mode,
            "reference_paths": ref_paths,
        },
    )


class BatchGenerateAssetsBody(BaseModel):
    asset_ids: list[str] | None = None


@router.post("/batch-generate")
def batch_generate_assets(
    project_id: str,
    category: str | None = None,
    provider_id: str | None = None,
    ratio: str | None = None,
    resolution: str | None = None,
    body: BatchGenerateAssetsBody | None = None,
):
    with db_session() as conn:
        req_ids = [str(x).strip() for x in (body.asset_ids or []) if str(x).strip()] if body else []
        if req_ids:
            placeholders = ",".join("?" for _ in req_ids)
            rows = conn.execute(
                f"SELECT id, name FROM assets WHERE project_id = ? AND category NOT IN ('material', 'audio', '__draft__') AND id IN ({placeholders})",
                [project_id, *req_ids],
            ).fetchall()
            row_map = {r["id"]: r for r in rows}
            rows = [row_map[i] for i in req_ids if i in row_map]
        else:
            sql = "SELECT id, name FROM assets WHERE project_id = ? AND status != 'ready' AND category NOT IN ('material', 'audio', '__draft__', 'undefined')"
            params: list[Any] = [project_id]
            if category:
                sql += " AND category = ?"
                params.append(category)
            rows = conn.execute(sql, params).fetchall()
    extra_payload: dict[str, Any] = {}
    if ratio:
        extra_payload["ratio"] = ratio
    if resolution:
        extra_payload["resolution"] = resolution
    tasks = [
        task_manager.enqueue(
            project_id=project_id,
            target_type="asset",
            target_id=r["id"],
            task_type="generate_asset_image",
            title=f"批量生成资产 · {r['name']}",
            provider_id=provider_id,
            payload=extra_payload,
        )
        for r in rows
    ]
    return {"count": len(tasks), "tasks": tasks}


@router.post("/{asset_id}/versions/{version_id}/select")
def select_asset_version(project_id: str, asset_id: str, version_id: str):
    ts = now_iso()
    with db_session() as conn:
        ver = conn.execute("SELECT * FROM asset_versions WHERE id = ? AND asset_id = ?", (version_id, asset_id)).fetchone()
        if not ver:
            raise HTTPException(status_code=404, detail="版本不存在")
        old_asset = conn.execute("SELECT image_url, name FROM assets WHERE id = ?", (asset_id,)).fetchone()
        conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (asset_id,))
        conn.execute("UPDATE asset_versions SET is_selected = 1 WHERE id = ?", (version_id,))
        conn.execute(
            "UPDATE assets SET image_url = ?, image_path = ?, status = 'ready', updated_at = ? WHERE id = ?",
            (ver["image_url"], ver["image_path"], ts, asset_id),
        )
        sync_asset_references(
            conn,
            project_id=project_id,
            asset_id=asset_id,
            new_image_url=ver["image_url"],
            new_image_path=ver["image_path"],
            old_image_url=old_asset["image_url"] if old_asset else None,
            new_name=old_asset["name"] if old_asset else None,
        )
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        return _serialize_asset(conn, row)


@router.post("/{asset_id}/voice/upload")
async def upload_voice_sample(
    project_id: str,
    asset_id: str,
    voice_name: str = Form("克隆音色"),
    description: str = Form(""),
    sync_all_variants: bool = Form(True),
    file: UploadFile = File(...),
):
    content = await file.read()
    out_path, audio_url = save_uploaded_file(project_id, "audio", file.filename or "voice.wav", content)
    voice_cfg = {
        "name": voice_name or "本地克隆音色",
        "mode": "upload",
        "description": description or "本地上传参考音频(2-15秒)",
        "sample_audio_url": audio_url,
        "sample_audio_path": str(out_path),
        "sync_all_variants": sync_all_variants,
    }
    ts = now_iso()
    with db_session() as conn:
        asset = conn.execute("SELECT * FROM assets WHERE id = ? AND project_id = ?", (asset_id, project_id)).fetchone()
        if not asset:
            raise HTTPException(status_code=404, detail="资产不存在")
        conn.execute("UPDATE assets SET voice_config_json = ?, updated_at = ? WHERE id = ?", (dumps(voice_cfg), ts, asset_id))
        if sync_all_variants:
            root_id = asset["parent_id"] or asset["id"]
            conn.execute(
                "UPDATE assets SET voice_config_json = ?, updated_at = ? WHERE id = ? OR parent_id = ?",
                (dumps(voice_cfg), ts, root_id, root_id),
            )
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        return _serialize_asset(conn, row)


@router.delete("/{asset_id}/voice")
def delete_voice_sample(project_id: str, asset_id: str, sync_all_variants: bool = True):
    empty_cfg = {"name": "待上传音色", "mode": "upload"}
    ts = now_iso()
    with db_session() as conn:
        asset = conn.execute("SELECT * FROM assets WHERE id = ? AND project_id = ?", (asset_id, project_id)).fetchone()
        if not asset:
            raise HTTPException(status_code=404, detail="资产不存在")
        conn.execute("UPDATE assets SET voice_config_json = ?, updated_at = ? WHERE id = ?", (dumps(empty_cfg), ts, asset_id))
        if sync_all_variants:
            root_id = asset["parent_id"] or asset["id"]
            conn.execute(
                "UPDATE assets SET voice_config_json = ?, updated_at = ? WHERE id = ? OR parent_id = ?",
                (dumps(empty_cfg), ts, root_id, root_id),
            )
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        return _serialize_asset(conn, row)


@router.post("/{asset_id}/voice/generate")
def generate_voice_sample(project_id: str, asset_id: str, body: GenerateVoiceBody):
    with db_session() as conn:
        asset = conn.execute("SELECT name FROM assets WHERE id = ? AND project_id = ?", (asset_id, project_id)).fetchone()
        if not asset:
            raise HTTPException(status_code=404, detail="资产不存在")
    return task_manager.enqueue(
        project_id=project_id,
        target_type="asset",
        target_id=asset_id,
        task_type="generate_voice",
        title=f"AI 生成角色音色 · {asset['name']}",
        provider_id=body.provider_id,
        payload=body.model_dump(),
    )


@router.post("/{asset_id}/rewrite-prompt")
async def rewrite_asset_prompt(project_id: str, asset_id: str, prompt: str = Form(...), provider_id: str | None = Form(None)):
    adapter, _ = get_llm_adapter(provider_id)
    rewritten = await adapter.generate_text("请作为专业AI漫剧美术总监，优化扩写以下资产定妆生图提示词。", prompt)
    return {"prompt": rewritten}


@router.post("/download-zip")
def download_assets_zip(project_id: str, asset_ids: list[str] | None = None):
    with db_session() as conn:
        if asset_ids:
            placeholders = ",".join("?" for _ in asset_ids)
            rows = conn.execute(
                f"SELECT name, category, image_path FROM assets WHERE project_id = ? AND id IN ({placeholders})",
                [project_id, *asset_ids],
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT name, category, image_path FROM assets WHERE project_id = ? AND image_path IS NOT NULL AND category NOT IN ('material', '__draft__')",
                (project_id,),
            ).fetchall()
    out_dir = get_project_dir(project_id) / "exports"
    zip_path = out_dir / f"assets_{uuid.uuid4().hex[:8]}.zip"
    count = 0
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for idx, r in enumerate(rows, start=1):
            p = Path(r["image_path"]) if r["image_path"] else None
            if p and p.exists():
                zf.write(p, arcname=f"{r['category']}/{idx:02d}_{sanitize_filename(r['name'])}{p.suffix}")
                count += 1
    return {"zip_url": to_media_url(zip_path), "count": count}
