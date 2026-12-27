"""
资产库 Excel (.xlsx) 原图无损导出与导入服务：
- 导出：3 个工作表（人物资产 / 场景资产 / 道具资产），适配飞书资产审核表结构；
  每张图片通过 xlsxwriter `embed_image` 以 100% 无损原始字节内嵌单元格，
  并在每张图正上方明确标注「人物/场景/道具出现集数：XXXX｜资产名称」（也支持单行多维表版）。
- 导入：完整解析 3 种 Excel 图片存储协议：
  1. Excel 365 / xlsxwriter 原生单元格内嵌图 (xl/metadata.xml + xl/richData/*)
  2. WPS 表格单元格内嵌图 (=DISPIMG("ID_...", 1) + xl/cellimages.xml)
  3. 传统浮动锚定图 / 飞书导出图 (xl/drawings/drawing*.xml)
  直接读取 xl/media/* 无损原始字节，零重压缩、零缩放。
"""

from __future__ import annotations

import io
import posixpath
import re
import uuid
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import openpyxl
import xlsxwriter
from PIL import Image

from ..config import DATA_DIR, EXPORTS_DIR, get_project_dir, to_media_url
from ..database import dumps, loads, now_iso
from .media_service import (
    ensure_asset_baseline_version,
    extract_character_base_name,
    sanitize_filename,
    sync_asset_references,
)


def _extract_scene_entity_key(raw_name: str) -> str:
    raw = (raw_name or "").strip()
    if not raw:
        return ""
    stripped = re.sub(
        r"^(?:(?:反打|正打|对视|背面|左侧?|右侧?|前|后|内|外|远景|近景|特写|俯拍|仰拍|全景|中景)[\s_\-·]*)?场景[_\-\s·]+",
        "",
        raw,
    )
    stripped = re.sub(r"^第[\d+\-,、~～]+集[_\-\s·]+", "", stripped)
    base = re.split(r"[_\-·（(\s]+", stripped, maxsplit=1)[0].strip() or stripped
    return base.lower()


def _extract_scene_display_name(raw_name: str) -> str:
    raw = (raw_name or "").strip()
    stripped = re.sub(
        r"^(?:(?:反打|正打|对视|背面|左侧?|右侧?|前|后|内|外|远景|近景|特写|俯拍|仰拍|全景|中景)[\s_\-·]*)?场景[_\-\s·]+",
        "",
        raw,
    )
    stripped = re.sub(r"^第[\d+\-,、~～]+集[_\-\s·]+", "", stripped)
    return stripped.strip() or raw


def _extract_prop_entity_key(raw_name: str) -> str:
    raw = (raw_name or "").strip()
    if not raw:
        return ""
    stripped = re.sub(r"^道具[_\-\s·]+", "", raw)
    stripped = re.sub(r"^第[\d+\-,、~～]+集[_\-\s·]+", "", stripped)
    base = re.split(r"[_\-·（(\s]+", stripped, maxsplit=1)[0].strip() or stripped
    return base.lower()


def _extract_prop_display_name(raw_name: str) -> str:
    raw = (raw_name or "").strip()
    stripped = re.sub(r"^道具[_\-\s·]+", "", raw)
    stripped = re.sub(r"[_\-\s·]+第[\d+\-,、~～]+集$", "", stripped)
    stripped = re.sub(r"^第[\d+\-,、~～]+集[_\-\s·]+", "", stripped)
    return stripped.strip() or raw


def _format_ep_list_cn(ep_tags: list[int]) -> str:
    nums = sorted({int(x) for x in (ep_tags or []) if isinstance(x, (int, float)) or str(x).isdigit()})
    if not nums:
        return ""
    return "、".join(str(n) for n in nums)


def _format_ep_range_cn(ep_tags: list[int]) -> str:
    nums = sorted({int(x) for x in (ep_tags or []) if isinstance(x, (int, float)) or str(x).isdigit()})
    if not nums:
        return "全剧"
    parts: list[str] = []
    start = prev = nums[0]
    for n in nums[1:]:
        if n == prev + 1:
            prev = n
        else:
            parts.append(f"{start}" if start == prev else f"{start}-{prev}")
            start = prev = n
    parts.append(f"{start}" if start == prev else f"{start}-{prev}")
    return f"第{'+'.join(parts)}集"


def _build_asset_cell_caption(name: str, ep_tags: list[int]) -> str:
    """Return a clean single caption without duplicating episode info already inside the asset name."""
    clean = (name or "").strip()
    if re.search(r"第[\d+\-,、~～\s]+集", clean):
        return clean
    if ep_tags:
        ep_label = _format_ep_range_cn(ep_tags)
        return f"{clean}_{ep_label}" if clean else ep_label
    return clean


def _parse_episode_numbers_from_text(text: str) -> list[int]:
    """Parse episode numbers from formats like '第2-17+27+30集', '1、2、3、5', '第1集, 第3-5集'."""
    s = (text or "").strip()
    if not s:
        return []
    # Prefer the explicit '出现集数：...' clause if present
    m_clause = re.search(r"出现集数[：:]\s*([^\n｜|]+)", s)
    target = m_clause.group(1).strip() if m_clause else s
    if "全剧" in target:
        return []
    # Also support extracting from asset name '第2-17+27集' if no explicit clause
    m_name_ep = re.search(r"第([\d+\-,、~～\s]+)集", target)
    if m_name_ep:
        target = m_name_ep.group(1)

    nums: set[int] = set()
    for token in re.split(r"[、,，+\s;/]+", target):
        tok = token.strip().lstrip("第").rstrip("集")
        if not tok:
            continue
        m_rng = re.match(r"^(\d+)\s*[-~～到至]\s*(\d+)$", tok)
        if m_rng:
            a, b = int(m_rng.group(1)), int(m_rng.group(2))
            if 1 <= a <= 500 and 1 <= b <= 500:
                lo, hi = (a, b) if a <= b else (b, a)
                for n in range(lo, hi + 1):
                    nums.add(n)
        elif tok.isdigit():
            val = int(tok)
            if 1 <= val <= 500:
                nums.add(val)
    return sorted(nums)


def _resolve_asset_image_path(row: Any) -> Path | None:
    ip = row["image_path"]
    if ip:
        p = Path(ip)
        if p.is_file():
            return p
    url = row["image_url"]
    if url and isinstance(url, str) and url.startswith("/media/"):
        cand = DATA_DIR / Path(url[len("/media/"):].lstrip("/"))
        if cand.is_file():
            return cand
    return None


def _prepare_lossless_embed_bytes(src_path: Path) -> tuple[str, bytes]:
    """
    Return (filename, raw_bytes) guaranteed to be supported losslessly by Excel/xlsxwriter.
    PNG / JPEG / BMP are passed through byte-for-byte unmodified (100% lossless!).
    Only WebP/AVIF (unsupported by Excel) are losslessly converted to PNG.
    """
    raw = src_path.read_bytes()
    ext = src_path.suffix.lower()
    if ext in (".png", ".jpg", ".jpeg", ".bmp"):
        return src_path.name, raw
    # Convert webp or other exotic formats losslessly to PNG so Excel can display them
    with Image.open(io.BytesIO(raw)) as im:
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        return f"{src_path.stem}.png", buf.getvalue()


def _detect_scene_angle_slot(name: str, is_root: bool) -> int | None:
    """Map scene name to fixed columns: 0=主视图, 1=对视图(反打), 2=左视图, 3=右视图."""
    n = (name or "").strip()
    if re.search(r"反打|对视|背面|后视", n):
        return 1
    if re.search(r"左侧|左视|^左[\s_\-·]*场景", n):
        return 2
    if re.search(r"右侧|右视|^右[\s_\-·]*场景", n):
        return 3
    if is_root or re.search(r"正打|主视|^场景[_\-\s·]", n):
        return 0
    return None


def _detect_prop_angle_slot(name: str, is_root: bool) -> int | None:
    """Map prop name to fixed columns: 0=多维视图, 1=正面图, 2=背面图, 3=侧面图."""
    n = (name or "").strip()
    if re.search(r"正面", n):
        return 1
    if re.search(r"背面|反面", n):
        return 2
    if re.search(r"侧面|侧视", n):
        return 3
    if is_root or re.search(r"多维|三视", n):
        return 0
    return None


def _group_assets_by_entity(rows: list[Any], category: str) -> list[dict[str, Any]]:
    """Group character / scene / prop rows into entity rows (one logical entity per group)."""
    by_id = {r["id"]: r for r in rows}
    groups_map: dict[str, list[Any]] = defaultdict(list)
    order_keys: list[str] = []

    for r in rows:
        root = by_id.get(r["parent_id"]) if r["parent_id"] else r
        anchor = root or r
        if category == "character":
            key = extract_character_base_name(anchor["name"]) or anchor["id"]
        elif category == "scene":
            key = _extract_scene_entity_key(anchor["name"]) or anchor["id"]
        else:
            key = _extract_prop_entity_key(anchor["name"]) or anchor["id"]
        if key not in groups_map:
            order_keys.append(key)
        groups_map[key].append(r)

    result: list[dict[str, Any]] = []
    for key in order_keys:
        items = groups_map[key]
        # Primary items first (no parent_id), then sub-variants by created_at
        items.sort(key=lambda r: (1 if r["parent_id"] else 0, r["created_at"] or ""))
        merged_eps: set[int] = set()
        for it in items:
            for e in loads(it["episode_tags_json"], []):
                if isinstance(e, (int, float)) or str(e).isdigit():
                    merged_eps.add(int(e))

        first_name = items[0]["name"] or ""
        if category == "character":
            # Preserve original Chinese/mixed case for display
            stripped = re.sub(r"^(?:人物|角色|群像)[_\-\s·]+", "", first_name.strip())
            display = re.split(r"[_\-·（(\s]+", stripped, maxsplit=1)[0].strip() or first_name
        elif category == "scene":
            display = _extract_scene_display_name(first_name)
        else:
            display = _extract_prop_display_name(first_name)

        result.append(
            {
                "key": key,
                "display_name": display,
                "merged_eps": sorted(merged_eps),
                "items": items,
            }
        )
    return result


def export_assets_excel(
    conn,
    project_id: str,
    project_name: str,
    layout: str = "stacked",  # "stacked" (2-row: caption above + lossless image below) | "single_row" (1-row for Feishu Base)
    target_path: Path | None = None,
) -> dict[str, Any]:
    """Build a 3-sheet lossless-image .xlsx workbook matching the asset review table."""
    rows = conn.execute(
        """
        SELECT * FROM assets
        WHERE project_id = ? AND deleted_at IS NULL AND category IN ('character', 'scene', 'prop')
        ORDER BY parent_id IS NOT NULL ASC, created_at ASC, rowid ASC
        """,
        (project_id,),
    ).fetchall()

    chars = [r for r in rows if r["category"] == "character"]
    scenes = [r for r in rows if r["category"] == "scene"]
    props = [r for r in rows if r["category"] == "prop"]

    char_groups = _group_assets_by_entity(chars, "character")
    scene_groups = _group_assets_by_entity(scenes, "scene")
    prop_groups = _group_assets_by_entity(props, "prop")

    safe_proj = sanitize_filename(project_name or project_id)[:36]
    suffix = "单行多维表版" if layout == "single_row" else "资产审核总表"
    if target_path is not None:
        out_path = Path(target_path)
        out_path.parent.mkdir(parents=True, exist_ok=True)
    else:
        EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
        out_path = EXPORTS_DIR / f"{safe_proj}_{suffix}.xlsx"

    wb = xlsxwriter.Workbook(str(out_path))

    # Clean, low-saturation Morandi styling matching MK Studio aesthetics
    fmt_header = wb.add_format(
        {
            "bold": True,
            "font_name": "Microsoft YaHei",
            "font_size": 10.5,
            "font_color": "#1C2230",
            "bg_color": "#EAEEF5",
            "border": 1,
            "border_color": "#D4DCE8",
            "align": "center",
            "valign": "vcenter",
            "text_wrap": True,
        }
    )
    fmt_name = wb.add_format(
        {
            "bold": True,
            "font_name": "Microsoft YaHei",
            "font_size": 10.5,
            "font_color": "#1C2230",
            "bg_color": "#FFFFFF",
            "border": 1,
            "border_color": "#D4DCE8",
            "align": "center",
            "valign": "vcenter",
            "text_wrap": True,
        }
    )
    fmt_eps = wb.add_format(
        {
            "font_name": "Microsoft YaHei",
            "font_size": 9.5,
            "font_color": "#3B475C",
            "bg_color": "#FFFFFF",
            "border": 1,
            "border_color": "#D4DCE8",
            "align": "left",
            "valign": "vcenter",
            "text_wrap": True,
        }
    )
    fmt_caption = wb.add_format(
        {
            "bold": True,
            "font_name": "Microsoft YaHei",
            "font_size": 9,
            "font_color": "#3949AB",
            "bg_color": "#F3F6FC",
            "border": 1,
            "border_color": "#D4DCE8",
            "align": "left",
            "valign": "vcenter",
            "text_wrap": True,
        }
    )
    fmt_cell = wb.add_format(
        {
            "font_name": "Microsoft YaHei",
            "font_size": 9.5,
            "font_color": "#535F75",
            "bg_color": "#FFFFFF",
            "border": 1,
            "border_color": "#D4DCE8",
            "align": "center",
            "valign": "vcenter",
            "text_wrap": True,
        }
    )
    fmt_empty = wb.add_format(
        {
            "font_name": "Microsoft YaHei",
            "font_size": 9,
            "font_color": "#94A3B8",
            "bg_color": "#FAFBFC",
            "border": 1,
            "border_color": "#D4DCE8",
            "align": "center",
            "valign": "vcenter",
            "text_wrap": True,
        }
    )

    total_embedded_images = 0
    asset_cell_coords: dict[str, tuple[str, int, int]] = {}

    def _embed_cell(ws, r: int, c: int, img_path: Path | None, asset_id: str | None = None) -> bool:
        nonlocal total_embedded_images
        if not img_path or not img_path.is_file():
            ws.write(r, c, "待出图", fmt_empty)
            return False
        fname, raw_bytes = _prepare_lossless_embed_bytes(img_path)
        ws.embed_image(r, c, fname, {"image_data": io.BytesIO(raw_bytes), "cell_format": fmt_cell})
        total_embedded_images += 1
        if asset_id:
            asset_cell_coords[asset_id] = (ws.get_name(), r + 1, c + 1)
        return True

    # ==================== Sheet 1: 人物资产 ====================
    ws_char = wb.add_worksheet("人物资产")
    ws_char.freeze_panes(1, 2)
    max_char_slots = max([len(g["items"]) for g in char_groups] + [6])

    if layout == "single_row":
        char_headers = ["角色名", "出现集数", "人物大头"]
        for i in range(1, max_char_slots + 1):
            char_headers.append(f"人物三视图{i}·出现集数")
            char_headers.append(f"人物三视图{i}")
        char_headers.extend(["人脸侵权测试低风险截图", "人脸侵权测试-Gemini", "人脸侵权测试-GPT"])
        for col_idx, h in enumerate(char_headers):
            ws_char.write(0, col_idx, h, fmt_header)
        ws_char.set_row(0, 28)
        ws_char.set_column(0, 0, 18)
        ws_char.set_column(1, 1, 24)
        ws_char.set_column(2, 2, 22)
        for i in range(max_char_slots):
            ws_char.set_column(3 + i * 2, 3 + i * 2, 24)
            ws_char.set_column(4 + i * 2, 4 + i * 2, 30)
        tail_start = 3 + max_char_slots * 2
        ws_char.set_column(tail_start, tail_start + 2, 22)

        for row_i, grp in enumerate(char_groups, start=1):
            ws_char.set_row(row_i, 128)
            ws_char.write(row_i, 0, grp["display_name"], fmt_name)
            ws_char.write(row_i, 1, _format_ep_list_cn(grp["merged_eps"]), fmt_eps)
            ws_char.write(row_i, 2, "", fmt_empty)
            for s_idx in range(max_char_slots):
                c_txt = 3 + s_idx * 2
                c_img = 4 + s_idx * 2
                if s_idx < len(grp["items"]):
                    it = grp["items"][s_idx]
                    it_eps = loads(it["episode_tags_json"], [])
                    ws_char.write(row_i, c_txt, _build_asset_cell_caption(it["name"], it_eps), fmt_eps)
                    _embed_cell(ws_char, row_i, c_img, _resolve_asset_image_path(it), it["id"])
                else:
                    ws_char.write(row_i, c_txt, "", fmt_empty)
                    ws_char.write(row_i, c_img, "", fmt_empty)
            for t_i in range(3):
                ws_char.write(row_i, tail_start + t_i, "", fmt_empty)
    else:
        # Stacked 2-row-per-entity layout: top caption shows 人物出现集数：XXXX, bottom cell embeds lossless original
        char_headers = ["角色名", "出现集数", "人物大头"]
        for i in range(1, max_char_slots + 1):
            char_headers.append(f"人物三视图{i}")
        char_headers.extend(["人脸侵权测试低风险截图", "人脸侵权测试-Gemini", "人脸侵权测试-GPT"])
        for col_idx, h in enumerate(char_headers):
            ws_char.write(0, col_idx, h, fmt_header)
        ws_char.set_row(0, 28)
        ws_char.set_column(0, 0, 18)
        ws_char.set_column(1, 1, 24)
        ws_char.set_column(2, 2, 22)
        ws_char.set_column(3, 3 + max_char_slots - 1, 36)
        tail_start = 3 + max_char_slots
        ws_char.set_column(tail_start, tail_start + 2, 22)

        cur_row = 1
        for grp in char_groups:
            r_cap = cur_row
            r_img = cur_row + 1
            ws_char.set_row(r_cap, 32)
            ws_char.set_row(r_img, 128)
            ws_char.merge_range(r_cap, 0, r_img, 0, grp["display_name"], fmt_name)
            ws_char.merge_range(r_cap, 1, r_img, 1, _format_ep_list_cn(grp["merged_eps"]), fmt_eps)
            ws_char.merge_range(r_cap, 2, r_img, 2, "", fmt_empty)

            for s_idx in range(max_char_slots):
                c = 3 + s_idx
                if s_idx < len(grp["items"]):
                    it = grp["items"][s_idx]
                    it_eps = loads(it["episode_tags_json"], [])
                    ws_char.write(r_cap, c, _build_asset_cell_caption(it["name"], it_eps), fmt_caption)
                    _embed_cell(ws_char, r_img, c, _resolve_asset_image_path(it), it["id"])
                else:
                    ws_char.write(r_cap, c, "", fmt_empty)
                    ws_char.write(r_img, c, "", fmt_empty)
            for t_i in range(3):
                ws_char.merge_range(r_cap, tail_start + t_i, r_img, tail_start + t_i, "", fmt_empty)
            cur_row += 2

    # ==================== Sheet 2: 场景资产 ====================
    ws_scene = wb.add_worksheet("场景资产")
    ws_scene.freeze_panes(1, 2)

    # Slot-allocate scenes: [主视图, 对视图, 左视图, 右视图, 补充视角1, 补充视角2...]
    scene_slot_rows: list[tuple[dict[str, Any], list[Any | None]]] = []
    max_scene_slots = 6
    for grp in scene_groups:
        slots: list[Any | None] = [None, None, None, None]
        extras: list[Any] = []
        for idx_it, it in enumerate(grp["items"]):
            preferred = _detect_scene_angle_slot(it["name"], idx_it == 0 and not it["parent_id"])
            if preferred is not None and slots[preferred] is None:
                slots[preferred] = it
            else:
                extras.append(it)
        # Fill any remaining empty primary slots if needed? No — keep exact semantic slot (主/对/左/右), put extras after slot 4
        combined = slots + extras
        max_scene_slots = max(max_scene_slots, len(combined))
        scene_slot_rows.append((grp, combined))

    scene_base_names = ["主视图（必要）", "对视图（必要）", "左视图（必要）", "右视图（必要）"]
    scene_slot_titles = [
        scene_base_names[i] if i < 4 else f"补充视角{i - 3}" for i in range(max_scene_slots)
    ]

    if layout == "single_row":
        scene_headers = ["场景名称", "出现集数"]
        for t in scene_slot_titles:
            scene_headers.append(f"{t}·出现集数")
            scene_headers.append(t)
        scene_headers.extend(["审核", "初审意见", "二审意见"])
        for col_idx, h in enumerate(scene_headers):
            ws_scene.write(0, col_idx, h, fmt_header)
        ws_scene.set_row(0, 28)
        ws_scene.set_column(0, 0, 24)
        ws_scene.set_column(1, 1, 22)
        for i in range(max_scene_slots):
            ws_scene.set_column(2 + i * 2, 2 + i * 2, 24)
            ws_scene.set_column(3 + i * 2, 3 + i * 2, 32)
        tail_start = 2 + max_scene_slots * 2
        ws_scene.set_column(tail_start, tail_start + 2, 18)

        for row_i, (grp, slots) in enumerate(scene_slot_rows, start=1):
            ws_scene.set_row(row_i, 128)
            ws_scene.write(row_i, 0, grp["display_name"], fmt_name)
            ws_scene.write(row_i, 1, _format_ep_list_cn(grp["merged_eps"]), fmt_eps)
            for s_idx in range(max_scene_slots):
                c_txt = 2 + s_idx * 2
                c_img = 3 + s_idx * 2
                it = slots[s_idx] if s_idx < len(slots) else None
                if it is not None:
                    it_eps = loads(it["episode_tags_json"], [])
                    ws_scene.write(row_i, c_txt, _build_asset_cell_caption(it["name"], it_eps), fmt_eps)
                    _embed_cell(ws_scene, row_i, c_img, _resolve_asset_image_path(it), it["id"])
                else:
                    ws_scene.write(row_i, c_txt, "", fmt_empty)
                    ws_scene.write(row_i, c_img, "", fmt_empty)
            for t_i in range(3):
                ws_scene.write(row_i, tail_start + t_i, "", fmt_empty)
    else:
        scene_headers = ["场景名称", "出现集数", *scene_slot_titles, "审核", "初审意见", "二审意见"]
        for col_idx, h in enumerate(scene_headers):
            ws_scene.write(0, col_idx, h, fmt_header)
        ws_scene.set_row(0, 28)
        ws_scene.set_column(0, 0, 24)
        ws_scene.set_column(1, 1, 22)
        ws_scene.set_column(2, 2 + max_scene_slots - 1, 36)
        tail_start = 2 + max_scene_slots
        ws_scene.set_column(tail_start, tail_start + 2, 18)

        cur_row = 1
        for grp, slots in scene_slot_rows:
            r_cap = cur_row
            r_img = cur_row + 1
            ws_scene.set_row(r_cap, 32)
            ws_scene.set_row(r_img, 128)
            ws_scene.merge_range(r_cap, 0, r_img, 0, grp["display_name"], fmt_name)
            ws_scene.merge_range(r_cap, 1, r_img, 1, _format_ep_list_cn(grp["merged_eps"]), fmt_eps)
            for s_idx in range(max_scene_slots):
                c = 2 + s_idx
                it = slots[s_idx] if s_idx < len(slots) else None
                if it is not None:
                    it_eps = loads(it["episode_tags_json"], [])
                    ws_scene.write(r_cap, c, _build_asset_cell_caption(it["name"], it_eps), fmt_caption)
                    _embed_cell(ws_scene, r_img, c, _resolve_asset_image_path(it), it["id"])
                else:
                    ws_scene.write(r_cap, c, "", fmt_empty)
                    ws_scene.write(r_img, c, "", fmt_empty)
            for t_i in range(3):
                ws_scene.merge_range(r_cap, tail_start + t_i, r_img, tail_start + t_i, "", fmt_empty)
            cur_row += 2

    # ==================== Sheet 3: 道具资产 ====================
    ws_prop = wb.add_worksheet("道具资产")
    ws_prop.freeze_panes(1, 2)

    prop_slot_rows: list[tuple[dict[str, Any], list[Any | None]]] = []
    max_prop_slots = 4
    for grp in prop_groups:
        slots: list[Any | None] = [None, None, None, None]
        extras: list[Any] = []
        for idx_it, it in enumerate(grp["items"]):
            preferred = _detect_prop_angle_slot(it["name"], idx_it == 0 and not it["parent_id"])
            if preferred is not None and slots[preferred] is None:
                slots[preferred] = it
            else:
                # Fill first open slot for sequential prop variants
                placed = False
                for k in range(4):
                    if slots[k] is None:
                        slots[k] = it
                        placed = True
                        break
                if not placed:
                    extras.append(it)
        combined = slots + extras
        max_prop_slots = max(max_prop_slots, len(combined))
        prop_slot_rows.append((grp, combined))

    prop_base_names = ["多维视图", "参考图正面图", "参考图背面图", "参考侧面图"]
    prop_slot_titles = [
        prop_base_names[i] if i < 4 else f"补充图{i - 3}" for i in range(max_prop_slots)
    ]

    if layout == "single_row":
        prop_headers = ["道具名称", "出现集数"]
        for t in prop_slot_titles:
            prop_headers.append(f"{t}·出现集数")
            prop_headers.append(t)
        prop_headers.extend(["审核", "初审意见"])
        for col_idx, h in enumerate(prop_headers):
            ws_prop.write(0, col_idx, h, fmt_header)
        ws_prop.set_row(0, 28)
        ws_prop.set_column(0, 0, 24)
        ws_prop.set_column(1, 1, 22)
        for i in range(max_prop_slots):
            ws_prop.set_column(2 + i * 2, 2 + i * 2, 24)
            ws_prop.set_column(3 + i * 2, 3 + i * 2, 30)
        tail_start = 2 + max_prop_slots * 2
        ws_prop.set_column(tail_start, tail_start + 1, 18)

        for row_i, (grp, slots) in enumerate(prop_slot_rows, start=1):
            ws_prop.set_row(row_i, 128)
            ws_prop.write(row_i, 0, grp["display_name"], fmt_name)
            ws_prop.write(row_i, 1, _format_ep_list_cn(grp["merged_eps"]), fmt_eps)
            for s_idx in range(max_prop_slots):
                c_txt = 2 + s_idx * 2
                c_img = 3 + s_idx * 2
                it = slots[s_idx] if s_idx < len(slots) else None
                if it is not None:
                    it_eps = loads(it["episode_tags_json"], [])
                    ws_prop.write(row_i, c_txt, _build_asset_cell_caption(it["name"], it_eps), fmt_eps)
                    _embed_cell(ws_prop, row_i, c_img, _resolve_asset_image_path(it), it["id"])
                else:
                    ws_prop.write(row_i, c_txt, "", fmt_empty)
                    ws_prop.write(row_i, c_img, "", fmt_empty)
            for t_i in range(2):
                ws_prop.write(row_i, tail_start + t_i, "", fmt_empty)
    else:
        prop_headers = ["道具名称", "出现集数", *prop_slot_titles, "审核", "初审意见"]
        for col_idx, h in enumerate(prop_headers):
            ws_prop.write(0, col_idx, h, fmt_header)
        ws_prop.set_row(0, 28)
        ws_prop.set_column(0, 0, 24)
        ws_prop.set_column(1, 1, 22)
        ws_prop.set_column(2, 2 + max_prop_slots - 1, 36)
        tail_start = 2 + max_prop_slots
        ws_prop.set_column(tail_start, tail_start + 1, 18)

        cur_row = 1
        for grp, slots in prop_slot_rows:
            r_cap = cur_row
            r_img = cur_row + 1
            ws_prop.set_row(r_cap, 32)
            ws_prop.set_row(r_img, 128)
            ws_prop.merge_range(r_cap, 0, r_img, 0, grp["display_name"], fmt_name)
            ws_prop.merge_range(r_cap, 1, r_img, 1, _format_ep_list_cn(grp["merged_eps"]), fmt_eps)
            for s_idx in range(max_prop_slots):
                c = 2 + s_idx
                it = slots[s_idx] if s_idx < len(slots) else None
                if it is not None:
                    it_eps = loads(it["episode_tags_json"], [])
                    ws_prop.write(r_cap, c, _build_asset_cell_caption(it["name"], it_eps), fmt_caption)
                    _embed_cell(ws_prop, r_img, c, _resolve_asset_image_path(it), it["id"])
                else:
                    ws_prop.write(r_cap, c, "", fmt_empty)
                    ws_prop.write(r_img, c, "", fmt_empty)
            for t_i in range(2):
                ws_prop.merge_range(r_cap, tail_start + t_i, r_img, tail_start + t_i, "", fmt_empty)
            cur_row += 2

    # ==================== Hidden Sheet: _mk_meta (100% lossless MK Studio roundtrip) ====================
    ws_meta = wb.add_worksheet("_mk_meta")
    ws_meta.hide()
    meta_headers = [
        "asset_id",
        "category",
        "parent_id",
        "name",
        "role_type",
        "description",
        "prompt",
        "episode_tags_json",
        "status",
        "sheet_name",
        "img_row",
        "img_col",
    ]
    for ci, h in enumerate(meta_headers):
        ws_meta.write(0, ci, h)
    # Preserve exact Assets Library visual order (already ordered by parent_id IS NOT NULL ASC, created_at ASC, rowid ASC)
    # Do NOT sort by random asset_id!
    for mi, r in enumerate(rows, start=1):
        coord = asset_cell_coords.get(r["id"])
        ws_meta.write(mi, 0, r["id"] or "")
        ws_meta.write(mi, 1, r["category"] or "")
        ws_meta.write(mi, 2, r["parent_id"] or "")
        ws_meta.write(mi, 3, r["name"] or "")
        ws_meta.write(mi, 4, r["role_type"] or "")
        ws_meta.write(mi, 5, (r["description"] or "").replace("\r\n", "\n").replace("\r", "\n")[:32000])
        ws_meta.write(mi, 6, (r["prompt"] or "").replace("\r\n", "\n").replace("\r", "\n")[:32000])
        ws_meta.write(mi, 7, r["episode_tags_json"] or "[]")
        ws_meta.write(mi, 8, r["status"] or "pending")
        ws_meta.write(mi, 9, coord[0] if coord else "")
        ws_meta.write(mi, 10, coord[1] if coord else "")
        ws_meta.write(mi, 11, coord[2] if coord else "")

    wb.close()

    return {
        "file_path": str(out_path),
        "file_url": to_media_url(out_path) if str(out_path).startswith(str(DATA_DIR)) else None,
        "filename": out_path.name,
        "layout": layout,
        "counts": {
            "character_groups": len(char_groups),
            "scene_groups": len(scene_groups),
            "prop_groups": len(prop_groups),
            "embedded_images": total_embedded_images,
        },
    }


# ==================== Universal Lossless .xlsx Image Extractor ====================


def _norm_zip_member(zf: zipfile.ZipFile, target: str) -> str | None:
    """Resolve zip member paths with or without leading slash."""
    clean = target.lstrip("/")
    names = set(zf.namelist())
    if clean in names:
        return clean
    if f"/{clean}" in names:
        return f"/{clean}"
    return None


def _parse_cell_ref(ref: str) -> tuple[int, int] | None:
    """Convert 'C4' -> (4, 3) (1-based row, 1-based col)."""
    m = re.match(r"^([A-Za-z]+)(\d+)$", (ref or "").strip())
    if not m:
        return None
    col_str, row_str = m.group(1).upper(), m.group(2)
    col = 0
    for ch in col_str:
        col = col * 26 + (ord(ch) - ord("A") + 1)
    return int(row_str), col


def _extract_all_xlsx_cell_images(xlsx_bytes: bytes) -> dict[str, dict[tuple[int, int], tuple[str, bytes]]]:
    """
    Extract ALL lossless raw image bytes keyed by:
        { sheet_name: { (row_1based, col_1based): (ext, raw_bytes) } }
    Supports:
    1) Excel 365 / xlsxwriter richData in-cell images (vm attribute -> metadata -> rdrichvalue -> richValueRel -> media)
    2) WPS Office DISPIMG in-cell images (=DISPIMG("ID_...", 1) -> xl/cellimages.xml -> media)
    3) Classic floating/anchored drawing images (xl/drawings/drawingN.xml -> media)
    """
    result: dict[str, dict[tuple[int, int], tuple[str, bytes]]] = defaultdict(dict)

    with zipfile.ZipFile(io.BytesIO(xlsx_bytes)) as zf:
        # 1. Build sheet_name -> sheet_xml_path mapping from workbook.xml + workbook.xml.rels
        wb_xml_name = _norm_zip_member(zf, "xl/workbook.xml")
        wb_rels_name = _norm_zip_member(zf, "xl/_rels/workbook.xml.rels")
        if not wb_xml_name or not wb_rels_name:
            return result

        wb_rels: dict[str, str] = {}
        rels_root = ET.fromstring(zf.read(wb_rels_name))
        for rel in rels_root:
            rid = rel.attrib.get("Id")
            tgt = rel.attrib.get("Target", "")
            if rid and tgt:
                wb_rels[rid] = posixpath.normpath(posixpath.join("xl", tgt.lstrip("/")))

        sheet_entries: list[tuple[str, str]] = []
        wb_root = ET.fromstring(zf.read(wb_xml_name))
        for el in wb_root.iter():
            if el.tag.endswith("}sheet") or el.tag == "sheet":
                sname = el.attrib.get("name", "")
                rid = None
                for k, v in el.attrib.items():
                    if k.endswith("}id") or k == "r:id":
                        rid = v
                        break
                if sname and rid and rid in wb_rels:
                    sheet_entries.append((sname, wb_rels[rid]))

        # 2. Build richData vm_1based -> media_zip_path mapping (Excel 365 / xlsxwriter embed_image)
        vm_to_media: dict[int, str] = {}
        meta_name = _norm_zip_member(zf, "xl/metadata.xml")
        rv_name = _norm_zip_member(zf, "xl/richData/rdrichvalue.xml")
        rv_rel_name = _norm_zip_member(zf, "xl/richData/richValueRel.xml")
        rv_rels_name = _norm_zip_member(zf, "xl/richData/_rels/richValueRel.xml.rels")
        if meta_name and rv_name and rv_rel_name and rv_rels_name:
            try:
                # rId -> media path
                rid_to_media: dict[str, str] = {}
                r_root = ET.fromstring(zf.read(rv_rels_name))
                for rel in r_root:
                    rid = rel.attrib.get("Id")
                    tgt = rel.attrib.get("Target", "")
                    if rid and tgt:
                        rid_to_media[rid] = posixpath.normpath(posixpath.join("xl/richData", tgt))

                # rel_index (0-based) -> media path
                rel_idx_to_media: list[str] = []
                rel_list_root = ET.fromstring(zf.read(rv_rel_name))
                for rel in rel_list_root:
                    if rel.tag.endswith("}rel") or rel.tag == "rel":
                        rid = next((v for k, v in rel.attrib.items() if k.endswith("}id") or k == "r:id"), "")
                        rel_idx_to_media.append(rid_to_media.get(rid, ""))

                # rv_index (0-based) -> rel_index (first <v> inside <rv>)
                rv_idx_to_rel_idx: list[int | None] = []
                rv_root = ET.fromstring(zf.read(rv_name))
                for rv in rv_root:
                    if rv.tag.endswith("}rv") or rv.tag == "rv":
                        first_v = next((c.text for c in rv if c.tag.endswith("}v") or c.tag == "v"), None)
                        rv_idx_to_rel_idx.append(int(first_v) if first_v is not None and first_v.isdigit() else None)

                # futureMetadata bk index -> rv_index
                meta_root = ET.fromstring(zf.read(meta_name))
                future_rv_indices: list[int | None] = []
                for fm in meta_root.iter():
                    if fm.tag.endswith("}futureMetadata") or fm.tag == "futureMetadata":
                        for bk in fm:
                            if bk.tag.endswith("}bk") or bk.tag == "bk":
                                rvb_i = None
                                for sub in bk.iter():
                                    if sub.tag.endswith("}rvb") or sub.tag == "rvb":
                                        iv = sub.attrib.get("i")
                                        if iv is not None and iv.isdigit():
                                            rvb_i = int(iv)
                                future_rv_indices.append(rvb_i)

                # valueMetadata bk (1-based vm) -> rc v -> future_rv_indices -> media
                for vm_block in meta_root.iter():
                    if vm_block.tag.endswith("}valueMetadata") or vm_block.tag == "valueMetadata":
                        vm_num = 0
                        for bk in vm_block:
                            if bk.tag.endswith("}bk") or bk.tag == "bk":
                                vm_num += 1
                                for rc in bk:
                                    if rc.tag.endswith("}rc") or rc.tag == "rc":
                                        v_idx = rc.attrib.get("v")
                                        if v_idx is not None and v_idx.isdigit():
                                            fi = int(v_idx)
                                            rvi = future_rv_indices[fi] if fi < len(future_rv_indices) else fi
                                            if rvi is not None and rvi < len(rv_idx_to_rel_idx):
                                                reli = rv_idx_to_rel_idx[rvi]
                                                if reli is not None and reli < len(rel_idx_to_media):
                                                    mp = rel_idx_to_media[reli]
                                                    if mp:
                                                        vm_to_media[vm_num] = mp
            except Exception:
                pass

        # 3. Build WPS DISPIMG id -> media_zip_path mapping (xl/cellimages.xml)
        dispimg_to_media: dict[str, str] = {}
        ci_name = _norm_zip_member(zf, "xl/cellimages.xml")
        ci_rels_name = _norm_zip_member(zf, "xl/_rels/cellimages.xml.rels")
        if ci_name and ci_rels_name:
            try:
                ci_rels: dict[str, str] = {}
                for rel in ET.fromstring(zf.read(ci_rels_name)):
                    rid = rel.attrib.get("Id")
                    tgt = rel.attrib.get("Target", "")
                    if rid and tgt:
                        ci_rels[rid] = posixpath.normpath(posixpath.join("xl", tgt.lstrip("/")))
                ci_root = ET.fromstring(zf.read(ci_name))
                for pic in ci_root.iter():
                    if pic.tag.endswith("}pic") or pic.tag == "pic":
                        img_id = ""
                        embed_rid = ""
                        for sub in pic.iter():
                            if sub.tag.endswith("}cNvPr") or sub.tag == "cNvPr":
                                img_id = sub.attrib.get("name", "")
                            elif sub.tag.endswith("}blip") or sub.tag == "blip":
                                embed_rid = next(
                                    (v for k, v in sub.attrib.items() if k.endswith("}embed")),
                                    "",
                                )
                        if img_id and embed_rid and embed_rid in ci_rels:
                            dispimg_to_media[img_id] = ci_rels[embed_rid]
            except Exception:
                pass

        # 4. Walk each sheet for richData vm cells, WPS DISPIMG formulas, and drawing anchors
        for sname, spath in sheet_entries:
            sheet_member = _norm_zip_member(zf, spath)
            if not sheet_member:
                continue
            s_root = ET.fromstring(zf.read(sheet_member))

            # 4a) richData vm + WPS DISPIMG cells
            for c_el in s_root.iter():
                if not (c_el.tag.endswith("}c") or c_el.tag == "c"):
                    continue
                rc = _parse_cell_ref(c_el.attrib.get("r", ""))
                if not rc:
                    continue
                vm_attr = c_el.attrib.get("vm")
                if vm_attr and vm_attr.isdigit():
                    mp = vm_to_media.get(int(vm_attr))
                    m_mem = _norm_zip_member(zf, mp) if mp else None
                    if m_mem:
                        result[sname][rc] = (Path(m_mem).suffix.lower() or ".png", zf.read(m_mem))
                        continue
                if dispimg_to_media:
                    for sub in c_el:
                        if (sub.tag.endswith("}f") or sub.tag == "f") and sub.text:
                            m_disp = re.search(r'DISPIMG\s*\(\s*"([^"]+)"', sub.text)
                            if m_disp:
                                mp = dispimg_to_media.get(m_disp.group(1))
                                m_mem = _norm_zip_member(zf, mp) if mp else None
                                if m_mem:
                                    result[sname][rc] = (Path(m_mem).suffix.lower() or ".png", zf.read(m_mem))

            # 4b) Classic anchored drawings (xl/drawings/drawing*.xml)
            s_dir, s_file = posixpath.split(spath)
            s_rels_path = _norm_zip_member(zf, posixpath.join(s_dir, "_rels", f"{s_file}.rels"))
            if s_rels_path:
                try:
                    for rel in ET.fromstring(zf.read(s_rels_path)):
                        if "drawing" not in rel.attrib.get("Type", ""):
                            continue
                        d_target = posixpath.normpath(posixpath.join(s_dir, rel.attrib.get("Target", "")))
                        d_member = _norm_zip_member(zf, d_target)
                        if not d_member:
                            continue
                        d_dir, d_file = posixpath.split(d_target)
                        d_rels_member = _norm_zip_member(zf, posixpath.join(d_dir, "_rels", f"{d_file}.rels"))
                        if not d_rels_member:
                            continue
                        d_rels: dict[str, str] = {}
                        for dr in ET.fromstring(zf.read(d_rels_member)):
                            drid = dr.attrib.get("Id")
                            dtgt = dr.attrib.get("Target", "")
                            if drid and dtgt:
                                d_rels[drid] = posixpath.normpath(posixpath.join(d_dir, dtgt))
                        d_root = ET.fromstring(zf.read(d_member))
                        for anc in d_root:
                            if not (
                                anc.tag.endswith("}twoCellAnchor")
                                or anc.tag.endswith("}oneCellAnchor")
                                or anc.tag in ("twoCellAnchor", "oneCellAnchor")
                            ):
                                continue
                            col0 = row0 = None
                            embed_rid = ""
                            for sub in anc.iter():
                                if sub.tag.endswith("}from") or sub.tag == "from":
                                    for fc in sub:
                                        if (fc.tag.endswith("}col") or fc.tag == "col") and fc.text:
                                            col0 = int(fc.text)
                                        elif (fc.tag.endswith("}row") or fc.tag == "row") and fc.text:
                                            row0 = int(fc.text)
                                elif sub.tag.endswith("}blip") or sub.tag == "blip":
                                    embed_rid = next(
                                        (v for k, v in sub.attrib.items() if k.endswith("}embed")),
                                        "",
                                    )
                            if col0 is not None and row0 is not None and embed_rid in d_rels:
                                m_mem = _norm_zip_member(zf, d_rels[embed_rid])
                                if m_mem and (row0 + 1, col0 + 1) not in result[sname]:
                                    result[sname][(row0 + 1, col0 + 1)] = (
                                        Path(m_mem).suffix.lower() or ".png",
                                        zf.read(m_mem),
                                    )
                except Exception:
                    pass

    return result


def _sheet_category(sheet_name: str) -> str | None:
    s = (sheet_name or "").strip()
    if "人物" in s or "角色" in s:
        return "character"
    if "场景" in s:
        return "scene"
    if "道具" in s:
        return "prop"
    return None


def _is_ignored_review_column(header: str) -> bool:
    h = (header or "").strip()
    if not h:
        return False
    return any(
        kw in h
        for kw in ("侵权", "审核", "初审", "二审", "意见", "音频", "大头")
    )


def import_assets_excel(
    conn,
    project_id: str,
    xlsx_bytes: bytes,
    find_inherited_voice_fn=None,
) -> dict[str, Any]:
    """
    Losslessly import assets (names, per-image episode_tags, and exact raw PNG/JPG image bytes)
    from a 3-sheet Excel workbook (supporting stacked 2-row layout, single-row layout, and Feishu exports).
    """
    cell_images = _extract_all_xlsx_cell_images(xlsx_bytes)
    wb = openpyxl.load_workbook(io.BytesIO(xlsx_bytes), data_only=True)

    existing_rows = conn.execute(
        "SELECT * FROM assets WHERE project_id = ? AND deleted_at IS NULL AND category IN ('character', 'scene', 'prop')",
        (project_id,),
    ).fetchall()
    existing_by_cat_name: dict[tuple[str, str], Any] = {
        (r["category"], (r["name"] or "").strip().lower()): r for r in existing_rows
    }

    created_count = 0
    updated_count = 0
    images_imported = 0
    per_category = {"character": 0, "scene": 0, "prop": 0}
    ts = now_iso()
    base_dt = datetime.now(timezone.utc)
    import_seq = 0

    def _next_item_ts() -> str:
        nonlocal import_seq
        import_seq += 1
        dt = base_dt + timedelta(milliseconds=import_seq)
        return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"
    assets_dir = get_project_dir(project_id) / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True)
    consumed_img_coords: set[tuple[str, int, int]] = set()
    claimed_existing_ids: set[str] = set()

    # Path A: If exported by MK Studio with hidden _mk_meta sheet, restore 100% full fidelity
    # (exact prompts, descriptions, parent-child sub-variant hierarchy, role_type, episode_tags, pending assets, and lossless images)
    if "_mk_meta" in wb.sheetnames:
        ws_meta = wb["_mk_meta"]
        meta_max_row = ws_meta.max_row or 0
        meta_max_col = ws_meta.max_column or 0
        if meta_max_row >= 2 and meta_max_col >= 4:
            m_hdrs = [str(ws_meta.cell(1, ci).value or "").strip() for ci in range(1, meta_max_col + 1)]
            col_i = {h: idx + 1 for idx, h in enumerate(m_hdrs)}
            parsed_meta: list[dict[str, Any]] = []
            for mr in range(2, meta_max_row + 1):
                def _mv(key: str) -> str:
                    cidx = col_i.get(key)
                    if not cidx:
                        return ""
                    v = ws_meta.cell(mr, cidx).value
                    return "" if v is None else str(v).replace("_x000D_", "")

                cat = _mv("category").strip()
                name = _mv("name").strip()
                if cat not in ("character", "scene", "prop") or not name:
                    continue
                img_row_raw = _mv("img_row").strip()
                img_col_raw = _mv("img_col").strip()
                parsed_meta.append(
                    {
                        "old_id": _mv("asset_id").strip(),
                        "category": cat,
                        "old_parent_id": _mv("parent_id").strip() or None,
                        "name": name,
                        "role_type": _mv("role_type").strip() or None,
                        "description": _mv("description"),
                        "prompt": _mv("prompt"),
                        "ep_tags": sorted(
                            {
                                int(x)
                                for x in (loads(_mv("episode_tags_json"), []) or [])
                                if isinstance(x, (int, float)) or (isinstance(x, str) and x.isdigit())
                            }
                        ),
                        "sheet_name": _mv("sheet_name").strip(),
                        "img_row": int(float(img_row_raw)) if img_row_raw else None,
                        "img_col": int(float(img_col_raw)) if img_col_raw else None,
                        "orig_idx": mr,
                    }
                )

            # Always process parents before children so parent_id remaps cleanly
            parsed_meta.sort(key=lambda x: (0 if not x["old_parent_id"] else 1, x["orig_idx"]))
            old_to_new_id: dict[str, str] = {}
            claimed_existing_ids: set[str] = set()

            for item in parsed_meta:
                cat = item["category"]
                asset_name = item["name"]
                img_eps = item["ep_tags"]
                mapped_parent = old_to_new_id.get(item["old_parent_id"]) if item["old_parent_id"] else None

                # Resolve lossless original image bytes from exact embedded cell coordinate
                raw_img_pair = None
                if item["sheet_name"] and item["img_row"] and item["img_col"]:
                    s_map = cell_images.get(item["sheet_name"], {})
                    raw_img_pair = s_map.get((item["img_row"], item["img_col"]))
                    if raw_img_pair is not None:
                        consumed_img_coords.add((item["sheet_name"], item["img_row"], item["img_col"]))

                media_url: str | None = None
                out_file_str: str | None = None
                if raw_img_pair is not None:
                    ext, raw_bytes = raw_img_pair
                    out_file = assets_dir / f"{uuid.uuid4().hex[:10]}_{sanitize_filename(asset_name)[:48]}{ext}"
                    out_file.write_bytes(raw_bytes)
                    media_url = to_media_url(out_file)
                    out_file_str = str(out_file)
                    images_imported += 1

                lookup_key = (cat, asset_name.strip().lower())
                existing = existing_by_cat_name.get(lookup_key)
                if existing is not None and existing["id"] in claimed_existing_ids:
                    existing = None
                if existing is not None:
                    aid = existing["id"]
                    claimed_existing_ids.add(aid)
                    if item["old_id"]:
                        old_to_new_id[item["old_id"]] = aid
                    merged_ep_tags = sorted(set(loads(existing["episode_tags_json"], [])) | set(img_eps))
                    next_desc = existing["description"] or item["description"] or ""
                    next_prompt = existing["prompt"] or item["prompt"] or ""
                    next_role = existing["role_type"] or item["role_type"]
                    next_parent = existing["parent_id"] or mapped_parent
                    if media_url and out_file_str:
                        max_v = ensure_asset_baseline_version(conn, existing, fallback_label="原图")
                        next_v = max_v + 1
                        conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (aid,))
                        conn.execute(
                            """
                            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                                        resolution, quality, is_selected, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, '表格导入', '无损原图', 1, ?)
                            """,
                            (
                                f"av_{uuid.uuid4().hex[:10]}",
                                aid,
                                next_v,
                                f"V{next_v:03d}-表格无损导入",
                                media_url,
                                out_file_str,
                                next_prompt,
                                ts,
                            ),
                        )
                        old_url = existing["image_url"]
                        conn.execute(
                            """
                            UPDATE assets
                            SET parent_id = ?, role_type = ?, description = ?, prompt = ?,
                                image_url = ?, image_path = ?, episode_tags_json = ?, status = 'ready', updated_at = ?
                            WHERE id = ?
                            """,
                            (next_parent, next_role, next_desc, next_prompt, media_url, out_file_str, dumps(merged_ep_tags), ts, aid),
                        )
                        sync_asset_references(
                            conn,
                            project_id=project_id,
                            asset_id=aid,
                            new_image_url=media_url,
                            new_image_path=out_file_str,
                            old_image_url=old_url,
                            new_name=existing["name"],
                        )
                    else:
                        conn.execute(
                            """
                            UPDATE assets
                            SET parent_id = ?, role_type = ?, description = ?, prompt = ?,
                                episode_tags_json = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            (next_parent, next_role, next_desc, next_prompt, dumps(merged_ep_tags), ts, aid),
                        )
                    updated_count += 1
                    per_category[cat] += 1
                else:
                    aid = f"ast_{uuid.uuid4().hex[:10]}"
                    if item["old_id"]:
                        old_to_new_id[item["old_id"]] = aid
                    inherited_voice = (
                        find_inherited_voice_fn(conn, project_id, mapped_parent, asset_name, None)
                        if (find_inherited_voice_fn and cat == "character")
                        else None
                    )
                    status_val = "ready" if (media_url and out_file_str) else "pending"
                    item_ts = _next_item_ts()
                    conn.execute(
                        """
                        INSERT INTO assets (id, project_id, category, parent_id, name, role_type, description, prompt,
                                            episode_tags_json, image_url, image_path, voice_config_json, status, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            aid,
                            project_id,
                            cat,
                            mapped_parent,
                            asset_name,
                            item["role_type"] or ("主角" if cat == "character" else None),
                            item["description"] or "",
                            item["prompt"] or "",
                            dumps(img_eps),
                            media_url,
                            out_file_str,
                            dumps(inherited_voice) if inherited_voice else "{}",
                            status_val,
                            item_ts,
                            item_ts,
                        ),
                    )
                    if media_url and out_file_str:
                        conn.execute(
                            """
                            INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                                        resolution, quality, is_selected, created_at)
                            VALUES (?, ?, 1, 'V001-表格无损导入', ?, ?, ?, '表格导入', '无损原图', 1, ?)
                            """,
                            (f"av_{uuid.uuid4().hex[:10]}", aid, media_url, out_file_str, item["prompt"] or "", item_ts),
                        )
                    new_row = conn.execute("SELECT * FROM assets WHERE id = ?", (aid,)).fetchone()
                    claimed_existing_ids.add(aid)
                    if lookup_key not in existing_by_cat_name:
                        existing_by_cat_name[lookup_key] = new_row
                    created_count += 1
                    per_category[cat] += 1

    # Path B: Walk visible 3 sheets for any images not already imported via _mk_meta
    # (covers third-party/Feishu/WPS spreadsheets AND any extra images manually added after export)
    for sheet_name in wb.sheetnames:
        cat = _sheet_category(sheet_name)
        if not cat:
            continue
        ws = wb[sheet_name]
        s_imgs = cell_images.get(sheet_name, {})
        max_row = ws.max_row or 0
        max_col = ws.max_column or 0
        if max_row < 2 or max_col < 1:
            continue

        # Read header row (row 1)
        headers: dict[int, str] = {}
        for c in range(1, max_col + 1):
            val = ws.cell(1, c).value
            headers[c] = str(val or "").strip()

        # Resolve merged cell values cleanly (top-left value propagates to merged spans)
        merged_val_map: dict[tuple[int, int], Any] = {}
        for rng in ws.merged_cells.ranges:
            tl = ws.cell(rng.min_row, rng.min_col).value
            for rr in range(rng.min_row, rng.max_row + 1):
                for cc in range(rng.min_col, rng.max_col + 1):
                    merged_val_map[(rr, cc)] = tl

        def _cell_str(r: int, c: int) -> str:
            v = ws.cell(r, c).value
            if v is None and (r, c) in merged_val_map:
                v = merged_val_map[(r, c)]
            if v is None:
                return ""
            s = str(v).strip()
            return "" if s in ("#VALUE!", "待出图") else s

        # Identify name column & episode column
        name_col = 1
        ep_col = 2
        for c, h in headers.items():
            if any(k in h for k in ("角色名", "场景名", "道具名", "剧集")):
                name_col = c
            elif h == "出现集数" or h.startswith("出现集数"):
                ep_col = c

        # Walk rows containing images (handles both 2-row stacked layout and 1-row layout automatically!)
        for r in range(2, max_row + 1):
            entity_name = _cell_str(r, name_col)
            if not entity_name or entity_name.startswith("资产要求") or entity_name.startswith("案例"):
                continue

            row_img_cols = sorted([c for (rr, c) in s_imgs.keys() if rr == r])
            if not row_img_cols:
                continue

            row_eps = _parse_episode_numbers_from_text(_cell_str(r, ep_col))

            for c in row_img_cols:
                if (sheet_name, r, c) in consumed_img_coords:
                    continue
                hdr = headers.get(c, "")
                if _is_ignored_review_column(hdr):
                    continue

                ext, raw_bytes = s_imgs[(r, c)]

                # Check per-image metadata:
                # 1) Stacked layout: caption sits directly above at (r - 1, c) when that cell has text and no image
                # 2) Single-row layout: caption sits directly to the left at (r, c - 1) if its header contains '出现集数'
                cap_above = _cell_str(r - 1, c) if (r > 2 and (r - 1, c) not in s_imgs) else ""
                cap_left = _cell_str(r, c - 1) if (c > 2 and "出现集数" in headers.get(c - 1, "")) else ""
                caption_text = cap_above or cap_left

                img_eps = _parse_episode_numbers_from_text(caption_text) or row_eps
                # Extract explicit asset name from 2nd line of caption if present
                explicit_name = ""
                if caption_text:
                    lines = [ln.strip() for ln in caption_text.splitlines() if ln.strip()]
                    for ln in lines:
                        if not ln.startswith(("人物出现集数", "场景出现集数", "道具出现集数", "出现集数")):
                            explicit_name = ln
                            break

                if explicit_name:
                    asset_name = explicit_name
                else:
                    cat_prefix = "人物" if cat == "character" else ("场景" if cat == "scene" else "道具")
                    ep_tag_str = _format_ep_range_cn(img_eps) if img_eps else ""
                    angle_suffix = ""
                    if hdr and hdr not in ("多维视图", "主视图（必要）"):
                        clean_hdr = re.sub(r"[（(]必要[）)]", "", hdr).strip()
                        angle_suffix = clean_hdr
                    if cat == "scene" and "对视" in angle_suffix:
                        asset_name = f"反打场景_{ep_tag_str}_{entity_name}" if ep_tag_str else f"反打场景_{entity_name}"
                    elif cat == "scene" and "左视" in angle_suffix:
                        asset_name = f"左场景_{ep_tag_str}_{entity_name}" if ep_tag_str else f"左场景_{entity_name}"
                    elif cat == "scene" and "右视" in angle_suffix:
                        asset_name = f"右场景_{ep_tag_str}_{entity_name}" if ep_tag_str else f"右场景_{entity_name}"
                    else:
                        parts = [cat_prefix, entity_name]
                        if angle_suffix:
                            parts.append(angle_suffix)
                        if ep_tag_str:
                            parts.append(ep_tag_str)
                        asset_name = "_".join(parts)

                # Save 100% lossless raw bytes to disk
                out_file = assets_dir / f"{uuid.uuid4().hex[:10]}_{sanitize_filename(asset_name)[:48]}{ext}"
                out_file.write_bytes(raw_bytes)
                media_url = to_media_url(out_file)
                images_imported += 1

                lookup_key = (cat, asset_name.strip().lower())
                existing = existing_by_cat_name.get(lookup_key)
                if existing is not None:
                    aid = existing["id"]
                    max_v = ensure_asset_baseline_version(conn, existing, fallback_label="原图")
                    next_v = max_v + 1
                    conn.execute("UPDATE asset_versions SET is_selected = 0 WHERE asset_id = ?", (aid,))
                    conn.execute(
                        """
                        INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                                    resolution, quality, is_selected, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, '表格导入', '无损原图', 1, ?)
                        """,
                        (
                            f"av_{uuid.uuid4().hex[:10]}",
                            aid,
                            next_v,
                            f"V{next_v:03d}-表格无损导入",
                            media_url,
                            str(out_file),
                            existing["prompt"] or "",
                            ts,
                        ),
                    )
                    merged_ep_tags = sorted(set(loads(existing["episode_tags_json"], [])) | set(img_eps))
                    old_url = existing["image_url"]
                    conn.execute(
                        """
                        UPDATE assets
                        SET image_url = ?, image_path = ?, episode_tags_json = ?, status = 'ready', updated_at = ?
                        WHERE id = ?
                        """,
                        (media_url, str(out_file), dumps(merged_ep_tags), ts, aid),
                    )
                    sync_asset_references(
                        conn,
                        project_id=project_id,
                        asset_id=aid,
                        new_image_url=media_url,
                        new_image_path=str(out_file),
                        old_image_url=old_url,
                        new_name=existing["name"],
                    )
                    updated_count += 1
                    per_category[cat] += 1
                else:
                    aid = f"ast_{uuid.uuid4().hex[:10]}"
                    inherited_voice = (
                        find_inherited_voice_fn(conn, project_id, None, asset_name, None)
                        if (find_inherited_voice_fn and cat == "character")
                        else None
                    )
                    item_ts = _next_item_ts()
                    conn.execute(
                        """
                        INSERT INTO assets (id, project_id, category, parent_id, name, role_type, description, prompt,
                                            episode_tags_json, image_url, image_path, voice_config_json, status, created_at, updated_at)
                        VALUES (?, ?, ?, NULL, ?, ?, 'Excel 资产表无损导入', '', ?, ?, ?, ?, 'ready', ?, ?)
                        """,
                        (
                            aid,
                            project_id,
                            cat,
                            asset_name,
                            "主角" if cat == "character" else None,
                            dumps(img_eps),
                            media_url,
                            str(out_file),
                            dumps(inherited_voice) if inherited_voice else "{}",
                            item_ts,
                            item_ts,
                        ),
                    )
                    conn.execute(
                        """
                        INSERT INTO asset_versions (id, asset_id, version_number, label, image_url, image_path, prompt,
                                                    resolution, quality, is_selected, created_at)
                        VALUES (?, ?, 1, 'V001-表格无损导入', ?, ?, '', '表格导入', '无损原图', 1, ?)
                        """,
                        (f"av_{uuid.uuid4().hex[:10]}", aid, media_url, str(out_file), item_ts),
                    )
                    new_row = conn.execute("SELECT * FROM assets WHERE id = ?", (aid,)).fetchone()
                    claimed_existing_ids.add(aid)
                    if lookup_key not in existing_by_cat_name:
                        existing_by_cat_name[lookup_key] = new_row
                    created_count += 1
                    per_category[cat] += 1

    return {
        "ok": True,
        "created": created_count,
        "updated": updated_count,
        "images_imported": images_imported,
        "per_category": per_category,
    }
