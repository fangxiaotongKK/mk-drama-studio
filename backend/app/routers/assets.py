import os
import uuid
import zipfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

from ..adapters import get_llm_adapter
from ..config import DATA_DIR, get_project_dir, to_media_url
from ..database import db_session, dumps, loads, now_iso
from ..services.asset_excel_service import export_assets_excel, import_assets_excel
from ..services.media_service import (
    clear_asset_image_references,
    ensure_asset_baseline_version,
    extract_character_base_name,
    sanitize_filename,
    save_uploaded_file,
    sync_asset_references,
    sync_character_voice_config,
)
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
    parent_id: str | None = None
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
    output_format: str = ""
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
        "deleted_at": row["deleted_at"] if "deleted_at" in row.keys() else None,
        "versions": versions,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


@router.get("")
def list_assets(
    project_id: str,
    category: str | None = None,
    episode: int | None = None,
    include_deleted: bool = False,
    only_deleted: bool = False,
):
    with db_session() as conn:
        sql = "SELECT * FROM assets WHERE project_id = ?"
        params: list[Any] = [project_id]
        if only_deleted:
            sql += " AND deleted_at IS NOT NULL"
        elif not include_deleted:
            sql += " AND deleted_at IS NULL"
        if category:
            sql += " AND category = ?"
            params.append(category)
        else:
            sql += " AND category != '__draft__'"
        if only_deleted:
            sql += " ORDER BY deleted_at DESC, updated_at DESC"
        else:
            sql += " ORDER BY parent_id IS NOT NULL ASC, created_at ASC, rowid ASC"
        rows = conn.execute(sql, params).fetchall()
        items = [_serialize_asset(conn, r) for r in rows]
    if episode is not None:
        items = [
            it
            for it in items
            if (
                episode in it["episode_tags"]
                if it["category"] in ("character", "scene", "prop", "material")
                else (not it["episode_tags"] or episode in it["episode_tags"])
            )
        ]
    return items


def _find_inherited_character_voice(
    conn,
    project_id: str,
    parent_id: str | None,
    name: str,
    exclude_id: str | None = None,
) -> dict[str, Any] | None:
    if parent_id:
        prow = conn.execute(
            "SELECT voice_config_json FROM assets WHERE id = ? AND project_id = ?",
            (parent_id, project_id),
        ).fetchone()
        if prow:
            pvc = loads(prow["voice_config_json"], {})
            if isinstance(pvc, dict) and pvc.get("sample_audio_url"):
                return pvc
    base_key = extract_character_base_name(name)
    if base_key:
        for crow in conn.execute(
            "SELECT id, name, voice_config_json FROM assets WHERE project_id = ? AND category = 'character' AND deleted_at IS NULL",
            (project_id,),
        ).fetchall():
            if exclude_id and crow["id"] == exclude_id:
                continue
            if extract_character_base_name(crow["name"]) == base_key:
                cvc = loads(crow["voice_config_json"], {})
                if isinstance(cvc, dict) and cvc.get("sample_audio_url"):
                    return cvc
    return None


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
        if body.category == "character":
            inherited_vc = _find_inherited_character_voice(conn, project_id, body.parent_id, body.name)
            if inherited_vc:
                voice_cfg = inherited_vc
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
        # When promoted from __draft__ to character (or parent/name set) without an audio sample yet,
        # automatically inherit the parent / same-character voice sample.
        if row["category"] == "character" and body.voice_config is None:
            cur_vc = loads(row["voice_config_json"], {})
            if not (isinstance(cur_vc, dict) and cur_vc.get("sample_audio_url")):
                inherited_vc = _find_inherited_character_voice(
                    conn, project_id, row["parent_id"], row["name"], exclude_id=asset_id
                )
                if inherited_vc:
                    conn.execute(
                        "UPDATE assets SET voice_config_json = ?, updated_at = ? WHERE id = ?",
                        (dumps(inherited_vc), ts, asset_id),
                    )
                    row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        if body.name:
            sync_asset_references(conn, project_id, asset_id, new_name=row["name"])
        return _serialize_asset(conn, row)


@router.delete("/{asset_id}")
def delete_asset(project_id: str, asset_id: str, permanent: bool = False):
    ts = now_iso()
    with db_session() as conn:
        if permanent:
            conn.execute(
                "DELETE FROM assets WHERE (id = ? OR parent_id = ?) AND project_id = ?",
                (asset_id, asset_id, project_id),
            )
        else:
            conn.execute(
                "UPDATE assets SET deleted_at = ?, updated_at = ? WHERE (id = ? OR parent_id = ?) AND project_id = ? AND deleted_at IS NULL",
                (ts, ts, asset_id, asset_id, project_id),
            )
    return {"ok": True, "permanent": permanent}


@router.post("/{asset_id}/restore")
def restore_asset(project_id: str, asset_id: str):
    """从回收站一键找回已删除资产（若为主资产，同步恢复同批删除的子形态；若为子形态且主资产也在回收站，一并恢复）。"""
    ts = now_iso()
    with db_session() as conn:
        row = conn.execute(
            "SELECT * FROM assets WHERE id = ? AND project_id = ?",
            (asset_id, project_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="资产不存在或已被彻底删除")
        del_ts = row["deleted_at"]
        conn.execute(
            "UPDATE assets SET deleted_at = NULL, updated_at = ? WHERE id = ? AND project_id = ?",
            (ts, asset_id, project_id),
        )
        # If parent asset restored, also restore child variants deleted at the same moment
        if not row["parent_id"] and del_ts:
            conn.execute(
                "UPDATE assets SET deleted_at = NULL, updated_at = ? WHERE parent_id = ? AND project_id = ? AND deleted_at = ?",
                (ts, asset_id, project_id, del_ts),
            )
        # If child variant restored while its parent is in trash, restore parent too so it appears in the tree
        if row["parent_id"]:
            conn.execute(
                "UPDATE assets SET deleted_at = NULL, updated_at = ? WHERE id = ? AND project_id = ? AND deleted_at IS NOT NULL",
                (ts, row["parent_id"], project_id),
            )
        restored = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        return _serialize_asset(conn, restored)


@router.post("/trash/clear")
def clear_asset_trash(project_id: str):
    """清空当前项目的资产回收站（永久删除所有已软删资产）。"""
    with db_session() as conn:
        cur = conn.execute(
            "DELETE FROM assets WHERE project_id = ? AND deleted_at IS NOT NULL",
            (project_id,),
        )
        return {"ok": True, "removed": cur.rowcount}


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
        max_v = ensure_asset_baseline_version(conn, asset, fallback_label="原图")
        next_v = max_v + 1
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


@router.delete("/{asset_id}/image")
def clear_asset_image(project_id: str, asset_id: str):
    """仅清除该资产当前图片并恢复为待生成状态，保留资产名称、提示词、集数与音色等元数据。"""
    ts = now_iso()
    with db_session() as conn:
        asset = conn.execute(
            "SELECT * FROM assets WHERE id = ? AND project_id = ?",
            (asset_id, project_id),
        ).fetchone()
        if not asset:
            raise HTTPException(status_code=404, detail="资产不存在")
        old_image_url = asset["image_url"]
        conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (asset_id,))
        conn.execute(
            "UPDATE assets SET image_url = NULL, image_path = NULL, status = 'pending', updated_at = ? WHERE id = ? AND project_id = ?",
            (ts, asset_id, project_id),
        )
        clear_asset_image_references(conn, project_id=project_id, asset_id=asset_id, old_image_url=old_image_url)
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
        title=f"{'编辑重绘' if body.mode == 'edit_ref' else '洗图' if body.mode == 'wash' else '生成资产图'} · {asset['name']}",
        provider_id=body.provider_id,
        payload={
            "model_name": body.model_name,
            "prompt": body.prompt,
            "resolution": body.resolution,
            "quality": body.quality,
            "output_format": body.output_format,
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
    quality: str | None = None,
    output_format: str | None = None,
    body: BatchGenerateAssetsBody | None = None,
):
    with db_session() as conn:
        req_ids = [str(x).strip() for x in (body.asset_ids or []) if str(x).strip()] if body else []
        if req_ids:
            placeholders = ",".join("?" for _ in req_ids)
            rows = conn.execute(
                f"SELECT id, name FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category NOT IN ('material', 'audio', '__draft__') AND id IN ({placeholders})",
                [project_id, *req_ids],
            ).fetchall()
            row_map = {r["id"]: r for r in rows}
            rows = [row_map[i] for i in req_ids if i in row_map]
        else:
            sql = "SELECT id, name FROM assets WHERE project_id = ? AND deleted_at IS NULL AND status != 'ready' AND category NOT IN ('material', 'audio', '__draft__', 'undefined')"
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
    if quality:
        extra_payload["quality"] = quality
    if output_format:
        extra_payload["output_format"] = output_format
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


class ReplaceFromDraftBody(BaseModel):
    draft_asset_id: str
    version_id: str | None = None
    name: str | None = None
    prompt: str | None = None


@router.post("/{asset_id}/replace-from-draft")
def replace_asset_from_draft(project_id: str, asset_id: str, body: ReplaceFromDraftBody):
    """用临时预览草稿资产中的指定版本同步替换现有资产，并全项目同步所有引用。"""
    ts = now_iso()
    with db_session() as conn:
        target = conn.execute(
            "SELECT * FROM assets WHERE id = ? AND project_id = ?",
            (asset_id, project_id),
        ).fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="目标资产不存在")

        draft = conn.execute(
            "SELECT * FROM assets WHERE id = ? AND project_id = ?",
            (body.draft_asset_id, project_id),
        ).fetchone()
        if not draft:
            raise HTTPException(status_code=404, detail="预览草稿不存在")

        ver = None
        if body.version_id:
            ver = conn.execute(
                "SELECT * FROM asset_versions WHERE id = ? AND asset_id = ?",
                (body.version_id, body.draft_asset_id),
            ).fetchone()
        if not ver:
            ver = conn.execute(
                "SELECT * FROM asset_versions WHERE asset_id = ? ORDER BY is_selected DESC, version_number DESC LIMIT 1",
                (body.draft_asset_id,),
            ).fetchone()
        if not ver or not ver["image_url"]:
            raise HTTPException(status_code=400, detail="预览草稿尚未生成可用图片")

        max_v = ensure_asset_baseline_version(conn, target, fallback_label="原图")
        next_v = int(max_v) + 1
        conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (asset_id,))
        conn.execute(
            """
            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                        model_id, resolution, quality, is_selected, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            """,
            (
                f"av_{uuid.uuid4().hex[:10]}",
                asset_id,
                next_v,
                f"V{next_v:03d}-替换生图",
                ver["image_url"],
                ver["image_path"],
                ver["prompt"] or body.prompt or target["prompt"],
                ver["model_id"],
                ver["resolution"],
                ver["quality"],
                ts,
            ),
        )

        old_image_url = target["image_url"]
        new_name = (body.name or "").strip() or target["name"]
        new_prompt = body.prompt.strip() if body.prompt is not None and body.prompt.strip() else target["prompt"]
        conn.execute(
            "UPDATE assets SET name = ?, image_url = ?, image_path = ?, prompt = ?, status = 'ready', updated_at = ? WHERE id = ?",
            (new_name, ver["image_url"], ver["image_path"], new_prompt, ts, asset_id),
        )
        sync_asset_references(
            conn,
            project_id=project_id,
            asset_id=asset_id,
            new_image_url=ver["image_url"],
            new_image_path=ver["image_path"],
            old_image_url=old_image_url,
            new_name=new_name,
        )

        if draft["category"] == "__draft__":
            conn.execute("DELETE FROM assets WHERE id = ? AND project_id = ?", (body.draft_asset_id, project_id))

        row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        return _serialize_asset(conn, row)


@router.post("/{asset_id}/voice/upload")
async def upload_voice_sample(
    project_id: str,
    asset_id: str,
    voice_name: str = Form("克隆音色"),
    description: str = Form(""),
    sync_all_variants: bool = Form(True),
    target_asset_ids: str = Form(""),
    file: UploadFile = File(...),
):
    content = await file.read()
    out_path, audio_url = save_uploaded_file(project_id, "audio", file.filename or "voice.wav", content)
    clean_vname = (voice_name or "").strip()
    if not clean_vname or clean_vname == "待上传音色":
        clean_vname = "角色音色"
    voice_cfg = {
        "name": clean_vname,
        "mode": "upload",
        "description": description or "本地上传参考音频(2-15秒)",
        "sample_audio_url": audio_url,
        "sample_audio_path": str(out_path),
        "sync_all_variants": sync_all_variants,
    }
    ts = now_iso()
    explicit_ids: list[str] = []
    raw_targets = (target_asset_ids or "").strip()
    if raw_targets:
        parsed = loads(raw_targets, None)
        if isinstance(parsed, list):
            explicit_ids = [str(x).strip() for x in parsed if str(x).strip()]
        else:
            explicit_ids = [x.strip() for x in raw_targets.split(",") if x.strip()]

    with db_session() as conn:
        asset = conn.execute("SELECT * FROM assets WHERE id = ? AND project_id = ?", (asset_id, project_id)).fetchone()
        if not asset:
            raise HTTPException(status_code=404, detail="资产不存在")
        if explicit_ids:
            id_set = list(dict.fromkeys([asset_id, *explicit_ids]))
            placeholders = ",".join("?" for _ in id_set)
            conn.execute(
                f"UPDATE assets SET voice_config_json = ?, updated_at = ? WHERE project_id = ? AND id IN ({placeholders})",
                [dumps(voice_cfg), ts, project_id, *id_set],
            )
        else:
            sync_character_voice_config(
                conn,
                project_id=project_id,
                asset_id=asset_id,
                voice_cfg_json=dumps(voice_cfg),
                ts=ts,
                sync_all_variants=sync_all_variants,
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
        sync_character_voice_config(
            conn,
            project_id=project_id,
            asset_id=asset_id,
            voice_cfg_json=dumps(empty_cfg),
            ts=ts,
            sync_all_variants=sync_all_variants,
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


class DownloadAssetsZipBody(BaseModel):
    asset_ids: list[str] | None = None
    target_path: str | None = None


@router.post("/download-zip")
def download_assets_zip(
    project_id: str,
    body: DownloadAssetsZipBody | list[str] | None = Body(default=None),
):
    asset_ids: list[str] | None = None
    target_path_str: str | None = None
    if isinstance(body, list):
        asset_ids = [str(x).strip() for x in body if str(x).strip()] or None
    elif isinstance(body, DownloadAssetsZipBody):
        if body.asset_ids:
            asset_ids = [str(x).strip() for x in body.asset_ids if str(x).strip()] or None
        target_path_str = (body.target_path or "").strip() or None

    with db_session() as conn:
        proj = conn.execute("SELECT name FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
        project_title = (proj["name"] or "短剧项目").strip()
        if asset_ids:
            placeholders = ",".join("?" for _ in asset_ids)
            rows = conn.execute(
                f"""
                SELECT id, parent_id, name, category, image_path, image_url, voice_config_json
                FROM assets
                WHERE project_id = ? AND deleted_at IS NULL AND id IN ({placeholders})
                ORDER BY parent_id IS NOT NULL ASC, created_at ASC, rowid ASC
                """,
                [project_id, *asset_ids],
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT id, parent_id, name, category, image_path, image_url, voice_config_json
                FROM assets
                WHERE project_id = ? AND deleted_at IS NULL AND category NOT IN ('material', '__draft__')
                ORDER BY parent_id IS NOT NULL ASC, created_at ASC, rowid ASC
                """,
                (project_id,),
            ).fetchall()

    safe_proj = sanitize_filename(project_title) or "短剧项目"
    default_bundle = f"{safe_proj}_资产库"
    default_filename = f"{default_bundle}.zip"

    custom_dest: Path | None = None
    if target_path_str:
        custom_dest = Path(target_path_str)
        if custom_dest.suffix.lower() != ".zip":
            custom_dest = custom_dest.with_suffix(".zip")
        custom_dest.parent.mkdir(parents=True, exist_ok=True)
        final_path = custom_dest
        bundle_name = sanitize_filename(custom_dest.stem) or default_bundle
    else:
        out_dir = get_project_dir(project_id) / "exports"
        out_dir.mkdir(parents=True, exist_ok=True)
        final_path = out_dir / default_filename
        bundle_name = default_bundle

    cat_folder = {
        "character": "角色",
        "scene": "场景",
        "prop": "道具",
        "audio": "音频",
        "undefined": "未定义",
    }

    used_arcnames: set[str] = set()

    def unique_arcname(folder: str, stem: str, ext: str) -> str:
        clean_stem = sanitize_filename(stem) or "asset"
        clean_ext = ext if ext.startswith(".") else (f".{ext}" if ext else "")
        cand = f"{bundle_name}/{folder}/{clean_stem}{clean_ext}"
        if cand not in used_arcnames:
            used_arcnames.add(cand)
            return cand
        idx = 2
        while True:
            cand_n = f"{bundle_name}/{folder}/{clean_stem}_{idx}{clean_ext}"
            if cand_n not in used_arcnames:
                used_arcnames.add(cand_n)
                return cand_n
            idx += 1

    tmp_path = final_path.with_name(f".{final_path.name}.{uuid.uuid4().hex[:6]}.tmp")
    count = 0
    voice_count = 0
    seen_voice_files: set[str] = set()
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for r in rows:
                cat = r["category"]
                if cat == "audio":
                    vc = loads(r["voice_config_json"], {})
                    audio_file = _resolve_media_file(
                        vc.get("sample_audio_path") if isinstance(vc, dict) else None,
                        vc.get("sample_audio_url") if isinstance(vc, dict) else None,
                    )
                    if audio_file:
                        arc = unique_arcname("音频", r["name"] or audio_file.stem, audio_file.suffix or ".mp3")
                        zf.write(audio_file, arcname=arc)
                        voice_count += 1
                        count += 1
                    continue

                img_file = _resolve_media_file(r["image_path"], r["image_url"])
                if img_file:
                    folder = cat_folder.get(cat, "其他")
                    arc = unique_arcname(folder, r["name"] or img_file.stem, img_file.suffix or ".png")
                    zf.write(img_file, arcname=arc)
                    count += 1

                if cat == "character":
                    vc = loads(r["voice_config_json"], {})
                    audio_file = _resolve_media_file(
                        vc.get("sample_audio_path") if isinstance(vc, dict) else None,
                        vc.get("sample_audio_url") if isinstance(vc, dict) else None,
                    )
                    if audio_file:
                        dedup_key = str(audio_file.resolve()).lower()
                        if dedup_key not in seen_voice_files:
                            seen_voice_files.add(dedup_key)
                            char_base = _extract_character_base_name(r["name"])
                            arc = unique_arcname("音频", f"{char_base}_音色参考", audio_file.suffix or ".wav")
                            zf.write(audio_file, arcname=arc)
                            voice_count += 1
                            count += 1

        if count == 0:
            tmp_path.unlink(missing_ok=True)
            raise HTTPException(status_code=400, detail="暂无可打包的已生成资产图或音色文件")

        os.replace(tmp_path, final_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    return {
        "file_path": str(final_path),
        "filename": final_path.name,
        "zip_url": None if custom_dest else to_media_url(final_path),
        "count": count,
        "voice_count": voice_count,
    }


class DownloadEpisodeAssetsZipBody(BaseModel):
    episode_number: int


def _resolve_media_file(raw_path: str | None, raw_url: str | None) -> Path | None:
    if raw_path:
        p = Path(raw_path)
        if p.is_file():
            return p
    if raw_url and isinstance(raw_url, str) and raw_url.startswith("/media/"):
        rel = raw_url[len("/media/"):].lstrip("/")
        cand = DATA_DIR / Path(rel)
        if cand.is_file():
            return cand
    return None


def _extract_character_base_name(raw_name: str) -> str:
    name = (raw_name or "").strip()
    if name.startswith("人物_"):
        parts = [p.strip() for p in name.split("_") if p.strip()]
        if len(parts) >= 2:
            return parts[1]
    for sep in ("_", "·", " ", "（", "("):
        if sep in name:
            head = name.split(sep, 1)[0].strip()
            if head:
                return head
    return name or "角色"


@router.post("/download-episode-zip")
def download_episode_assets_zip(project_id: str, body: DownloadEpisodeAssetsZipBody):
    """打包下载指定分集的全部资产（人物/场景/道具/截帧/音频[含本集人物音色参考]/未定义）。"""
    ep_num = int(body.episode_number)
    with db_session() as conn:
        proj = conn.execute("SELECT name FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
        project_title = (proj["name"] or "短剧项目").strip()
        rows = conn.execute(
            "SELECT * FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category != '__draft__' ORDER BY category, created_at ASC",
            (project_id,),
        ).fetchall()

    by_id = {r["id"]: r for r in rows}
    # Index character voice samples by base character name (e.g. "伊森") so any outfit of the same character finds its voice
    voice_by_char_name: dict[str, Path] = {}
    for r in rows:
        if r["category"] != "character":
            continue
        vc0 = loads(r["voice_config_json"], {})
        af0 = _resolve_media_file(
            vc0.get("sample_audio_path") if isinstance(vc0, dict) else None,
            vc0.get("sample_audio_url") if isinstance(vc0, dict) else None,
        )
        if af0:
            cb0 = _extract_character_base_name(r["name"])
            if cb0 and cb0 not in voice_by_char_name:
                voice_by_char_name[cb0] = af0
    cat_folder = {
        "character": "人物",
        "scene": "场景",
        "prop": "道具",
        "material": "截帧",
        "audio": "音频",
        "undefined": "未定义",
    }

    safe_title = sanitize_filename(project_title) or "短剧项目"
    bundle_name = f"{safe_title}_第{ep_num}集的资产"
    out_dir = get_project_dir(project_id) / "exports"
    out_dir.mkdir(parents=True, exist_ok=True)
    zip_filename = f"{bundle_name}.zip"
    zip_path = out_dir / zip_filename

    used_arcnames: set[str] = set()

    def unique_arcname(folder: str, stem: str, ext: str) -> str:
        clean_stem = sanitize_filename(stem) or "asset"
        clean_ext = ext if ext.startswith(".") else (f".{ext}" if ext else "")
        cand = f"{bundle_name}/{folder}/{clean_stem}{clean_ext}"
        if cand not in used_arcnames:
            used_arcnames.add(cand)
            return cand
        idx = 2
        while True:
            cand_n = f"{bundle_name}/{folder}/{clean_stem}_{idx}{clean_ext}"
            if cand_n not in used_arcnames:
                used_arcnames.add(cand_n)
                return cand_n
            idx += 1

    breakdown: dict[str, int] = {
        "人物": 0,
        "场景": 0,
        "道具": 0,
        "截帧": 0,
        "音频": 0,
        "未定义": 0,
    }
    voice_count = 0
    seen_voice_files: set[str] = set()
    total_count = 0

    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for r in rows:
            cat = r["category"]
            if cat not in cat_folder:
                continue
            ep_tags = [int(x) for x in loads(r["episode_tags_json"], []) if str(x).isdigit()]
            if cat in ("audio", "undefined"):
                in_ep = (len(ep_tags) == 0) or (ep_num in ep_tags)
            else:
                in_ep = ep_num in ep_tags
            if not in_ep:
                continue

            if cat == "audio":
                vc = loads(r["voice_config_json"], {})
                audio_file = _resolve_media_file(
                    vc.get("sample_audio_path") if isinstance(vc, dict) else None,
                    vc.get("sample_audio_url") if isinstance(vc, dict) else None,
                )
                if audio_file:
                    arc = unique_arcname("音频", r["name"] or audio_file.stem, audio_file.suffix or ".mp3")
                    zf.write(audio_file, arcname=arc)
                    breakdown["音频"] += 1
                    total_count += 1
                continue

            # Image assets (character, scene, prop, material, undefined)
            img_file = _resolve_media_file(r["image_path"], r["image_url"])
            if img_file:
                folder = cat_folder[cat]
                arc = unique_arcname(folder, r["name"] or img_file.stem, img_file.suffix or ".png")
                zf.write(img_file, arcname=arc)
                breakdown[folder] += 1
                total_count += 1

            # Extract dedicated character voice reference audio for every character appearing in this episode
            if cat == "character":
                vc = loads(r["voice_config_json"], {})
                audio_file = _resolve_media_file(
                    vc.get("sample_audio_path") if isinstance(vc, dict) else None,
                    vc.get("sample_audio_url") if isinstance(vc, dict) else None,
                )
                # Fallback to parent character's voice reference if variant didn't copy it
                if not audio_file and r["parent_id"] and r["parent_id"] in by_id:
                    p_vc = loads(by_id[r["parent_id"]]["voice_config_json"], {})
                    audio_file = _resolve_media_file(
                        p_vc.get("sample_audio_path") if isinstance(p_vc, dict) else None,
                        p_vc.get("sample_audio_url") if isinstance(p_vc, dict) else None,
                    )
                # Fallback to same-character-name peer (e.g. voice uploaded on another outfit of the same character)
                char_base = _extract_character_base_name(r["name"])
                if not audio_file and char_base in voice_by_char_name:
                    audio_file = voice_by_char_name[char_base]
                if audio_file:
                    dedup_key = str(audio_file.resolve()).lower()
                    if dedup_key not in seen_voice_files:
                        seen_voice_files.add(dedup_key)
                        arc = unique_arcname("音频", f"{char_base}_音色参考", audio_file.suffix or ".wav")
                        zf.write(audio_file, arcname=arc)
                        breakdown["音频"] += 1
                        voice_count += 1
                        total_count += 1

    if total_count == 0:
        zip_path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"第 {ep_num} 集暂无可下载的已生成图片或音频文件")

    return {
        "zip_url": to_media_url(zip_path),
        "filename": zip_filename,
        "count": total_count,
        "voice_count": voice_count,
        "breakdown": breakdown,
    }


class ExportAssetsExcelBody(BaseModel):
    layout: str = "stacked"  # stacked | single_row
    target_path: str | None = None


@router.post("/export-excel")
def export_project_assets_excel(project_id: str, body: ExportAssetsExcelBody):
    """原图无损导出 3 工作表资产审核总表（人物资产 / 场景资产 / 道具资产）。"""
    layout = "single_row" if body.layout == "single_row" else "stacked"
    target = Path(body.target_path.strip()) if body.target_path and body.target_path.strip() else None
    if target is not None and target.suffix.lower() != ".xlsx":
        target = target.with_suffix(".xlsx")
    with db_session() as conn:
        proj = conn.execute("SELECT id, name FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
        return export_assets_excel(
            conn,
            project_id=project_id,
            project_name=proj["name"] or project_id,
            layout=layout,
            target_path=target,
        )


@router.post("/import-excel")
async def import_project_assets_excel(project_id: str, file: UploadFile = File(...)):
    """原图无损导入资产审核总表 (.xlsx)，支持 Excel 365 / WPS / 飞书导出的内嵌图与浮动图。"""
    raw_name = file.filename or "assets.xlsx"
    if not raw_name.lower().endswith(".xlsx"):
        raise HTTPException(status_code=400, detail="请上传 .xlsx 格式的 Excel 表格文件")
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="上传的表格文件为空")
    try:
        with db_session() as conn:
            proj = conn.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone()
            if not proj:
                raise HTTPException(status_code=404, detail="项目不存在")
            return import_assets_excel(
                conn,
                project_id=project_id,
                xlsx_bytes=content,
                find_inherited_voice_fn=_find_inherited_character_voice,
            )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"解析 Excel 资产表失败：{exc}") from exc
