import asyncio
import time
import uuid
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from ..adapters import get_llm_adapter
from ..database import db_session, dumps, loads, now_iso

router = APIRouter(prefix="/api/providers", tags=["providers"])

_CATALOG_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_CACHE_TTL_SEC = 300.0


class ProviderPayload(BaseModel):
    capability: str  # llm | image | video | tts | enhance
    name: str
    protocol: str = "mock"
    base_url: str = ""
    api_key: str = ""
    model_name: str = ""
    is_enabled: bool = True
    is_default: bool = False
    cost_label: str = "自定义"
    config: dict[str, Any] = Field(default_factory=dict)


def _serialize(row: Any) -> dict[str, Any]:
    return {
        "id": row["id"],
        "capability": row["capability"],
        "name": row["name"],
        "protocol": row["protocol"],
        "base_url": row["base_url"],
        "api_key": row["api_key"],
        "model_name": row["model_name"],
        "is_enabled": bool(row["is_enabled"]),
        "is_default": bool(row["is_default"]),
        "cost_label": row["cost_label"],
        "config": loads(row["config_json"], {}),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


@router.get("")
def list_providers(capability: str | None = None):
    with db_session() as conn:
        if capability:
            rows = conn.execute(
                "SELECT * FROM model_providers WHERE capability = ? ORDER BY is_default DESC, created_at ASC",
                (capability,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM model_providers ORDER BY capability ASC, is_default DESC, created_at ASC"
            ).fetchall()
    return [_serialize(r) for r in rows]


async def _fetch_onion_models(provider_row: Any, capability: str) -> list[dict[str, Any]]:
    base = (provider_row["base_url"] or "https://ai.onioncreate.xyz").rstrip("/")
    api_key = (provider_row["api_key"] or "").strip()
    if not api_key:
        return []
    url = f"{base}/v1/models"
    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.get(
            url,
            headers={
                "Authorization": f"Bearer {api_key}",
                "User-Agent": "MK-Drama-Studio/1.0",
            },
        )
        resp.raise_for_status()
        payload = resp.json()
    raw_list = payload.get("data") or []
    cfg = loads(provider_row["config_json"], {})
    ref_mode = cfg.get("reference_mode", "multi_ref")
    items: list[dict[str, Any]] = []
    for m in raw_list:
        if m.get("kind") != capability:
            continue
        if m.get("paused"):
            continue
        model_id = str(m.get("model") or m.get("id") or "")
        if not model_id:
            continue
        res_opts = m.get("resolution_options") or []
        res_list = [str(r).upper() for r in (m.get("resolutions") or ["720P"])]
        durs = [int(d) for d in (m.get("allowed_durations") or list(range(4, 31))) if int(d) <= 30]
        if not durs:
            durs = list(range(4, 31))
        billing = m.get("billing_mode", "per_task")
        price_num = res_opts[0].get("price") if res_opts else m.get("price")
        unit = "积分/秒" if billing == "per_second" else "积分/次"
        price_label = f"{price_num}{unit}" if price_num else provider_row["cost_label"]
        items.append(
            {
                "key": f"{provider_row['id']}::{model_id}",
                "provider_id": provider_row["id"],
                "provider_name": provider_row["name"],
                "model_id": model_id,
                "name": str(m.get("name") or model_id).strip(),
                "resolutions": res_list,
                "resolution_options": res_opts,
                "allowed_durations": durs,
                "allowed_ratios": m.get("allowed_ratios") or ["9:16", "16:9", "1:1"],
                "max_images": int(m.get("max_images") or 14),
                "max_audios": int(m["max_audios"]) if m.get("max_audios") is not None else None,
                "billing_mode": billing,
                "price_label": price_label,
                "reference_mode": ref_mode,
            }
        )
    return items


MANJU_VIDEO_MODELS = [
    {
        "model_id": "seedance-2.0-fast",
        "name": "Seedance 2.0 Fast (manju · 超低价抽卡)",
        "resolutions": ["720P"],
        "allowed_durations": list(range(4, 16)),
        "max_images": 9,
        "max_audios": 0,
        "price_label": "$0.8/视频",
    },
    {
        "model_id": "seedance-2.5",
        "name": "Seedance 2.5 (manju · 30图+10音色全参)",
        "resolutions": ["720P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 30,
        "max_audios": 10,
        "price_label": "$3.3/视频",
    },
    {
        "model_id": "seedance-2.5-official",
        "name": "Seedance 2.5 Official (manju · 30图+10音色)",
        "resolutions": ["720P"],
        "allowed_durations": list(range(5, 31)),
        "max_images": 30,
        "max_audios": 10,
        "price_label": "$3.3/视频",
    },
    {
        "model_id": "seedance-2.6",
        "name": "Seedance 2.6 (manju · 30图+10音色旗舰)",
        "resolutions": ["720P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 30,
        "max_audios": 10,
        "price_label": "$3.8/视频",
    },
    {
        "model_id": "seedance-2.5-official-1080p",
        "name": "Seedance 2.5 Official 1080P (manju · 全参)",
        "resolutions": ["1080P"],
        "allowed_durations": list(range(5, 31)),
        "max_images": 30,
        "max_audios": 10,
        "price_label": "$5.0/视频",
    },
    {
        "model_id": "happywan",
        "name": "HappyWan 阿里 (manju · 50图+10音色)",
        "resolutions": ["480P", "720P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 50,
        "max_audios": 10,
        "price_label": "$3.5~$4.8/视频",
    },
]


ZZAI_IMAGE_MODELS = [
    {
        "model_id": "zhenzhen-image-g-v2.5-lowprice",
        "name": "Image G v2.5 低价扩展版 (15图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 15,
        "price_label": "低价推荐",
    },
    {
        "model_id": "zhenzhen-image-g-v2.6-lowprice",
        "name": "GPT Image 2.6 低价版 (16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 16,
        "price_label": "高质低价",
    },
    {
        "model_id": "zhenzhen-image-nb-pro-lowprice",
        "name": "Nano Banana Pro 低价版 (14图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 14,
        "price_label": "低价通道",
    },
    {
        "model_id": "zhenzhen-image-nb-2.1-lowprice",
        "name": "Nano Banana 2.1 低价版 (14图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 14,
        "price_label": "低价通道",
    },
    {
        "model_id": "seedream-v5.5-t2i",
        "name": "Seedream 5.5 (自动文/图生图)",
        "resolutions": ["1K", "1.5K", "2K"],
        "max_images": 10,
        "price_label": "Seedream",
    },
    {
        "model_id": "seedream-v5-pro-t2i",
        "name": "Seedream V5 Pro (自动文/图生图)",
        "resolutions": ["1K", "2K"],
        "max_images": 10,
        "price_label": "Seedream",
    },
]

DINGDANG_IMAGE_MODELS = [
    {
        "model_id": "tt-image-2.5",
        "name": "TT Image 2.5 (叮当 · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 16,
        "price_label": "叮当按次",
    },
    {
        "model_id": "tt-image-2.6",
        "name": "TT Image 2.6 (叮当 · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 16,
        "price_label": "叮当按次",
    },
    {
        "model_id": "banana-3",
        "name": "纳米香蕉 3 (叮当 · 14图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 14,
        "price_label": "叮当按次",
    },
    {
        "model_id": "banana-2.1",
        "name": "纳米香蕉 2.1 (叮当 · 14图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 14,
        "price_label": "叮当按次",
    },
    {
        "model_id": "banana-pro",
        "name": "纳米香蕉 Pro (叮当 · 14图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "max_images": 14,
        "price_label": "叮当按次",
    },
    {
        "model_id": "doubao-seedream-5-5-261028",
        "name": "即梦 5.5 (叮当 · 10图参考)",
        "resolutions": ["1K", "1.5K", "2K"],
        "max_images": 10,
        "price_label": "叮当按次",
    },
    {
        "model_id": "doubao-seedream-5-0-pro-260628",
        "name": "即梦 5.0 Pro (叮当 · 10图参考)",
        "resolutions": ["1K", "2K"],
        "max_images": 10,
        "price_label": "叮当按次",
    },
    {
        "model_id": "kling-image-v4",
        "name": "可灵生图 4.0 (叮当 · 10图参考)",
        "resolutions": ["2K", "4K"],
        "max_images": 10,
        "price_label": "叮当按次",
    },
    {
        "model_id": "wan2.7-image",
        "name": "万相 2.7 图像 (叮当)",
        "resolutions": ["1K", "2K"],
        "max_images": 10,
        "price_label": "叮当按次",
    },
]

DINGDANG_VIDEO_MODELS = [
    {
        "model_id": "seedance-2.6-guanfang-anmiao",
        "name": "SD 2.6 满血版 按秒 (叮当 · 30图+10音色)",
        "resolutions": ["720P", "1080P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 30,
        "price_label": "叮当按秒",
    },
    {
        "model_id": "seedance-2.6-flash-anci",
        "name": "SD 2.6 Flash 按次 (叮当 · 10图参考)",
        "resolutions": ["720P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 10,
        "price_label": "叮当按次",
    },
    {
        "model_id": "seedance-2.6-guanfang",
        "name": "SD 2.6 满血版 (叮当 · 30图+10音色)",
        "resolutions": ["720P", "1080P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 30,
        "price_label": "叮当按量",
    },
    {
        "model_id": "seedance-2.5-anmiao-quannengcankao",
        "name": "SD 2.5 全能参考 按秒 (叮当 · 30图+10音色)",
        "resolutions": ["480P", "720P", "1080P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 30,
        "price_label": "叮当按秒",
    },
    {
        "model_id": "doubao-seedance-2-5-quannengcankao",
        "name": "SD 2.5 全能参考 (叮当 · 30图+10音色)",
        "resolutions": ["480P", "720P", "1080P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 30,
        "price_label": "叮当按量",
    },
    {
        "model_id": "seedance-2.5-anci",
        "name": "SD 2.5 按次 (叮当 · 30图)",
        "resolutions": ["720P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 30,
        "price_label": "叮当按次",
    },
    {
        "model_id": "seedance-2.0-anmiao-quannengcankao",
        "name": "SD 2.0 全能参考 按秒 (叮当 · 9图+3音色)",
        "resolutions": ["480P", "720P", "1080P"],
        "allowed_durations": list(range(4, 16)),
        "max_images": 9,
        "price_label": "叮当按秒",
    },
    {
        "model_id": "kwvideo-v2-quannengcankao",
        "name": "SD 2.0 全能参考 (叮当 · 9图+3音色)",
        "resolutions": ["480P", "720P", "1080P"],
        "allowed_durations": list(range(4, 16)),
        "max_images": 9,
        "price_label": "叮当按量",
    },
    {
        "model_id": "seedance-2.0-anci",
        "name": "SD 2.0 按次 (叮当 · 9图)",
        "resolutions": ["720P"],
        "allowed_durations": list(range(4, 16)),
        "max_images": 9,
        "price_label": "叮当按次",
    },
    {
        "model_id": "hailuo-h3-quannengcankao",
        "name": "海螺 H3 全能参考 (叮当 · 9图+3音色)",
        "resolutions": ["768P", "1080P"],
        "allowed_durations": list(range(4, 16)),
        "max_images": 9,
        "price_label": "叮当按次",
    },
    {
        "model_id": "wan3.0-video-quannengcankao",
        "name": "万相 3.0 全能参考 (叮当 · 10图+5音色)",
        "resolutions": ["480P", "720P", "1080P"],
        "allowed_durations": list(range(4, 31)),
        "max_images": 10,
        "price_label": "叮当按秒",
    },
    {
        "model_id": "kling-v3-omni-cankao",
        "name": "可灵 V3 Omni 参考生 (叮当 · 7图)",
        "resolutions": ["720P", "1080P"],
        "allowed_durations": [5, 10, 15],
        "max_images": 7,
        "price_label": "叮当按次",
    },
]


def _fmt_price_num(val: float) -> str:
    if val <= 0:
        return "0"
    if val < 0.1:
        return f"{val:.4f}".rstrip("0").rstrip(".")
    if val < 10:
        return f"{val:.3f}".rstrip("0").rstrip(".")
    return f"{val:.2f}".rstrip("0").rstrip(".")


async def _fetch_dingdang_catalog(provider_row: Any, capability: str) -> list[dict[str, Any]]:
    """Build Dingdang Resonance model catalog enriched with live real-time pricing per model."""
    presets = DINGDANG_IMAGE_MODELS if capability == "image" else DINGDANG_VIDEO_MODELS
    base = (provider_row["base_url"] or "https://api.lk888.ai").rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    api_key = (provider_row["api_key"] or "").strip()
    if not api_key:
        with db_session() as conn:
            sib = conn.execute(
                "SELECT api_key FROM model_providers WHERE protocol IN ('dingdang_image', 'dingdang_video') AND api_key != '' LIMIT 1"
            ).fetchone()
            if sib:
                api_key = str(sib["api_key"]).strip()

    pricing_map: dict[str, dict[str, Any]] = {}
    if api_key:
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Accept-Language": "zh-CN",
            "User-Agent": "MK-Drama-Studio/1.0",
        }
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                async def _get_one(mid: str):
                    try:
                        r = await client.get(f"{base}/v1/skills/models/{mid}/pricing", headers=headers)
                        if r.status_code == 200:
                            pricing_map[mid] = r.json()
                    except Exception:
                        pass

                await asyncio.gather(*(_get_one(m["model_id"]) for m in presets))
        except Exception:
            pass

    cfg = loads(provider_row["config_json"], {})
    ref_mode = cfg.get("reference_mode", "multi_ref")
    items: list[dict[str, Any]] = []
    for dm in presets:
        mid = dm["model_id"]
        res_list = list(dm["resolutions"])
        res_opts: list[dict[str, Any]] = []
        billing_mode = "per_task"
        price_label = dm["price_label"]

        pdata = pricing_map.get(mid)
        if isinstance(pdata, dict):
            groups = pdata.get("channel_groups") or []
            chosen = next(
                (
                    g
                    for g in groups
                    if g.get("is_active") and g.get("in_key_whitelist", True) and not g.get("excluded_for_this_key")
                ),
                None,
            ) or next(
                (g for g in groups if g.get("in_key_whitelist", True) and not g.get("excluded_for_this_key")),
                groups[0] if groups else None,
            )
            if isinstance(chosen, dict):
                bm_cn = str(chosen.get("billing_method") or "")
                discount = float(chosen.get("current_time_discount") or 1.0)
                base_p = float(chosen.get("base_price") or 0) * discount
                min_p = float(chosen.get("min_price") or 0) * discount
                eff_p = base_p if base_p > 0 else min_p
                if "秒" in bm_cn:
                    billing_mode = "per_second"
                    unit_str = "算力/秒"
                elif "Token" in bm_cn or "token" in bm_cn:
                    billing_mode = "per_token"
                    unit_str = "算力起"
                else:
                    billing_mode = "per_task"
                    unit_str = "算力/次"
                if eff_p > 0:
                    price_label = f"{_fmt_price_num(eff_p)}{unit_str}"

                # Extract per-resolution exact prices & supported resolutions if provided
                sup_res = (chosen.get("supported_options") or {}).get("resolution")
                if isinstance(sup_res, list) and sup_res:
                    norm_sup = [str(x).upper() for x in sup_res if str(x).strip()]
                    if norm_sup:
                        res_list = norm_sup
                for opt in chosen.get("option_prices") or []:
                    if str(opt.get("param_name") or "").lower() in ("resolution", "imagesize", "size"):
                        oval = str(opt.get("option_value") or "").upper()
                        fp = float(opt.get("final_price") or 0) * discount
                        if oval and fp > 0:
                            res_opts.append({"value": oval, "price": round(fp, 4)})
                if not res_opts and eff_p > 0:
                    res_opts = [{"value": r_val, "price": round(eff_p, 4)} for r_val in res_list]

        items.append(
            {
                "key": f"{provider_row['id']}::{mid}",
                "provider_id": provider_row["id"],
                "provider_name": provider_row["name"],
                "model_id": mid,
                "name": dm["name"],
                "resolutions": res_list,
                "resolution_options": res_opts,
                "allowed_durations": dm.get("allowed_durations", []) if capability == "video" else [],
                "allowed_ratios": (
                    ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"]
                    if capability == "video"
                    else ["16:9", "9:16", "1:1", "3:4", "4:3", "21:9", "auto"]
                ),
                "max_images": dm["max_images"],
                "billing_mode": billing_mode,
                "price_label": price_label,
                "reference_mode": ref_mode,
            }
        )
    return items


@router.get("/catalog")
async def get_model_catalog(capability: str = "video", refresh: bool = False):
    now = time.time()
    cached = _CATALOG_CACHE.get(capability)
    if not refresh and cached and (now - cached[0]) < _CACHE_TTL_SEC:
        return cached[1]

    with db_session() as conn:
        rows = conn.execute(
            "SELECT * FROM model_providers WHERE capability = ? AND is_enabled = 1 ORDER BY is_default DESC, created_at ASC",
            (capability,),
        ).fetchall()

    catalog: list[dict[str, Any]] = []
    for r in rows:
        cfg = loads(r["config_json"], {})
        if r["protocol"] == "onion_create" and r["api_key"]:
            try:
                live = await _fetch_onion_models(r, capability)
                if live:
                    catalog.extend(live)
                    continue
            except Exception:
                pass
        if r["protocol"] in ("dingdang_image", "dingdang_video"):
            dd_items = await _fetch_dingdang_catalog(r, capability)
            catalog.extend(dd_items)
            continue
        if r["protocol"] == "manju_video" and capability == "video":
            for mm in MANJU_VIDEO_MODELS:
                catalog.append(
                    {
                        "key": f"{r['id']}::{mm['model_id']}",
                        "provider_id": r["id"],
                        "provider_name": r["name"],
                        "model_id": mm["model_id"],
                        "name": mm["name"],
                        "resolutions": mm["resolutions"],
                        "resolution_options": [],
                        "allowed_durations": mm["allowed_durations"],
                        "allowed_ratios": ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"],
                        "max_images": mm["max_images"],
                        "max_audios": mm.get("max_audios"),
                        "billing_mode": "per_task",
                        "price_label": mm["price_label"],
                        "reference_mode": "multi_ref",
                    }
                )
            continue
        if r["protocol"] == "manju_image" and capability == "image":
            model_id = r["model_name"] or "gpt-image-2.6"
            catalog.append(
                {
                    "key": f"{r['id']}::{model_id}",
                    "provider_id": r["id"],
                    "provider_name": r["name"],
                    "model_id": model_id,
                    "name": f"GPT Image 2.6 (manju.my · 15图参考)",
                    "resolutions": ["高清"],
                    "resolution_options": [],
                    "allowed_durations": [],
                    "allowed_ratios": ["16:9", "1:1", "9:16", "4:3", "3:4", "3:2", "2:3"],
                    "max_images": 15,
                    "billing_mode": "per_task",
                    "price_label": r["cost_label"] or "免费 ($0/次)",
                    "reference_mode": "multi_ref",
                }
            )
            continue
        if r["protocol"] == "zzai_image" and capability == "image":
            for zm in ZZAI_IMAGE_MODELS:
                catalog.append(
                    {
                        "key": f"{r['id']}::{zm['model_id']}",
                        "provider_id": r["id"],
                        "provider_name": r["name"],
                        "model_id": zm["model_id"],
                        "name": zm["name"],
                        "resolutions": zm["resolutions"],
                        "resolution_options": [],
                        "allowed_durations": [],
                        "allowed_ratios": ["16:9", "9:16", "1:1", "3:4", "4:3", "21:9", "auto"],
                        "max_images": zm["max_images"],
                        "billing_mode": "per_task",
                        "price_label": zm["price_label"],
                        "reference_mode": "multi_ref",
                    }
                )
            continue
        model_id = r["model_name"] or r["id"]
        res_list = [str(x).upper() for x in (cfg.get("resolutions") or ["720P", "1080P"])]
        catalog.append(
            {
                "key": f"{r['id']}::{model_id}",
                "provider_id": r["id"],
                "provider_name": r["name"],
                "model_id": model_id,
                "name": r["name"],
                "resolutions": res_list,
                "resolution_options": [],
                "allowed_durations": list(range(4, 31)),
                "allowed_ratios": ["9:16", "16:9", "1:1", "3:4", "4:3", "21:9"],
                "max_images": 14,
                "billing_mode": "per_task",
                "price_label": r["cost_label"],
                "reference_mode": cfg.get("reference_mode", "multi_ref"),
            }
        )

    _CATALOG_CACHE[capability] = (now, catalog)
    return catalog


@router.post("")
def create_provider(body: ProviderPayload):
    pid = f"prov_{body.capability}_{uuid.uuid4().hex[:8]}"
    ts = now_iso()
    with db_session() as conn:
        if body.is_default:
            conn.execute("UPDATE model_providers SET is_default = 0 WHERE capability = ?", (body.capability,))
        conn.execute(
            """
            INSERT INTO model_providers (id, capability, name, protocol, base_url, api_key, model_name,
                                         is_enabled, is_default, cost_label, config_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                pid,
                body.capability,
                body.name,
                body.protocol,
                body.base_url,
                body.api_key,
                body.model_name,
                1 if body.is_enabled else 0,
                1 if body.is_default else 0,
                body.cost_label,
                dumps(body.config),
                ts,
                ts,
            ),
        )
        row = conn.execute("SELECT * FROM model_providers WHERE id = ?", (pid,)).fetchone()
    _CATALOG_CACHE.clear()
    return _serialize(row)


@router.put("/{provider_id}")
def update_provider(provider_id: str, body: ProviderPayload):
    ts = now_iso()
    with db_session() as conn:
        exists = conn.execute("SELECT * FROM model_providers WHERE id = ?", (provider_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="模型渠道不存在")
        if body.is_default:
            conn.execute("UPDATE model_providers SET is_default = 0 WHERE capability = ?", (body.capability,))
        conn.execute(
            """
            UPDATE model_providers
            SET capability = ?, name = ?, protocol = ?, base_url = ?, api_key = ?, model_name = ?,
                is_enabled = ?, is_default = ?, cost_label = ?, config_json = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                body.capability,
                body.name,
                body.protocol,
                body.base_url,
                body.api_key,
                body.model_name,
                1 if body.is_enabled else 0,
                1 if body.is_default else 0,
                body.cost_label,
                dumps(body.config),
                ts,
                provider_id,
            ),
        )
        # Convenience: manju.my and dingdang image & video share the same sk-... key; sync sibling if empty
        if body.protocol in ("manju_image", "manju_video") and body.api_key.strip():
            sibling_proto = "manju_video" if body.protocol == "manju_image" else "manju_image"
            conn.execute(
                "UPDATE model_providers SET api_key = ?, updated_at = ? WHERE protocol = ? AND (api_key IS NULL OR api_key = '')",
                (body.api_key.strip(), ts, sibling_proto),
            )
        if body.protocol in ("dingdang_image", "dingdang_video") and body.api_key.strip():
            sibling_proto = "dingdang_video" if body.protocol == "dingdang_image" else "dingdang_image"
            conn.execute(
                "UPDATE model_providers SET api_key = ?, updated_at = ? WHERE protocol = ? AND (api_key IS NULL OR api_key = '')",
                (body.api_key.strip(), ts, sibling_proto),
            )
        row = conn.execute("SELECT * FROM model_providers WHERE id = ?", (provider_id,)).fetchone()
    _CATALOG_CACHE.clear()
    return _serialize(row)


@router.delete("/{provider_id}")
def delete_provider(provider_id: str):
    with db_session() as conn:
        conn.execute("DELETE FROM model_providers WHERE id = ?", (provider_id,))
    _CATALOG_CACHE.clear()
    return {"ok": True}


@router.post("/{provider_id}/test")
async def test_provider(provider_id: str):
    with db_session() as conn:
        row = conn.execute("SELECT * FROM model_providers WHERE id = ?", (provider_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="模型渠道不存在")
    if row["protocol"] in ("dingdang_image", "dingdang_video"):
        api_key = (row["api_key"] or "").strip()
        if not api_key:
            with db_session() as conn:
                sib = conn.execute(
                    "SELECT api_key FROM model_providers WHERE protocol IN ('dingdang_image', 'dingdang_video') AND api_key != '' LIMIT 1"
                ).fetchone()
                if sib:
                    api_key = str(sib["api_key"]).strip()
        if not api_key:
            return {"ok": False, "message": "尚未填写叮当共振 API Key (sk-...)，请点击编辑填入后再测试（生图与视频共用同一把密钥）。"}
        base = (row["base_url"] or "https://api.lk888.ai").rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        try:
            async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
                bal_r = await client.get(
                    f"{base}/v1/skills/balance",
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "Accept-Language": "zh-CN",
                        "User-Agent": "MK-Drama-Studio/1.0",
                    },
                )
                if bal_r.status_code == 401:
                    return {"ok": False, "message": "叮当共振 API Key 鉴权失败 (401)，请检查密钥是否正确。"}
                if bal_r.status_code == 403:
                    return {"ok": False, "message": f"叮当共振拒绝访问 (403，请检查 IP 白名单设置)：{bal_r.text[:160]}"}
                if bal_r.status_code >= 400:
                    return {"ok": False, "message": f"叮当共振返回异常状态 ({bal_r.status_code})"}
                bdata = bal_r.json()
                bal_val = bdata.get("balance", "?")
                bal_unit = bdata.get("unit") or "算力"
                _CATALOG_CACHE.pop(row["capability"], None)
                cap_cnt = len(DINGDANG_IMAGE_MODELS) if row["protocol"] == "dingdang_image" else len(DINGDANG_VIDEO_MODELS)
                cap_desc = "支持本机无损图直传" if row["protocol"] == "dingdang_image" else "支持多图 + 人物音色直传"
                return {
                    "ok": True,
                    "message": f"叮当共振连通成功！当前余额：{bal_val} {bal_unit}（已载入 {cap_cnt} 款常用模型及实时单价，{cap_desc}）。",
                }
        except Exception as exc:
            return {"ok": False, "message": f"叮当共振连接失败：{exc}"}
    if row["protocol"] in ("manju_image", "manju_video"):
        api_key = (row["api_key"] or "").strip()
        if not api_key:
            with db_session() as conn:
                sib = conn.execute(
                    "SELECT api_key FROM model_providers WHERE protocol IN ('manju_image', 'manju_video') AND api_key != '' LIMIT 1"
                ).fetchone()
                if sib:
                    api_key = str(sib["api_key"]).strip()
        if not api_key:
            return {"ok": False, "message": "尚未填写 manju.my API Key (sk-...)，请点击编辑填入后再测试（生图与视频共用同一把密钥）。"}
        base = (row["base_url"] or "https://manju.my").rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        try:
            async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
                r = await client.get(
                    f"{base}/v1/models",
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "User-Agent": "MK-Drama-Studio/1.0",
                    },
                )
                if r.status_code == 401:
                    return {"ok": False, "message": "manju.my API Key 鉴权失败 (401)，请检查密钥是否正确。"}
                if r.status_code == 403:
                    return {"ok": False, "message": "manju.my 权限不足或令牌受限 (403)。"}
                if r.status_code < 400:
                    data = r.json()
                    models = [str(m.get("id") or "") for m in (data.get("data") or []) if isinstance(m, dict)]
                    target_model = row["model_name"] or ("gpt-image-2.6" if row["protocol"] == "manju_image" else "seedance-2.5")
                    has_target = target_model in models
                    tip = f"已确认包含 {target_model}" if has_target else f"共拉取 {len(models)} 个可用模型"
                    cap_tip = "支持最多 15 张无损参考图免费生图" if row["protocol"] == "manju_image" else "支持多图 + 人物音色音频参考真实出片"
                    return {
                        "ok": True,
                        "message": f"manju.my 连通成功！{tip}，{cap_tip}。",
                    }
                return {"ok": False, "message": f"manju.my 返回异常状态 ({r.status_code})"}
        except Exception as exc:
            return {"ok": False, "message": f"manju.my 连接失败：{exc}"}
    if row["protocol"] == "zzai_image":
        if not row["api_key"]:
            return {"ok": False, "message": "尚未填写 ZZAI API Key。"}
        base = (row["base_url"] or "https://api.seedance.nz").rstrip("/")
        try:
            async with httpx.AsyncClient(timeout=12.0) as client:
                r = await client.get(
                    f"{base}/v1/videos?limit=1",
                    headers={
                        "Authorization": f"Bearer {row['api_key']}",
                        "User-Agent": "MK-Drama-Studio/1.0",
                    },
                )
                if r.status_code == 401:
                    return {"ok": False, "message": "ZZAI API Key 鉴权失败 (401)，请检查密钥是否正确。"}
                if r.status_code < 500:
                    return {
                        "ok": True,
                        "message": f"ZZAI 生图 API 连通成功！已启用 {len(ZZAI_IMAGE_MODELS)} 款低价生图模型（含自动参考图上传）。",
                    }
                return {"ok": False, "message": f"ZZAI 网关返回异常状态 ({r.status_code})"}
        except Exception as exc:
            return {"ok": False, "message": f"ZZAI 连接失败：{exc}"}
    if row["protocol"] == "onion_create":
        try:
            models = await _fetch_onion_models(row, row["capability"])
            _CATALOG_CACHE.pop(row["capability"], None)
            return {
                "ok": True,
                "message": f"洋葱创作连通成功！已实时拉取 {len(models)} 款可用模型。",
            }
        except Exception as exc:
            return {"ok": False, "message": f"洋葱创作连接失败：{exc}"}
    if row["protocol"] == "mock":
        return {"ok": True, "message": f"[{row['name']}] 内置 Mock 模拟引擎就绪，可直接运行全流程。"}
    if row["capability"] == "llm" and row["protocol"] in ("openai_compatible", "google_gemini", "gemini_cli"):
        try:
            adapter, _ = get_llm_adapter(provider_id)
            reply = await adapter.generate_text("仅回复 OK 两个字。", "ping")
            return {"ok": True, "message": f"连通成功！模型响应：{reply[:80]}"}
        except Exception as exc:
            return {"ok": False, "message": f"连接失败：{exc}"}
    if not row["base_url"] or not row["api_key"]:
        return {"ok": False, "message": "尚未填写 Base URL 或 API Key；填完并对接对应厂商协议后即可启用。"}
    return {"ok": True, "message": f"配置字段已完整（Base URL: {row['base_url']}），待绑定具体厂商协议适配器后发起真实请求。"}
