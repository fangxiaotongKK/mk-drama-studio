import uuid
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

from ..config import get_project_dir
from ..database import db_session, dumps, loads, now_iso
from ..services.script_parser import extract_text_from_upload, split_script_with_front_matter
from ..services.task_runner import task_manager

router = APIRouter(prefix="/api/projects", tags=["projects"])


class ProjectUpdate(BaseModel):
    name: str | None = None
    region: str | None = None
    style_type: str | None = None
    style_name: str | None = None
    style_prompt: str | None = None
    video_ratio: str | None = None
    scene_ratio: str | None = None
    image_resolution: str | None = None
    video_resolution: str | None = None
    optimize_script_format: bool | None = None
    summary: dict[str, Any] | None = None
    storyboard_rules: str | None = None


class EpisodeCreate(BaseModel):
    title: str
    script_content: str = ""
    episode_number: int | None = None


class EpisodeUpdate(BaseModel):
    title: str | None = None
    script_content: str | None = None
    status: str | None = None


def _serialize_project(conn, row: Any) -> dict[str, Any]:
    ep_count = conn.execute(
        "SELECT COUNT(*) AS c FROM episodes WHERE project_id = ? AND deleted_at IS NULL",
        (row["id"],),
    ).fetchone()["c"]
    asset_total = conn.execute("SELECT COUNT(*) AS c FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category NOT IN ('material', '__draft__')", (row["id"],)).fetchone()["c"]
    asset_ready = conn.execute(
        "SELECT COUNT(*) AS c FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category NOT IN ('material', '__draft__') AND status = 'ready'",
        (row["id"],),
    ).fetchone()["c"]
    shot_total = conn.execute(
        "SELECT COUNT(*) AS c FROM shots WHERE project_id = ? AND deleted_at IS NULL",
        (row["id"],),
    ).fetchone()["c"]
    shot_ready = conn.execute(
        "SELECT COUNT(*) AS c FROM shots WHERE project_id = ? AND deleted_at IS NULL AND status = 'ready'",
        (row["id"],),
    ).fetchone()["c"]
    cover = conn.execute(
        "SELECT image_url FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category != '__draft__' AND image_url IS NOT NULL ORDER BY category ASC, created_at ASC LIMIT 1",
        (row["id"],),
    ).fetchone()
    return {
        "id": row["id"],
        "name": row["name"],
        "region": row["region"],
        "style_type": row["style_type"],
        "style_name": row["style_name"],
        "style_prompt": row["style_prompt"],
        "video_ratio": row["video_ratio"],
        "scene_ratio": row["scene_ratio"],
        "image_resolution": row["image_resolution"],
        "video_resolution": row["video_resolution"],
        "optimize_script_format": bool(row["optimize_script_format"]),
        "summary": loads(row["summary_json"], {}),
        "storyboard_rules": row["storyboard_rules"] if "storyboard_rules" in row.keys() else "",
        "cover_url": cover["image_url"] if cover else None,
        "stats": {
            "episodes": ep_count,
            "assets_ready": asset_ready,
            "assets_total": asset_total,
            "shots_ready": shot_ready,
            "shots_total": shot_total,
        },
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


@router.get("")
def list_projects():
    with db_session() as conn:
        rows = conn.execute("SELECT * FROM projects ORDER BY updated_at DESC").fetchall()
        return [_serialize_project(conn, r) for r in rows]


@router.post("")
async def create_project(
    name: str = Form(...),
    region: str = Form("国内"),
    style_type: str = Form("漫剧"),
    style_name: str = Form("2D国风半厚涂"),
    style_prompt: str = Form("2D国风半厚涂漫剧风格，电影级光影，精致五官，线条利落"),
    video_ratio: str = Form("9:16"),
    scene_ratio: str = Form("16:9"),
    image_resolution: str = Form("2K"),
    video_resolution: str = Form("720P"),
    optimize_script_format: bool = Form(True),
    script_text: str = Form(""),
    script_file: UploadFile | None = File(None),
    llm_provider_id: str | None = Form(None),
):
    raw_text = script_text.strip()
    if script_file and script_file.filename:
        content = await script_file.read()
        try:
            raw_text = extract_text_from_upload(script_file.filename, content)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if not raw_text.strip():
            raise HTTPException(
                status_code=400,
                detail=f"未能从「{script_file.filename}」读取到文字内容（可能是加密文档或扫描版图片），请粘贴正文或另存为普通 .docx/.txt 后再试。",
            )

    pid = f"proj_{uuid.uuid4().hex[:10]}"
    get_project_dir(pid)
    ts = now_iso()
    front_matter, episodes = (
        split_script_with_front_matter(raw_text, start_number=1)
        if raw_text
        else ("", [{"episode_number": 1, "title": "第1集", "script_content": ""}])
    )
    initial_summary = {"front_matter": front_matter[:24000]} if front_matter else {}

    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO projects (id, name, region, style_type, style_name, style_prompt, video_ratio, scene_ratio,
                                  image_resolution, video_resolution, optimize_script_format, summary_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                pid,
                name.strip() or "未命名漫剧项目",
                region,
                style_type,
                style_name,
                style_prompt,
                video_ratio,
                scene_ratio,
                image_resolution,
                video_resolution,
                1 if optimize_script_format else 0,
                dumps(initial_summary),
                ts,
                ts,
            ),
        )
        ep_ids = []
        for ep in episodes:
            eid = f"ep_{uuid.uuid4().hex[:10]}"
            ep_ids.append(eid)
            conn.execute(
                """
                INSERT INTO episodes (id, project_id, episode_number, title, script_content, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)
                """,
                (eid, pid, ep["episode_number"], ep["title"], ep["script_content"], ts, ts),
            )
        row = conn.execute("SELECT * FROM projects WHERE id = ?", (pid,)).fetchone()
        proj_data = _serialize_project(conn, row)

    # Enqueue automatic summary parsing (and script optimization if checked & has text)
    if raw_text:
        if optimize_script_format:
            for eid in ep_ids:
                task_manager.enqueue(
                    project_id=pid,
                    episode_id=eid,
                    target_type="episode",
                    target_id=eid,
                    task_type="optimize_script",
                    title=f"优化剧本格式 ({name})",
                    provider_id=llm_provider_id,
                )
        task_manager.enqueue(
            project_id=pid,
            target_type="script",
            target_id=pid,
            task_type="parse_summary",
            title=f"解析剧本摘要 ({name})",
            provider_id=llm_provider_id,
        )
    return proj_data


@router.get("/{project_id}")
def get_project(project_id: str):
    with db_session() as conn:
        row = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="项目不存在")
        return _serialize_project(conn, row)


@router.patch("/{project_id}")
def update_project(project_id: str, body: ProjectUpdate):
    ts = now_iso()
    fields = ["updated_at = ?"]
    params: list[Any] = [ts]
    data = body.model_dump(exclude_none=True)
    for k, v in data.items():
        if k == "summary":
            fields.append("summary_json = ?")
            params.append(dumps(v))
        elif k == "optimize_script_format":
            fields.append("optimize_script_format = ?")
            params.append(1 if v else 0)
        else:
            fields.append(f"{k} = ?")
            params.append(v)
    params.append(project_id)
    with db_session() as conn:
        conn.execute(f"UPDATE projects SET {', '.join(fields)} WHERE id = ?", params)
        row = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="项目不存在")
        return _serialize_project(conn, row)


@router.delete("/{project_id}")
def delete_project(project_id: str):
    with db_session() as conn:
        conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
    return {"ok": True}


# --- Episodes & Script Operations ---


@router.get("/{project_id}/episodes")
def list_episodes(project_id: str, include_deleted: bool = False):
    with db_session() as conn:
        sql = "SELECT * FROM episodes WHERE project_id = ?"
        if not include_deleted:
            sql += " AND deleted_at IS NULL"
        sql += " ORDER BY episode_number ASC"
        rows = conn.execute(sql, (project_id,)).fetchall()
        result = []
        for r in rows:
            shots = conn.execute(
                "SELECT id, status, duration FROM shots WHERE episode_id = ? AND deleted_at IS NULL",
                (r["id"],),
            ).fetchall()
            total = len(shots)
            ready = sum(1 for s in shots if s["status"] == "ready")
            total_dur = sum(int(s["duration"] or 0) for s in shots)
            # Count linked assets by episode number
            ep_num = r["episode_number"]
            assets = conn.execute(
                "SELECT category, episode_tags_json FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category IN ('character', 'scene', 'prop')",
                (project_id,),
            ).fetchall()
            counts = {"character": 0, "scene": 0, "prop": 0}
            for a in assets:
                tags = loads(a["episode_tags_json"], [])
                if ep_num in tags:
                    if a["category"] in counts:
                        counts[a["category"]] += 1
            result.append(
                {
                    "id": r["id"],
                    "project_id": r["project_id"],
                    "episode_number": ep_num,
                    "title": r["title"],
                    "script_content": r["script_content"],
                    "status": r["status"],
                    "deleted_at": r["deleted_at"],
                    "shots_total": total,
                    "shots_ready": ready,
                    "total_duration": total_dur,
                    "asset_counts": counts,
                    "created_at": r["created_at"],
                    "updated_at": r["updated_at"],
                }
            )
        return result


@router.post("/{project_id}/episodes")
def create_episode(project_id: str, body: EpisodeCreate):
    ts = now_iso()
    with db_session() as conn:
        max_ep = conn.execute(
            "SELECT COALESCE(MAX(episode_number), 0) AS m FROM episodes WHERE project_id = ?",
            (project_id,),
        ).fetchone()["m"]
        ep_num = body.episode_number or (int(max_ep) + 1)
        eid = f"ep_{uuid.uuid4().hex[:10]}"
        conn.execute(
            """
            INSERT INTO episodes (id, project_id, episode_number, title, script_content, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)
            """,
            (eid, project_id, ep_num, body.title.strip() or f"第{ep_num}集", body.script_content, ts, ts),
        )
        row = conn.execute("SELECT * FROM episodes WHERE id = ?", (eid,)).fetchone()
    return dict(row)


@router.post("/{project_id}/episodes/supplement")
async def supplement_script(
    project_id: str,
    script_text: str = Form(""),
    script_file: UploadFile | None = File(None),
):
    raw_text = script_text.strip()
    if script_file and script_file.filename:
        try:
            raw_text = extract_text_from_upload(script_file.filename, await script_file.read())
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
    if not raw_text.strip():
        raise HTTPException(
            status_code=400,
            detail="未能读取到剧本文字（请确认文件未加密/非纯扫描图片，或直接复制正文粘贴）。",
        )
    ts = now_iso()
    with db_session() as conn:
        existing_eps = conn.execute(
            "SELECT id, episode_number, script_content FROM episodes WHERE project_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC",
            (project_id,),
        ).fetchall()
        # If project only has empty placeholder episode(s), replace them starting from Episode 1
        if existing_eps and all(not (e["script_content"] or "").strip() for e in existing_eps):
            for e in existing_eps:
                conn.execute("DELETE FROM episodes WHERE id = ?", (e["id"],))
            start_num = 1
        else:
            max_ep = conn.execute(
                "SELECT COALESCE(MAX(episode_number), 0) AS m FROM episodes WHERE project_id = ?",
                (project_id,),
            ).fetchone()["m"]
            start_num = int(max_ep) + 1
        front_matter, parsed = split_script_with_front_matter(raw_text, start_number=start_num)
        if front_matter:
            prow = conn.execute("SELECT summary_json FROM projects WHERE id = ?", (project_id,)).fetchone()
            cur_sum = loads(prow["summary_json"], {}) if prow else {}
            if not cur_sum.get("front_matter"):
                cur_sum["front_matter"] = front_matter[:24000]
                conn.execute("UPDATE projects SET summary_json = ?, updated_at = ? WHERE id = ?", (dumps(cur_sum), ts, project_id))
        created = []
        for ep in parsed:
            eid = f"ep_{uuid.uuid4().hex[:10]}"
            conn.execute(
                """
                INSERT INTO episodes (id, project_id, episode_number, title, script_content, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)
                """,
                (eid, project_id, ep["episode_number"], ep["title"], ep["script_content"], ts, ts),
            )
            created.append({"id": eid, **ep})
    return {"added": len(created), "episodes": created}


@router.patch("/{project_id}/episodes/{episode_id}")
def update_episode(project_id: str, episode_id: str, body: EpisodeUpdate):
    ts = now_iso()
    fields = ["updated_at = ?"]
    params: list[Any] = [ts]
    for k, v in body.model_dump(exclude_none=True).items():
        fields.append(f"{k} = ?")
        params.append(v)
    params.extend([episode_id, project_id])
    with db_session() as conn:
        conn.execute(f"UPDATE episodes SET {', '.join(fields)} WHERE id = ? AND project_id = ?", params)
        row = conn.execute("SELECT * FROM episodes WHERE id = ?", (episode_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="分集不存在")
    return dict(row)


@router.post("/{project_id}/episodes/{episode_id}/duplicate")
def duplicate_episode(project_id: str, episode_id: str):
    ts = now_iso()
    with db_session() as conn:
        src = conn.execute("SELECT * FROM episodes WHERE id = ? AND project_id = ?", (episode_id, project_id)).fetchone()
        if not src:
            raise HTTPException(status_code=404, detail="分集不存在")
        max_ep = conn.execute("SELECT COALESCE(MAX(episode_number), 0) AS m FROM episodes WHERE project_id = ?", (project_id,)).fetchone()["m"]
        new_eid = f"ep_{uuid.uuid4().hex[:10]}"
        conn.execute(
            """
            INSERT INTO episodes (id, project_id, episode_number, title, script_content, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)
            """,
            (new_eid, project_id, int(max_ep) + 1, f"{src['title']} (副本)", src["script_content"], ts, ts),
        )
        src_shots = conn.execute("SELECT * FROM shots WHERE episode_id = ? AND deleted_at IS NULL", (episode_id,)).fetchall()
        for s in src_shots:
            new_sid = f"shot_{uuid.uuid4().hex[:10]}"
            conn.execute(
                """
                INSERT INTO shots (id, episode_id, project_id, order_index, scene_code, scene_title, prompt,
                                   bound_assets_json, generation_mode, first_frame_url, first_frame_path,
                                   last_frame_url, last_frame_path, staging_image_url, staging_config_json,
                                   video_model_id, image_model_id, resolution, duration, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (
                    new_sid, new_eid, project_id, s["order_index"], s["scene_code"], s["scene_title"], s["prompt"],
                    s["bound_assets_json"], s["generation_mode"], s["first_frame_url"], s["first_frame_path"],
                    s["last_frame_url"], s["last_frame_path"], s["staging_image_url"], s["staging_config_json"],
                    s["video_model_id"], s["image_model_id"], s["resolution"], s["duration"], ts, ts,
                ),
            )
    return {"id": new_eid}


@router.delete("/{project_id}/episodes/{episode_id}")
def delete_episode(project_id: str, episode_id: str):
    with db_session() as conn:
        conn.execute(
            "UPDATE episodes SET deleted_at = ?, updated_at = ? WHERE id = ? AND project_id = ?",
            (now_iso(), now_iso(), episode_id, project_id),
        )
    return {"ok": True}


@router.post("/{project_id}/episodes/{episode_id}/restore")
def restore_episode(project_id: str, episode_id: str):
    with db_session() as conn:
        conn.execute(
            "UPDATE episodes SET deleted_at = NULL, updated_at = ? WHERE id = ? AND project_id = ?",
            (now_iso(), episode_id, project_id),
        )
    return {"ok": True}


@router.post("/{project_id}/episodes/{episode_id}/optimize-script")
def optimize_episode_script(project_id: str, episode_id: str, provider_id: str | None = None):
    return task_manager.enqueue(
        project_id=project_id,
        episode_id=episode_id,
        target_type="episode",
        target_id=episode_id,
        task_type="optimize_script",
        title="AI 优化剧本格式",
        provider_id=provider_id,
    )


@router.post("/{project_id}/parse-summary")
def trigger_parse_summary(project_id: str, provider_id: str | None = None):
    return task_manager.enqueue(
        project_id=project_id,
        target_type="script",
        target_id=project_id,
        task_type="parse_summary",
        title="AI 解析剧本摘要",
        provider_id=provider_id,
    )


@router.post("/{project_id}/extract-assets")
def trigger_extract_assets(project_id: str, provider_id: str | None = None):
    return task_manager.enqueue(
        project_id=project_id,
        target_type="script",
        target_id=project_id,
        task_type="extract_assets",
        title="AI 解析提取角色/场景/道具资产",
        provider_id=provider_id,
    )
