import asyncio
import json
import math
import time
import uuid
from pathlib import Path
from typing import Any

from ..adapters import (
    get_image_adapter,
    get_llm_adapter,
    get_tts_adapter,
    get_video_adapter,
)
from ..adapters.base import ImageGenRequest, TTSGenRequest, VideoGenRequest
from ..config import DATA_DIR, get_canvas_dir, get_project_dir, to_media_url
from ..database import db_session, dumps, loads, now_iso
from .head_mask_service import auto_mask_small_heads_file
from .media_service import (
    build_shot_video_label,
    ensure_asset_baseline_version,
    normalize_image_file_format,
    sanitize_filename,
    sync_asset_references,
    sync_character_voice_config,
)
from .prompt_rules import (
    ASSET_PROMPT_UNIVERSAL_RULES,
    DEFAULT_STORYBOARD_RULES,
    build_character_prompt,
    build_prop_prompt,
    build_scene_prompt,
)


_CONCURRENCY_SETTING_KEY = "task_concurrency_v1"

_IMAGE_TASK_TYPES = frozenset(
    {
        "generate_asset_image",
        "generate_keyframe",
        "generate_canvas_image",
        "hd_enhance_canvas_node",
    }
)
_VIDEO_TASK_TYPES = frozenset(
    {
        "generate_video",
        "generate_canvas_video",
    }
)

_DEFAULT_CONCURRENCY: dict[str, int] = {
    "image": 10,
    "video": 10,
    "other": 6,
}

_CONCURRENCY_BOUNDS: dict[str, tuple[int, int]] = {
    "image": (1, 30),
    "video": (1, 30),
    "other": (1, 20),
}


def _clamp_concurrency(pool_name: str, value: Any) -> int:
    lo, hi = _CONCURRENCY_BOUNDS[pool_name]
    try:
        n = int(value)
    except (TypeError, ValueError):
        n = _DEFAULT_CONCURRENCY[pool_name]
    return max(lo, min(hi, n))


class _PoolState:
    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.active = 0
        self.queue: asyncio.Queue[str] = asyncio.Queue()
        self.cond: asyncio.Condition | None = None

    def ensure_cond(self) -> asyncio.Condition:
        if self.cond is None:
            self.cond = asyncio.Condition()
        return self.cond


class TaskQueueManager:
    def __init__(self) -> None:
        self._pools: dict[str, _PoolState] = {
            name: _PoolState(limit) for name, limit in _DEFAULT_CONCURRENCY.items()
        }
        self._workers: list[asyncio.Task] = []
        self._running_tasks: set[asyncio.Task] = set()
        self._started = False

    @staticmethod
    def _pool_name_for_type(task_type: str | None) -> str:
        t = (task_type or "").strip()
        if t in _IMAGE_TASK_TYPES:
            return "image"
        if t in _VIDEO_TASK_TYPES:
            return "video"
        return "other"

    def _load_saved_concurrency(self) -> dict[str, int]:
        result = dict(_DEFAULT_CONCURRENCY)
        try:
            with db_session() as conn:
                row = conn.execute(
                    "SELECT value_json FROM app_settings WHERE key = ?",
                    (_CONCURRENCY_SETTING_KEY,),
                ).fetchone()
            raw = loads(row["value_json"], {}) if row else {}
            if isinstance(raw, dict):
                for name in _DEFAULT_CONCURRENCY:
                    if name in raw:
                        result[name] = _clamp_concurrency(name, raw[name])
        except Exception:
            pass
        return result

    def _save_concurrency(self, limits: dict[str, int]) -> None:
        ts = now_iso()
        with db_session() as conn:
            conn.execute(
                """
                INSERT INTO app_settings (key, value_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
                """,
                (_CONCURRENCY_SETTING_KEY, dumps(limits), ts),
            )

    def get_concurrency_config(self) -> dict[str, Any]:
        return {
            "image": self._pools["image"].limit,
            "video": self._pools["video"].limit,
            "other": self._pools["other"].limit,
            "active": {name: pool.active for name, pool in self._pools.items()},
            "queued": {name: pool.queue.qsize() for name, pool in self._pools.items()},
            "limits": {name: [lo, hi] for name, (lo, hi) in _CONCURRENCY_BOUNDS.items()},
            "defaults": dict(_DEFAULT_CONCURRENCY),
        }

    async def update_concurrency_config(
        self,
        *,
        image: int | None = None,
        video: int | None = None,
        other: int | None = None,
    ) -> dict[str, Any]:
        updates = {"image": image, "video": video, "other": other}
        new_limits: dict[str, int] = {}
        for name, pool in self._pools.items():
            val = updates[name]
            next_limit = _clamp_concurrency(name, val) if val is not None else pool.limit
            new_limits[name] = next_limit
            cond = pool.ensure_cond()
            async with cond:
                pool.limit = next_limit
                cond.notify_all()
        self._save_concurrency(new_limits)
        return self.get_concurrency_config()

    def start(self, concurrency: int | None = None) -> None:
        if self._started:
            return
        self._started = True
        saved = self._load_saved_concurrency()
        for name, pool in self._pools.items():
            pool.limit = saved[name]
            pool.active = 0
            pool.cond = asyncio.Condition()
        # Re-enqueue any queued/running tasks left over from previous shutdown
        with db_session() as conn:
            rows = conn.execute(
                "SELECT id, task_type FROM tasks WHERE status IN ('queued', 'running') ORDER BY created_at ASC"
            ).fetchall()
            for r in rows:
                conn.execute("UPDATE tasks SET status = 'queued', progress = 0 WHERE id = ?", (r["id"],))
                pool_name = self._pool_name_for_type(r["task_type"])
                self._pools[pool_name].queue.put_nowait(r["id"])
        for pool_name in self._pools:
            self._workers.append(asyncio.create_task(self._pool_dispatcher(pool_name)))
        self._workers.append(asyncio.create_task(self._scheduler_loop()))

    async def _dispatch_scheduled_job(self, job: dict[str, Any]) -> None:
        shot_ids: list[str] = loads(job["shot_ids_json"], [])
        excluded_voices: list[str] = loads(job["excluded_voice_ids_json"], [])
        interval_sec = max(0, int(job["interval_sec"] or 0))
        for idx, sid in enumerate(shot_ids):
            if idx > 0 and interval_sec > 0:
                await asyncio.sleep(interval_sec)
            with db_session() as conn:
                shot = conn.execute(
                    "SELECT id, order_index, episode_id, prompt, resolution, duration FROM shots WHERE id = ? AND deleted_at IS NULL",
                    (sid,),
                ).fetchone()
            if not shot:
                continue
            self.enqueue(
                project_id=job["project_id"],
                episode_id=shot["episode_id"],
                target_type="shot",
                target_id=shot["id"],
                task_type="generate_video",
                title=f"定时生成片段 {shot['order_index']} 视频",
                provider_id=job["provider_id"] or None,
                payload={
                    "model_name": job["model_name"] or None,
                    "prompt": shot["prompt"],
                    "resolution": job["resolution"] or shot["resolution"],
                    "duration": shot["duration"],
                    "generation_mode": "multi_ref",
                    "excluded_voice_asset_ids": excluded_voices if job["scope"] == "shot" else [],
                },
            )

    async def _scheduler_loop(self) -> None:
        """1-second precision background scheduler for scheduled single-shot & episode-batch video generation."""
        while True:
            try:
                now_ts = time.time()
                due_jobs: list[dict[str, Any]] = []
                with db_session() as conn:
                    rows = conn.execute(
                        """
                        SELECT * FROM scheduled_video_jobs
                        WHERE status = 'pending' AND scheduled_ts <= ?
                        ORDER BY scheduled_ts ASC
                        """,
                        (now_ts,),
                    ).fetchall()
                    ts_iso = now_iso()
                    for r in rows:
                        conn.execute(
                            "UPDATE scheduled_video_jobs SET status = 'triggered', triggered_at = ? WHERE id = ?",
                            (ts_iso, r["id"]),
                        )
                        due_jobs.append(dict(r))
                for job in due_jobs:
                    asyncio.create_task(self._dispatch_scheduled_job(job))
            except asyncio.CancelledError:
                break
            except Exception:
                pass
            await asyncio.sleep(1.0)

    async def stop(self) -> None:
        for w in self._workers:
            w.cancel()
        self._workers.clear()
        for t in list(self._running_tasks):
            t.cancel()
        self._running_tasks.clear()
        self._started = False

    def enqueue(
        self,
        *,
        project_id: str | None,
        episode_id: str | None = None,
        target_type: str,
        target_id: str | None,
        task_type: str,
        title: str,
        provider_id: str | None = None,
        payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        task_id = f"task_{uuid.uuid4().hex[:12]}"
        ts = now_iso()
        with db_session() as conn:
            conn.execute(
                """
                INSERT INTO tasks (id, project_id, episode_id, target_type, target_id, task_type, title,
                                   provider_id, status, progress, payload_json, result_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, '{}', ?, ?)
                """,
                (
                    task_id,
                    project_id,
                    episode_id,
                    target_type,
                    target_id,
                    task_type,
                    title,
                    provider_id,
                    dumps(payload or {}),
                    ts,
                    ts,
                ),
            )
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        pool_name = self._pool_name_for_type(task_type)
        self._pools[pool_name].queue.put_nowait(task_id)
        return self._serialize_task(row)

    def retry(self, task_id: str) -> dict[str, Any]:
        ts = now_iso()
        with db_session() as conn:
            conn.execute(
                "UPDATE tasks SET status = 'queued', progress = 0, error_message = NULL, updated_at = ? WHERE id = ?",
                (ts, task_id),
            )
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if not row:
            raise KeyError("任务不存在")
        pool_name = self._pool_name_for_type(row["task_type"])
        self._pools[pool_name].queue.put_nowait(task_id)
        return self._serialize_task(row)

    @staticmethod
    def _serialize_task(row: Any) -> dict[str, Any]:
        return {
            "id": row["id"],
            "project_id": row["project_id"],
            "episode_id": row["episode_id"],
            "target_type": row["target_type"],
            "target_id": row["target_id"],
            "task_type": row["task_type"],
            "title": row["title"],
            "provider_id": row["provider_id"],
            "status": row["status"],
            "progress": row["progress"],
            "payload": loads(row["payload_json"], {}),
            "result": loads(row["result_json"], {}),
            "error_message": row["error_message"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def _update_task(
        self,
        task_id: str,
        *,
        status: str | None = None,
        progress: int | None = None,
        result: dict[str, Any] | None = None,
        error_message: str | None = None,
    ) -> None:
        fields = ["updated_at = ?"]
        params: list[Any] = [now_iso()]
        if status is not None:
            fields.append("status = ?")
            params.append(status)
        if progress is not None:
            fields.append("progress = ?")
            params.append(progress)
        if result is not None:
            fields.append("result_json = ?")
            params.append(dumps(result))
        if error_message is not None:
            fields.append("error_message = ?")
            params.append(error_message)
        elif status == "succeeded":
            fields.append("error_message = NULL")
        params.append(task_id)
        with db_session() as conn:
            conn.execute(f"UPDATE tasks SET {', '.join(fields)} WHERE id = ?", params)

    async def _pool_dispatcher(self, pool_name: str) -> None:
        pool = self._pools[pool_name]
        cond = pool.ensure_cond()
        while True:
            task_id = await pool.queue.get()
            async with cond:
                while pool.active >= pool.limit:
                    await cond.wait()
                pool.active += 1
            runner = asyncio.create_task(self._run_pooled_task(pool_name, task_id))
            self._running_tasks.add(runner)
            runner.add_done_callback(self._running_tasks.discard)

    async def _run_pooled_task(self, pool_name: str, task_id: str) -> None:
        pool = self._pools[pool_name]
        try:
            await self._execute_task(task_id)
        except Exception as exc:
            err_msg = str(exc).strip() or f"{type(exc).__name__}（网络连接超时或中断）"
            self._update_task(task_id, status="failed", progress=100, error_message=err_msg)
        finally:
            pool.queue.task_done()
            cond = pool.ensure_cond()
            async with cond:
                pool.active = max(0, pool.active - 1)
                cond.notify_all()

    async def _execute_task(self, task_id: str) -> None:
        with db_session() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if not row:
            return
        task_type = row["task_type"]
        project_id = row["project_id"]
        episode_id = row["episode_id"]
        target_id = row["target_id"]
        provider_id = row["provider_id"]
        payload = loads(row["payload_json"], {})

        self._update_task(task_id, status="running", progress=15)

        if task_type == "generate_asset_image":
            result = await self._run_generate_asset_image(project_id, target_id, provider_id, payload)
        elif task_type == "generate_voice":
            result = await self._run_generate_voice(project_id, target_id, provider_id, payload)
        elif task_type == "generate_keyframe":
            result = await self._run_generate_keyframe(project_id, target_id, provider_id, payload)
        elif task_type == "generate_video":
            result = await self._run_generate_video(project_id, target_id, provider_id, payload, task_id=task_id)
        elif task_type == "extract_assets":
            result = await self._run_extract_assets(project_id, provider_id)
        elif task_type == "split_shots":
            result = await self._run_split_shots(project_id, episode_id or target_id, provider_id)
        elif task_type == "optimize_script":
            result = await self._run_optimize_script(project_id, episode_id or target_id, provider_id)
        elif task_type == "parse_summary":
            result = await self._run_parse_summary(project_id, provider_id)
        elif task_type == "generate_canvas_image":
            result = await self._run_generate_canvas_image(provider_id, payload)
        elif task_type == "generate_canvas_video":
            result = await self._run_generate_canvas_video(provider_id, payload, task_id=task_id)
        elif task_type == "hd_enhance_canvas_node":
            result = await self._run_hd_enhance_canvas_node(payload)
        else:
            raise ValueError(f"未知任务类型: {task_type}")

        self._update_task(task_id, status="succeeded", progress=100, result=result)

    async def _run_generate_asset_image(
        self, project_id: str, asset_id: str, provider_id: str | None, payload: dict[str, Any]
    ) -> dict[str, Any]:
        with db_session() as conn:
            asset = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
            proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
            if not asset or not proj:
                raise ValueError("资产或项目不存在")
            conn.execute("UPDATE assets SET status = 'generating', updated_at = ? WHERE id = ?", (now_iso(), asset_id))

        raw_prov = provider_id or ""
        override_model = payload.get("model_name")
        if "::" in raw_prov:
            actual_prov_id, embedded_model = raw_prov.split("::", 1)
            override_model = override_model or embedded_model
        else:
            actual_prov_id = raw_prov or None

        adapter, cfg = get_image_adapter(actual_prov_id)
        if override_model:
            cfg.model_name = override_model
        raw_prompt = payload.get("prompt") or asset["prompt"] or asset["description"] or asset["name"]
        resolution = payload.get("resolution") or proj["image_resolution"] or "2K"
        quality = payload.get("quality") or "标准画质"
        output_format = str(payload.get("output_format") or "").strip().lower()
        default_ratio = "1:1" if asset["category"] == "prop" else "16:9"

        # Resolve ratio: 'auto' reads ratio from prompt (fallback to category default);
        # explicit ratio overrides prompt if conflicting!
        import re as _re

        valid_ratios = {"16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9"}
        ratio_re = _re.compile(r"(?<!\d)(21|16|9|4|3|2|1)\s*[:：]\s*(16|9|4|3|2|1)(?!\d)")
        prompt_ratio: str | None = None
        for rm in ratio_re.finditer(raw_prompt or ""):
            cand = f"{rm.group(1)}:{rm.group(2)}"
            if cand in valid_ratios:
                prompt_ratio = cand
                break

        req_ratio = str(payload.get("ratio") or "").strip().lower()
        if not req_ratio or req_ratio == "auto":
            ratio = prompt_ratio or default_ratio
        else:
            ratio = req_ratio
            # Explicit ratio overrides conflicting ratio mention inside the submitted prompt
            if prompt_ratio and prompt_ratio != ratio:
                def _override_ratio(m: _re.Match) -> str:
                    cand = f"{m.group(1)}:{m.group(2)}"
                    return ratio if cand in valid_ratios else m.group(0)
                raw_prompt = ratio_re.sub(_override_ratio, raw_prompt)

        # Resolve inline [[asset:<id>|<name>]] lossless tokens + explicit reference_paths

        mode = str(payload.get("mode") or "")
        is_wash = mode == "wash"
        is_edit_ref = mode == "edit_ref"
        ref_paths: list[str] = list(payload.get("reference_paths") or [])
        if is_wash and asset["image_path"] and Path(asset["image_path"]).exists():
            if asset["image_path"] not in ref_paths:
                ref_paths.insert(0, asset["image_path"])
        asset_slot_map: dict[str, int] = {}
        token_re = _re.compile(r"\[\[asset:([^|\]]+)\|([^\]]+)\]\]")

        with db_session() as conn:
            def _register_ref(aid: str) -> int | None:
                if aid in asset_slot_map:
                    return asset_slot_map[aid]
                arow = conn.execute("SELECT image_path FROM assets WHERE id = ?", (aid,)).fetchone()
                if arow and arow["image_path"] and Path(arow["image_path"]).exists():
                    if arow["image_path"] not in ref_paths:
                        ref_paths.append(arow["image_path"])
                    slot_num = ref_paths.index(arow["image_path"]) + 1
                    asset_slot_map[aid] = slot_num
                    return slot_num
                return None

            def _replace_tok(m: _re.Match) -> str:
                aid, aname = m.group(1), m.group(2)
                slot = _register_ref(aid)
                return f"@图片{slot}({aname})" if slot else f"@{aname}"

            prompt = token_re.sub(_replace_tok, raw_prompt)

        out_dir = get_project_dir(project_id) / "assets"
        out_path = out_dir / f"{asset_id}_{uuid.uuid4().hex[:8]}.png"
        req = ImageGenRequest(
            prompt=prompt,
            output_path=out_path,
            title=asset["name"],
            category=asset["category"],
            ratio=ratio,
            resolution=resolution,
            quality=quality,
            output_format=output_format,
            style_prompt="" if (is_wash or is_edit_ref) else proj["style_prompt"],
            reference_paths=ref_paths,
            extra={"mode": payload.get("mode", "auto")},
        )
        try:
            await adapter.generate_image(req)
        except Exception:
            fallback_st = "ready" if asset["image_url"] else "pending"
            with db_session() as conn:
                conn.execute("UPDATE assets SET status = ?, updated_at = ? WHERE id = ?", (fallback_st, now_iso(), asset_id))
            raise

        out_path = normalize_image_file_format(out_path, preserve_webp=(output_format == "webp"))
        raw_media_url = to_media_url(out_path)
        final_path = out_path
        final_media_url = raw_media_url
        auto_masked_count = 0
        # Automatic small-head masking is disabled; users can still trigger manual 「一键去小头」 inside the image editor.

        ts = now_iso()
        old_image_url = asset["image_url"]
        try:
            with db_session() as conn:
                max_v = ensure_asset_baseline_version(conn, asset, fallback_label="原图")
                next_v = max_v + 1
                conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (asset_id,))

                ver_prefix = "编辑重绘·" if is_edit_ref else ("洗图·" if is_wash else "")
                if auto_masked_count > 0:
                    # Preserve original generated image in history (unselected)
                    raw_ver_id = f"av_{uuid.uuid4().hex[:10]}"
                    conn.execute(
                        """
                        INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                                    model_id, resolution, quality, is_selected, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                        """,
                        (
                            raw_ver_id,
                            asset_id,
                            next_v,
                            f"V{next_v:03d}-{ver_prefix}{cfg.name}(原图)",
                            raw_media_url,
                            str(out_path),
                            prompt,
                            cfg.id,
                            resolution,
                            quality,
                            ts,
                        ),
                    )
                    # Activate auto-masked version immediately
                    ver_id = f"av_{uuid.uuid4().hex[:10]}"
                    conn.execute(
                        """
                        INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                                    model_id, resolution, quality, is_selected, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                        """,
                        (
                            ver_id,
                            asset_id,
                            next_v + 1,
                            f"V{next_v + 1:03d}-{ver_prefix}自动去小头",
                            final_media_url,
                            str(final_path),
                            prompt,
                            cfg.id,
                            resolution,
                            quality,
                            ts,
                        ),
                    )
                else:
                    ver_id = f"av_{uuid.uuid4().hex[:10]}"
                    conn.execute(
                        """
                        INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                                    model_id, resolution, quality, is_selected, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                        """,
                        (
                            ver_id,
                            asset_id,
                            next_v,
                            f"V{next_v:03d}-{ver_prefix}{cfg.name}",
                            final_media_url,
                            str(final_path),
                            prompt,
                            cfg.id,
                            resolution,
                            quality,
                            ts,
                        ),
                    )

                # For wash / edit_ref modes, preserve the asset's original creation prompt intact
                saved_asset_prompt = asset["prompt"] if (is_wash or is_edit_ref) else (raw_prompt or prompt)
                conn.execute(
                    "UPDATE assets SET image_url = ?, image_path = ?, prompt = ?, status = 'ready', updated_at = ? WHERE id = ?",
                    (final_media_url, str(final_path), saved_asset_prompt, ts, asset_id),
                )
                sync_asset_references(
                    conn,
                    project_id=project_id,
                    asset_id=asset_id,
                    new_image_url=final_media_url,
                    new_image_path=str(final_path),
                    old_image_url=old_image_url,
                    new_name=asset["name"],
                )

                # If user closed a replace-asset modal with "后台继续", auto-apply onto target asset and drop draft
                latest_draft = conn.execute(
                    "SELECT category, parent_id, name, prompt FROM assets WHERE id = ?",
                    (asset_id,),
                ).fetchone()
                if (
                    latest_draft
                    and latest_draft["category"] == "__draft__"
                    and isinstance(latest_draft["parent_id"], str)
                    and latest_draft["parent_id"].startswith("__replace__:")
                ):
                    target_asset_id = latest_draft["parent_id"].split(":", 1)[1].strip()
                    target_row = conn.execute(
                        "SELECT * FROM assets WHERE id = ? AND project_id = ?",
                        (target_asset_id, project_id),
                    ).fetchone()
                    if target_row:
                        t_max_v = conn.execute(
                            "SELECT COALESCE(MAX(version_number), 0) AS m FROM asset_versions WHERE asset_id = ?",
                            (target_asset_id,),
                        ).fetchone()["m"]
                        t_next_v = int(t_max_v) + 1
                        conn.execute(
                            "UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?",
                            (target_asset_id,),
                        )
                        conn.execute(
                            """
                            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                                        model_id, resolution, quality, is_selected, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                            """,
                            (
                                f"av_{uuid.uuid4().hex[:10]}",
                                target_asset_id,
                                t_next_v,
                                f"V{t_next_v:03d}-替换生图",
                                final_media_url,
                                str(final_path),
                                saved_asset_prompt,
                                cfg.id,
                                resolution,
                                quality,
                                ts,
                            ),
                        )
                        t_new_name = (latest_draft["name"] or "").strip() or target_row["name"]
                        conn.execute(
                            "UPDATE assets SET name = ?, image_url = ?, image_path = ?, prompt = ?, status = 'ready', updated_at = ? WHERE id = ?",
                            (
                                t_new_name,
                                final_media_url,
                                str(final_path),
                                saved_asset_prompt or target_row["prompt"],
                                ts,
                                target_asset_id,
                            ),
                        )
                        sync_asset_references(
                            conn,
                            project_id=project_id,
                            asset_id=target_asset_id,
                            new_image_url=final_media_url,
                            new_image_path=str(final_path),
                            old_image_url=target_row["image_url"],
                            new_name=t_new_name,
                        )
                        conn.execute(
                            "DELETE FROM assets WHERE id = ? AND project_id = ?",
                            (asset_id, project_id),
                        )
        except Exception:
            fallback_st = "ready" if asset["image_url"] else "pending"
            with db_session() as conn:
                conn.execute("UPDATE assets SET status = ?, updated_at = ? WHERE id = ?", (fallback_st, now_iso(), asset_id))
            raise
        return {
            "asset_id": asset_id,
            "version_id": ver_id,
            "image_url": final_media_url,
            "auto_masked_heads": auto_masked_count,
        }

    async def _run_upscale_image(
        self, project_id: str, asset_id: str, provider_id: str | None, payload: dict[str, Any]
    ) -> dict[str, Any]:
        with db_session() as conn:
            asset = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
            if not asset or not asset["image_path"] or not Path(asset["image_path"]).exists():
                raise ValueError("请先生成或上传该资产图片后再执行超清。")
        adapter, cfg = get_enhance_adapter(provider_id)
        out_path = get_project_dir(project_id) / "assets" / f"{asset_id}_4k_{uuid.uuid4().hex[:6]}.png"
        await adapter.enhance(
            EnhanceRequest(
                source_path=Path(asset["image_path"]),
                output_path=out_path,
                operation="upscale_image",
                target_resolution=payload.get("resolution", "4K"),
            )
        )
        out_path = normalize_image_file_format(out_path)
        media_url = to_media_url(out_path)
        ts = now_iso()
        with db_session() as conn:
            ver_row = conn.execute(
                "SELECT COALESCE(MAX(version_number), 0) AS max_v FROM asset_versions WHERE asset_id = ?",
                (asset_id,),
            ).fetchone()
            next_v = int(ver_row["max_v"]) + 1
            conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (asset_id,))
            ver_id = f"av_{uuid.uuid4().hex[:10]}"
            conn.execute(
                """
                INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                            model_id, resolution, quality, is_selected, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, '4K', '超清 4K', 1, ?)
                """,
                (ver_id, asset_id, next_v, f"V{next_v:03d}-超清4K", media_url, str(out_path), asset["prompt"], cfg.id, ts),
            )
            conn.execute(
                "UPDATE assets SET image_url = ?, image_path = ?, status = 'ready', updated_at = ? WHERE id = ?",
                (media_url, str(out_path), ts, asset_id),
            )
        return {"asset_id": asset_id, "image_url": media_url}

    async def _run_generate_voice(
        self, project_id: str, asset_id: str, provider_id: str | None, payload: dict[str, Any]
    ) -> dict[str, Any]:
        adapter, cfg = get_tts_adapter(provider_id)
        voice_desc = payload.get("description") or "电影感清晰角色音色"
        sample_text = payload.get("sample_text") or "你好，这是当前角色的专属配音试听样本。"
        out_path = get_project_dir(project_id) / "audio" / f"{asset_id}_voice_{uuid.uuid4().hex[:6]}.wav"
        await adapter.generate_voice(
            TTSGenRequest(
                text=sample_text,
                voice_description=voice_desc,
                output_path=out_path,
                reference_audio_path=payload.get("reference_audio_path"),
            )
        )
        audio_url = to_media_url(out_path)
        sync_all = bool(payload.get("sync_all_variants", True))
        voice_cfg = {
            "name": payload.get("voice_name") or f"{cfg.name}·定制声线",
            "mode": payload.get("mode", "ai"),
            "description": voice_desc,
            "sample_audio_url": audio_url,
            "sample_audio_path": str(out_path),
            "provider_id": cfg.id,
            "sync_all_variants": sync_all,
        }
        ts = now_iso()
        with db_session() as conn:
            sync_character_voice_config(
                conn,
                project_id=project_id,
                asset_id=asset_id,
                voice_cfg_json=dumps(voice_cfg),
                ts=ts,
                sync_all_variants=sync_all,
            )
        return {"asset_id": asset_id, "voice_config": voice_cfg}

    async def _run_generate_keyframe(
        self, project_id: str, shot_id: str, provider_id: str | None, payload: dict[str, Any]
    ) -> dict[str, Any]:
        with db_session() as conn:
            shot = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
            proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
            if not shot or not proj:
                raise ValueError("分镜或项目不存在")
        slot = payload.get("slot", "first_frame")  # first_frame | last_frame
        adapter, cfg = get_image_adapter(provider_id or shot["image_model_id"])
        prompt = payload.get("prompt") or shot["prompt"] or shot["scene_title"]
        out_path = get_project_dir(project_id) / "frames" / f"{shot_id}_{slot}_{uuid.uuid4().hex[:6]}.png"
        await adapter.generate_image(
            ImageGenRequest(
                prompt=prompt,
                output_path=out_path,
                title=f"片段{shot['order_index']} · {'首帧' if slot == 'first_frame' else '尾帧'}",
                category="shot",
                ratio=proj["video_ratio"],
                resolution=proj["image_resolution"],
                style_prompt=proj["style_prompt"],
                reference_paths=payload.get("reference_paths") or [],
            )
        )
        media_url = to_media_url(out_path)
        ts = now_iso()
        with db_session() as conn:
            ver_row = conn.execute(
                "SELECT COALESCE(MAX(version_number), 0) AS max_v FROM shot_versions WHERE shot_id = ? AND kind = ?",
                (shot_id, slot),
            ).fetchone()
            next_v = int(ver_row["max_v"]) + 1
            conn.execute(
                "UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind = ?",
                (shot_id, slot),
            )
            ver_id = f"sv_{uuid.uuid4().hex[:10]}"
            label = f"{'首帧' if slot == 'first_frame' else '尾帧'}V{next_v:02d}-{cfg.name}"
            conn.execute(
                """
                INSERT INTO shot_versions (id, shot_id, version_number, kind, label, media_url, media_path,
                                           prompt, model_id, resolution, duration, is_selected, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
                """,
                (ver_id, shot_id, next_v, slot, label, media_url, str(out_path), prompt, cfg.id, proj["image_resolution"], ts),
            )
            col_url = "first_frame_url" if slot == "first_frame" else "last_frame_url"
            col_path = "first_frame_path" if slot == "first_frame" else "last_frame_path"
            conn.execute(
                f"UPDATE shots SET {col_url} = ?, {col_path} = ?, image_model_id = ?, updated_at = ? WHERE id = ?",
                (media_url, str(out_path), cfg.id, ts, shot_id),
            )
        return {"shot_id": shot_id, "slot": slot, "media_url": media_url, "version_id": ver_id}

    async def _run_generate_video(
        self,
        project_id: str,
        shot_id: str,
        provider_id: str | None,
        payload: dict[str, Any],
        task_id: str | None = None,
    ) -> dict[str, Any]:
        with db_session() as conn:
            shot = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
            proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
            if not shot or not proj:
                raise ValueError("分镜或项目不存在")
            conn.execute("UPDATE shots SET status = 'generating', updated_at = ? WHERE id = ?", (now_iso(), shot_id))

        raw_prov = provider_id or shot["video_model_id"] or ""
        override_model = payload.get("model_name")
        if "::" in raw_prov:
            actual_prov_id, embedded_model = raw_prov.split("::", 1)
            override_model = override_model or embedded_model
        else:
            actual_prov_id = raw_prov or None

        adapter, cfg = get_video_adapter(actual_prov_id)
        if override_model:
            cfg.model_name = override_model
        raw_prompt = payload.get("prompt") or shot["prompt"] or ""
        resolution = payload.get("resolution") or shot["resolution"] or proj["video_resolution"]
        duration = int(payload.get("duration") or shot["duration"] or 5)
        gen_mode = payload.get("generation_mode") or cfg.config.get("reference_mode") or "multi_ref"

        # Resolve lossless original image paths from inline [[asset:<id>|<name>]] tokens AND bound_assets_json
        import re as _re

        ref_paths: list[str] = []
        audio_refs: list[dict[str, str]] = []
        audio_path_to_slot: dict[str, int] = {}
        excluded_voice_ids: set[str] = set(payload.get("excluded_voice_asset_ids") or [])
        asset_slot_map: dict[str, tuple[str, int]] = {}
        token_re = _re.compile(r"\[\[asset:([^|\]]+)\|([^\]]+)\]\]")

        with db_session() as conn:
            def _resolve_audio_path(vcfg: dict[str, Any]) -> str | None:
                apath = vcfg.get("sample_audio_path")
                if not apath and isinstance(vcfg.get("sample_audio_url"), str) and vcfg["sample_audio_url"].startswith("/media/"):
                    cand = DATA_DIR / vcfg["sample_audio_url"][len("/media/"):]
                    if cand.is_file():
                        apath = str(cand)
                if apath and Path(apath).is_file():
                    return apath
                return None

            def _add_audio_ref(aid: str, display_name: str, apath: str) -> int:
                if apath in audio_path_to_slot:
                    return audio_path_to_slot[apath]
                audio_refs.append({"asset_id": aid, "name": display_name, "path": apath})
                slot = len(audio_refs)
                audio_path_to_slot[apath] = slot
                return slot

            def _register_asset(aid: str) -> tuple[str, int] | None:
                if aid in asset_slot_map:
                    return asset_slot_map[aid]
                arow = conn.execute(
                    "SELECT name, category, image_path, voice_config_json FROM assets WHERE id = ?",
                    (aid,),
                ).fetchone()
                if not arow:
                    return None
                vcfg = loads(arow["voice_config_json"], {})
                # Standalone audio asset: referenced directly as @音频N(name)
                if arow["category"] == "audio":
                    apath = _resolve_audio_path(vcfg)
                    if apath:
                        audio_slot = _add_audio_ref(aid, vcfg.get("name") or arow["name"], apath)
                        asset_slot_map[aid] = ("audio", audio_slot)
                        return ("audio", audio_slot)
                    return None
                # Character asset: auto-sync bound voice audio unless excluded by user
                if arow["category"] == "character" and aid not in excluded_voice_ids:
                    apath = _resolve_audio_path(vcfg)
                    if apath:
                        _add_audio_ref(aid, vcfg.get("name") or arow["name"], apath)
                if arow["image_path"] and Path(arow["image_path"]).exists():
                    ref_paths.append(arow["image_path"])
                    slot_num = len(ref_paths)
                    asset_slot_map[aid] = ("image", slot_num)
                    return ("image", slot_num)
                return None

            def _replace_token(m: _re.Match) -> str:
                aid, aname = m.group(1), m.group(2)
                reg = _register_asset(aid)
                if not reg:
                    return f"@{aname}"
                kind, slot = reg
                return f"@音频{slot}({aname})" if kind == "audio" else f"@图片{slot}({aname})"

            prompt = token_re.sub(_replace_token, raw_prompt)

            # Also include any bound_assets not already registered
            bound_assets = loads(shot["bound_assets_json"], [])
            for ba in bound_assets:
                aid = ba.get("asset_id")
                if aid:
                    _register_asset(aid)

        saved_remote_id: dict[str, str] = {}

        def _persist_remote_id(rtid: str) -> None:
            if not rtid or not task_id:
                return
            saved_remote_id["id"] = rtid
            try:
                with db_session() as conn:
                    cur_row = conn.execute("SELECT result_json FROM tasks WHERE id = ?", (task_id,)).fetchone()
                    cur_res = loads(cur_row["result_json"], {}) if cur_row else {}
                    if not isinstance(cur_res, dict):
                        cur_res = {}
                    cur_res["remote_task_id"] = rtid
                    conn.execute(
                        "UPDATE tasks SET result_json = ?, updated_at = ? WHERE id = ?",
                        (dumps(cur_res), now_iso(), task_id),
                    )
            except Exception:
                pass

        out_path = get_project_dir(project_id) / "shots" / f"{shot_id}_{uuid.uuid4().hex[:8]}.mp4"
        req = VideoGenRequest(
            prompt=prompt,
            output_path=out_path,
            title=f"片段 {shot['order_index']} · {shot['scene_code']}",
            ratio=payload.get("ratio") or proj["video_ratio"] or "9:16",
            resolution=resolution,
            duration=duration,
            generation_mode=gen_mode,
            first_frame_path=shot["first_frame_path"],
            last_frame_path=shot["last_frame_path"],
            reference_paths=ref_paths,
            audio_reference_paths=audio_refs,
            on_remote_task_created=_persist_remote_id,
        )
        try:
            await adapter.generate_video(req)
        except Exception:
            fallback_st = "ready" if shot["video_url"] else "pending"
            with db_session() as conn:
                conn.execute("UPDATE shots SET status = ?, updated_at = ? WHERE id = ?", (fallback_st, now_iso(), shot_id))
            raise

        ts = now_iso()
        with db_session() as conn:
            label, next_v = build_shot_video_label(conn, shot)
            # Save final video file on disk with standardized 1-1 / 1-1（1） filename
            named_path = out_path.parent / f"{sanitize_filename(label)}.mp4"
            if named_path.exists() and named_path != out_path:
                named_path = out_path.parent / f"{sanitize_filename(label)}_{uuid.uuid4().hex[:4]}.mp4"
            try:
                out_path.replace(named_path)
                out_path = named_path
            except Exception:
                pass
            media_url = to_media_url(out_path)
            conn.execute(
                "UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind IN ('video', 'upscale', 'de_subtitle')",
                (shot_id,),
            )
            ver_id = f"sv_{uuid.uuid4().hex[:10]}"
            stored_model_key = f"{cfg.id}::{cfg.model_name}" if cfg.model_name else cfg.id
            conn.execute(
                """
                INSERT INTO shot_versions (id, shot_id, version_number, kind, label, media_url, media_path,
                                           prompt, model_id, resolution, duration, is_selected, created_at)
                VALUES (?, ?, ?, 'video', ?, ?, ?, ?, ?, ?, ?, 1, ?)
                """,
                (ver_id, shot_id, next_v, label, media_url, str(out_path), raw_prompt or prompt, stored_model_key, resolution, duration, ts),
            )
            conn.execute(
                """
                UPDATE shots
                SET video_url = ?, video_path = ?, prompt = ?, video_model_id = ?, resolution = ?,
                    duration = ?, generation_mode = ?, status = 'ready', updated_at = ?
                WHERE id = ?
                """,
                (media_url, str(out_path), raw_prompt or shot["prompt"], stored_model_key, resolution, duration, gen_mode, ts, shot_id),
            )
        res_out: dict[str, Any] = {
            "shot_id": shot_id,
            "version_id": ver_id,
            "video_url": media_url,
            "label": label,
        }
        if saved_remote_id.get("id"):
            res_out["remote_task_id"] = saved_remote_id["id"]
        return res_out

    async def recover_video_task(
        self, task_id: str, remote_task_id_override: str | None = None
    ) -> dict[str, Any]:
        """Download an already-submitted remote video directly into its exact shot without re-billing."""
        with db_session() as conn:
            trow = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if not trow:
                raise KeyError("任务不存在")
            if trow["task_type"] != "generate_video":
                raise ValueError("仅视频生成任务支持追回成片。")
            project_id = trow["project_id"]
            shot_id = trow["target_id"]
            provider_id = trow["provider_id"]
            payload = loads(trow["payload_json"], {})
            prev_res = loads(trow["result_json"], {})
            shot = conn.execute(
                "SELECT * FROM shots WHERE id = ? AND project_id = ?", (shot_id, project_id)
            ).fetchone()
            if not shot:
                raise ValueError("对应分镜不存在")

        rtid = (remote_task_id_override or "").strip() or str(
            (prev_res.get("remote_task_id") if isinstance(prev_res, dict) else "") or ""
        ).strip()
        if not rtid:
            raise ValueError("该任务未记录平台任务 ID，请在输入框粘贴平台（洋葱/manju/叮当）的任务 ID 后再点追回。")

        raw_prov = provider_id or payload.get("provider_id") or ""
        actual_prov_id = raw_prov.split("::", 1)[0] if "::" in raw_prov else (raw_prov or None)
        adapter, cfg = get_video_adapter(actual_prov_id)
        if payload.get("model_name"):
            cfg.model_name = payload["model_name"]

        self._update_task(
            task_id,
            status="running",
            progress=60,
            result={**(prev_res if isinstance(prev_res, dict) else {}), "remote_task_id": rtid},
            error_message="",
        )
        out_path = get_project_dir(project_id) / "shots" / f"{shot_id}_{uuid.uuid4().hex[:8]}.mp4"
        try:
            await adapter.recover_video(rtid, out_path)
        except Exception as exc:
            err_msg = str(exc).strip() or f"{type(exc).__name__}（追回下载失败）"
            self._update_task(task_id, status="failed", progress=100, error_message=err_msg)
            raise RuntimeError(err_msg) from exc

        ts = now_iso()
        with db_session() as conn:
            shot = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
            label, next_v = build_shot_video_label(conn, shot)
            named_path = out_path.parent / f"{sanitize_filename(label)}.mp4"
            if named_path.exists() and named_path != out_path:
                named_path = out_path.parent / f"{sanitize_filename(label)}_{uuid.uuid4().hex[:4]}.mp4"
            try:
                out_path.replace(named_path)
                out_path = named_path
            except Exception:
                pass
            media_url = to_media_url(out_path)
            conn.execute(
                "UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind IN ('video', 'upscale', 'de_subtitle')",
                (shot_id,),
            )
            ver_id = f"sv_{uuid.uuid4().hex[:10]}"
            stored_model_key = f"{cfg.id}::{cfg.model_name}" if cfg.model_name else cfg.id
            resolution = payload.get("resolution") or shot["resolution"] or "720P"
            duration = int(payload.get("duration") or shot["duration"] or 5)
            ver_prompt = payload.get("prompt") or shot["prompt"] or ""
            conn.execute(
                """
                INSERT INTO shot_versions (id, shot_id, version_number, kind, label, media_url, media_path,
                                           prompt, model_id, resolution, duration, is_selected, created_at)
                VALUES (?, ?, ?, 'video', ?, ?, ?, ?, ?, ?, ?, 1, ?)
                """,
                (ver_id, shot_id, next_v, label, media_url, str(out_path), ver_prompt, stored_model_key, resolution, duration, ts),
            )
            conn.execute(
                "UPDATE shots SET video_url = ?, video_path = ?, video_model_id = ?, resolution = ?, duration = ?, status = 'ready', updated_at = ? WHERE id = ?",
                (media_url, str(out_path), stored_model_key, resolution, duration, ts, shot_id),
            )

        final_res = {
            "shot_id": shot_id,
            "version_id": ver_id,
            "video_url": media_url,
            "label": label,
            "remote_task_id": rtid,
        }
        self._update_task(task_id, status="succeeded", progress=100, result=final_res)
        return final_res

    async def _run_enhance_video(
        self, project_id: str, shot_id: str, provider_id: str | None, task_type: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        with db_session() as conn:
            shot = conn.execute("SELECT * FROM shots WHERE id = ?", (shot_id,)).fetchone()
            if not shot or not shot["video_path"] or not Path(shot["video_path"]).exists():
                raise ValueError("该分镜尚未生成视频，无法执行画质提升或擦除字幕。")
        adapter, cfg = get_enhance_adapter(provider_id)
        suffix = "hd" if task_type == "upscale_video" else "nosub"
        out_path = get_project_dir(project_id) / "shots" / f"{shot_id}_{suffix}_{uuid.uuid4().hex[:6]}.mp4"
        await adapter.enhance(
            EnhanceRequest(
                source_path=Path(shot["video_path"]),
                output_path=out_path,
                operation=task_type,
                target_resolution=payload.get("resolution", "1080P"),
            )
        )
        media_url = to_media_url(out_path)
        ts = now_iso()
        kind = "upscale" if task_type == "upscale_video" else "de_subtitle"
        with db_session() as conn:
            ver_row = conn.execute(
                "SELECT COALESCE(MAX(version_number), 0) AS max_v FROM shot_versions WHERE shot_id = ? AND kind IN ('video', 'upscale', 'de_subtitle')",
                (shot_id,),
            ).fetchone()
            next_v = int(ver_row["max_v"]) + 1
            conn.execute(
                "UPDATE shot_versions SET is_selected = 0 WHERE shot_id = ? AND kind IN ('video', 'upscale', 'de_subtitle')",
                (shot_id,),
            )
            ver_id = f"sv_{uuid.uuid4().hex[:10]}"
            label = f"V{next_v:03d}-{'超清增强' if kind == 'upscale' else '擦除字幕'}"
            conn.execute(
                """
                INSERT INTO shot_versions (id, shot_id, version_number, kind, label, media_url, media_path,
                                           prompt, model_id, resolution, duration, is_selected, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                """,
                (
                    ver_id,
                    shot_id,
                    next_v,
                    kind,
                    label,
                    media_url,
                    str(out_path),
                    shot["prompt"],
                    cfg.id,
                    payload.get("resolution", "1080P"),
                    shot["duration"],
                    ts,
                ),
            )
            conn.execute(
                "UPDATE shots SET video_url = ?, video_path = ?, updated_at = ? WHERE id = ?",
                (media_url, str(out_path), ts, shot_id),
            )
        return {"shot_id": shot_id, "version_id": ver_id, "video_url": media_url}

    async def _run_optimize_script(self, project_id: str, episode_id: str, provider_id: str | None) -> dict[str, Any]:
        with db_session() as conn:
            ep = conn.execute("SELECT * FROM episodes WHERE id = ?", (episode_id,)).fetchone()
            if not ep:
                raise ValueError("分集不存在")
        adapter, _ = get_llm_adapter(provider_id)
        optimized = await adapter.generate_text(
            "请优化剧本格式：按成片标准规整分场、动作与台词排版，剧情与台词内容不改动。",
            ep["script_content"],
        )
        with db_session() as conn:
            conn.execute(
                "UPDATE episodes SET script_content = ?, updated_at = ? WHERE id = ?",
                (optimized, now_iso(), episode_id),
            )
        return {"episode_id": episode_id, "length": len(optimized)}

    async def _run_parse_summary(self, project_id: str, provider_id: str | None) -> dict[str, Any]:
        with db_session() as conn:
            eps = conn.execute(
                "SELECT episode_number, title, script_content FROM episodes WHERE project_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC",
                (project_id,),
            ).fetchall()
        combined = "\n\n".join(f"【{e['title']}】\n{e['script_content']}" for e in eps)[:12000]
        adapter, _ = get_llm_adapter(provider_id)
        raw = await adapter.generate_text(
            "请解析剧本摘要，输出包含 synopsis, genre, tone, era, estimated_duration, main_characters, relationships 的 JSON。",
            combined,
            json_mode=True,
        )
        summary = loads(raw, {"synopsis": raw[:400]})
        summary["total_episodes"] = len(eps)
        with db_session() as conn:
            conn.execute(
                "UPDATE projects SET summary_json = ?, updated_at = ? WHERE id = ?",
                (dumps(summary), now_iso(), project_id),
            )
        return {"project_id": project_id, "summary": summary}

    async def _run_extract_assets(self, project_id: str, provider_id: str | None) -> dict[str, Any]:
        with db_session() as conn:
            proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
            eps = conn.execute(
                "SELECT episode_number, title, script_content FROM episodes WHERE project_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC",
                (project_id,),
            ).fetchall()
            existing = {
                (r["category"], r["name"])
                for r in conn.execute("SELECT category, name FROM assets WHERE project_id = ? AND parent_id IS NULL", (project_id,)).fetchall()
            }
        style_prompt = proj["style_prompt"] if proj else "2D国风半厚涂漫剧风格"
        combined = "\n\n".join(f"【第{e['episode_number']}集 {e['title']}】\n{e['script_content']}" for e in eps)[:24000]
        adapter, _ = get_llm_adapter(provider_id)
        sys_prompt = (
            f"请从以下分集剧本中提取资产清单（角色 characters、场景 scenes、道具 props），"
            f"标注每个资产出现的准确集数列表 episodes，并严格遵循以下资产出图通用格式为每条资产写出可直接生图的 prompt 字段，输出严格 JSON。\n"
            f"项目画风基调：{style_prompt}\n\n{ASSET_PROMPT_UNIVERSAL_RULES}"
        )
        raw = await adapter.generate_text(sys_prompt, combined, json_mode=True)
        # Strip markdown fences if model wrapped JSON
        clean = raw.strip()
        if "```" in clean:
            s = clean.find("{")
            e = clean.rfind("}")
            if s >= 0 and e > s:
                clean = clean[s : e + 1]
        parsed = loads(clean, {})
        assets_node = parsed.get("assets") if isinstance(parsed.get("assets"), dict) else parsed
        ts = now_iso()
        added = 0
        with db_session() as conn:
            for ch in assets_node.get("characters", []):
                name = (ch.get("name") or "").strip()
                if not name or ("character", name) in existing:
                    continue
                aid = f"ast_{uuid.uuid4().hex[:10]}"
                desc = ch.get("description", "")
                prompt = (ch.get("prompt") or "").strip() or build_character_prompt(name, style_prompt, desc)
                conn.execute(
                    """
                    INSERT INTO assets (id, project_id, category, parent_id, name, role_type, description, prompt,
                                        episode_tags_json, voice_config_json, status, created_at, updated_at)
                    VALUES (?, ?, 'character', NULL, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                    """,
                    (
                        aid,
                        project_id,
                        name,
                        ch.get("role_type", "主角"),
                        desc,
                        prompt,
                        dumps(ch.get("episodes", [1])),
                        dumps({"name": "待生成音色", "mode": "ai", "description": ch.get("voice_desc", "")}),
                        ts,
                        ts,
                    ),
                )
                existing.add(("character", name))
                added += 1

            for sc in assets_node.get("scenes", []):
                name = (sc.get("name") or "").strip()
                if not name or ("scene", name) in existing:
                    continue
                aid = f"ast_{uuid.uuid4().hex[:10]}"
                desc = sc.get("description", "")
                prompt = (sc.get("prompt") or "").strip() or build_scene_prompt(name, style_prompt, desc)
                conn.execute(
                    """
                    INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                        episode_tags_json, status, created_at, updated_at)
                    VALUES (?, ?, 'scene', NULL, ?, ?, ?, ?, 'pending', ?, ?)
                    """,
                    (
                        aid,
                        project_id,
                        name,
                        desc,
                        prompt,
                        dumps(sc.get("episodes", [1])),
                        ts,
                        ts,
                    ),
                )
                existing.add(("scene", name))
                added += 1

            for pr in assets_node.get("props", []):
                name = (pr.get("name") or "").strip()
                if not name or ("prop", name) in existing:
                    continue
                aid = f"ast_{uuid.uuid4().hex[:10]}"
                desc = pr.get("description", "")
                prompt = (pr.get("prompt") or "").strip() or build_prop_prompt(name, style_prompt, desc)
                conn.execute(
                    """
                    INSERT INTO assets (id, project_id, category, parent_id, name, description, prompt,
                                        episode_tags_json, status, created_at, updated_at)
                    VALUES (?, ?, 'prop', NULL, ?, ?, ?, ?, 'pending', ?, ?)
                    """,
                    (
                        aid,
                        project_id,
                        name,
                        desc,
                        prompt,
                        dumps(pr.get("episodes", [1])),
                        ts,
                        ts,
                    ),
                )
                existing.add(("prop", name))
                added += 1
        return {"project_id": project_id, "added_assets": added}

    async def _run_split_shots(self, project_id: str, episode_id: str, provider_id: str | None) -> dict[str, Any]:
        with db_session() as conn:
            ep = conn.execute("SELECT * FROM episodes WHERE id = ?", (episode_id,)).fetchone()
            proj = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
            assets = conn.execute(
                "SELECT id, name, category, image_url FROM assets WHERE project_id = ? AND parent_id IS NULL",
                (project_id,),
            ).fetchall()
            if not ep or not proj:
                raise ValueError("分集或项目不存在")
        rules = proj["storyboard_rules"] if ("storyboard_rules" in proj.keys() and proj["storyboard_rules"]) else DEFAULT_STORYBOARD_RULES
        asset_summary = "\n".join(f"- [{a['category']}] {a['name']}" for a in assets if a["category"] != "material")
        adapter, _ = get_llm_adapter(provider_id)
        sys_prompt = (
            f"请将以下单集剧本拆解分镜，返回严格 JSON: "
            f"{{shots: [{{scene_code, scene_title, duration, referenced_asset_names, prompt}}]}}。\n"
            f"项目可用资产：\n{asset_summary}\n\n{rules}"
        )
        raw = await adapter.generate_text(sys_prompt, ep["script_content"], json_mode=True)
        clean = raw.strip()
        if "```" in clean:
            s = clean.find("{")
            e = clean.rfind("}")
            if s >= 0 and e > s:
                clean = clean[s : e + 1]
        parsed = loads(clean, {"shots": []})
        shots_data = parsed.get("shots") or []
        if not shots_data and isinstance(parsed.get("episodes"), list) and parsed["episodes"]:
            shots_data = parsed["episodes"][0].get("shots") or []

        bound_default = [
            {
                "slot": idx + 1,
                "asset_id": a["id"],
                "name": a["name"],
                "category": a["category"],
                "image_url": a["image_url"] or "",
            }
            for idx, a in enumerate(assets[:4])
        ]
        ts = now_iso()
        created = 0
        with db_session() as conn:
            max_row = conn.execute(
                "SELECT COALESCE(MAX(order_index), 0) AS max_i FROM shots WHERE episode_id = ? AND deleted_at IS NULL",
                (episode_id,),
            ).fetchone()
            base_idx = int(max_row["max_i"])
            for i, s in enumerate(shots_data, start=1):
                ref_names = s.get("referenced_asset_names") or []
                bound = []
                used = set()
                for rn in ref_names:
                    rn_l = str(rn).lower()
                    for a in assets:
                        an_l = str(a["name"]).lower()
                        if a["id"] not in used and (rn_l in an_l or an_l in rn_l):
                            used.add(a["id"])
                            bound.append(
                                {
                                    "slot": len(bound) + 1,
                                    "asset_id": a["id"],
                                    "name": a["name"],
                                    "category": a["category"],
                                    "image_url": a["image_url"] or "",
                                }
                            )
                            break
                if not bound:
                    bound = bound_default
                sid = f"shot_{uuid.uuid4().hex[:10]}"
                conn.execute(
                    """
                    INSERT INTO shots (id, episode_id, project_id, order_index, scene_code, scene_title, prompt,
                                       bound_assets_json, generation_mode, resolution, duration, status, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'multi_ref', ?, ?, 'pending', ?, ?)
                    """,
                    (
                        sid,
                        episode_id,
                        project_id,
                        base_idx + i,
                        s.get("scene_code", f"{ep['episode_number']}-1"),
                        s.get("scene_title", f"{ep['episode_number']}-1 核心场景"),
                        s.get("prompt", ""),
                        dumps(bound),
                        proj["video_resolution"] or "720P",
                        max(4, min(30, int(math.ceil(round(float(s.get("duration") or 5), 6))))),
                        ts,
                        ts,
                    ),
                )
                created += 1
        return {"episode_id": episode_id, "created_shots": created}

    @staticmethod
    def _patch_canvas_node(canvas_id: str, node_id: str, patch: dict[str, Any]) -> None:
        if not canvas_id or not node_id:
            return
        with db_session() as conn:
            row = conn.execute("SELECT nodes_json FROM canvases WHERE id = ?", (canvas_id,)).fetchone()
            if not row:
                return
            nodes = loads(row["nodes_json"], [])
            changed = False
            ts = now_iso()
            for n in nodes:
                if isinstance(n, dict) and n.get("id") == node_id:
                    versions = list(n.get("versions") or []) if isinstance(n.get("versions"), list) else []
                    prev_url = (n.get("mediaUrl") or "").strip()
                    if prev_url and not any(isinstance(v, dict) and v.get("mediaUrl") == prev_url for v in versions):
                        versions.append({
                            "id": f"ver_{uuid.uuid4().hex[:8]}",
                            "mediaUrl": prev_url,
                            "mediaPath": n.get("mediaPath"),
                            "naturalWidth": n.get("naturalWidth"),
                            "naturalHeight": n.get("naturalHeight"),
                            "w": n.get("w"),
                            "h": n.get("h"),
                            "prompt": n.get("prompt"),
                            "modelKey": n.get("modelKey"),
                            "modelName": n.get("modelName"),
                            "ratio": n.get("ratio"),
                            "resolution": n.get("resolution"),
                            "duration": n.get("duration"),
                            "taskId": n.get("taskId"),
                            "createdAt": ts,
                        })
                    n.update(patch)
                    new_url = (n.get("mediaUrl") or "").strip()
                    if n.get("status") == "ready" and new_url:
                        existing = next((v for v in versions if isinstance(v, dict) and v.get("mediaUrl") == new_url), None)
                        if existing:
                            n["activeVersionId"] = existing.get("id")
                        else:
                            vid = f"ver_{uuid.uuid4().hex[:8]}"
                            versions.append({
                                "id": vid,
                                "mediaUrl": new_url,
                                "mediaPath": n.get("mediaPath"),
                                "naturalWidth": n.get("naturalWidth"),
                                "naturalHeight": n.get("naturalHeight"),
                                "w": n.get("w"),
                                "h": n.get("h"),
                                "prompt": n.get("prompt"),
                                "modelKey": n.get("modelKey"),
                                "modelName": n.get("modelName"),
                                "ratio": n.get("ratio"),
                                "resolution": n.get("resolution"),
                                "duration": n.get("duration"),
                                "taskId": n.get("taskId"),
                                "createdAt": ts,
                            })
                            n["activeVersionId"] = vid
                    if versions:
                        n["versions"] = versions[-50:]
                    changed = True
                    break
            if changed:
                conn.execute(
                    "UPDATE canvases SET nodes_json = ?, updated_at = ? WHERE id = ?",
                    (dumps(nodes), ts, canvas_id),
                )

    async def _run_generate_canvas_image(
        self, provider_id: str | None, payload: dict[str, Any]
    ) -> dict[str, Any]:
        import re as _re
        from PIL import Image as _Image

        canvas_id = str(payload.get("canvas_id") or "")
        node_id = str(payload.get("node_id") or "")
        raw_prov = provider_id or ""
        override_model = payload.get("model_name")
        if "::" in raw_prov:
            actual_prov_id, embedded_model = raw_prov.split("::", 1)
            override_model = override_model or embedded_model
        else:
            actual_prov_id = raw_prov or None

        adapter, cfg = get_image_adapter(actual_prov_id)
        if override_model:
            cfg.model_name = override_model

        raw_prompt = str(payload.get("prompt") or "").strip()
        resolution = str(payload.get("resolution") or "2K")
        quality = str(payload.get("quality") or "标准画质")
        output_format = str(payload.get("output_format") or "").strip().lower()
        ratio = str(payload.get("ratio") or "auto").strip()
        if not ratio or ratio.lower() == "auto":
            ratio = "auto"

        ref_paths: list[str] = [p for p in (payload.get("reference_paths") or []) if p and Path(p).is_file()]
        asset_slot_map: dict[str, int] = {}
        token_re = _re.compile(r"\[\[asset:([^|\]]+)\|([^\]]+)\]\]")

        with db_session() as conn:
            def _register_ref(aid: str) -> int | None:
                if aid in asset_slot_map:
                    return asset_slot_map[aid]
                arow = conn.execute("SELECT image_path FROM assets WHERE id = ?", (aid,)).fetchone()
                if arow and arow["image_path"] and Path(arow["image_path"]).is_file():
                    if arow["image_path"] not in ref_paths:
                        ref_paths.append(arow["image_path"])
                    slot_num = ref_paths.index(arow["image_path"]) + 1
                    asset_slot_map[aid] = slot_num
                    return slot_num
                return None

            def _replace_tok(m: _re.Match) -> str:
                aid, aname = m.group(1), m.group(2)
                slot = _register_ref(aid)
                return f"@图片{slot}({aname})" if slot else f"@{aname}"

            prompt = token_re.sub(_replace_tok, raw_prompt)
            prompt = _re.sub(r"@图(\d+)", r"@图片\1", prompt)

        out_dir = get_canvas_dir(canvas_id) / "generated"
        out_dir.mkdir(parents=True, exist_ok=True)
        out_path = out_dir / f"{node_id}_{uuid.uuid4().hex[:6]}.png"

        req = ImageGenRequest(
            prompt=prompt,
            output_path=out_path,
            title=f"画布生图_{node_id}",
            category="scene",
            ratio=ratio,
            resolution=resolution,
            quality=quality,
            output_format=output_format,
            style_prompt="",
            reference_paths=ref_paths,
            extra={"mode": "edit_ref" if ref_paths else "auto"},
        )
        try:
            await adapter.generate_image(req)
        except Exception as exc:
            self._patch_canvas_node(canvas_id, node_id, {"status": "failed", "error": str(exc)[:260]})
            raise

        out_path = normalize_image_file_format(out_path, preserve_webp=(output_format == "webp"))
        media_url = to_media_url(out_path)
        nat_w, nat_h = 1024, 1024
        try:
            with _Image.open(out_path) as im:
                nat_w, nat_h = int(im.width), int(im.height)
        except Exception:
            pass
        import math as _math
        _aspect = max(1, nat_w) / max(1, nat_h)
        _w = _math.sqrt(73000.0 * _aspect)
        _h = _w / _aspect
        if _w > 420.0:
            _w = 420.0
            _h = _w / _aspect
        if _h > 420.0:
            _h = 420.0
            _w = _h * _aspect
        card_w = max(80, round(_w))
        card_h = max(80, round(_h))
        self._patch_canvas_node(
            canvas_id,
            node_id,
            {
                "status": "ready",
                "error": None,
                "mediaUrl": media_url,
                "mediaPath": str(out_path),
                "naturalWidth": nat_w,
                "naturalHeight": nat_h,
                "w": card_w,
                "h": card_h,
                "modelName": cfg.model_name or cfg.name,
            },
        )
        return {"canvas_id": canvas_id, "node_id": node_id, "media_url": media_url}

    async def _run_hd_enhance_canvas_node(self, payload: dict[str, Any]) -> dict[str, Any]:
        import re as _re
        from PIL import Image as _Image
        from ..routers.providers import (
            DEFAULT_HD_ENHANCE_PROMPT,
            _match_closest_standard_ratio,
            _resolve_friendly_model_label,
        )

        canvas_id = str(payload.get("canvas_id") or "")
        node_id = str(payload.get("node_id") or "")
        src_path = Path(str(payload.get("source_path") or ""))
        if not src_path.is_file():
            self._patch_canvas_node(canvas_id, node_id, {"status": "failed", "error": "原图文件不存在"})
            raise ValueError("原图文件不存在")

        orig_w, orig_h = 1024, 1024
        try:
            with _Image.open(src_path) as im:
                orig_w, orig_h = int(im.width), int(im.height)
        except Exception:
            pass

        primary_key = str(payload.get("primary_model_key") or "").strip()
        fallback_key = str(payload.get("fallback_model_key") or "").strip()
        use_fallback = bool(payload.get("use_fallback", True))
        ratio_cfg = str(payload.get("ratio") or "original").strip() or "original"
        resolution = str(payload.get("resolution") or "2K").strip().upper() or "2K"
        prompt = str(payload.get("prompt") or "").strip() or DEFAULT_HD_ENHANCE_PROMPT
        prompt = _re.sub(r"@图(\d+)", r"@图片\1", prompt)

        resolved_ratio = (
            _match_closest_standard_ratio(orig_w, orig_h)
            if ratio_cfg.lower() in ("original", "auto", "")
            else ratio_cfg
        )

        out_dir = get_canvas_dir(canvas_id) / "generated"
        out_dir.mkdir(parents=True, exist_ok=True)

        async def _invoke(model_key: str) -> Path:
            override_model = None
            if "::" in model_key:
                actual_prov_id, override_model = model_key.split("::", 1)
            else:
                actual_prov_id = model_key or None
            adapter, cfg = get_image_adapter(actual_prov_id)
            if override_model:
                cfg.model_name = override_model
            out_path = out_dir / f"{node_id}_{uuid.uuid4().hex[:6]}.png"
            req = ImageGenRequest(
                prompt=prompt,
                output_path=out_path,
                title=f"画布高清_{node_id}",
                category="scene",
                ratio=resolved_ratio,
                resolution=resolution,
                quality="高清画质",
                style_prompt="",
                reference_paths=[str(src_path)],
                extra={"mode": "edit_ref"},
            )
            await adapter.generate_image(req)
            return normalize_image_file_format(out_path)

        used_key = primary_key
        used_fallback = False
        out_path: Path | None = None
        try:
            out_path = await _invoke(primary_key)
        except Exception as exc:
            primary_err = str(exc)
            if use_fallback and fallback_key and fallback_key != primary_key:
                try:
                    out_path = await _invoke(fallback_key)
                    used_key = fallback_key
                    used_fallback = True
                except Exception as fb_exc:
                    err_msg = f"默认模型失败：{primary_err[:140]}；备选模型失败：{str(fb_exc)[:140]}"
                    self._patch_canvas_node(canvas_id, node_id, {"status": "failed", "error": err_msg})
                    raise RuntimeError(err_msg) from fb_exc
            else:
                self._patch_canvas_node(canvas_id, node_id, {"status": "failed", "error": primary_err[:240]})
                raise

        media_url = to_media_url(out_path)
        nat_w, nat_h = orig_w, orig_h
        try:
            with _Image.open(out_path) as im:
                nat_w, nat_h = int(im.width), int(im.height)
        except Exception:
            pass
        import math as _math
        _aspect = max(1, nat_w) / max(1, nat_h)
        _w = _math.sqrt(73000.0 * _aspect)
        _h = _w / _aspect
        if _w > 420.0:
            _w = 420.0
            _h = _w / _aspect
        if _h > 420.0:
            _h = 420.0
            _w = _h * _aspect
        card_w = max(80, round(_w))
        card_h = max(80, round(_h))
        model_label = _resolve_friendly_model_label(used_key)
        self._patch_canvas_node(
            canvas_id,
            node_id,
            {
                "status": "ready",
                "error": None,
                "title": "高清",
                "mediaUrl": media_url,
                "mediaPath": str(out_path),
                "naturalWidth": nat_w,
                "naturalHeight": nat_h,
                "w": card_w,
                "h": card_h,
                "modelName": model_label,
            },
        )
        return {
            "canvas_id": canvas_id,
            "node_id": node_id,
            "media_url": media_url,
            "model_used": model_label,
            "used_fallback": used_fallback,
        }

    async def _run_generate_canvas_video(
        self, provider_id: str | None, payload: dict[str, Any], task_id: str | None = None
    ) -> dict[str, Any]:
        import re as _re

        canvas_id = str(payload.get("canvas_id") or "")
        node_id = str(payload.get("node_id") or "")
        raw_prov = provider_id or ""
        override_model = payload.get("model_name")
        if "::" in raw_prov:
            actual_prov_id, embedded_model = raw_prov.split("::", 1)
            override_model = override_model or embedded_model
        else:
            actual_prov_id = raw_prov or None

        adapter, cfg = get_video_adapter(actual_prov_id)
        if override_model:
            cfg.model_name = override_model

        raw_prompt = str(payload.get("prompt") or "").strip()
        resolution = str(payload.get("resolution") or "720P")
        ratio = str(payload.get("ratio") or "9:16")
        duration = max(4, min(30, int(payload.get("duration") or 5)))

        ref_paths: list[str] = [p for p in (payload.get("reference_paths") or []) if p and Path(p).is_file()]
        audio_refs: list[dict[str, str]] = [
            it for it in (payload.get("audio_reference_paths") or [])
            if isinstance(it, dict) and it.get("path") and Path(it["path"]).is_file()
        ]
        seen_audio = {str(Path(it["path"]).resolve()).lower() for it in audio_refs}
        asset_slot_map: dict[str, tuple[str, int]] = {}
        token_re = _re.compile(r"\[\[asset:([^|\]]+)\|([^\]]+)\]\]")

        with db_session() as conn:
            def _register_asset(aid: str) -> tuple[str, int] | None:
                if aid in asset_slot_map:
                    return asset_slot_map[aid]
                arow = conn.execute(
                    "SELECT id, name, category, image_path, voice_config_json FROM assets WHERE id = ?",
                    (aid,),
                ).fetchone()
                if not arow:
                    return None
                vcfg = loads(arow["voice_config_json"], {})
                if arow["category"] == "character" and isinstance(vcfg, dict):
                    ap = vcfg.get("sample_audio_path")
                    if ap and Path(ap).is_file():
                        akey = str(Path(ap).resolve()).lower()
                        if akey not in seen_audio:
                            seen_audio.add(akey)
                            audio_refs.append({"name": vcfg.get("name") or arow["name"], "path": ap})
                if arow["image_path"] and Path(arow["image_path"]).is_file():
                    if arow["image_path"] not in ref_paths:
                        ref_paths.append(arow["image_path"])
                    slot_num = ref_paths.index(arow["image_path"]) + 1
                    asset_slot_map[aid] = ("image", slot_num)
                    return ("image", slot_num)
                return None

            def _replace_tok(m: _re.Match) -> str:
                aid, aname = m.group(1), m.group(2)
                reg = _register_asset(aid)
                if not reg:
                    return f"@{aname}"
                kind, slot = reg
                return f"@音频{slot}({aname})" if kind == "audio" else f"@图片{slot}({aname})"

            prompt = token_re.sub(_replace_tok, raw_prompt)
            prompt = _re.sub(r"@图(\d+)", r"@图片\1", prompt)

        def _persist_remote_id(rtid: str) -> None:
            if not rtid or not task_id:
                return
            try:
                with db_session() as conn:
                    cur_row = conn.execute("SELECT result_json FROM tasks WHERE id = ?", (task_id,)).fetchone()
                    cur_res = loads(cur_row["result_json"], {}) if cur_row else {}
                    if not isinstance(cur_res, dict):
                        cur_res = {}
                    cur_res["remote_task_id"] = rtid
                    conn.execute(
                        "UPDATE tasks SET result_json = ?, updated_at = ? WHERE id = ?",
                        (dumps(cur_res), now_iso(), task_id),
                    )
            except Exception:
                pass

        out_dir = get_canvas_dir(canvas_id) / "generated"
        out_dir.mkdir(parents=True, exist_ok=True)
        out_path = out_dir / f"{node_id}_{uuid.uuid4().hex[:6]}.mp4"

        req = VideoGenRequest(
            prompt=prompt,
            output_path=out_path,
            title=f"画布视频_{node_id}",
            ratio=ratio,
            resolution=resolution,
            duration=duration,
            generation_mode="multi_ref",
            reference_paths=ref_paths,
            audio_reference_paths=audio_refs,
            on_remote_task_created=_persist_remote_id,
        )
        try:
            await adapter.generate_video(req)
        except Exception as exc:
            self._patch_canvas_node(canvas_id, node_id, {"status": "failed", "error": str(exc)[:260]})
            raise

        media_url = to_media_url(out_path)
        self._patch_canvas_node(
            canvas_id,
            node_id,
            {
                "status": "ready",
                "error": None,
                "mediaUrl": media_url,
                "mediaPath": str(out_path),
                "modelName": cfg.model_name or cfg.name,
            },
        )
        return {"canvas_id": canvas_id, "node_id": node_id, "media_url": media_url}


task_manager = TaskQueueManager()
