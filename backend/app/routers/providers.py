import asyncio
import base64
import logging
import re
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException
from PIL import Image
from pydantic import BaseModel, Field

from ..adapters import get_image_adapter, get_llm_adapter
from ..adapters.base import ImageGenRequest
from ..config import DATA_DIR
from ..database import db_session, dumps, loads, now_iso
from ..services.media_service import detect_real_image_ext, normalize_image_file_format

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/providers", tags=["providers"])

DEFAULT_HD_ENHANCE_PROMPT = (
    "提高图1的分辨率和清晰度，并重新生成，注意要保持整个场景的光影、光照、色调、氛围、配色等都不变，人物穿着长相也不变。"
)
DEFAULT_HD_PRIMARY_MODEL_ID = "doubao-seedream-5-5-261028"
DEFAULT_HD_FALLBACK_MODEL_ID = "seedream-v5.5-t2i"
_HD_ENHANCE_SETTING_KEY = "hd_enhance_config"
_PINNED_MODELS_SETTING_KEY = "pinned_models_v1"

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

WLZAI_PUBLIC_CONFIG_URL = (
    "https://br-proud-kea-227e827b.supabase.aidap-global.cn-beijing.volces.com"
    "/functions/v1/api-proxy-v2?publicConfig=1"
)

_WLZAI_WLZ_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "4:5", "5:4", "1:2", "2:1", "3:7", "7:3", "auto"]
_WLZAI_SEEDREAM_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "21:9", "auto"]
_WLZAI_EXT_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "4:5", "5:4", "21:9", "auto"]
_WLZAI_HUNYUAN_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "auto"]

WLZAI_IMAGE_MODELS = [
    {
        "model_id": "WLZ-Lite",
        "config_key": "img_gpt2",
        "name": "WLZ-Lite (微粒子AI · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _WLZAI_WLZ_RATIOS,
        "max_images": 16,
        "default_price": 0.02,
        "price_label": "¥0.02/张",
    },
    {
        "model_id": "WLZ-Flash",
        "config_key": "img_flare",
        "name": "WLZ-Flash (微粒子AI · 16图参考·极速)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _WLZAI_WLZ_RATIOS,
        "max_images": 16,
        "default_price": 0.02,
        "price_label": "¥0.02/张",
    },
    {
        "model_id": "WLZ-Pro",
        "config_key": "img_sunburst",
        "name": "WLZ-Pro (微粒子AI · 16图参考·高画质)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _WLZAI_WLZ_RATIOS,
        "max_images": 16,
        "default_price": 0.02,
        "price_label": "¥0.02/张",
    },
    {
        "model_id": "Seedream 5.5",
        "config_key": "img_seedream55pro",
        "name": "Seedream 5.5 (微粒子AI · 10图参考)",
        "resolutions": ["1K", "2K"],
        "allowed_ratios": _WLZAI_SEEDREAM_RATIOS,
        "max_images": 10,
        "default_price": 0.04,
        "price_label": "¥0.04/张",
    },
    {
        "model_id": "Lyra · Seedream 5.5",
        "config_key": "img_lyra55",
        "name": "Lyra · Seedream 5.5 (微粒子AI · 9图参考)",
        "resolutions": ["1K", "2K"],
        "allowed_ratios": _WLZAI_EXT_RATIOS,
        "max_images": 9,
        "default_price": 0.06,
        "price_label": "¥0.06/张",
    },
    {
        "model_id": "Muse Image 2.0",
        "config_key": "img_museimage",
        "name": "Muse Image 2.0 (微粒子AI · 10图参考)",
        "resolutions": ["1K", "2K"],
        "allowed_ratios": _WLZAI_SEEDREAM_RATIOS,
        "max_images": 10,
        "default_price": 0.04,
        "price_label": "¥0.04/张",
    },
    {
        "model_id": "Hunyuan 3.5",
        "config_key": "img_hunyuan",
        "name": "混元 Hunyuan 3.5 (微粒子AI · 10图参考)",
        "resolutions": ["1K", "2K"],
        "allowed_ratios": _WLZAI_HUNYUAN_RATIOS,
        "max_images": 10,
        "default_price": 0.04,
        "price_label": "¥0.04/张",
    },
    {
        "model_id": "MiniMax H3 Image",
        "config_key": "img_minimax",
        "name": "MiniMax H3 Image (微粒子AI · 6图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _WLZAI_EXT_RATIOS,
        "max_images": 6,
        "default_price": 0.12,
        "dynamic_prices": {"1K": 0.12, "2K": 0.12, "4K": 0.36},
        "price_label": "¥0.12/张起 (4K ¥0.36 · 图生图+¥0.03/图)",
    },
    {
        "model_id": "WCH3",
        "config_key": "img_wch3",
        "name": "异帧 WCH3 (微粒子AI · 4图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _WLZAI_EXT_RATIOS,
        "max_images": 4,
        "default_price": 0.10,
        "price_label": "¥0.10/张",
    },
    {
        "model_id": "WCH3 Pro",
        "config_key": "img_wch3pro",
        "name": "异帧 WCH3 Pro (微粒子AI · 4图参考·旗舰)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _WLZAI_EXT_RATIOS,
        "max_images": 4,
        "default_price": 0.20,
        "price_label": "¥0.20/张",
    },
]

DAPENGYOU_GUIDE_MD_URL = "https://api.dapengyouai.me/image-tools/api-guide/downstream-v1.md"
_DAPENGYOU_PRICE_CACHE: tuple[float, dict[str, Any]] | None = None

_DP_GEMINI_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "4:5", "5:4", "21:9", "auto"]
_DP_IMAGE_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "21:9", "auto"]

DAPENGYOU_BANANA_MODELS = [
    {
        "model_id": "gemini-3.1-flash-image",
        "price_key": "banana_2",
        "name": "Banana 2 (大朋友AI · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_GEMINI_RATIOS,
        "max_images": 16,
        "default_price": 0.05,
    },
    {
        "model_id": "gemini-nano-banana-2.1",
        "price_key": "banana_21",
        "name": "Banana 2.1 (大朋友AI · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_GEMINI_RATIOS,
        "max_images": 16,
        "default_price": 0.05,
    },
    {
        "model_id": "gemini-3-pro-image",
        "price_key": "banana_pro",
        "name": "Banana Pro (大朋友AI · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_GEMINI_RATIOS,
        "max_images": 16,
        "default_price": 0.07,
    },
]

DAPENGYOU_BANANA3_MODELS = [
    {
        "model_id": "gemini-nano-banana-3",
        "price_key": "banana3",
        "name": "Banana 3 (大朋友AI · 16图参考·支持8K)",
        "resolutions": ["1K", "2K", "4K", "8K"],
        "allowed_ratios": _DP_GEMINI_RATIOS,
        "max_images": 16,
        "default_price": 0.10,
    },
]

DAPENGYOU_IMAGE_MODELS = [
    {
        "model_id": "gpt-image-2.6",
        "price_key": "image",
        "name": "GPT Image 2.6 (大朋友AI · 普通4K · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.003,
    },
    {
        "model_id": "gpt-image-2.6-flare",
        "price_key": "image",
        "name": "GPT Image 2.6 Flare (大朋友AI · 普通4K · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.003,
    },
    {
        "model_id": "gpt-image-2.6-sunburst",
        "price_key": "image",
        "name": "GPT Image 2.6 Sunburst (大朋友AI · 普通4K · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.003,
    },
    {
        "model_id": "gpt-image-2.5",
        "price_key": "image",
        "name": "GPT Image 2.5 (大朋友AI · 普通4K · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.003,
    },
    {
        "model_id": "gpt-image-2.5-flare",
        "price_key": "image",
        "name": "GPT Image 2.5 Flare (大朋友AI · 普通4K · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.003,
    },
    {
        "model_id": "gpt-image-2.5-sunburst",
        "price_key": "image",
        "name": "GPT Image 2.5 Sunburst (大朋友AI · 普通4K · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.003,
    },
    {
        "model_id": "gpt-image-2",
        "price_key": "image",
        "name": "GPT Image 2 (大朋友AI · 普通4K · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.003,
    },
]

DAPENGYOU_NATIVE_MODELS = [
    {
        "model_id": "gpt-image-2.6-flare",
        "price_key": "native",
        "name": "原生 Image 2.6 Flare (大朋友AI · 原生通道 · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.22,
    },
    {
        "model_id": "gpt-image-2.6-sunburst",
        "price_key": "native",
        "name": "原生 Image 2.6 Sunburst (大朋友AI · 原生通道 · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.22,
    },
    {
        "model_id": "gpt-image-2.5-flare",
        "price_key": "native",
        "name": "原生 Image 2.5 Flare (大朋友AI · 原生通道 · 16图参考)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.22,
    },
    {
        "model_id": "gpt-image-2.6-flare-zj",
        "price_key": "native",
        "name": "原生 Image 2.6 Flare ZJ (大朋友AI · 原生通道)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.22,
    },
    {
        "model_id": "gpt-image-2.6-sunburst-zj",
        "price_key": "native",
        "name": "原生 Image 2.6 Sunburst ZJ (大朋友AI · 原生通道)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.22,
    },
    {
        "model_id": "gpt-image-2.5-flare-zj",
        "price_key": "native",
        "name": "原生 Image 2.5 Flare ZJ (大朋友AI · 原生通道)",
        "resolutions": ["1K", "2K", "4K"],
        "allowed_ratios": _DP_IMAGE_RATIOS,
        "max_images": 16,
        "default_price": 0.22,
    },
]

_AICREATE_RATIO_IDX_MAP = {
    1: "1:1",
    2: "3:4",
    3: "16:9",
    4: "4:3",
    5: "9:16",
    6: "2:3",
    7: "3:2",
    8: "21:9",
}
_AICREATE_DEFAULT_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "21:9", "auto"]

# Fallback aicreate image presets used only if both /api/v1/models and /api/public/image-models are unreachable
AICREATE_FALLBACK_IMAGE_MODELS = [
    {
        "model_id": "seedream-5.5",
        "name": "Seedream 5.5 (aicreate)",
        "resolutions": ["1K", "1.5K", "2K", "4K"],
        "price_label": "2~5积分/张",
        "default_price": 3.0,
    },
    {
        "model_id": "seedream-5.0-pro",
        "name": "Seedream 5.0 Pro (aicreate)",
        "resolutions": ["1K", "1.5K", "2K"],
        "price_label": "7积分/张",
        "default_price": 7.0,
    },
    {
        "model_id": "nano-banana-3",
        "name": "NB 3 (aicreate)",
        "resolutions": ["1K", "2K"],
        "price_label": "2~4.6积分/张",
        "default_price": 3.0,
    },
    {
        "model_id": "nano-banana-2.1",
        "name": "NB 2.1 (aicreate)",
        "resolutions": ["1K", "2K"],
        "price_label": "2积分/张",
        "default_price": 2.0,
    },
    {
        "model_id": "gpt-image-2.6",
        "name": "GPT Image 2.6 (aicreate)",
        "resolutions": ["1K", "2K"],
        "price_label": "3~4积分/张",
        "default_price": 4.0,
    },
    {
        "model_id": "gpt-image-2.5",
        "name": "GPT Image 2.5 (aicreate)",
        "resolutions": ["1K", "2K", "4K"],
        "price_label": "3~19积分/张",
        "default_price": 4.0,
    },
    {
        "model_id": "gpt-image-2.0",
        "name": "GPT Image 2 (aicreate)",
        "resolutions": ["1K", "2K", "4K"],
        "price_label": "2~5积分/张",
        "default_price": 2.0,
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

        quality_opts = (
            [
                {"value": "低画质", "label": "低画质"},
                {"value": "标准画质", "label": "标准画质"},
                {"value": "高清画质", "label": "高清画质"},
            ]
            if capability == "image" and mid in ("tt-image-2.5", "tt-image-2.6")
            else []
        )
        items.append(
            {
                "key": f"{provider_row['id']}::{mid}",
                "provider_id": provider_row["id"],
                "provider_name": provider_row["name"],
                "model_id": mid,
                "name": dm["name"],
                "resolutions": res_list,
                "resolution_options": res_opts,
                "quality_options": quality_opts,
                "format_options": [],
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


async def _fetch_wlzai_catalog(provider_row: Any) -> list[dict[str, Any]]:
    """
    Build 微粒子AI (wlzai.top) image model catalog enriched with live real-time pricing:
    1) Fetches live `pointsPerImage` from wlzai.top's publicConfig endpoint (1 积分 = ¥0.01, works without API key).
    2) If an API key is configured, also queries GET /v1/models for any live per-model price overrides.
    """
    live_points_by_cfg_key: dict[str, float] = {}
    live_points_by_model: dict[str, float] = {}

    base = (provider_row["base_url"] or "https://wlzai.top/v1").strip().rstrip("/")
    if not base.endswith("/v1"):
        base = f"{base}/v1"
    api_key = (provider_row["api_key"] or "").strip()

    async with httpx.AsyncClient(timeout=8.0, follow_redirects=True) as client:
        # 1. Public real-time pricing config (same source wlzai.top/#models uses)
        try:
            r_pub = await client.get(
                WLZAI_PUBLIC_CONFIG_URL,
                headers={"User-Agent": "MK-Drama-Studio/1.0"},
            )
            if r_pub.status_code == 200:
                pdata = r_pub.json()
                cfg_map = pdata.get("config") if isinstance(pdata, dict) else None
                if isinstance(cfg_map, dict):
                    for ck, cv in cfg_map.items():
                        if not isinstance(cv, dict):
                            continue
                        pts = cv.get("pointsPerImage")
                        if isinstance(pts, (int, float)) and pts > 0:
                            live_points_by_cfg_key[str(ck)] = float(pts)
                            m_name = str(cv.get("model") or "").strip()
                            if m_name:
                                live_points_by_model[m_name.lower()] = float(pts)
        except Exception:
            pass

        # 2. Authenticated /v1/models check if API key is set
        if api_key:
            try:
                r_mod = await client.get(
                    f"{base}/models",
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "User-Agent": "MK-Drama-Studio/1.0",
                    },
                )
                if r_mod.status_code == 200:
                    mdata = r_mod.json()
                    mlist = mdata.get("data") if isinstance(mdata, dict) else (mdata if isinstance(mdata, list) else [])
                    for m in mlist or []:
                        if not isinstance(m, dict):
                            continue
                        mid = str(m.get("id") or m.get("model") or "").strip()
                        if not mid:
                            continue
                        pts = m.get("points_per_image") or m.get("pointsPerImage") or m.get("points")
                        if isinstance(pts, (int, float)) and pts > 0:
                            live_points_by_model[mid.lower()] = float(pts)
            except Exception:
                pass

    items: list[dict[str, Any]] = []
    for wm in WLZAI_IMAGE_MODELS:
        mid = wm["model_id"]
        res_list = list(wm["resolutions"])
        dyn_prices: dict[str, float] | None = wm.get("dynamic_prices")

        live_pts = (
            live_points_by_model.get(mid.lower())
            or live_points_by_cfg_key.get(str(wm.get("config_key") or ""))
        )
        if dyn_prices:
            price_label = wm["price_label"]
            res_opts = [
                {"value": r_val, "price": round(float(dyn_prices.get(r_val, wm["default_price"])), 4)}
                for r_val in res_list
            ]
        else:
            rmb = round(live_pts * 0.01, 4) if live_pts and live_pts > 0 else float(wm["default_price"])
            rmb_str = f"{rmb:.2f}" if rmb >= 0.01 else _fmt_price_num(rmb)
            price_label = f"¥{rmb_str}/张"
            res_opts = [{"value": r_val, "price": round(rmb, 4)} for r_val in res_list]

        wlz_format_opts = (
            [
                {"value": "png", "label": "PNG"},
                {"value": "jpeg", "label": "JPEG"},
            ]
            if mid in ("WLZ-Lite", "WLZ-Flash", "WLZ-Pro")
            else []
        )
        items.append(
            {
                "key": f"{provider_row['id']}::{mid}",
                "provider_id": provider_row["id"],
                "provider_name": provider_row["name"],
                "model_id": mid,
                "name": wm["name"],
                "resolutions": res_list,
                "resolution_options": res_opts,
                "quality_options": [],
                "format_options": wlz_format_opts,
                "allowed_durations": [],
                "allowed_ratios": list(wm["allowed_ratios"]),
                "max_images": int(wm["max_images"]),
                "billing_mode": "per_task",
                "price_label": price_label,
                "reference_mode": "multi_ref",
            }
        )
    return items


async def _fetch_dapengyou_live_prices(refresh: bool = False) -> dict[str, Any]:
    """
    Fetch real-time standard pricing table from https://api.dapengyouai.me/image-tools/api-guide/downstream-v1.md
    (Section 08) with 5-min caching and safe fallback to verified defaults.
    """
    global _DAPENGYOU_PRICE_CACHE
    now = time.time()
    if not refresh and _DAPENGYOU_PRICE_CACHE and (now - _DAPENGYOU_PRICE_CACHE[0]) < _CACHE_TTL_SEC:
        return _DAPENGYOU_PRICE_CACHE[1]

    prices: dict[str, Any] = {
        "banana_2": 0.05,
        "banana_21": 0.05,
        "banana_pro": 0.07,
        "banana3": 0.10,
        "image": 0.003,
        "native_low": 0.17,
        "native_med": 0.22,
        "native_high": 0.40,
    }
    try:
        async with httpx.AsyncClient(timeout=8.0, follow_redirects=True) as client:
            r = await client.get(
                DAPENGYOU_GUIDE_MD_URL,
                headers={"User-Agent": "MK-Drama-Studio/1.0"},
            )
            if r.status_code == 200 and r.text:
                for line in r.text.splitlines():
                    s = line.strip()
                    if not s.startswith("|"):
                        continue
                    cols = [c.strip() for c in s.strip("|").split("|")]
                    if len(cols) < 3:
                        continue
                    ch, price_col = cols[0].lower(), cols[2]
                    nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", price_col)]
                    if ch == "banana" and len(nums) >= 3:
                        prices["banana_2"], prices["banana_21"], prices["banana_pro"] = nums[0], nums[1], nums[2]
                    elif ch == "banana3" and len(nums) >= 1:
                        prices["banana3"] = nums[0]
                    elif ch == "image" and len(nums) >= 1:
                        prices["image"] = nums[0]
                    elif ch == "native" and len(nums) >= 3:
                        prices["native_low"], prices["native_med"], prices["native_high"] = nums[0], nums[1], nums[2]
    except Exception:
        pass

    _DAPENGYOU_PRICE_CACHE = (now, prices)
    return prices


async def _fetch_dapengyou_catalog(provider_row: Any, refresh: bool = False) -> list[dict[str, Any]]:
    proto = provider_row["protocol"]
    preset_map = {
        "dapengyou_banana": DAPENGYOU_BANANA_MODELS,
        "dapengyou_banana3": DAPENGYOU_BANANA3_MODELS,
        "dapengyou_image": DAPENGYOU_IMAGE_MODELS,
        "dapengyou_native": DAPENGYOU_NATIVE_MODELS,
    }
    presets = preset_map.get(proto, [])
    live_prices = await _fetch_dapengyou_live_prices(refresh=refresh)

    # Optionally check key-visible models if API key is configured (keep presets on error per Section 02)
    visible_ids: set[str] | None = None
    api_key = (provider_row["api_key"] or "").strip()
    if api_key:
        base = (provider_row["base_url"] or "https://api.dapengyouai.me").strip().rstrip("/")
        for suffix in ("/v1beta", "/v1"):
            if base.endswith(suffix):
                base = base[: -len(suffix)].rstrip("/")
        try:
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=True) as client:
                if proto in ("dapengyou_banana", "dapengyou_banana3"):
                    r = await client.get(
                        f"{base}/v1beta/models",
                        headers={"x-goog-api-key": api_key, "User-Agent": "MK-Drama-Studio/1.0"},
                    )
                    if r.status_code == 200:
                        raw_m = r.json().get("models") or []
                        ids = {
                            (str(m.get("name") or "")[7:] if str(m.get("name") or "").startswith("models/") else str(m.get("name") or "")).strip()
                            for m in raw_m
                            if isinstance(m, dict)
                        }
                        ids.discard("")
                        if ids:
                            visible_ids = ids
                else:
                    r = await client.get(
                        f"{base}/v1/models",
                        headers={"Authorization": f"Bearer {api_key}", "User-Agent": "MK-Drama-Studio/1.0"},
                    )
                    if r.status_code == 200:
                        raw_m = r.json().get("data") or []
                        ids = {str(m.get("id") or "").strip() for m in raw_m if isinstance(m, dict)}
                        ids.discard("")
                        if ids:
                            visible_ids = ids
        except Exception:
            pass

    items: list[dict[str, Any]] = []
    for dm in presets:
        mid = dm["model_id"]
        if visible_ids is not None and mid not in visible_ids:
            # Keep preset if none of the channel presets matched (avoid emptying catalog)
            if any(p["model_id"] in visible_ids for p in presets):
                continue

        pkey = dm["price_key"]
        if pkey == "native":
            p_low = float(live_prices["native_low"])
            p_med = float(live_prices["native_med"])
            p_high = float(live_prices["native_high"])
            price_label = f"${_fmt_price_num(p_low)}~${_fmt_price_num(p_high)}/张 (标准${_fmt_price_num(p_med)})"
            eff_price = p_med
        else:
            eff_price = float(live_prices.get(pkey, dm["default_price"]))
            price_label = f"${_fmt_price_num(eff_price)}/张"

        res_list = list(dm["resolutions"])
        res_opts = [{"value": r_val, "price": round(eff_price, 4)} for r_val in res_list]
        if proto == "dapengyou_image":
            dp_quality_opts = [
                {"value": "auto", "label": "自动"},
                {"value": "medium", "label": "中"},
                {"value": "high", "label": "高"},
            ]
            dp_format_opts = [
                {"value": "png", "label": "PNG"},
                {"value": "jpeg", "label": "JPEG"},
                {"value": "webp", "label": "WebP"},
            ]
        elif proto == "dapengyou_native":
            p_low_s = _fmt_price_num(float(live_prices["native_low"]))
            p_med_s = _fmt_price_num(float(live_prices["native_med"]))
            p_high_s = _fmt_price_num(float(live_prices["native_high"]))
            dp_quality_opts = [
                {"value": "low", "label": f"低 (${p_low_s})"},
                {"value": "medium", "label": f"中 (${p_med_s})"},
                {"value": "high", "label": f"高 (${p_high_s})"},
                {"value": "xhigh", "label": f"超高 (${p_high_s})"},
                {"value": "max", "label": f"极致 (${p_high_s})"},
            ]
            dp_format_opts = [
                {"value": "png", "label": "PNG"},
                {"value": "jpeg", "label": "JPEG"},
                {"value": "webp", "label": "WebP"},
            ]
        elif proto == "dapengyou_banana3":
            dp_quality_opts = []
            dp_format_opts = [
                {"value": "png", "label": "PNG"},
                {"value": "jpeg", "label": "JPEG"},
                {"value": "webp", "label": "WebP"},
            ]
        else:
            dp_quality_opts = []
            dp_format_opts = []

        items.append(
            {
                "key": f"{provider_row['id']}::{mid}",
                "provider_id": provider_row["id"],
                "provider_name": provider_row["name"],
                "model_id": mid,
                "name": dm["name"],
                "resolutions": res_list,
                "resolution_options": res_opts,
                "quality_options": dp_quality_opts,
                "format_options": dp_format_opts,
                "allowed_durations": [],
                "allowed_ratios": list(dm["allowed_ratios"]),
                "max_images": int(dm["max_images"]),
                "billing_mode": "per_task",
                "price_label": price_label,
                "reference_mode": "multi_ref",
            }
        )
    return items


def _aicreate_fmt_pts_label(prices_map: dict[str, float], fallback_price: float) -> tuple[str, list[dict[str, Any]]]:
    vals = [float(v) for v in prices_map.values() if isinstance(v, (int, float)) and v > 0]
    if not vals and fallback_price > 0:
        vals = [float(fallback_price)]
    res_opts = [
        {"value": str(k).upper(), "price": round(float(v), 4)}
        for k, v in prices_map.items()
        if isinstance(v, (int, float)) and v > 0
    ]
    if not vals:
        return "aicreate 按次", res_opts
    lo, hi = min(vals), max(vals)
    if abs(hi - lo) < 1e-6:
        return f"{_fmt_price_num(lo)}积分/张", res_opts
    return f"{_fmt_price_num(lo)}~{_fmt_price_num(hi)}积分/张", res_opts


def _aicreate_norm_base(raw_base: str) -> str:
    base = (raw_base or "https://aicreate.site:9000").strip().rstrip("/")
    for suffix in ("/api/v1", "/v1", "/api"):
        if base.endswith(suffix):
            base = base[: -len(suffix)].rstrip("/")
    return base or "https://aicreate.site:9000"


async def _fetch_aicreate_catalog(provider_row: Any) -> list[dict[str, Any]]:
    """
    Build aicreate (aicreate.site:9000) real-time image model catalog:
    1) When API Key is configured: calls GET /api/v1/models for exact callable API model IDs, variants, and real-time prices.
    2) Otherwise (or as fallback): calls public GET /api/public/image-models (no key required) and merges channels cleanly by model family with real-time lowest/range pricing.
    """
    base = _aicreate_norm_base(provider_row["base_url"])
    api_key = (provider_row["api_key"] or "").strip()

    async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
        # 1. Authenticated exact API catalog (best: exact callable model IDs + variants + live prices)
        if api_key:
            try:
                r = await client.get(
                    f"{base}/api/v1/models",
                    headers={
                        "X-API-Key": api_key,
                        "Authorization": f"Bearer {api_key}",
                        "User-Agent": "MK-Drama-Studio/1.0",
                    },
                )
                if r.status_code == 200:
                    payload = r.json()
                    raw_imgs = payload.get("image") if isinstance(payload, dict) else []
                    if isinstance(raw_imgs, list) and raw_imgs:
                        items: list[dict[str, Any]] = []
                        seen_ids: set[str] = set()
                        for m in raw_imgs:
                            if not isinstance(m, dict):
                                continue
                            mid = str(m.get("model") or "").strip()
                            if not mid or mid in seen_ids:
                                continue
                            seen_ids.add(mid)
                            dname = str(m.get("name") or mid).strip()
                            res_list = [str(x).upper() for x in (m.get("resolutions") or ["1K", "2K"]) if str(x).strip()]
                            pmap = m.get("prices") if isinstance(m.get("prices"), dict) else {}
                            base_p = float(m.get("price") or 0)
                            plabel, res_opts = _aicreate_fmt_pts_label(pmap, base_p)
                            if not res_opts and base_p > 0:
                                res_opts = [{"value": rv, "price": round(base_p, 4)} for rv in res_list]
                            items.append(
                                {
                                    "key": f"{provider_row['id']}::{mid}",
                                    "provider_id": provider_row["id"],
                                    "provider_name": provider_row["name"],
                                    "model_id": mid,
                                    "name": f"{dname} (aicreate)",
                                    "resolutions": res_list or ["1K", "2K"],
                                    "resolution_options": res_opts,
                                    "allowed_durations": [],
                                    "allowed_ratios": list(_AICREATE_DEFAULT_RATIOS),
                                    "max_images": 10,
                                    "billing_mode": "per_task",
                                    "price_label": plabel,
                                    "reference_mode": "multi_ref",
                                }
                            )
                            # Include channel variants if multiple distinct variants exist
                            variants = m.get("variants") if isinstance(m.get("variants"), list) else []
                            if len(variants) > 1:
                                for v in variants:
                                    if not isinstance(v, dict):
                                        continue
                                    vmid = str(v.get("model") or "").strip()
                                    if not vmid or vmid in seen_ids:
                                        continue
                                    seen_ids.add(vmid)
                                    suffix = vmid[len(mid) :].lstrip("-_") if vmid.startswith(mid) else vmid
                                    vres = [str(x).upper() for x in (v.get("resolutions") or res_list) if str(x).strip()]
                                    vpmap = v.get("prices") if isinstance(v.get("prices"), dict) else {}
                                    vp = float(v.get("price") or base_p)
                                    vlabel, vopts = _aicreate_fmt_pts_label(vpmap, vp)
                                    if not vopts and vp > 0:
                                        vopts = [{"value": rv, "price": round(vp, 4)} for rv in vres]
                                    items.append(
                                        {
                                            "key": f"{provider_row['id']}::{vmid}",
                                            "provider_id": provider_row["id"],
                                            "provider_name": provider_row["name"],
                                            "model_id": vmid,
                                            "name": f"{dname} [{suffix}] (aicreate)",
                                            "resolutions": vres or ["1K", "2K"],
                                            "resolution_options": vopts,
                                            "allowed_durations": [],
                                            "allowed_ratios": list(_AICREATE_DEFAULT_RATIOS),
                                            "max_images": 10,
                                            "billing_mode": "per_task",
                                            "price_label": vlabel,
                                            "reference_mode": "multi_ref",
                                        }
                                    )
                        if items:
                            return items
            except Exception:
                pass

        # 2. Public real-time catalog (no key needed: GET /api/public/image-models, merged cleanly by model family)
        try:
            r_pub = await client.get(
                f"{base}/api/public/image-models",
                headers={"User-Agent": "MK-Drama-Studio/1.0"},
            )
            if r_pub.status_code == 200:
                pub_list = r_pub.json()
                if isinstance(pub_list, list) and pub_list:
                    # Merge 43 channel entries by stripped display name (skipping clearance TT duplicates for clean dropdown)
                    grouped: dict[str, dict[str, Any]] = {}
                    res_order = {"1K": 1, "1.5K": 2, "2K": 3, "4K": 4, "8K": 5}
                    for entry in pub_list:
                        if not isinstance(entry, dict):
                            continue
                        code = str(entry.get("code") or "").strip()
                        raw_name = str(entry.get("name") or code).strip()
                        if not code:
                            continue
                        # Strip channel prefix like "WL · ", "XC-ECO · ", "YH特特价 · "
                        if "·" in raw_name:
                            prefix, clean_name = [s.strip() for s in raw_name.split("·", 1)]
                        else:
                            prefix, clean_name = "", raw_name
                        # Skip "YH特特价" clearance duplicates in default grouped view so normal prices stay accurate
                        if "特特价" in prefix or clean_name.endswith(" TT"):
                            continue
                        # Normalize Sy per-res split names like "Seedream 5.5 1K" -> "Seedream 5.5"
                        clean_name = re.sub(r"\s+(?:1K|1\.5K|2K|4K)$", "", clean_name, flags=re.IGNORECASE).strip()

                        g = grouped.get(clean_name)
                        if not g:
                            g = {
                                "model_id": code,
                                "name": clean_name,
                                "res_prices": {},  # res -> min live price
                                "all_prices": [],
                                "ratios": set(),
                            }
                            grouped[clean_name] = g

                        res_list = [str(x).upper() for x in (entry.get("resolutions") or ["1K", "2K"]) if str(x).strip()]
                        pmap = entry.get("prices") if isinstance(entry.get("prices"), dict) else {}
                        base_p = float(entry.get("price") or 0)
                        for rv in res_list:
                            p_val = float(pmap.get(rv.lower()) or pmap.get(rv) or base_p or 0)
                            if p_val > 0:
                                g["all_prices"].append(p_val)
                                prev = g["res_prices"].get(rv)
                                if prev is None or p_val < prev:
                                    g["res_prices"][rv] = p_val
                        for idx in entry.get("ratios") or [1, 2, 3, 4, 5, 6, 7, 8]:
                            if isinstance(idx, int) and idx in _AICREATE_RATIO_IDX_MAP:
                                g["ratios"].add(_AICREATE_RATIO_IDX_MAP[idx])

                    items_pub: list[dict[str, Any]] = []
                    for cname, g in grouped.items():
                        sorted_res = sorted(g["res_prices"].keys(), key=lambda x: res_order.get(x, 99)) or ["1K", "2K"]
                        plabel, res_opts = _aicreate_fmt_pts_label(
                            {rv: g["res_prices"][rv] for rv in sorted_res if rv in g["res_prices"]},
                            min(g["all_prices"]) if g["all_prices"] else 0.0,
                        )
                        ordered_ratios = [r for r in _AICREATE_DEFAULT_RATIOS if r == "auto" or r in g["ratios"]]
                        if len(ordered_ratios) <= 1:
                            ordered_ratios = list(_AICREATE_DEFAULT_RATIOS)
                        items_pub.append(
                            {
                                "key": f"{provider_row['id']}::{g['model_id']}",
                                "provider_id": provider_row["id"],
                                "provider_name": provider_row["name"],
                                "model_id": g["model_id"],
                                "name": f"{cname} (aicreate)",
                                "resolutions": sorted_res,
                                "resolution_options": res_opts,
                                "allowed_durations": [],
                                "allowed_ratios": ordered_ratios,
                                "max_images": 10,
                                "billing_mode": "per_task",
                                "price_label": plabel,
                                "reference_mode": "multi_ref",
                            }
                        )
                    if items_pub:
                        return items_pub
        except Exception:
            pass

    # 3. Offline fallback
    return [
        {
            "key": f"{provider_row['id']}::{fm['model_id']}",
            "provider_id": provider_row["id"],
            "provider_name": provider_row["name"],
            "model_id": fm["model_id"],
            "name": fm["name"],
            "resolutions": list(fm["resolutions"]),
            "resolution_options": [{"value": rv, "price": fm["default_price"]} for rv in fm["resolutions"]],
            "allowed_durations": [],
            "allowed_ratios": list(_AICREATE_DEFAULT_RATIOS),
            "max_images": 10,
            "billing_mode": "per_task",
            "price_label": fm["price_label"],
            "reference_mode": "multi_ref",
        }
        for fm in AICREATE_FALLBACK_IMAGE_MODELS
    ]


def _load_pinned_models() -> dict[str, list[str]]:
    with db_session() as conn:
        row = conn.execute(
            "SELECT value_json FROM app_settings WHERE key = ?",
            (_PINNED_MODELS_SETTING_KEY,),
        ).fetchone()
    raw = loads(row["value_json"], {}) if row else {}
    if not isinstance(raw, dict):
        raw = {}
    out: dict[str, list[str]] = {"image": [], "video": []}
    for cap in ("image", "video"):
        vals = raw.get(cap)
        if isinstance(vals, list):
            seen: set[str] = set()
            clean: list[str] = []
            for v in vals:
                s = str(v or "").strip()
                if s and s not in seen:
                    seen.add(s)
                    clean.append(s)
            out[cap] = clean
    return out


def _save_pinned_models(data: dict[str, list[str]]) -> dict[str, list[str]]:
    clean: dict[str, list[str]] = {"image": [], "video": []}
    for cap in ("image", "video"):
        seen: set[str] = set()
        for v in data.get(cap) or []:
            s = str(v or "").strip()
            if s and s not in seen:
                seen.add(s)
                clean[cap].append(s)
    ts = now_iso()
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (_PINNED_MODELS_SETTING_KEY, dumps(clean), ts),
        )
    _CATALOG_CACHE.clear()
    return clean


def _apply_pinned_order(items: list[dict[str, Any]], capability: str) -> list[dict[str, Any]]:
    pinned_keys = _load_pinned_models().get(capability, [])
    pin_idx = {k: i for i, k in enumerate(pinned_keys)}
    enriched = [{**item, "is_pinned": item.get("key") in pin_idx} for item in items]
    if not pin_idx:
        return enriched
    pinned_part = [it for it in enriched if it.get("key") in pin_idx]
    pinned_part.sort(key=lambda it: pin_idx.get(str(it.get("key") or ""), 999999))
    unpinned_part = [it for it in enriched if it.get("key") not in pin_idx]
    return pinned_part + unpinned_part


class PinnedModelsPayload(BaseModel):
    image: list[str] = Field(default_factory=list)
    video: list[str] = Field(default_factory=list)


class TogglePinnedModelPayload(BaseModel):
    capability: str  # image | video
    model_key: str


@router.get("/pinned-models")
def get_pinned_models():
    return _load_pinned_models()


@router.put("/pinned-models")
def save_pinned_models(body: PinnedModelsPayload):
    return _save_pinned_models({"image": body.image, "video": body.video})


@router.post("/pinned-models/toggle")
def toggle_pinned_model(body: TogglePinnedModelPayload):
    cap = (body.capability or "").strip().lower()
    if cap not in ("image", "video"):
        raise HTTPException(status_code=400, detail="capability 仅支持 image 或 video")
    key = (body.model_key or "").strip()
    if not key:
        raise HTTPException(status_code=400, detail="缺少 model_key")
    cur = _load_pinned_models()
    lst = list(cur[cap])
    if key in lst:
        lst = [k for k in lst if k != key]
        pinned = False
    else:
        lst.append(key)
        pinned = True
    cur[cap] = lst
    saved = _save_pinned_models(cur)
    return {**saved, "pinned": pinned}


@router.get("/catalog")
async def get_model_catalog(capability: str = "video", refresh: bool = False):
    now = time.time()
    cached = _CATALOG_CACHE.get(capability)
    if not refresh and cached and (now - cached[0]) < _CACHE_TTL_SEC:
        return _apply_pinned_order(cached[1], capability)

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
        if r["protocol"] == "wlzai_image" and capability == "image":
            wlz_items = await _fetch_wlzai_catalog(r)
            catalog.extend(wlz_items)
            continue
        if r["protocol"] in ("dapengyou_banana", "dapengyou_banana3", "dapengyou_image", "dapengyou_native") and capability == "image":
            dp_items = await _fetch_dapengyou_catalog(r, refresh=refresh)
            catalog.extend(dp_items)
            continue
        if r["protocol"] == "aicreate_image" and capability == "image":
            ac_items = await _fetch_aicreate_catalog(r)
            catalog.extend(ac_items)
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
                zz_q_opts = (
                    [
                        {"value": "低画质", "label": "低画质"},
                        {"value": "标准画质", "label": "标准画质"},
                        {"value": "高清画质", "label": "高清画质"},
                    ]
                    if zm["model_id"] == "zhenzhen-image-g-v2.6-lowprice"
                    else []
                )
                catalog.append(
                    {
                        "key": f"{r['id']}::{zm['model_id']}",
                        "provider_id": r["id"],
                        "provider_name": r["name"],
                        "model_id": zm["model_id"],
                        "name": zm["name"],
                        "resolutions": zm["resolutions"],
                        "resolution_options": [],
                        "quality_options": zz_q_opts,
                        "format_options": [],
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
    return _apply_pinned_order(catalog, capability)


class HDEnhanceConfigPayload(BaseModel):
    primary_model_key: str = ""
    fallback_model_key: str = ""
    use_fallback: bool = True
    ratio: str = "original"
    resolution: str = "2K"
    prompt: str = DEFAULT_HD_ENHANCE_PROMPT


class HDEnhanceImagePayload(BaseModel):
    image_data_url: str
    primary_model_key: str | None = None
    fallback_model_key: str | None = None
    use_fallback: bool | None = None
    ratio: str | None = None
    resolution: str | None = None
    prompt: str | None = None


def _default_hd_model_keys(conn: Any) -> tuple[str, str]:
    """Dynamically resolve default primary (即梦 5.5 叮当) & fallback (Seedream 5.5 ZZAI) keys."""
    rows = conn.execute(
        "SELECT id, protocol FROM model_providers WHERE capability = 'image' AND is_enabled = 1 ORDER BY is_default DESC, created_at ASC"
    ).fetchall()
    primary = ""
    fallback = ""
    for r in rows:
        if r["protocol"] == "dingdang_image" and not primary:
            primary = f"{r['id']}::{DEFAULT_HD_PRIMARY_MODEL_ID}"
        if r["protocol"] == "zzai_image" and not fallback:
            fallback = f"{r['id']}::{DEFAULT_HD_FALLBACK_MODEL_ID}"
    return primary, fallback


def _load_hd_enhance_config() -> dict[str, Any]:
    with db_session() as conn:
        row = conn.execute(
            "SELECT value_json FROM app_settings WHERE key = ?",
            (_HD_ENHANCE_SETTING_KEY,),
        ).fetchone()
        stored = loads(row["value_json"], {}) if row else {}
        if not isinstance(stored, dict):
            stored = {}
        def_primary, def_fallback = _default_hd_model_keys(conn)

    use_fallback = bool(stored.get("use_fallback", True))
    primary_key = str(stored.get("primary_model_key") or "").strip() or def_primary
    if "fallback_model_key" in stored:
        fallback_key = str(stored.get("fallback_model_key") or "").strip()
    else:
        fallback_key = def_fallback
    ratio = str(stored.get("ratio") or "original").strip() or "original"
    resolution = str(stored.get("resolution") or "2K").strip().upper() or "2K"
    prompt = str(stored.get("prompt") or "").strip() or DEFAULT_HD_ENHANCE_PROMPT
    return {
        "primary_model_key": primary_key,
        "fallback_model_key": fallback_key,
        "use_fallback": use_fallback,
        "ratio": ratio,
        "resolution": resolution,
        "prompt": prompt,
        "default_prompt": DEFAULT_HD_ENHANCE_PROMPT,
    }


def _match_closest_standard_ratio(w: int, h: int) -> str:
    if w <= 0 or h <= 0:
        return "9:16"
    actual = w / h
    candidates = [
        ("16:9", 16 / 9),
        ("9:16", 9 / 16),
        ("1:1", 1.0),
        ("4:3", 4 / 3),
        ("3:4", 3 / 4),
        ("3:2", 3 / 2),
        ("2:3", 2 / 3),
        ("21:9", 21 / 9),
        ("9:21", 9 / 21),
    ]
    best = min(candidates, key=lambda item: abs(item[1] - actual))
    return best[0]


def _resolve_friendly_model_label(model_key: str) -> str:
    if not model_key:
        return "默认生图模型"
    pid, mid = model_key.split("::", 1) if "::" in model_key else ("", model_key)
    if pid == "prov_img_dp_native":
        for item in DAPENGYOU_NATIVE_MODELS:
            if item["model_id"] == mid:
                return item["name"]
    elif pid == "prov_img_dp_image":
        for item in DAPENGYOU_IMAGE_MODELS:
            if item["model_id"] == mid:
                return item["name"]
    for item in (
        DINGDANG_IMAGE_MODELS
        + WLZAI_IMAGE_MODELS
        + DAPENGYOU_BANANA_MODELS
        + DAPENGYOU_BANANA3_MODELS
        + DAPENGYOU_IMAGE_MODELS
        + DAPENGYOU_NATIVE_MODELS
        + AICREATE_FALLBACK_IMAGE_MODELS
        + ZZAI_IMAGE_MODELS
    ):
        if item["model_id"] == mid:
            return item["name"]
    return mid


def _cleanup_old_hd_tmp(tmp_dir: Path, max_age_sec: float = 7200.0) -> None:
    try:
        cutoff = time.time() - max_age_sec
        for fp in tmp_dir.iterdir():
            if fp.is_file() and fp.stat().st_mtime < cutoff:
                fp.unlink(missing_ok=True)
    except Exception:
        pass


@router.get("/hd-enhance-config")
def get_hd_enhance_config():
    return _load_hd_enhance_config()


@router.put("/hd-enhance-config")
def save_hd_enhance_config(body: HDEnhanceConfigPayload):
    ts = now_iso()
    payload = {
        "primary_model_key": (body.primary_model_key or "").strip(),
        "fallback_model_key": (body.fallback_model_key or "").strip(),
        "use_fallback": bool(body.use_fallback),
        "ratio": (body.ratio or "original").strip() or "original",
        "resolution": (body.resolution or "2K").strip().upper() or "2K",
        "prompt": (body.prompt or "").strip() or DEFAULT_HD_ENHANCE_PROMPT,
    }
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (_HD_ENHANCE_SETTING_KEY, dumps(payload), ts),
        )
    return _load_hd_enhance_config()


@router.post("/hd-enhance-image")
async def hd_enhance_image(body: HDEnhanceImagePayload):
    raw_img = (body.image_data_url or "").strip()
    if not raw_img:
        raise HTTPException(status_code=400, detail="缺少需要高清增强的原图数据")

    tmp_dir = DATA_DIR / "_hd_enhance"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    _cleanup_old_hd_tmp(tmp_dir)

    # 1. Materialize the clean untagged original image onto disk
    src_path: Path | None = None
    if raw_img.startswith("data:image/"):
        try:
            _, b64 = raw_img.split(",", 1)
            img_bytes = base64.b64decode(b64)
        except Exception:
            raise HTTPException(status_code=400, detail="原图 data URL 解码失败")
        ext = detect_real_image_ext(img_bytes) or ".png"
        src_path = tmp_dir / f"src_{uuid.uuid4().hex[:10]}{ext}"
        src_path.write_bytes(img_bytes)
        src_path = normalize_image_file_format(src_path)
    elif raw_img.startswith("/media/"):
        rel = raw_img[len("/media/") :].split("?")[0].lstrip("/\\")
        cand = (DATA_DIR / rel).resolve()
        if cand.is_file() and str(cand).startswith(str(DATA_DIR.resolve())):
            src_path = cand
    if not src_path or not src_path.is_file():
        raise HTTPException(status_code=400, detail="无法定位用于高清增强的原图文件")

    orig_w, orig_h = 1024, 1024
    try:
        with Image.open(src_path) as im:
            orig_w, orig_h = int(im.width), int(im.height)
    except Exception:
        pass

    # 2. Load saved config + merge optional overrides
    cfg = _load_hd_enhance_config()
    primary_key = (body.primary_model_key if body.primary_model_key is not None else cfg["primary_model_key"]).strip()
    fallback_key = (body.fallback_model_key if body.fallback_model_key is not None else cfg["fallback_model_key"]).strip()
    use_fallback = cfg["use_fallback"] if body.use_fallback is None else bool(body.use_fallback)
    ratio_cfg = (body.ratio if body.ratio is not None else cfg["ratio"]).strip() or "original"
    resolution = (body.resolution if body.resolution is not None else cfg["resolution"]).strip().upper() or "2K"
    prompt = (body.prompt if body.prompt is not None else cfg["prompt"]).strip() or DEFAULT_HD_ENHANCE_PROMPT
    prompt = re.sub(r"@图(\d+)", r"@图片\1", prompt)

    resolved_ratio = (
        _match_closest_standard_ratio(orig_w, orig_h)
        if ratio_cfg.lower() in ("original", "auto", "")
        else ratio_cfg
    )

    async def _invoke_model(model_key: str) -> Path:
        raw_prov = model_key or ""
        override_model = None
        if "::" in raw_prov:
            actual_prov_id, override_model = raw_prov.split("::", 1)
        else:
            actual_prov_id = raw_prov or None
        adapter, prov_cfg = get_image_adapter(actual_prov_id)
        if override_model:
            prov_cfg.model_name = override_model
        out_path = tmp_dir / f"hd_{uuid.uuid4().hex[:10]}.png"
        req = ImageGenRequest(
            prompt=prompt,
            output_path=out_path,
            title="截帧高清增强",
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

    # 3. Execute Primary model; if it fails and fallback is configured, automatically retry with Fallback model
    used_key = primary_key
    used_fallback = False
    primary_error: str | None = None
    out_path: Path | None = None
    try:
        out_path = await _invoke_model(primary_key)
    except Exception as exc:
        primary_error = str(exc)
        logger.warning("HD enhance primary model (%s) failed: %s", primary_key, exc)
        if use_fallback and fallback_key and fallback_key != primary_key:
            try:
                out_path = await _invoke_model(fallback_key)
                used_key = fallback_key
                used_fallback = True
            except Exception as fb_exc:
                raise HTTPException(
                    status_code=502,
                    detail=f"高清增强失败 — 默认模型报错：{primary_error[:180]}；备选模型报错：{str(fb_exc)[:180]}",
                )
        else:
            raise HTTPException(status_code=502, detail=f"高清增强失败：{primary_error[:240]}")

    if not out_path or not out_path.is_file():
        raise HTTPException(status_code=502, detail="高清增强未生成有效图片文件")

    # Convert to crisp lossless PNG data URL for immediate display & local person detection
    out_w, out_h = orig_w, orig_h
    try:
        with Image.open(out_path) as im:
            out_w, out_h = int(im.width), int(im.height)
            if out_path.suffix.lower() != ".png":
                png_path = out_path.with_suffix(".png")
                im.convert("RGB").save(png_path, format="PNG")
                out_path = png_path
    except Exception:
        pass

    b64_out = base64.b64encode(out_path.read_bytes()).decode("ascii")
    return {
        "image_data_url": f"data:image/png;base64,{b64_out}",
        "width": out_w,
        "height": out_h,
        "ratio_used": resolved_ratio,
        "resolution_used": resolution,
        "model_key_used": used_key,
        "model_used": _resolve_friendly_model_label(used_key),
        "used_fallback": used_fallback,
        "primary_error": primary_error,
    }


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
    if row["protocol"] == "wlzai_image":
        api_key = (row["api_key"] or "").strip()
        if not api_key:
            return {
                "ok": False,
                "message": "尚未填写微粒子AI API Key，请点击编辑填入（需在 wlzai.top 个人中心创建「图片/视频组」或「全部模型」密钥）。",
            }
        base = (row["base_url"] or "https://wlzai.top/v1").strip().rstrip("/")
        if not base.endswith("/v1"):
            base = f"{base}/v1"
        headers = {
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "MK-Drama-Studio/1.0",
        }
        try:
            async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
                bal_r, mod_r = await asyncio.gather(
                    client.get(f"{base}/balance", headers=headers),
                    client.get(f"{base}/models", headers=headers),
                )
                if bal_r.status_code == 401 or mod_r.status_code == 401:
                    return {
                        "ok": False,
                        "message": "微粒子AI API Key 鉴权失败 (401)，请检查密钥是否有效及是否为「图片/视频组」或「全部模型」密钥。",
                    }
                if bal_r.status_code >= 400 and mod_r.status_code >= 400:
                    return {"ok": False, "message": f"微粒子AI 返回异常状态 ({bal_r.status_code}/{mod_r.status_code})"}
                bal_desc = ""
                if bal_r.status_code == 200:
                    try:
                        bdata = bal_r.json()
                        pts = bdata.get("points") if isinstance(bdata, dict) else None
                        bal_val = bdata.get("balance") if isinstance(bdata, dict) else None
                        if isinstance(pts, (int, float)):
                            bal_desc = f"当前余额：{pts} 积分（约 ¥{pts * 0.01:.2f}），"
                        elif bal_val is not None:
                            bal_desc = f"当前余额：{bal_val}，"
                    except Exception:
                        pass
                _CATALOG_CACHE.pop(row["capability"], None)
                return {
                    "ok": True,
                    "message": f"微粒子AI (wlzai.top) 连通成功！{bal_desc}已启用 {len(WLZAI_IMAGE_MODELS)} 款生图模型及实时定价（支持本地无损参考图直传）。",
                }
        except Exception as exc:
            return {"ok": False, "message": f"微粒子AI 连接失败：{exc}"}
    if row["protocol"] in ("dapengyou_banana", "dapengyou_banana3", "dapengyou_image", "dapengyou_native"):
        proto = row["protocol"]
        group_names = {
            "dapengyou_banana": "banana 2/2.1/pro",
            "dapengyou_banana3": "banana 3-按次",
            "dapengyou_image": "image-4k",
            "dapengyou_native": "【原生】image 2.5/6",
        }
        group_label = group_names[proto]
        api_key = (row["api_key"] or "").strip()
        if not api_key:
            return {
                "ok": False,
                "message": f"尚未填写大朋友 AI ({group_label}) API Key，请点击编辑填入（需在 api.dapengyouai.me/keys 按「{group_label}」分组单独创建密钥，四组密钥不可混用）。",
            }
        base = (row["base_url"] or "https://api.dapengyouai.me").strip().rstrip("/")
        for suffix in ("/v1beta", "/v1"):
            if base.endswith(suffix):
                base = base[: -len(suffix)].rstrip("/")
        try:
            async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
                if proto in ("dapengyou_banana", "dapengyou_banana3"):
                    r = await client.get(
                        f"{base}/v1beta/models",
                        headers={"x-goog-api-key": api_key, "User-Agent": "MK-Drama-Studio/1.0"},
                    )
                else:
                    r = await client.get(
                        f"{base}/v1/models",
                        headers={"Authorization": f"Bearer {api_key}", "User-Agent": "MK-Drama-Studio/1.0"},
                    )
                if r.status_code == 401:
                    return {"ok": False, "message": f"大朋友 AI 鉴权失败 (401)，请检查「{group_label}」分组密钥是否正确。"}
                if r.status_code == 403:
                    return {"ok": False, "message": f"大朋友 AI 权限不足 (403)，请确认密钥分组为「{group_label}」。"}
                if r.status_code >= 400:
                    return {"ok": False, "message": f"大朋友 AI 返回异常状态 ({r.status_code})：{r.text[:180]}"}
                payload = r.json()
                if proto in ("dapengyou_banana", "dapengyou_banana3"):
                    models = [
                        (str(m.get("name") or "")[7:] if str(m.get("name") or "").startswith("models/") else str(m.get("name") or ""))
                        for m in (payload.get("models") or [])
                        if isinstance(m, dict)
                    ]
                else:
                    models = [str(m.get("id") or "") for m in (payload.get("data") or []) if isinstance(m, dict)]
                models = [m for m in models if m]
                _CATALOG_CACHE.pop(row["capability"], None)
                sample = "、".join(models[:4]) + ("…" if len(models) > 4 else "")
                return {
                    "ok": True,
                    "message": f"大朋友 AI ({group_label}) 连通成功！共检测到 {len(models)} 个可用模型（{sample}），实时单价已同步。",
                }
        except Exception as exc:
            return {"ok": False, "message": f"大朋友 AI 连接失败：{exc}"}
    if row["protocol"] == "aicreate_image":
        api_key = (row["api_key"] or "").strip()
        if not api_key:
            return {
                "ok": False,
                "message": "尚未填写 aicreate API Key (sk-...)，请点击编辑填入（在 aicreate 头像菜单 → 开放接口 → 新建密钥获取）。",
            }
        base = _aicreate_norm_base(row["base_url"])
        headers = {
            "X-API-Key": api_key,
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "MK-Drama-Studio/1.0",
        }
        try:
            async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
                acc_r, mod_r = await asyncio.gather(
                    client.get(f"{base}/api/v1/account", headers=headers),
                    client.get(f"{base}/api/v1/models", headers=headers),
                )
                if acc_r.status_code == 401 or mod_r.status_code == 401:
                    return {"ok": False, "message": "aicreate API Key 鉴权失败 (401)，请检查密钥是否有效。"}
                if mod_r.status_code >= 400 and acc_r.status_code >= 400:
                    return {"ok": False, "message": f"aicreate 返回异常状态 ({acc_r.status_code}/{mod_r.status_code})"}
                bal_note = ""
                if acc_r.status_code == 200:
                    try:
                        adata = acc_r.json()
                        if isinstance(adata, dict):
                            bal = (
                                adata.get("balance")
                                if adata.get("balance") is not None
                                else adata.get("points")
                                if adata.get("points") is not None
                                else (adata.get("account") or {}).get("balance")
                            )
                            if bal is not None:
                                bal_note = f"当前余额：{bal} 积分，"
                    except Exception:
                        pass
                img_cnt = 0
                if mod_r.status_code == 200:
                    try:
                        mdata = mod_r.json()
                        imgs = mdata.get("image") if isinstance(mdata, dict) else []
                        if isinstance(imgs, list):
                            img_cnt = len(imgs)
                    except Exception:
                        pass
                _CATALOG_CACHE.pop(row["capability"], None)
                cnt_desc = f"已实时同步 {img_cnt} 个生图模型组与通道变体" if img_cnt > 0 else "已同步生图模型列表"
                return {
                    "ok": True,
                    "message": f"aicreate (aicreate.site:9000) 连通成功！{bal_note}{cnt_desc}（支持自动上传本机无损参考图）。",
                }
        except Exception as exc:
            return {"ok": False, "message": f"aicreate 连接失败：{exc}"}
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
