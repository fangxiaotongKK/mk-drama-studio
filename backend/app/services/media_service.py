import csv
import io
import json
import re
import shutil
import subprocess
import uuid
import zipfile
from pathlib import Path

from ..config import FFMPEG_BIN, get_project_dir, subprocess_no_window_kwargs, to_media_url


def sanitize_filename(name: str) -> str:
    return re.sub(r'[\\/:*?"<>|\s]+', "_", name).strip("_") or "item"


def build_shot_video_label(conn, shot_row) -> tuple[str, int]:
    """
    Build standardized video version label:
    - 1st version of shot S in episode E: "E-S" (e.g. "1-1", "1-2")
    - 2nd version: "E-S（1）"
    - 3rd version: "E-S（2）"
    """
    ep = conn.execute("SELECT episode_number FROM episodes WHERE id = ?", (shot_row["episode_id"],)).fetchone()
    ep_num = int(ep["episode_number"]) if ep and ep["episode_number"] else 1
    active_rows = conn.execute(
        """
        SELECT id FROM shots
        WHERE episode_id = ? AND deleted_at IS NULL
        ORDER BY order_index ASC, created_at ASC
        """,
        (shot_row["episode_id"],),
    ).fetchall()
    shot_seq = next((i for i, r in enumerate(active_rows, start=1) if r["id"] == shot_row["id"]), int(shot_row["order_index"] or 1))
    ver_rows = conn.execute(
        """
        SELECT version_number FROM shot_versions
        WHERE shot_id = ? AND kind IN ('video', 'upscale', 'de_subtitle')
        """,
        (shot_row["id"],),
    ).fetchall()
    existing_count = len(ver_rows)
    max_v = max((int(r["version_number"]) for r in ver_rows), default=0)
    base = f"{ep_num}-{shot_seq}"
    label = base if existing_count == 0 else f"{base}（{existing_count}）"
    return label, max_v + 1


def extract_character_base_name(raw_name: str) -> str:
    """Extract canonical character name from titles like '人物_伊森_深灰总裁西装_第1集' -> '伊森'."""
    name = (raw_name or "").strip()
    if not name:
        return ""
    stripped = re.sub(r"^(?:人物|角色|群像)[_\-\s·]+", "", name)
    parts = re.split(r"[_\-·（(\s]+", stripped, maxsplit=1)
    base = (parts[0] if parts else stripped).strip()
    return base.lower()


def sync_character_voice_config(
    conn,
    project_id: str,
    asset_id: str,
    voice_cfg_json: str,
    ts: str,
    sync_all_variants: bool = True,
) -> int:
    """Update voice_config_json on the target asset and (when enabled) all family + same-character outfits."""
    asset = conn.execute(
        "SELECT id, category, parent_id, name FROM assets WHERE id = ? AND project_id = ?",
        (asset_id, project_id),
    ).fetchone()
    if not asset:
        return 0

    target_ids: set[str] = {asset["id"]}
    if sync_all_variants:
        root_id = asset["parent_id"] or asset["id"]
        fam_rows = conn.execute(
            "SELECT id FROM assets WHERE project_id = ? AND (id = ? OR parent_id = ?)",
            (project_id, root_id, root_id),
        ).fetchall()
        for r in fam_rows:
            target_ids.add(r["id"])

        if asset["category"] == "character":
            base_key = extract_character_base_name(asset["name"])
            if base_key:
                char_rows = conn.execute(
                    "SELECT id, name, parent_id FROM assets WHERE project_id = ? AND category = 'character'",
                    (project_id,),
                ).fetchall()
                matched_roots: set[str] = set()
                for r in char_rows:
                    if extract_character_base_name(r["name"]) == base_key:
                        target_ids.add(r["id"])
                        matched_roots.add(r["parent_id"] or r["id"])
                if matched_roots:
                    for r in char_rows:
                        if r["parent_id"] in matched_roots or r["id"] in matched_roots:
                            target_ids.add(r["id"])

    placeholders = ",".join("?" for _ in target_ids)
    conn.execute(
        f"UPDATE assets SET voice_config_json = ?, updated_at = ? WHERE project_id = ? AND id IN ({placeholders})",
        [voice_cfg_json, ts, project_id, *target_ids],
    )
    return len(target_ids)


def sync_asset_references(
    conn,
    project_id: str,
    asset_id: str,
    new_image_url: str | None = None,
    new_image_path: str | None = None,
    old_image_url: str | None = None,
    new_name: str | None = None,
) -> None:
    """Propagate updated asset image/name to all referencing shots and project cover immediately."""
    # 1. Sync bound_assets_json & matching frame URLs across all shots in this project
    shot_rows = conn.execute(
        "SELECT id, bound_assets_json, first_frame_url, last_frame_url FROM shots WHERE project_id = ?",
        (project_id,),
    ).fetchall()
    for sr in shot_rows:
        changed = False
        try:
            ba_list = json.loads(sr["bound_assets_json"] or "[]")
        except Exception:
            ba_list = []
        if isinstance(ba_list, list):
            for item in ba_list:
                if isinstance(item, dict) and item.get("asset_id") == asset_id:
                    if new_image_url and item.get("image_url") != new_image_url:
                        item["image_url"] = new_image_url
                        changed = True
                    if new_name and item.get("name") != new_name:
                        item["name"] = new_name
                        changed = True
        ff_url = sr["first_frame_url"]
        lf_url = sr["last_frame_url"]
        updates = []
        params = []
        if changed:
            updates.append("bound_assets_json = ?")
            params.append(json.dumps(ba_list, ensure_ascii=False))
        if old_image_url and new_image_url and ff_url == old_image_url:
            updates.append("first_frame_url = ?")
            params.append(new_image_url)
            if new_image_path:
                updates.append("first_frame_path = ?")
                params.append(new_image_path)
        if old_image_url and new_image_url and lf_url == old_image_url:
            updates.append("last_frame_url = ?")
            params.append(new_image_url)
            if new_image_path:
                updates.append("last_frame_path = ?")
                params.append(new_image_path)
        if updates:
            params.append(sr["id"])
            conn.execute(f"UPDATE shots SET {', '.join(updates)} WHERE id = ?", params)


def clear_asset_image_references(
    conn,
    project_id: str,
    asset_id: str,
    old_image_url: str | None = None,
) -> None:
    """Clear only the image URL from shots referencing this asset while keeping the asset entry intact."""
    shot_rows = conn.execute(
        "SELECT id, bound_assets_json, first_frame_url, last_frame_url FROM shots WHERE project_id = ?",
        (project_id,),
    ).fetchall()
    for sr in shot_rows:
        changed = False
        try:
            ba_list = json.loads(sr["bound_assets_json"] or "[]")
        except Exception:
            ba_list = []
        if isinstance(ba_list, list):
            for item in ba_list:
                if isinstance(item, dict) and item.get("asset_id") == asset_id:
                    if item.get("image_url"):
                        item["image_url"] = None
                        changed = True
        updates = []
        params = []
        if changed:
            updates.append("bound_assets_json = ?")
            params.append(json.dumps(ba_list, ensure_ascii=False))
        if old_image_url and sr["first_frame_url"] == old_image_url:
            updates.append("first_frame_url = NULL")
            updates.append("first_frame_path = NULL")
        if old_image_url and sr["last_frame_url"] == old_image_url:
            updates.append("last_frame_url = NULL")
            updates.append("last_frame_path = NULL")
        if updates:
            params.append(sr["id"])
            conn.execute(f"UPDATE shots SET {', '.join(updates)} WHERE id = ?", params)


def save_uploaded_file(project_id: str, subdir: str, filename: str, content: bytes) -> tuple[Path, str]:
    pdir = get_project_dir(project_id) / subdir
    pdir.mkdir(parents=True, exist_ok=True)
    ext = Path(filename).suffix or ".bin"
    out_path = pdir / f"{uuid.uuid4().hex[:10]}_{sanitize_filename(Path(filename).stem)}{ext}"
    out_path.write_bytes(content)
    return out_path, to_media_url(out_path)


def capture_video_frame(video_path: Path, timestamp_sec: float, output_path: Path) -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    ts = max(0.0, float(timestamp_sec))
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-ss",
        f"{ts:.3f}",
        "-i",
        str(video_path),
        "-frames:v",
        "1",
        "-q:v",
        "2",
        str(output_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, **subprocess_no_window_kwargs())
    if res.returncode != 0 or not output_path.exists():
        # Retry at 0s if timestamp exceeded video duration
        cmd[3] = "0.000"
        res2 = subprocess.run(cmd, capture_output=True, text=True, **subprocess_no_window_kwargs())
        if res2.returncode != 0 or not output_path.exists():
            raise RuntimeError(f"截取视频帧失败: {res2.stderr[-300:]}")
    return output_path


def extract_audio_segment(
    video_path: Path,
    start_sec: float,
    end_sec: float,
    output_path: Path,
) -> Path:
    """Extract [start_sec, end_sec] audio clip from video using local ffmpeg."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    s = max(0.0, float(start_sec))
    e = max(s + 0.1, float(end_sec))
    dur = e - s
    ext = output_path.suffix.lower()

    cmd = [
        FFMPEG_BIN,
        "-y",
        "-ss",
        f"{s:.3f}",
        "-i",
        str(video_path),
        "-t",
        f"{dur:.3f}",
        "-vn",
        "-ar",
        "44100",
        "-ac",
        "1",
    ]
    if ext == ".wav":
        cmd.extend(["-acodec", "pcm_s16le"])
    else:
        cmd.extend(["-acodec", "libmp3lame", "-b:a", "192k"])
    cmd.append(str(output_path))

    res = subprocess.run(cmd, capture_output=True, text=True, **subprocess_no_window_kwargs())
    if res.returncode != 0 or not output_path.exists() or output_path.stat().st_size == 0:
        err_tail = (res.stderr or "")[-400:]
        if "does not contain any stream" in err_tail or "Output file #0 does not contain any stream" in err_tail or "matches no streams" in err_tail:
            raise ValueError("当前视频文件没有音轨（静音视频），无法提取人物音色。")
        raise RuntimeError(f"提取音频片段失败：{err_tail}")

    # Detect pure-silence clips (e.g. placeholder demo videos) so users never bind silent voices by mistake
    vol = subprocess.run(
        [FFMPEG_BIN, "-i", str(output_path), "-af", "volumedetect", "-f", "null", "-"],
        capture_output=True,
        text=True,
        **subprocess_no_window_kwargs(),
    )
    m_vol = re.search(r"max_volume:\s*([-0-9.]+)\s*dB", vol.stderr or "")
    if m_vol and float(m_vol.group(1)) <= -75.0:
        output_path.unlink(missing_ok=True)
        raise ValueError("所选视频区间几乎为纯静音，请先切换到有声音的视频版本（非初始演示占位视频）再提取音色。")
    return output_path


def concat_videos_ffmpeg(video_paths: list[Path], output_path: Path) -> Path:
    valid_paths = [p for p in video_paths if p and p.exists()]
    if not valid_paths:
        raise ValueError("没有可用于拼接的已生成视频片段。")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    list_file = output_path.with_suffix(".concat.txt")
    lines = []
    for p in valid_paths:
        escaped = str(p.resolve()).replace("'", "'\\''")
        lines.append(f"file '{escaped}'")
    list_file.write_text("\n".join(lines), encoding="utf-8")

    # Try fast stream copy first; fall back to normalized H.264/AAC re-encode if clip codecs/sizes differ
    cmd_copy = [
        FFMPEG_BIN,
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        str(list_file),
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        str(output_path),
    ]
    res = subprocess.run(cmd_copy, capture_output=True, text=True, **subprocess_no_window_kwargs())
    if res.returncode != 0 or not output_path.exists():
        cmd_reencode = [
            FFMPEG_BIN,
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(list_file),
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
            str(output_path),
        ]
        res2 = subprocess.run(cmd_reencode, capture_output=True, text=True, **subprocess_no_window_kwargs())
        if res2.returncode != 0:
            list_file.unlink(missing_ok=True)
            raise RuntimeError(f"ffmpeg 拼接粗剪视频失败: {res2.stderr[-400:]}")

    list_file.unlink(missing_ok=True)
    return output_path


def package_episode_export(
    project_id: str,
    episode_number: int,
    episode_title: str,
    items: list[dict],
    include_script_table: bool = True,
    include_audio: bool = True,
    target_dir: str | None = None,
) -> dict:
    """
    导出按集/场/镜规范命名的片段包（ZIP + 可选直接写入指定本机文件夹）。
    items: [{order_index, scene_code, scene_title, version_number, label, media_path, audio_path, prompt, duration}]
    """
    export_dir = get_project_dir(project_id) / "exports"
    export_dir.mkdir(parents=True, exist_ok=True)
    ep_prefix = f"EP{episode_number:02d}"
    stamp = uuid.uuid4().hex[:6]
    zip_name = f"{ep_prefix}_{sanitize_filename(episode_title)}_{stamp}.zip"
    zip_path = export_dir / zip_name

    local_out_dir = Path(target_dir) / f"{ep_prefix}_{sanitize_filename(episode_title)}" if target_dir else None
    if local_out_dir:
        local_out_dir.mkdir(parents=True, exist_ok=True)

    manifest_rows = []
    exported_files = []

    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for idx, item in enumerate(items, start=1):
            mpath = Path(item["media_path"]) if item.get("media_path") else None
            if not mpath or not mpath.exists():
                continue
            ext = mpath.suffix or ".mp4"
            clip_label = sanitize_filename(item.get("label") or f"{episode_number}-{idx}")
            arc_name = f"clips/{clip_label}{ext}"
            zf.write(mpath, arcname=arc_name)
            exported_files.append(arc_name)

            if local_out_dir:
                dst = local_out_dir / f"{ep_prefix}_{idx:02d}_场{scene_tag}_v{ver}{ext}"
                shutil.copy2(mpath, dst)

            audio_arc = ""
            if include_audio and item.get("audio_path"):
                apath = Path(item["audio_path"])
                if apath.exists():
                    audio_arc = f"audio/{ep_prefix}_{idx:02d}_场{scene_tag}{apath.suffix or '.wav'}"
                    zf.write(apath, arcname=audio_arc)
                    if local_out_dir:
                        shutil.copy2(apath, local_out_dir / Path(audio_arc).name)

            manifest_rows.append(
                {
                    "序号": idx,
                    "集数": ep_prefix,
                    "场次": item.get("scene_title", ""),
                    "视频文件": arc_name,
                    "配音文件": audio_arc,
                    "版本": item.get("label", f"V{ver:03d}"),
                    "时长(秒)": item.get("duration", 5),
                    "分镜提示词": item.get("prompt", ""),
                }
            )

        if include_script_table:
            csv_buf = io.StringIO()
            fieldnames = ["序号", "集数", "场次", "视频文件", "配音文件", "版本", "时长(秒)", "分镜提示词"]
            writer = csv.DictWriter(csv_buf, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(manifest_rows)
            csv_bytes = ("\ufeff" + csv_buf.getvalue()).encode("utf-8")
            zf.writestr(f"{ep_prefix}_分镜台本表.csv", csv_bytes)
            json_bytes = json.dumps(manifest_rows, ensure_ascii=False, indent=2).encode("utf-8")
            zf.writestr(f"{ep_prefix}_分镜台本表.json", json_bytes)
            if local_out_dir:
                (local_out_dir / f"{ep_prefix}_分镜台本表.csv").write_bytes(csv_bytes)
                (local_out_dir / f"{ep_prefix}_分镜台本表.json").write_bytes(json_bytes)

    return {
        "zip_path": str(zip_path),
        "zip_url": to_media_url(zip_path),
        "local_folder": str(local_out_dir) if local_out_dir else None,
        "clip_count": len(exported_files),
        "files": exported_files,
    }
