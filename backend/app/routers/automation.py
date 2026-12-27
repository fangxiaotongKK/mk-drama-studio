"""
全自动拆解与 Gemini Pro 网页版桥接接口：
- 导出包含《批量出图规则》通用格式或自定义分镜规则的一键 Prompt 指令包
- 接收 Gemini Pro 网页版返回 JSON，一键自动同步全部集数、摘要、带集数标注与出图提示词的资产库，以及单集/全集分镜脚本
- 触发配置好的 Gemini API / Gemini CLI / LLM 全自动执行拆解与批量拆镜
"""

import json
import math
import os
import re
import shutil
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..config import DATA_DIR, EXPORTS_DIR
from ..database import db_session, dumps, loads, now_iso
from ..services.media_service import sanitize_filename
from ..services.prompt_rules import (
    DEFAULT_STORYBOARD_RULES,
    build_character_prompt,
    build_episode_storyboard_bridge_prompt,
    build_full_script_bridge_prompt,
    build_gem_system_instructions,
    build_prop_prompt,
    build_scene_prompt,
)
from ..services.task_runner import task_manager
from .shots import _serialize_shot

router = APIRouter(prefix="/api/projects/{project_id}", tags=["automation"])
_episode_assets_export_lock = threading.Lock()


class BridgeExportRequest(BaseModel):
    mode: str = "script_and_assets"  # script_and_assets | storyboard
    episode_id: str | None = None  # optional: single episode; None = all episodes
    start_episode: int | None = None
    end_episode: int | None = None
    custom_script: str | None = None
    storyboard_rules: str | None = None


class BridgeImportRequest(BaseModel):
    raw_json_text: str
    replace_existing_shots: bool = False


class SlatePrepRequest(BaseModel):
    episode_id: str
    language: str = "英文"  # 英文 | 中文 | 中英双语
    duration_mode: str = "breakthrough"  # breakthrough (≤30s) | standard (≤15s)
    extra_note: str = ""


class SlateImportRequest(BaseModel):
    episode_id: str
    raw_text: str
    trim_ledger: bool = True
    target_shot_id: str | None = None
    staging_frame_asset_id: str | None = None


class AutoParseRequest(BaseModel):
    provider_id: str | None = None


def _extract_json_object(raw_text: str) -> dict[str, Any]:
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("粘贴内容为空，请粘贴模型返回的 JSON 内容。")

    # Strip markdown code fences if present
    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)```", text, re.IGNORECASE)
    if fence_match:
        text = fence_match.group(1).strip()

    # Locate outermost JSON object
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        text = text[start : end + 1]

    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"JSON 解析失败，请确认完整复制了模型输出的 JSON 代码块：{exc}")
    if not isinstance(data, dict):
        raise ValueError("顶层 JSON 必须是对象格式 {...}")
    return data


def _match_assets_by_names(project_assets: list[Any], names: list[str]) -> list[dict[str, Any]]:
    bound: list[dict[str, Any]] = []
    used_ids: set[str] = set()
    for q in names:
        q_clean = str(q or "").strip().lower()
        if not q_clean:
            continue
        matched = None
        for a in project_assets:
            aname = str(a["name"]).lower()
            if q_clean == aname or q_clean in aname or aname in q_clean:
                matched = a
                break
        if matched and matched["id"] not in used_ids:
            used_ids.add(matched["id"])
            bound.append(
                {
                    "slot": len(bound) + 1,
                    "asset_id": matched["id"],
                    "name": matched["name"],
                    "category": matched["category"],
                    "image_url": matched["image_url"] or "",
                }
            )
            if len(bound) >= 14:
                break
    return bound


@router.get("/default-rules")
def get_default_rules(project_id: str):
    return {"default_storyboard_rules": DEFAULT_STORYBOARD_RULES}


@router.get("/bridge/gem-instructions")
def get_gem_instructions(project_id: str):
    with db_session() as conn:
        proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
    instructions = build_gem_system_instructions(
        region=proj["region"] or "海外",
        style_type=proj["style_type"] or "短剧",
        style_name=proj["style_name"] or "真人影视质感",
        style_prompt=proj["style_prompt"] or "",
    )
    return {"instructions": instructions}


@router.post("/bridge/export-prompt")
def export_bridge_prompt(project_id: str, body: BridgeExportRequest):
    with db_session() as conn:
        proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
        eps = conn.execute(
            "SELECT * FROM episodes WHERE project_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC",
            (project_id,),
        ).fetchall()
        assets = conn.execute(
            "SELECT * FROM assets WHERE project_id = ? AND deleted_at IS NULL AND parent_id IS NULL ORDER BY category ASC, created_at ASC",
            (project_id,),
        ).fetchall()

    if body.mode == "storyboard":
        target_eps = [dict(e) for e in eps if not body.episode_id or e["id"] == body.episode_id]
        if not target_eps:
            raise HTTPException(status_code=400, detail="没有找到可拆镜的分集，请先导入剧本。")
        rules = body.storyboard_rules if body.storyboard_rules is not None else (
            proj["storyboard_rules"] if "storyboard_rules" in proj.keys() and proj["storyboard_rules"] else DEFAULT_STORYBOARD_RULES
        )
        asset_list = [
            {
                "category": a["category"],
                "name": a["name"],
                "episode_tags": loads(a["episode_tags_json"], []),
            }
            for a in assets
        ]
        prompt = build_episode_storyboard_bridge_prompt(
            project_name=proj["name"],
            style_prompt=proj["style_prompt"],
            storyboard_rules=rules,
            episodes_data=target_eps,
            assets_data=asset_list,
        )
        return {"mode": "storyboard", "episode_count": len(target_eps), "prompt": prompt}

    raw_script = (body.custom_script or "").strip()
    selected_eps = list(eps)
    if body.start_episode is not None or body.end_episode is not None:
        s_ep = body.start_episode or 1
        e_ep = body.end_episode or 9999
        selected_eps = [e for e in eps if s_ep <= int(e["episode_number"]) <= e_ep]
    if not raw_script:
        summary_data = loads(proj["summary_json"], {})
        front_matter = str(summary_data.get("front_matter") or "").strip()
        ep_text = "\n\n".join(
            f"=== 第{e['episode_number']}集 · {e['title']} ===\n{e['script_content']}"
            for e in selected_eps
        )
        raw_script = (
            f"=== 剧本前期资料（人物表/地点表/道具表/集纲） ===\n{front_matter}\n\n{ep_text}".strip()
            if front_matter
            else ep_text
        )
    if not raw_script.strip():
        raise HTTPException(status_code=400, detail="当前项目暂无剧本正文，请先输入或上传剧本。")

    # Only ask LLM for lightweight episode_anchors if project has <= 1 episode and no custom range
    include_episodes = len(eps) <= 1 and body.start_episode is None and body.end_episode is None
    prompt = build_full_script_bridge_prompt(
        project_name=proj["name"],
        style_prompt=proj["style_prompt"],
        raw_script=raw_script,
        include_episodes=include_episodes,
        region=proj["region"] or "海外",
        style_type=proj["style_type"] or "短剧",
        style_name=proj["style_name"] or "真人影视质感",
    )
    return {
        "mode": "script_and_assets",
        "char_count": len(raw_script),
        "episode_count": len(selected_eps),
        "prompt": prompt,
    }


@router.post("/bridge/import-json")
def import_bridge_json(project_id: str, body: BridgeImportRequest):
    try:
        data = _extract_json_object(body.raw_json_text)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    ts = now_iso()
    stats = {
        "summary_updated": False,
        "episodes_synced": 0,
        "assets_added": 0,
        "assets_updated": 0,
        "shots_created": 0,
    }

    with db_session() as conn:
        proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
        style_prompt = proj["style_prompt"]

        # 1. Summary (preserve stored front_matter if present)
        if isinstance(data.get("summary"), dict):
            existing_sum = loads(proj["summary_json"], {})
            merged_sum = dict(data["summary"])
            if existing_sum.get("front_matter") and not merged_sum.get("front_matter"):
                merged_sum["front_matter"] = existing_sum["front_matter"]
            conn.execute(
                "UPDATE projects SET summary_json = ?, updated_at = ? WHERE id = ?",
                (dumps(merged_sum), ts, project_id),
            )
            stats["summary_updated"] = True

        # 2. Episodes (either lightweight episode_anchors slicing an unsplit script, or explicit episodes[])
        ep_num_to_id: dict[int, str] = {}
        existing_eps = conn.execute(
            "SELECT id, episode_number, script_content FROM episodes WHERE project_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC",
            (project_id,),
        ).fetchall()
        for e in existing_eps:
            ep_num_to_id[int(e["episode_number"])] = e["id"]

        anchors = data.get("episode_anchors") or []
        if isinstance(anchors, list) and len(anchors) >= 2 and len(existing_eps) == 1:
            source_text = str(existing_eps[0]["script_content"] or "")
            if len(source_text) > 200:
                positions: list[tuple[int, int, str]] = []
                search_from = 0
                for idx, anc in enumerate(anchors, start=1):
                    if not isinstance(anc, dict):
                        continue
                    anchor_txt = str(anc.get("start_anchor") or "").strip()
                    ep_num = int(anc.get("episode_number") or idx)
                    ep_title = str(anc.get("title") or f"第{ep_num}集").strip()
                    if not anchor_txt:
                        continue
                    pos = source_text.find(anchor_txt, search_from)
                    if pos < 0 and len(anchor_txt) > 8:
                        pos = source_text.find(anchor_txt[:10], search_from)
                    if pos >= 0:
                        positions.append((pos, ep_num, ep_title))
                        search_from = pos + 1
                if len(positions) >= 2:
                    conn.execute("DELETE FROM episodes WHERE id = ?", (existing_eps[0]["id"],))
                    ep_num_to_id.clear()
                    for p_idx, (pos, ep_num, ep_title) in enumerate(positions):
                        end_pos = positions[p_idx + 1][0] if p_idx + 1 < len(positions) else len(source_text)
                        chunk = source_text[pos:end_pos].strip()
                        eid = f"ep_{uuid.uuid4().hex[:10]}"
                        conn.execute(
                            """
                            INSERT INTO episodes (id, project_id, episode_number, title, script_content, status, created_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)
                            """,
                            (eid, project_id, ep_num, ep_title, chunk, ts, ts),
                        )
                        ep_num_to_id[ep_num] = eid
                        stats["episodes_synced"] += 1

        for idx, ep in enumerate(data.get("episodes") or [], start=1):
            if not isinstance(ep, dict):
                continue
            ep_num = int(ep.get("episode_number") or idx)
            title = str(ep.get("title") or f"第{ep_num}集").strip()
            script_content = ep.get("script_content")
            if ep_num in ep_num_to_id:
                eid = ep_num_to_id[ep_num]
                if script_content is not None:
                    conn.execute(
                        "UPDATE episodes SET title = ?, script_content = ?, updated_at = ? WHERE id = ?",
                        (title, str(script_content), ts, eid),
                    )
                    stats["episodes_synced"] += 1
            else:
                eid = f"ep_{uuid.uuid4().hex[:10]}"
                conn.execute(
                    """
                    INSERT INTO episodes (id, project_id, episode_number, title, script_content, status, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)
                    """,
                    (eid, project_id, ep_num, title, str(script_content or ""), ts, ts),
                )
                ep_num_to_id[ep_num] = eid
                stats["episodes_synced"] += 1

        # 3. Assets (characters / scenes / props with episode tags & standardized prompts)
        assets_obj = data.get("assets") if isinstance(data.get("assets"), dict) else data
        # Track existing assets including child variants by (category, parent_id_or_empty, name)
        existing_asset_map: dict[tuple[str, str], tuple[str, list[int]]] = {
            (r["category"], r["name"]): (r["id"], loads(r["episode_tags_json"], []))
            for r in conn.execute(
                "SELECT id, category, name, episode_tags_json FROM assets WHERE project_id = ? AND deleted_at IS NULL",
                (project_id,),
            ).fetchall()
        }

        def _merge_tags_if_exists(cat: str, name: str, new_tags: list[int]) -> str | None:
            key = (cat, name)
            if key not in existing_asset_map:
                return None
            ex_id, ex_tags = existing_asset_map[key]
            merged = sorted({int(x) for x in (ex_tags + new_tags) if str(x).isdigit()})
            if merged != ex_tags:
                conn.execute(
                    "UPDATE assets SET episode_tags_json = ?, updated_at = ? WHERE id = ?",
                    (dumps(merged), ts, ex_id),
                )
                existing_asset_map[key] = (ex_id, merged)
                stats["assets_updated"] += 1
            return ex_id

        # Optional parent grouping map for main characters -> child costume variants
        char_base_to_parent: dict[str, str] = {}
        char_parent_voice: dict[str, str] = {}
        for r in conn.execute(
            "SELECT id, name, voice_config_json FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category = 'character' AND parent_id IS NULL",
            (project_id,),
        ).fetchall():
            char_base_to_parent[r["name"]] = r["id"]
            char_parent_voice[r["id"]] = r["voice_config_json"] or "{}"

        for ch in assets_obj.get("characters") or []:
            name = str(ch.get("name") or "").strip()
            if not name:
                continue
            ep_tags = [int(x) for x in (ch.get("episodes") or [1]) if str(x).isdigit()]
            role_type = str(ch.get("role_type") or "主角").strip()
            base_name = str(ch.get("base_name") or "").strip()
            is_main = ch.get("is_main", True)

            existing_id = _merge_tags_if_exists("character", name, ep_tags)
            if existing_id:
                aid = existing_id
                if base_name and base_name not in char_base_to_parent:
                    char_base_to_parent[base_name] = aid
                if name not in char_base_to_parent:
                    char_base_to_parent[name] = aid
            else:
                desc = str(ch.get("description") or "").strip()
                prompt = str(ch.get("prompt") or "").strip() or build_character_prompt(name, style_prompt, desc)
                parent_id = None
                if base_name and is_main is False and base_name in char_base_to_parent:
                    parent_id = char_base_to_parent[base_name]
                aid = f"ast_{uuid.uuid4().hex[:10]}"
                vcfg_json = (
                    char_parent_voice.get(parent_id, "{}")
                    if parent_id and char_parent_voice.get(parent_id)
                    else dumps({"name": "待绑定音色", "mode": "upload", "description": str(ch.get("voice_desc") or "")})
                )
                conn.execute(
                    """
                    INSERT INTO assets (id, project_id, category, parent_id, name, role_type, description, prompt,
                                        episode_tags_json, voice_config_json, status, created_at, updated_at)
                    VALUES (?, ?, 'character', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                    """,
                    (
                        aid,
                        project_id,
                        parent_id,
                        name,
                        role_type,
                        desc,
                        prompt,
                        dumps(ep_tags),
                        vcfg_json,
                        ts,
                        ts,
                    ),
                )
                if not parent_id:
                    char_base_to_parent[base_name or name] = aid
                    char_base_to_parent[name] = aid
                    char_parent_voice[aid] = vcfg_json
                existing_asset_map[("character", name)] = (aid, ep_tags)
                stats["assets_added"] += 1

            # Import nested costume sub-variants under this main character
            parent_for_variants = aid
            inherited_voice = char_parent_voice.get(parent_for_variants) or dumps(
                {"name": "待绑定音色", "mode": "upload", "description": str(ch.get("voice_desc") or "")}
            )
            for var in ch.get("variants") or []:
                if not isinstance(var, dict):
                    continue
                vname = str(var.get("name") or "").strip()
                if not vname:
                    continue
                vep_tags = [int(x) for x in (var.get("episodes") or ep_tags or [1]) if str(x).isdigit()]
                if _merge_tags_if_exists("character", vname, vep_tags):
                    continue
                vdesc = str(var.get("description") or "").strip()
                vprompt = str(var.get("prompt") or "").strip() or build_character_prompt(vname, style_prompt, vdesc)
                vaid = f"ast_{uuid.uuid4().hex[:10]}"
                conn.execute(
                    """
                    INSERT INTO assets (id, project_id, category, parent_id, name, role_type, description, prompt,
                                        episode_tags_json, voice_config_json, status, created_at, updated_at)
                    VALUES (?, ?, 'character', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                    """,
                    (
                        vaid,
                        project_id,
                        parent_for_variants,
                        vname,
                        role_type,
                        vdesc,
                        vprompt,
                        dumps(vep_tags),
                        inherited_voice,
                        ts,
                        ts,
                    ),
                )
                existing_asset_map[("character", vname)] = (vaid, vep_tags)
                stats["assets_added"] += 1

        for sc in assets_obj.get("scenes") or []:
            name = str(sc.get("name") or "").strip()
            ep_tags = [int(x) for x in (sc.get("episodes") or [1]) if str(x).isdigit()]
            if not name or _merge_tags_if_exists("scene", name, ep_tags):
                continue
            desc = str(sc.get("description") or "").strip()
            prompt = str(sc.get("prompt") or "").strip() or build_scene_prompt(name, style_prompt, desc)
            aid = f"ast_{uuid.uuid4().hex[:10]}"
            conn.execute(
                """
                INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                    episode_tags_json, status, created_at, updated_at)
                VALUES (?, ?, 'scene', NULL, ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (aid, project_id, name, desc, prompt, dumps(ep_tags), ts, ts),
            )
            existing_asset_map[("scene", name)] = (aid, ep_tags)
            stats["assets_added"] += 1

        for pr in assets_obj.get("props") or []:
            name = str(pr.get("name") or "").strip()
            ep_tags = [int(x) for x in (pr.get("episodes") or [1]) if str(x).isdigit()]
            if not name or _merge_tags_if_exists("prop", name, ep_tags):
                continue
            desc = str(pr.get("description") or "").strip()
            prompt = str(pr.get("prompt") or "").strip() or build_prop_prompt(name, style_prompt, desc)
            aid = f"ast_{uuid.uuid4().hex[:10]}"
            conn.execute(
                """
                INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                    episode_tags_json, status, created_at, updated_at)
                VALUES (?, ?, 'prop', NULL, ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (aid, project_id, name, desc, prompt, dumps(ep_tags), ts, ts),
            )
            existing_asset_map[("prop", name)] = (aid, ep_tags)
            stats["assets_added"] += 1

        # 4. Storyboard Shots (either nested inside episodes[].shots or top-level shots[])
        all_project_assets = conn.execute(
            "SELECT id, name, category, image_url FROM assets WHERE project_id = ? AND deleted_at IS NULL",
            (project_id,),
        ).fetchall()

        def insert_shots_for_episode(eid: str, ep_num: int, shots_list: list[dict]):
            if body.replace_existing_shots:
                conn.execute(
                    "UPDATE shots SET deleted_at = ?, updated_at = ? WHERE episode_id = ? AND deleted_at IS NULL",
                    (ts, ts, eid),
                )
            max_i = conn.execute(
                "SELECT COALESCE(MAX(order_index), 0) AS m FROM shots WHERE episode_id = ? AND deleted_at IS NULL",
                (eid,),
            ).fetchone()["m"]
            base_idx = int(max_i)
            for idx_s, sh in enumerate(shots_list, start=1):
                if not isinstance(sh, dict):
                    continue
                ref_names = sh.get("referenced_asset_names") or []
                bound = _match_assets_by_names(all_project_assets, ref_names)
                sid = f"shot_{uuid.uuid4().hex[:10]}"
                conn.execute(
                    """
                    INSERT INTO shots (id, episode_id, project_id, order_index, scene_code, scene_title, prompt,
                                       bound_assets_json, generation_mode, resolution, duration, status, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                    """,
                    (
                        sid,
                        eid,
                        project_id,
                        base_idx + idx_s,
                        str(sh.get("scene_code") or f"{ep_num}-{idx_s}"),
                        str(sh.get("scene_title") or f"{ep_num}-1 默认场次"),
                        str(sh.get("prompt") or ""),
                        dumps(bound),
                        str(sh.get("generation_mode") or "multi_ref"),
                        proj["video_resolution"] or "720P",
                        max(4, min(30, int(math.ceil(round(float(sh.get("duration") or 5), 6))))),
                        ts,
                        ts,
                    ),
                )
                stats["shots_created"] += 1

        for idx, ep in enumerate(data.get("episodes") or [], start=1):
            if isinstance(ep, dict) and isinstance(ep.get("shots"), list) and ep["shots"]:
                ep_num = int(ep.get("episode_number") or idx)
                eid = ep_num_to_id.get(ep_num)
                if eid:
                    insert_shots_for_episode(eid, ep_num, ep["shots"])

        if isinstance(data.get("shots"), list) and data["shots"]:
            first_ep_num = min(ep_num_to_id.keys()) if ep_num_to_id else None
            if first_ep_num is not None:
                insert_shots_for_episode(ep_num_to_id[first_ep_num], first_ep_num, data["shots"])

    return {"ok": True, **stats}


@router.post("/auto-parse-all")
def trigger_auto_parse_all(project_id: str, body: AutoParseRequest):
    t1 = task_manager.enqueue(
        project_id=project_id,
        target_type="script",
        target_id=project_id,
        task_type="parse_summary",
        title="全自动解析 · 剧本摘要",
        provider_id=body.provider_id,
    )
    t2 = task_manager.enqueue(
        project_id=project_id,
        target_type="script",
        target_id=project_id,
        task_type="extract_assets",
        title="全自动解析 · 资产与标准出图提示词",
        provider_id=body.provider_id,
    )
    return {"ok": True, "tasks": [t1, t2]}


@router.post("/batch-split-all-shots")
def trigger_batch_split_all_shots(project_id: str, body: AutoParseRequest):
    with db_session() as conn:
        eps = conn.execute(
            "SELECT id, episode_number, title FROM episodes WHERE project_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC",
            (project_id,),
        ).fetchall()
    tasks = []
    for ep in eps:
        tasks.append(
            task_manager.enqueue(
                project_id=project_id,
                episode_id=ep["id"],
                target_type="episode",
                target_id=ep["id"],
                task_type="split_shots",
                title=f"AI 拆镜 · {ep['title']}",
                provider_id=body.provider_id,
            )
        )
    return {"ok": True, "count": len(tasks), "tasks": tasks}


# =============================================================================
# 逐镜接戏工作流（适配 竖版视频分镜 V4.4.20 · 一次出 1 条母带）
# =============================================================================

_STAGING_REF_KEYWORDS = [
    "现场站位参考图",
    "多人站位参考图",
    "站位参考图",
    "站位截帧图",
    "站位截帧",
    "站位图",
]


def _extract_script_scenes(script_content: str) -> list[tuple[str, str]]:
    """Parse real scene headers like '1-1 日 内 里德集团办公区' from episode script."""
    scenes: list[tuple[str, str]] = []
    seen: set[str] = set()
    for line in (script_content or "").splitlines():
        s = line.strip()
        if not s or len(s) > 60:
            continue
        m = re.match(r"^(\d+)\s*[-－—]\s*(\d+)\s+(.+)$", s)
        if m:
            code = f"{m.group(1)}-{m.group(2)}"
            full_title = f"{code} {m.group(3).strip()}"
            if full_title not in seen:
                seen.add(full_title)
                scenes.append((code, full_title))
    return scenes


def _asset_matches_episode(row: Any, ep_num: int) -> bool:
    tags = loads(row["episode_tags_json"], [])
    if not tags:
        cat = row["category"] if "category" in row.keys() else ""
        return cat not in ("character", "scene", "prop")
    return any(str(t).isdigit() and int(t) == ep_num for t in tags)


def _derive_asset_aliases(name: str, category: str) -> list[str]:
    """Generate safe fallback aliases for @ShortName resolution while prioritizing full names."""
    aliases: list[str] = []
    clean = (name or "").strip()
    if not clean:
        return aliases

    def _add(cand: str):
        c = cand.strip(" _-·()（）")
        if not c or c == clean or c in aliases:
            return
        # Guard against overly short 1-char false matches
        cjk_len = len(re.findall(r"[\u4e00-\u9fff]", c))
        if cjk_len >= 2 or len(c) >= 3:
            aliases.append(c)

    # Strip trailing _第X集 / 第X集
    no_ep = re.sub(r"[_\-\s]*第?\d+(?:[-~～]\d+)?集$", "", clean).strip()
    if no_ep and no_ep != clean:
        _add(no_ep)

    if category == "character":
        body = re.sub(r"^人物[_\-\s]+", "", no_ep)
        _add(body)
        parts = [p for p in re.split(r"[_\-·\s]+", body) if p]
        if parts:
            _add(parts[0])  # e.g. 伊森
            if len(parts) >= 2:
                _add(f"{parts[0]}_{parts[1]}")
                _add(f"{parts[0]}·{parts[1]}")
    elif category == "scene":
        body = re.sub(r"^场景[_\-\s]+(?:第?\d+(?:[-~～]\d+)?集[_\-\s]+)?", "", no_ep)
        _add(body)
        parts = [p for p in re.split(r"[_\-]+", body) if p]
        if parts:
            _add(parts[0])  # e.g. 里德集团办公区
    elif category == "prop":
        body = re.sub(r"^道具[_\-\s]+", "", no_ep)
        _add(body)
        parts = [p for p in re.split(r"[_\-]+", body) if p]
        if parts:
            _add(parts[0])
    else:
        body = re.sub(r"^(?:截帧|音频)[_\-\s]+", "", no_ep)
        _add(body)

    return aliases


def _unwrap_v4420_slate_text(raw_text: str) -> str:
    """Extract the clean Slate text block from a Gemini v4.4.20 reply."""
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("粘贴内容为空，请粘贴 Gemini 输出的单条母带正文。")

    # 1. Prefer fenced code blocks (especially the one containing 【场记】 or Shot)
    fences = [m.group(1).strip() for m in re.finditer(r"```(?:text|markdown|md|txt)?\s*\n?([\s\S]*?)```", text, re.IGNORECASE)]
    if fences:
        preferred = [f for f in fences if "【场记】" in f or "【时序推进】" in f]
        if preferred:
            text = max(preferred, key=len)
        else:
            shot_fences = [f for f in fences if re.search(r"Shot\s*\d+", f, re.IGNORECASE)]
            text = max(shot_fences, key=len) if shot_fences else max(fences, key=len)
    else:
        # Strip preamble before 【场记】 if user copied acceptance receipt above it
        idx = text.find("【场记】")
        if idx > 0:
            text = text[idx:].strip()

    # Strip trailing non-slate directives if pasted without fence
    tail_cut = re.search(
        r"(?m)^[ \t]*(?:---+[ \t]*\n)?(?:\*\*)?(?:【暴君誓言】|【强制挂起】|【客户验收|已强制挂起|请回复\s*【继续】|请输入\s*【继续】)",
        text,
    )
    if tail_cut and tail_cut.start() > 40:
        text = text[: tail_cut.start()].rstrip()

    return text.strip()


def _split_production_and_ledger(slate_text: str) -> tuple[str, str]:
    """Split v4.4.20 Slate into (production_prompt, continuity_ledger)."""
    m = re.search(
        r"(?m)^[ \t]*(?:\*\*|#{1,4}\s*)?(?:【连戏锚点】|【账本终态】|连戏锚点[：:]|账本终态[：:])",
        slate_text,
    )
    if not m:
        return slate_text.strip(), ""
    prod = slate_text[: m.start()].rstrip()
    ledger = slate_text[m.start() :].strip()
    return prod, ledger


def _parse_slate_meta(
    slate_text: str,
    ep_num: int,
    script_scenes: list[tuple[str, str]],
) -> tuple[str, str, str, int]:
    """Return (slate_code, scene_code, scene_title, duration_sec)."""
    slate_code = ""
    primary_code = ""
    display_code = ""

    def _norm_sc_token(tok: str) -> str:
        t = re.sub(r"\s+", "", tok or "").replace("－", "-")
        if not t:
            return ""
        return t if "-" in t else f"{ep_num}-{t}"

    # Parse EpX-ScY-SlateZ / Ep2-Sc2-1-Slate1 / Ep2-Sc2-1~2-2-Slate1 from 【场记】
    m_code = re.search(
        r"Ep\s*(\d+)\s*[-－—]\s*Sc\s*(\d+(?:\s*[-－]\s*\d+)?)(?:\s*[~～到至]\s*(\d+(?:\s*[-－]\s*\d+)?))?(?:\s*[-－—]\s*Slate\s*(\d+))?",
        slate_text,
        re.IGNORECASE,
    )
    if m_code:
        raw_start = re.sub(r"\s+", "", m_code.group(2)).replace("－", "-")
        raw_end = re.sub(r"\s+", "", m_code.group(3) or "").replace("－", "-")
        slate_idx = m_code.group(4)
        primary_code = _norm_sc_token(raw_start)
        end_code = _norm_sc_token(raw_end) if raw_end else ""
        display_code = f"{primary_code}~{end_code}" if end_code and end_code != primary_code else primary_code
        sc_span = f"{raw_start}~{raw_end}" if raw_end else raw_start
        slate_code = f"Ep{m_code.group(1)}-Sc{sc_span}" + (f"-Slate{slate_idx}" if slate_idx else "")

    # Parse total duration from 【场记】 line first — always ceil ("只能多不能少")
    duration = 15
    m_dur = re.search(r"【场记】[^\n]*?[｜|]\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)", slate_text, re.IGNORECASE)
    if not m_dur:
        m_dur = re.search(r"总时长[：:]?\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)", slate_text, re.IGNORECASE)
    if m_dur:
        duration = math.ceil(round(float(m_dur.group(1)), 6))
    else:
        shot_durs = [
            float(d)
            for d in re.findall(r"Shot\s*\d+\s*[\[\(【]\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)", slate_text, re.IGNORECASE)
        ]
        if shot_durs:
            duration = math.ceil(round(sum(shot_durs), 6))
    duration = max(4, min(30, int(duration)))

    # Match real scene header from episode script using primary_code (e.g. '2-1' for '2-1~2-2')
    scene_code = display_code or f"{ep_num}-1"
    scene_title = ""
    if primary_code:
        for code, full_title in script_scenes:
            if code == primary_code:
                scene_code = display_code or code
                scene_title = full_title
                break

    if not scene_title:
        m_sc_line = re.search(r"(?m)^[ \t]*(?:\*\*)?场景[：:]\s*@?([^\n｜|（(]+)", slate_text)
        if m_sc_line:
            sc_hint = m_sc_line.group(1).strip()
            for code, full_title in script_scenes:
                if sc_hint in full_title or any(tok in full_title for tok in sc_hint.split("_") if len(tok) >= 2):
                    scene_code = code
                    scene_title = full_title
                    break
            if not scene_title:
                scene_title = f"{scene_code} {sc_hint}"[:60]

    if not scene_title:
        if script_scenes:
            scene_code, scene_title = script_scenes[0]
        else:
            scene_title = f"{scene_code} {slate_code or '默认场次'}"

    return slate_code, scene_code, scene_title, duration


def _bind_at_mentions_to_tokens(
    prompt_text: str,
    ep_assets: list[Any],
    all_assets: list[Any],
    staging_asset: Any | None,
) -> tuple[str, list[dict[str, Any]], list[str]]:
    """
    Convert explicit @AssetName mentions into [[asset:id|name]] lossless chips.
    Strictly ignores plain character names without '@' (honoring v4.4.20 off-screen rule).
    """
    ep_ids = {a["id"] for a in ep_assets}
    other_assets = [a for a in all_assets if a["id"] not in ep_ids]

    # Exact-name entries: episode assets first, longest name first
    exact_entries: list[tuple[str, Any]] = []
    for group in (ep_assets, other_assets):
        sorted_group = sorted(group, key=lambda a: len(str(a["name"] or "")), reverse=True)
        for a in sorted_group:
            nm = str(a["name"] or "").strip()
            if nm:
                exact_entries.append((nm, a))

    # Alias entries: episode assets first, longest alias first
    alias_entries: list[tuple[str, Any]] = []
    seen_alias_ep: set[str] = set()
    for group in (ep_assets, other_assets):
        group_aliases: list[tuple[str, Any]] = []
        for a in group:
            for al in _derive_asset_aliases(str(a["name"] or ""), str(a["category"] or "")):
                group_aliases.append((al, a))
        group_aliases.sort(key=lambda item: len(item[0]), reverse=True)
        for al, a in group_aliases:
            key = al.lower()
            if key not in seen_alias_ep:
                seen_alias_ep.add(key)
                alias_entries.append((al, a))

    bound_assets: list[dict[str, Any]] = []
    bound_ids: set[str] = set()
    unmatched: list[str] = []

    def _register(asset_row: Any) -> str:
        aid = asset_row["id"]
        aname = asset_row["name"]
        if aid not in bound_ids and len(bound_assets) < 14:
            bound_ids.add(aid)
            bound_assets.append(
                {
                    "slot": len(bound_assets) + 1,
                    "asset_id": aid,
                    "name": aname,
                    "category": asset_row["category"],
                    "image_url": asset_row["image_url"] or "",
                }
            )
        return f"[[asset:{aid}|{aname}]]"

    out: list[str] = []
    n = len(prompt_text)
    i = 0
    while i < n:
        # Skip existing [[asset:...]] tokens untouched
        if prompt_text.startswith("[[asset:", i):
            close = prompt_text.find("]]", i)
            if close > i:
                out.append(prompt_text[i : close + 2])
                i = close + 2
                continue

        ch = prompt_text[i]
        if ch != "@":
            out.append(ch)
            i += 1
            continue

        # Avoid touching email-like ascii@domain patterns
        if i > 0 and prompt_text[i - 1].isascii() and prompt_text[i - 1].isalnum():
            out.append(ch)
            i += 1
            continue

        # Check optional wrapper brackets: @[Name] / @「Name」 / @【Name】
        after_at = i + 1
        bracket_pairs = {"[": "]", "「": "」", "【": "】"}
        wrapper_close = None
        if after_at < n and prompt_text[after_at] in bracket_pairs:
            close_ch = bracket_pairs[prompt_text[after_at]]
            close_pos = prompt_text.find(close_ch, after_at + 1)
            if close_pos > after_at + 1 and (close_pos - after_at) <= 80:
                inner = prompt_text[after_at + 1 : close_pos].strip()
                matched_row = None
                for nm, row in exact_entries:
                    if inner.lower() == nm.lower():
                        matched_row = row
                        break
                if not matched_row and staging_asset and any(k in inner for k in _STAGING_REF_KEYWORDS):
                    matched_row = staging_asset
                if not matched_row:
                    for al, row in alias_entries:
                        if inner.lower() == al.lower() or al.lower() in inner.lower():
                            matched_row = row
                            break
                if matched_row:
                    out.append(_register(matched_row))
                    i = close_pos + 1
                    continue
                wrapper_close = close_pos

        rest = prompt_text[after_at:]
        rest_lower = rest.lower()

        # Pass 1: Greedy exact asset name match
        matched_row = None
        matched_len = 0
        for nm, row in exact_entries:
            if rest_lower.startswith(nm.lower()):
                matched_row = row
                matched_len = len(nm)
                break

        # Pass 2: Staging reference frame keywords (@站位参考图 / @站位图)
        if not matched_row:
            for kw in _STAGING_REF_KEYWORDS:
                if rest.startswith(kw):
                    if staging_asset is not None:
                        matched_row = staging_asset
                        matched_len = len(kw)
                    else:
                        if f"@{kw}" not in unmatched:
                            unmatched.append(f"@{kw}（暂无截帧，可先截帧标人或手动绑定）")
                    break

        # Pass 3: Core short-name alias prefix match (e.g., @伊森 / @里德集团办公区)
        if not matched_row:
            for al, row in alias_entries:
                if rest_lower.startswith(al.lower()):
                    matched_row = row
                    matched_len = len(al)
                    break

        if matched_row:
            out.append(_register(matched_row))
            i = after_at + matched_len
            continue

        # Pass 4: Record unmatched @token and preserve original text
        if wrapper_close is not None:
            raw_tok = prompt_text[i : wrapper_close + 1]
            if raw_tok not in unmatched:
                unmatched.append(raw_tok)
            out.append(raw_tok)
            i = wrapper_close + 1
        else:
            m_tok = re.match(r"[\w\u4e00-\u9fff\-·]+", rest)
            if m_tok:
                raw_tok = "@" + m_tok.group(0)
                if raw_tok not in unmatched and not any(u.startswith(raw_tok) for u in unmatched):
                    unmatched.append(raw_tok)
            out.append(ch)
            i += 1

    return "".join(out), bound_assets, unmatched


@router.post("/bridge/export-slate-prep")
def export_slate_prep(project_id: str, body: SlatePrepRequest):
    """Build a v4.4.20 Phase 1 & Phase 2 opening prep pack for a single episode."""
    with db_session() as conn:
        proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
        ep = conn.execute(
            "SELECT * FROM episodes WHERE id = ? AND project_id = ? AND deleted_at IS NULL",
            (body.episode_id, project_id),
        ).fetchone()
        if not ep:
            raise HTTPException(status_code=404, detail="分集不存在")
        all_assets = conn.execute(
            "SELECT * FROM assets WHERE project_id = ? AND deleted_at IS NULL ORDER BY category ASC, created_at ASC",
            (project_id,),
        ).fetchall()

    ep_num = int(ep["episode_number"])
    ep_chars = [a for a in all_assets if a["category"] == "character" and _asset_matches_episode(a, ep_num)]
    ep_scenes = [a for a in all_assets if a["category"] == "scene" and _asset_matches_episode(a, ep_num)]
    ep_props = [a for a in all_assets if a["category"] == "prop" and _asset_matches_episode(a, ep_num)]

    def _fmt_lines(rows: list[Any], empty_hint: str) -> str:
        if not rows:
            return f"- （{empty_hint}）"
        lines = []
        for r in rows:
            desc = (r["description"] or "").strip().replace("\n", " ")
            if len(desc) > 70:
                desc = desc[:70] + "…"
            lines.append(f"- @{r['name']}" + (f" ｜{desc}" if desc else ""))
        return "\n".join(lines)

    ratio = proj["video_ratio"] or "9:16"
    style_name = proj["style_name"] or "真人影视质感"
    is_breakthrough = body.duration_mode != "standard"
    dur_line = (
        "突破时长（允许单条母带 ≤30秒，正片净上限28秒；严格遵循单镜合理时长第一性自下而上累加，不注水凑秒）"
        if is_breakthrough
        else "标准模式（单条母带严格 ≤15秒）"
    )
    if body.language == "英文":
        lang_rule = "英文原声对白（台词引号内必须逐字保留剧本英文原台词，严禁翻译成中文；镜头、动作、运镜与声学描述使用中文）"
    elif body.language == "中英双语":
        lang_rule = "中英双语（按剧本实际语种保留原台词，动作与镜号使用中文）"
    else:
        lang_rule = "中文对白（台词引号内严格逐字保留剧本中文台词）"

    extra_block = f"\n补充要求：{body.extra_note.strip()}\n" if (body.extra_note or "").strip() else ""

    prompt = f"""【开拍备料包 · Phase 1】
剧名：《{proj['name']}》
集数：第{ep_num}集（{ep['title']}）
画幅与风格：{ratio} 竖屏｜{style_name}（Seedance 2.0 实拍级母带）
对白语言：{lang_rule}
时长指令：{dur_line}{extra_block}

【本集精准资产节点清单（正片入画请逐字照抄以下 @节点名，切勿改名或缩写）】
▶ 角色节点（{len(ep_chars)}）：
{_fmt_lines(ep_chars, '本集暂未拆出角色资产')}

▶ 场景节点（{len(ep_scenes)}）：
{_fmt_lines(ep_scenes, '本集暂未拆出场景资产')}

▶ 道具节点（{len(ep_props)}）：
{_fmt_lines(ep_props, '本集暂无关键道具')}

【与 MK 短剧工坊衔接约定】
1. 我会随本消息一并上传本集的人物 / 场景 / 道具资产图（每张图片的文件名与上方 `@资产名` 一一对应），**请你务必以图片中的真实空间布局、门窗家具位置、光影方向、人物外貌与服装细节为准来提取微型地标、建立连戏 Bible 并安排机位与人物站位**。
2. 本集正式入画引用资产时，请直接使用上方清单里的精确 `@资产名`（工坊会自动将其转为无损原图与人物音色芯片）。
3. 严守画外防误召回铁律：单人/局部镜头提及画外未入画角色时，绝不在其名字前加 `@`。
4. 如我后续发你带彩色人名标签的「站位截帧图」，请将其作为 `@站位参考图` 仅在开/结尾 1 秒辅助帧引用，严禁把名字标签画进正片。

【第{ep_num}集 完整剧本】
{(ep['script_content'] or '').strip()}

---
请按规则先完成 **Phase 1（备料核验）** 与 **Phase 2（微型地标提取 + 连戏 Bible + 本集母带拆分规划）**，暂不输出母带正文，等我回复「同意」后再输出第 1 条母带。"""

    return {
        "prompt": prompt,
        "episode_number": ep_num,
        "episode_title": ep["title"],
        "asset_counts": {
            "character": len(ep_chars),
            "scene": len(ep_scenes),
            "prop": len(ep_props),
        },
        "ready_image_count": sum(
            1 for a in (ep_chars + ep_scenes + ep_props) if _resolve_asset_image_file(a) is not None
        ),
        "char_count": len(prompt),
    }


class OpenEpisodeAssetsFolderRequest(BaseModel):
    episode_id: str
    open_folder: bool = True
    include_material_ids: list[str] = []


def _load_cjk_font(size: int):
    from PIL import ImageFont

    candidates = [
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        r"C:\Windows\Fonts\simsun.ttc",
        "/System/Library/Fonts/PingFang.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    ]
    for fp in candidates:
        if Path(fp).is_file():
            try:
                return ImageFont.truetype(fp, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def _render_ai_vision_labeled_jpg(
    src_path: Path,
    label_text: str,
    dest_path: Path,
    max_side: int = 1280,
) -> bool:
    """Create a lightweight RGB JPG with a crisp top banner stamping '@AssetName' outside the artwork."""
    try:
        from PIL import Image, ImageDraw, ImageOps

        with Image.open(src_path) as raw_im:
            im = ImageOps.exif_transpose(raw_im)
            if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
                rgba = im.convert("RGBA")
                bg = Image.new("RGB", rgba.size, (255, 255, 255))
                bg.paste(rgba, mask=rgba.split()[3])
                im = bg
            elif im.mode != "RGB":
                im = im.convert("RGB")

            w, h = im.size
            if max(w, h) > max_side:
                scale = max_side / float(max(w, h))
                nw = max(1, int(round(w * scale)))
                nh = max(1, int(round(h * scale)))
                im = im.resize((nw, nh), Image.Resampling.LANCZOS)
                w, h = nw, nh

        pad_x = max(14, int(w * 0.018))
        avail_w = max(80, w - pad_x * 2)
        font_size = max(20, min(34, int(w * 0.032)))
        font = _load_cjk_font(font_size)
        probe = ImageDraw.Draw(Image.new("RGB", (10, 10)))
        while font_size > 14:
            bbox = probe.textbbox((0, 0), label_text, font=font)
            tw = bbox[2] - bbox[0]
            if tw <= avail_w:
                break
            font_size -= 2
            font = _load_cjk_font(font_size)

        bbox = probe.textbbox((0, 0), label_text, font=font)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        banner_h = max(44, th + 22)

        canvas = Image.new("RGB", (w, h + banner_h), (20, 22, 31))
        draw = ImageDraw.Draw(canvas)
        # Subtle theme accent bar at bottom edge of header banner
        draw.rectangle([0, banner_h - 3, w, banner_h], fill=(91, 110, 225))
        tx = max(pad_x, (w - tw) // 2)
        ty = max(4, (banner_h - 3 - th) // 2 - bbox[1])
        draw.text((tx, ty), label_text, fill=(255, 255, 255), font=font)
        canvas.paste(im, (0, banner_h))
        canvas.save(dest_path, format="JPEG", quality=86, optimize=True)
        return True
    except Exception:
        return False


def _resolve_asset_image_file(asset_row: Any) -> Path | None:
    raw_path = asset_row["image_path"] if "image_path" in asset_row.keys() else None
    if raw_path:
        p = Path(raw_path)
        if p.is_file():
            return p
    raw_url = asset_row["image_url"] if "image_url" in asset_row.keys() else None
    if raw_url and isinstance(raw_url, str) and raw_url.startswith("/media/"):
        cand = DATA_DIR / Path(raw_url[len("/media/"):].lstrip("/"))
        if cand.is_file():
            return cand
    return None


@router.post("/bridge/open-episode-assets-folder")
def open_episode_assets_folder(project_id: str, body: OpenEpisodeAssetsFolderRequest):
    """Export lightweight labeled JPG copies (with top '@AssetName' banner) for Gemini / AI Studio and open Explorer."""
    with db_session() as conn:
        proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
        ep = conn.execute(
            "SELECT * FROM episodes WHERE id = ? AND project_id = ? AND deleted_at IS NULL",
            (body.episode_id, project_id),
        ).fetchone()
        if not ep:
            raise HTTPException(status_code=404, detail="分集不存在")
        all_assets = conn.execute(
            "SELECT * FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category IN ('scene', 'character', 'prop', 'undefined') ORDER BY category ASC, created_at ASC",
            (project_id,),
        ).fetchall()
        selected_materials: list[Any] = []
        if body.include_material_ids:
            req_ids = [str(mid).strip() for mid in body.include_material_ids if str(mid).strip()]
            if req_ids:
                placeholders = ",".join("?" for _ in req_ids)
                mat_rows = conn.execute(
                    f"SELECT * FROM assets WHERE project_id = ? AND deleted_at IS NULL AND id IN ({placeholders})",
                    [project_id, *req_ids],
                ).fetchall()
                mat_by_id = {r["id"]: r for r in mat_rows}
                for mid in req_ids:
                    if mid in mat_by_id:
                        selected_materials.append(mat_by_id[mid])

    ep_num = int(ep["episode_number"])
    matched_pairs: list[tuple[Any, Path]] = []
    skipped_assets: list[str] = []
    seen_asset_ids: set[str] = set()
    for a in all_assets:
        if not _asset_matches_episode(a, ep_num):
            continue
        img_file = _resolve_asset_image_file(a)
        if img_file:
            matched_pairs.append((a, img_file))
            seen_asset_ids.add(a["id"])
        elif a["category"] in ("scene", "character", "prop"):
            skipped_assets.append((a["name"] or a["id"]).strip())
    for m in selected_materials:
        if m["id"] in seen_asset_ids:
            continue
        img_file = _resolve_asset_image_file(m)
        if img_file:
            matched_pairs.append((m, img_file))
            seen_asset_ids.add(m["id"])
        else:
            skipped_assets.append((m["name"] or m["id"]).strip())

    if not matched_pairs:
        raise HTTPException(status_code=400, detail=f"第{ep_num}集暂无已出图的资产，请先在资产库生成或上传本集的场景/人物图。")

    proj_slug = sanitize_filename(proj["name"] or project_id)[:24]
    out_dir = EXPORTS_DIR / f"{proj_slug}_第{ep_num}集_AI看图带标版"

    def _atomic_place(tmp_file: Path, target_file: Path) -> Path:
        """Replace target_file safely even when Windows Explorer briefly locks it for thumbnails."""
        for attempt in range(4):
            try:
                os.replace(str(tmp_file), str(target_file))
                return target_file
            except PermissionError:
                if attempt < 3:
                    time.sleep(0.08 * (attempt + 1))
                else:
                    alt = target_file.with_name(f"{target_file.stem}_新{target_file.suffix}")
                    try:
                        os.replace(str(tmp_file), str(alt))
                        return alt
                    except Exception:
                        shutil.copy2(tmp_file, alt)
                        tmp_file.unlink(missing_ok=True)
                        return alt
        return target_file

    exported_files: list[str] = []
    with _episode_assets_export_lock:
        # NEVER rmtree(out_dir) on Windows: if Explorer already has out_dir open,
        # rmtree puts the folder in NTFS DELETE_PENDING state and causes partial/missing writes!
        out_dir.mkdir(parents=True, exist_ok=True)

        used_names: set[str] = set()
        # Order: scenes first, then characters, then props, then undefined, then selected captured frames
        cat_order = {"scene": 0, "character": 1, "prop": 2, "undefined": 3, "material": 4}
        matched_pairs.sort(key=lambda pair: (cat_order.get(pair[0]["category"], 9), pair[0]["created_at"] or ""))

        for a, src in matched_pairs:
            raw_name = (a["name"] or a["id"]).strip()
            stem = sanitize_filename(raw_name)[:90]
            fname = f"{stem}.jpg"
            idx = 2
            while fname.lower() in used_names:
                fname = f"{stem}_{idx}.jpg"
                idx += 1
            used_names.add(fname.lower())
            dest = out_dir / fname
            label_text = f"@{raw_name}"
            tmp_jpg = out_dir / f".tmp_{uuid.uuid4().hex[:8]}.jpg"
            ok = _render_ai_vision_labeled_jpg(src, label_text, tmp_jpg, max_side=1280)
            if ok and tmp_jpg.is_file() and tmp_jpg.stat().st_size > 0:
                final_dest = _atomic_place(tmp_jpg, dest)
                exported_files.append(final_dest.name)
            else:
                tmp_jpg.unlink(missing_ok=True)
                fallback_ext = src.suffix.lower() or ".png"
                fallback_name = f"{stem}{fallback_ext}"
                fb_idx = 2
                while fallback_name.lower() in used_names and fallback_name.lower() != fname.lower():
                    fallback_name = f"{stem}_{fb_idx}{fallback_ext}"
                    fb_idx += 1
                used_names.add(fallback_name.lower())
                tmp_fb = out_dir / f".tmp_{uuid.uuid4().hex[:8]}{fallback_ext}"
                try:
                    shutil.copy2(src, tmp_fb)
                    final_dest = _atomic_place(tmp_fb, out_dir / fallback_name)
                    exported_files.append(final_dest.name)
                except Exception:
                    tmp_fb.unlink(missing_ok=True)
                    skipped_assets.append(f"{raw_name}(写入失败)")

        # Clean up ONLY stale exported image files & temp files inside out_dir (keep folder handle intact!)
        expected_lower = {fn.lower() for fn in exported_files}
        image_exts = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
        for existing in list(out_dir.iterdir()):
            if not existing.is_file():
                continue
            low = existing.name.lower()
            if low.startswith(".tmp_") or (existing.suffix.lower() in image_exts and low not in expected_lower):
                try:
                    existing.unlink(missing_ok=True)
                except Exception:
                    pass

    opened = False
    if body.open_folder and os.name == "nt":
        try:
            os.startfile(str(out_dir))
            opened = True
        except Exception:
            opened = False

    return {
        "ok": True,
        "count": len(exported_files),
        "folder_path": str(out_dir),
        "files": exported_files,
        "skipped": skipped_assets,
        "opened": opened,
    }


@router.post("/bridge/import-slate-text")
def import_slate_text(project_id: str, body: SlateImportRequest):
    """
    Parse a single raw v4.4.20 Slate text block (【场记】...【账本终态】),
    auto-trim continuity ledger (Option B), convert explicit @AssetName mentions to
    [[asset:id|name]] lossless chips, and create or update the shot.
    """
    try:
        cleaned = _unwrap_v4420_slate_text(body.raw_text)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    with db_session() as conn:
        proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not proj:
            raise HTTPException(status_code=404, detail="项目不存在")
        ep = conn.execute(
            "SELECT * FROM episodes WHERE id = ? AND project_id = ? AND deleted_at IS NULL",
            (body.episode_id, project_id),
        ).fetchone()
        if not ep:
            raise HTTPException(status_code=404, detail="分集不存在")

        all_assets = conn.execute(
            "SELECT * FROM assets WHERE project_id = ? AND deleted_at IS NULL ORDER BY created_at DESC",
            (project_id,),
        ).fetchall()

        ep_num = int(ep["episode_number"])
        ep_assets = [a for a in all_assets if a["category"] in ("character", "scene", "prop") and _asset_matches_episode(a, ep_num)]
        # Also include material/audio assets in episode pool
        material_assets = [a for a in all_assets if a["category"] == "material"]
        audio_assets = [a for a in all_assets if a["category"] == "audio"]
        ep_pool = ep_assets + material_assets + audio_assets

        staging_asset = None
        if body.staging_frame_asset_id:
            staging_asset = next((a for a in material_assets if a["id"] == body.staging_frame_asset_id), None)
        if staging_asset is None and material_assets:
            staging_asset = material_assets[0]  # newest labeled staging frame

        script_scenes = _extract_script_scenes(ep["script_content"] or "")
        slate_code, scene_code, scene_title, duration = _parse_slate_meta(cleaned, ep_num, script_scenes)

        production_text, ledger_text = _split_production_and_ledger(cleaned)
        final_prompt_raw = production_text if (body.trim_ledger and ledger_text) else cleaned
        bound_prompt, bound_assets, unmatched_mentions = _bind_at_mentions_to_tokens(
            final_prompt_raw,
            ep_pool,
            all_assets,
            staging_asset,
        )

        ts = now_iso()
        target_row = None
        if body.target_shot_id:
            target_row = conn.execute(
                "SELECT * FROM shots WHERE id = ? AND project_id = ? AND episode_id = ? AND deleted_at IS NULL",
                (body.target_shot_id, project_id, body.episode_id),
            ).fetchone()

        if target_row:
            sid = target_row["id"]
            st_cfg = loads(target_row["staging_config_json"], {})
            if not isinstance(st_cfg, dict):
                st_cfg = {}
            if slate_code:
                st_cfg["slate_code"] = slate_code
            if ledger_text:
                st_cfg["continuity_ledger"] = ledger_text
            conn.execute(
                """
                UPDATE shots
                SET scene_code = ?, scene_title = ?, prompt = ?, bound_assets_json = ?,
                    duration = ?, staging_config_json = ?, updated_at = ?
                WHERE id = ?
                """,
                (scene_code, scene_title, bound_prompt, dumps(bound_assets), duration, dumps(st_cfg), ts, sid),
            )
            action = "updated"
        else:
            max_i = conn.execute(
                "SELECT COALESCE(MAX(order_index), 0) AS m FROM shots WHERE episode_id = ? AND deleted_at IS NULL",
                (body.episode_id,),
            ).fetchone()["m"]
            sid = f"shot_{uuid.uuid4().hex[:10]}"
            st_cfg: dict[str, Any] = {}
            if slate_code:
                st_cfg["slate_code"] = slate_code
            if ledger_text:
                st_cfg["continuity_ledger"] = ledger_text
            conn.execute(
                """
                INSERT INTO shots (id, episode_id, project_id, order_index, scene_code, scene_title, prompt,
                                   bound_assets_json, generation_mode, staging_config_json, resolution, duration,
                                   status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'multi_ref', ?, ?, ?, 'pending', ?, ?)
                """,
                (
                    sid,
                    body.episode_id,
                    project_id,
                    int(max_i) + 1,
                    scene_code,
                    scene_title,
                    bound_prompt,
                    dumps(bound_assets),
                    dumps(st_cfg),
                    proj["video_resolution"] or "720P",
                    duration,
                    ts,
                    ts,
                ),
            )
            action = "created"

        saved_row = conn.execute("SELECT * FROM shots WHERE id = ?", (sid,)).fetchone()
        serialized = _serialize_shot(conn, saved_row)

    return {
        "ok": True,
        "action": action,
        "shot": serialized,
        "parsed": {
            "slate_code": slate_code,
            "scene_code": scene_code,
            "scene_title": scene_title,
            "duration": duration,
            "matched_count": len(bound_assets),
            "matched_assets": [b["name"] for b in bound_assets],
            "unmatched_mentions": unmatched_mentions,
            "ledger_trimmed": bool(body.trim_ledger and ledger_text),
            "has_ledger": bool(ledger_text),
        },
    }
