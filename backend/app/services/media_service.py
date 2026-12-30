import csv
import io
import json
import re
import shutil
import subprocess
import uuid
import zipfile
from pathlib import Path
from typing import Any

from ..config import FFMPEG_BIN, get_project_dir, subprocess_no_window_kwargs, to_media_url


def sanitize_filename(name: str) -> str:
    return re.sub(r'[\\/:*?"<>|\s]+', "_", name).strip("_") or "item"


def ensure_asset_baseline_version(conn, asset_row, fallback_label: str = "原图") -> int:
    """
    Ensure that if an asset already has an image_url with 0 rows in asset_versions
    (e.g. captured frames or legacy imports), its existing image is preserved as V001
    before a new generated/uploaded version is inserted.
    """
    asset_id = asset_row["id"]
    max_v = int(
        conn.execute(
            "SELECT COALESCE(MAX(version_number), 0) AS m FROM asset_versions WHERE asset_id = ?",
            (asset_id,),
        ).fetchone()["m"]
    )
    if max_v == 0 and asset_row["image_url"]:
        ts_orig = asset_row["created_at"] or asset_row["updated_at"] or ""
        conn.execute(
            """
            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                        resolution, quality, is_selected, created_at)
            VALUES (?, ?, 1, ?, ?, ?, ?, '原图', '无损原图', 0, ?)
            """,
            (
                f"av_{uuid.uuid4().hex[:10]}",
                asset_id,
                f"V001-{fallback_label}",
                asset_row["image_url"],
                asset_row["image_path"] or "",
                asset_row["prompt"] or "",
                ts_orig,
            ),
        )
        return 1
    return max_v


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


def detect_real_image_ext(content: bytes) -> str | None:
    """Sniff actual image binary magic bytes so saved files never lie about their format (prevents CSP/PS errors)."""
    if not content or len(content) < 12:
        return None
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if content.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return ".webp"
    if content[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    if content[:2] == b"BM":
        return ".bmp"
    return None


def normalize_image_file_format(file_path: Path, preserve_webp: bool = False) -> Path:
    """
    Ensure an image file on disk has a truthful extension matching its binary header.
    - JPEG bytes saved under .png -> renamed cleanly to .jpg (zero quality loss)
    - WebP bytes -> kept as .webp when preserve_webp=True, otherwise converted losslessly to .png
    - PNG bytes -> kept as .png
    """
    if not file_path.is_file():
        return file_path
    try:
        raw = file_path.read_bytes()
    except Exception:
        return file_path
    real_ext = detect_real_image_ext(raw)
    if not real_ext:
        return file_path
    cur_ext = file_path.suffix.lower()
    if real_ext == ".webp":
        if preserve_webp:
            if cur_ext != ".webp":
                target = file_path.with_suffix(".webp")
                file_path.replace(target)
                return target
            return file_path
        try:
            from PIL import Image
            import io

            with Image.open(io.BytesIO(raw)) as im:
                target = file_path.with_suffix(".png")
                im.save(target, format="PNG")
            if target != file_path and file_path.exists():
                file_path.unlink(missing_ok=True)
            return target
        except Exception:
            return file_path
    if real_ext == ".jpg" and cur_ext not in (".jpg", ".jpeg"):
        target = file_path.with_suffix(".jpg")
        try:
            file_path.replace(target)
            return target
        except Exception:
            return file_path
    if real_ext == ".png" and cur_ext != ".png":
        target = file_path.with_suffix(".png")
        try:
            file_path.replace(target)
            return target
        except Exception:
            return file_path
    return file_path


def save_uploaded_file(project_id: str, subdir: str, filename: str, content: bytes) -> tuple[Path, str]:
    pdir = get_project_dir(project_id) / subdir
    pdir.mkdir(parents=True, exist_ok=True)
    ext = Path(filename).suffix or ".bin"
    if subdir in ("assets", "frames"):
        real_ext = detect_real_image_ext(content)
        if real_ext == ".webp":
            try:
                from PIL import Image
                import io

                with Image.open(io.BytesIO(content)) as im:
                    buf = io.BytesIO()
                    im.save(buf, format="PNG")
                    content = buf.getvalue()
                ext = ".png"
            except Exception:
                ext = ".webp"
        elif real_ext in (".png", ".jpg", ".gif", ".bmp"):
            ext = real_ext
    out_path = pdir / f"{uuid.uuid4().hex[:10]}_{sanitize_filename(Path(filename).stem)}{ext}"
    out_path.write_bytes(content)
    return out_path, to_media_url(out_path)


def probe_video_frame_info(video_path: Path) -> tuple[float, float]:
    """Return (fps, duration_sec) parsed quickly from ffmpeg -i stderr."""
    res = subprocess.run(
        [FFMPEG_BIN, "-i", str(video_path)],
        capture_output=True,
        text=True,
        **subprocess_no_window_kwargs(),
    )
    stderr = res.stderr or ""
    fps = 24.0
    m_fps = re.search(r"(\d+(?:\.\d+)?)\s*fps", stderr)
    if m_fps:
        try:
            cand = float(m_fps.group(1))
            if 1.0 <= cand <= 120.0:
                fps = cand
        except ValueError:
            pass
    dur = 0.0
    m_dur = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", stderr)
    if m_dur:
        try:
            dur = int(m_dur.group(1)) * 3600 + int(m_dur.group(2)) * 60 + float(m_dur.group(3))
        except ValueError:
            pass
    return fps, dur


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
        "-sws_flags",
        "lanczos+full_chroma_int+accurate_rnd",
        "-pix_fmt",
        "rgb24",
        "-c:v",
        "png",
        "-compression_level",
        "3",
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


def extract_video_frame_bytes(
    video_path: Path,
    timestamp_sec: float,
    enhance: bool = True,
) -> tuple[bytes, float, float, float]:
    """Decode an exact lossless RGB24 PNG frame directly from the source MP4 via FFmpeg.
    When `enhance=True`, applies AMD FidelityFX CAS + 2x Lanczos upscaling for <=720p videos
    so still captures match or exceed browser/RTX Video Super Resolution playback sharpness.
    """
    fps, dur = probe_video_frame_info(video_path)
    max_ts = max(0.0, dur - (1.0 / max(fps, 1.0))) if dur > 0 else max(0.0, float(timestamp_sec))
    ts = max(0.0, min(float(timestamp_sec), max_ts)) if dur > 0 else max(0.0, float(timestamp_sec))

    vf_chain = (
        "scale='if(lte(max(iw,ih),1440),iw*2,iw)':'if(lte(max(iw,ih),1440),ih*2,ih)':flags=lanczos,"
        "cas=strength=0.75,unsharp=3:3:0.35:3:3:0.0"
        if enhance
        else None
    )

    def _run_at(seek_sec: float, use_vf: bool = True) -> bytes:
        cmd = [
            FFMPEG_BIN,
            "-y",
            "-ss",
            f"{seek_sec:.4f}",
            "-i",
            str(video_path),
            "-frames:v",
            "1",
            "-sws_flags",
            "lanczos+full_chroma_int+accurate_rnd",
        ]
        if use_vf and vf_chain:
            cmd.extend(["-vf", vf_chain])
        cmd.extend([
            "-pix_fmt",
            "rgb24",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "-compression_level",
            "3",
            "pipe:1",
        ])
        proc = subprocess.run(cmd, capture_output=True, **subprocess_no_window_kwargs())
        return proc.stdout if proc.returncode == 0 else b""

    png_bytes = _run_at(ts, use_vf=True)
    if not png_bytes and vf_chain:
        # Fallback without CAS/scale if an older ffmpeg build lacks cas filter
        png_bytes = _run_at(ts, use_vf=False)
    if not png_bytes and ts > 0.08:
        ts = max(0.0, ts - 0.12)
        png_bytes = _run_at(ts, use_vf=True) or _run_at(ts, use_vf=False)
    if not png_bytes:
        ts = 0.0
        png_bytes = _run_at(0.0, use_vf=True) or _run_at(0.0, use_vf=False)
    if not png_bytes:
        raise RuntimeError("FFmpeg 解码原视频帧失败")
    return png_bytes, ts, fps, dur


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
    skip_zip: bool = False,
    project_name: str = "",
    zip_only: bool = False,
    target_zip_path: str | None = None,
) -> dict:
    """
    导出按集/场/镜规范命名的片段包：
    - 文件夹模式 (skip_zip=True, target_dir set): 直接将 MP4 与台本写入 target_dir/{剧名}_EPxx_{集名}/
    - ZIP 模式 (zip_only=True): 将 ZIP 直接写入 target_zip_path 或 target_dir/{剧名}_EPxx_{集名}.zip
    """
    export_dir = get_project_dir(project_id) / "exports"
    export_dir.mkdir(parents=True, exist_ok=True)
    ep_prefix = f"EP{episode_number:02d}"
    safe_proj = sanitize_filename(project_name)
    safe_ep_title = sanitize_filename(episode_title) or f"第{episode_number}集"
    bundle_stem = f"{safe_proj}_{ep_prefix}_{safe_ep_title}" if safe_proj else f"{ep_prefix}_{safe_ep_title}"
    stamp = uuid.uuid4().hex[:6]

    local_zip_target: Path | None = None
    if target_zip_path:
        local_zip_target = Path(target_zip_path)
        local_zip_target.parent.mkdir(parents=True, exist_ok=True)
    elif zip_only and target_dir:
        td = Path(target_dir)
        td.mkdir(parents=True, exist_ok=True)
        cand = td / f"{bundle_stem}.zip"
        if cand.exists():
            n = 1
            while (td / f"{bundle_stem}（{n}）.zip").exists():
                n += 1
            cand = td / f"{bundle_stem}（{n}）.zip"
        local_zip_target = cand

    zip_path = local_zip_target if local_zip_target else (export_dir / f"{bundle_stem}_{stamp}.zip")
    local_out_dir = Path(target_dir) / bundle_stem if (target_dir and not zip_only) else None
    if local_out_dir:
        local_out_dir.mkdir(parents=True, exist_ok=True)

    manifest_rows = []
    exported_files = []
    used_clip_names: set[str] = set()
    used_audio_names: set[str] = set()

    def _unique_name(stem: str, ext: str, used: set[str]) -> str:
        clean = sanitize_filename(stem) or "clip"
        cand = f"{clean}{ext}"
        if cand not in used:
            used.add(cand)
            return cand
        n = 2
        while f"{clean}_{n}{ext}" in used:
            n += 1
        final_name = f"{clean}_{n}{ext}"
        used.add(final_name)
        return final_name

    zf = None if (skip_zip and local_out_dir) else zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED)
    try:
        for idx, item in enumerate(items, start=1):
            mpath = Path(item["media_path"]) if item.get("media_path") else None
            if not mpath or not mpath.exists():
                continue
            ext = mpath.suffix or ".mp4"
            ver = int(item.get("version_number") or 1)
            raw_label = item.get("label") or f"{episode_number}-{idx}"
            clip_filename = _unique_name(raw_label, ext, used_clip_names)
            arc_name = f"clips/{clip_filename}"
            if zf is not None:
                zf.write(mpath, arcname=arc_name)
            exported_files.append(arc_name)

            if local_out_dir:
                shutil.copy2(mpath, local_out_dir / clip_filename)

            audio_arc = ""
            if include_audio and item.get("audio_path"):
                apath = Path(item["audio_path"])
                if apath.exists():
                    audio_filename = _unique_name(f"{raw_label}_配音", apath.suffix or ".wav", used_audio_names)
                    audio_arc = f"audio/{audio_filename}"
                    if zf is not None:
                        zf.write(apath, arcname=audio_arc)
                    if local_out_dir:
                        shutil.copy2(apath, local_out_dir / audio_filename)

            manifest_rows.append(
                {
                    "序号": idx,
                    "集数": ep_prefix,
                    "场次": item.get("scene_title", ""),
                    "视频文件": clip_filename if local_out_dir else arc_name,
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
            json_bytes = json.dumps(manifest_rows, ensure_ascii=False, indent=2).encode("utf-8")
            if zf is not None:
                zf.writestr(f"{ep_prefix}_分镜台本表.csv", csv_bytes)
                zf.writestr(f"{ep_prefix}_分镜台本表.json", json_bytes)
            if local_out_dir:
                (local_out_dir / f"{ep_prefix}_分镜台本表.csv").write_bytes(csv_bytes)
                (local_out_dir / f"{ep_prefix}_分镜台本表.json").write_bytes(json_bytes)
    finally:
        if zf is not None:
            zf.close()

    return {
        "zip_path": str(zip_path) if zf is not None else "",
        "zip_url": to_media_url(zip_path) if (zf is not None and not local_zip_target) else "",
        "zip_name": local_zip_target.name if local_zip_target else f"{bundle_stem}.zip",
        "local_file": str(local_zip_target) if local_zip_target else None,
        "local_folder": str(local_zip_target.parent) if local_zip_target else (str(local_out_dir) if local_out_dir else None),
        "clip_count": len(exported_files),
        "files": exported_files,
    }


def compress_video_for_preview(video_path: Path, out_path: Path, short_side: int = 480) -> Path:
    """
    Transcode a video clip to a compact 480P H.264 MP4 (faststart, clear dialogue audio)
    tailored for fast uploading to Gemini / AI Studio without upload timeouts.
    """
    if not video_path.is_file():
        raise ValueError("视频文件不存在")
    side = max(240, min(1080, int(short_side or 480)))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_name(f".tmp_{uuid.uuid4().hex[:8]}_{out_path.name}")
    vf = (
        f"scale='if(gt(iw,ih),-2,trunc(min(iw,{side})/2)*2)':"
        f"'if(gt(iw,ih),trunc(min(ih,{side})/2)*2,-2)'"
    )
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-i",
        str(video_path),
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-vf",
        vf,
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "28",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
        "-ac",
        "1",
        str(tmp_path),
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=180,
        **subprocess_no_window_kwargs(),
    )
    if res.returncode != 0 or not tmp_path.is_file() or tmp_path.stat().st_size < 1024:
        tmp_path.unlink(missing_ok=True)
        err_tail = (res.stderr or "").strip()[-320:]
        raise RuntimeError(f"视频压缩失败：{err_tail or 'FFmpeg 转码异常'}")
    tmp_path.replace(out_path)
    return out_path
