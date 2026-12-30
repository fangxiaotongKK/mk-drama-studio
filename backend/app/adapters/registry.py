"""
统一模型提供商注册中心（支持 Mock 模拟引擎 + 真实 OpenAI 兼容文本/生图 + 自定义第三方适配器插槽）。
"""

import asyncio
import base64
import json
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

import httpx

from ..config import subprocess_no_window_kwargs
from ..database import db_session, loads
from ..services.prompt_rules import (
    build_character_prompt,
    build_prop_prompt,
    build_scene_prompt,
)
from .base import (
    BaseImageAdapter,
    BaseLLMAdapter,
    BaseTTSAdapter,
    BaseVideoAdapter,
    ImageGenRequest,
    ProviderConfig,
    TTSGenRequest,
    VideoGenRequest,
)
from .mock_media import (
    render_mock_audio,
    render_mock_image,
    render_mock_video,
)


def load_provider_config(capability: str, provider_id: str | None = None) -> ProviderConfig:
    with db_session() as conn:
        row = None
        if provider_id:
            row = conn.execute(
                "SELECT * FROM model_providers WHERE id = ? AND capability = ?",
                (provider_id, capability),
            ).fetchone()
        if not row:
            row = conn.execute(
                "SELECT * FROM model_providers WHERE capability = ? AND is_enabled = 1 ORDER BY is_default DESC, created_at ASC LIMIT 1",
                (capability,),
            ).fetchone()
        if not row:
            return ProviderConfig(
                id=f"fallback-{capability}",
                capability=capability,
                name=f"Mock {capability.upper()}",
                protocol="mock",
                base_url="",
                api_key="",
                model_name="mock-v1",
                config={},
            )
        return ProviderConfig(
            id=row["id"],
            capability=row["capability"],
            name=row["name"],
            protocol=row["protocol"],
            base_url=row["base_url"],
            api_key=row["api_key"],
            model_name=row["model_name"],
            config=loads(row["config_json"], {}),
        )


# =========================
# 1. LLM Adapters
# =========================


class MockLLMAdapter(BaseLLMAdapter):
    async def generate_text(self, system_prompt: str, user_prompt: str, json_mode: bool = False) -> str:
        await asyncio.sleep(0.45)
        if "优化剧本格式" in system_prompt:
            lines = [ln.strip() for ln in user_prompt.splitlines() if ln.strip()]
            formatted = []
            scene_idx = 1
            for ln in lines:
                if re.match(r"^(第\d+场|场\d+|SCENE|\d+-\d+)", ln, re.IGNORECASE):
                    formatted.append(f"\n【场次 {scene_idx}】{ln}")
                    scene_idx += 1
                elif "：" in ln or ":" in ln:
                    formatted.append(f"  {ln.replace(':', '：', 1)}")
                else:
                    formatted.append(f"△ {ln}")
            return "\n".join(formatted).strip() or user_prompt

        if "剧本摘要" in system_prompt:
            names = list(dict.fromkeys(re.findall(r"([\u4e00-\u9fa5]{2,4})[：:]", user_prompt)))[:5]
            if not names:
                names = ["主角A", "主角B"]
            summary = {
                "synopsis": "围绕主角在危机与秘密交织的都市/架空世界中逆袭破局展开的高能短剧故事，每集设置强情绪钩子与视觉反转。",
                "genre": "悬疑逆袭 · 漫剧",
                "tone": "高燃反转 · 电影质感",
                "era": "近未来都市 / 架空世界",
                "estimated_duration": "每集约 1.5 - 2 分钟",
                "main_characters": [
                    {
                        "name": n,
                        "alias": f"{n}（核心人物）",
                        "desire": "揭开真相并守护珍视之人",
                        "arc": "从隐忍潜伏到强势反击",
                    }
                    for n in names
                ],
                "relationships": [
                    f"{names[0]} 与 {names[i]}：表面试探博弈，实则命运深度绑定"
                    for i in range(1, len(names))
                ],
            }
            return json.dumps(summary, ensure_ascii=False)

        if "提取资产" in system_prompt or "资产清单" in system_prompt:
            names = list(dict.fromkeys(re.findall(r"([\u4e00-\u9fa5]{2,4})[：:]", user_prompt)))[:6]
            if not names:
                names = ["林晚", "顾沉"]
            scene_matches = re.findall(r"(?:地点|场景|场次)[^\n：:]*[：:]\s*([^\n，。]+)", user_prompt)
            scenes = list(dict.fromkeys(scene_matches))[:4] or ["雨夜海岸露台", "复古庄园大厅", "秘密地下档案室"]
            style_hint = "电影级高质感漫剧写实"
            data = {
                "characters": [
                    {
                        "name": f"人物_{n}_最早出场装_第1集",
                        "role_type": "主角" if idx < 2 else "配角",
                        "description": f"{n}，五官立体精致，辨识度极高，服饰剪裁考究、细节利落。",
                        "voice_desc": "清冷干练、富有情绪层次的电影感配音" if idx % 2 == 0 else "低沉磁性、自带压迫感的质感声线",
                        "episodes": [1],
                        "prompt": build_character_prompt(
                            n,
                            style_hint,
                            f"{n}，25岁左右，五官立体精致、眉眼富有戏剧张力，哑光自然妆容，利落贴身常服造型，站姿挺拔，双手空手",
                        ),
                    }
                    for idx, n in enumerate(names)
                ],
                "scenes": [
                    {
                        "name": f"场景_第1集_{s}_夜_雨_室外" if idx == 0 else f"场景_第1集_{s}_日_晴_室内",
                        "description": f"{s}，空间纵深层次清晰，材质真实，氛围贴合剧情。",
                        "episodes": [1],
                        "prompt": build_scene_prompt(
                            s,
                            style_hint,
                            f"{s}，戏剧化主副光影布局，材质纹理细腻真实，氛围收敛高级",
                            "夜" if idx == 0 else "日",
                            "雨" if idx == 0 else "晴",
                            "室外" if idx == 0 else "室内",
                        ),
                    }
                    for idx, s in enumerate(scenes)
                ],
                "props": [
                    {
                        "name": "道具_加密怀表_第1集",
                        "description": "雕花黄铜与暗蓝微光结合的关键线索道具。",
                        "episodes": [1],
                        "prompt": build_prop_prompt(
                            "加密怀表",
                            style_hint,
                            "复古雕花黄铜翻盖怀表，表盘内嵌幽蓝微光刻度，金属拉丝质感细腻",
                        ),
                    }
                ],
            }
            return json.dumps(data, ensure_ascii=False)

        if "拆解分镜" in system_prompt:
            # Parse lines to create 4-6 dynamic storyboard shots
            chunks = [c.strip() for c in re.split(r"\n{2,}", user_prompt) if c.strip()]
            if len(chunks) < 3:
                chunks = [ln.strip() for ln in user_prompt.splitlines() if len(ln.strip()) > 6][:5]
            if not chunks:
                chunks = [user_prompt[:120] or "主角在雨夜回眸，镜头缓缓推进。"]
            shots = []
            for idx, chunk in enumerate(chunks[:6], start=1):
                clean = chunk.replace("\n", " ")[:180]
                shots.append(
                    {
                        "scene_code": f"1-{(idx - 1) // 2 + 1}",
                        "scene_title": f"1-{(idx - 1) // 2 + 1} 核心场景 {'夜 外' if idx % 2 else '日 内'}",
                        "duration": 5 if idx % 2 else 8,
                        "prompt": (
                            f"【全局设定】高质感漫剧电影分镜，光影层次分明，镜头运动丝滑。\n"
                            f"S{idx:02d} {5 if idx % 2 else 8}秒\n"
                            f"c01, 2.5秒：中近景推镜，参考 @图片1 角色形象与 @图片2 场景氛围，演绎：{clean}\n"
                            f"c02, 2.5秒：情绪特写定格，人物微表情与眼神光清晰，背景纵深虚化。"
                        ),
                    }
                )
            return json.dumps({"shots": shots}, ensure_ascii=False)

        # Prompt rewrite
        return (
            f"{user_prompt.strip()}\n"
            f"【AI 精修增强】电影级主副光打光，人物面部细节与服装材质锐利，镜头稳定推进并保留呼吸感，氛围粒子与环境反射层次丰富。"
        )


class OpenAICompatibleLLMAdapter(BaseLLMAdapter):
    async def generate_text(self, system_prompt: str, user_prompt: str, json_mode: bool = False) -> str:
        if not self.provider.base_url or not self.provider.api_key:
            raise ValueError(f"模型 [{self.provider.name}] 尚未配置 Base URL 或 API Key，请前往「模型与API配置中心」填写。")
        url = self.provider.base_url.rstrip("/") + "/chat/completions"
        payload: dict[str, Any] = {
            "model": self.provider.model_name or "gpt-4o-mini",
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": float(self.provider.config.get("temperature", 0.7)),
        }
        if json_mode:
            payload["response_format"] = {"type": "json_object"}
        headers = {
            "Authorization": f"Bearer {self.provider.api_key}",
            "Content-Type": "application/json",
        }
        async with httpx.AsyncClient(timeout=120.0) as client:
            resp = await client.post(url, json=payload, headers=headers)
            resp.raise_for_status()
            data = resp.json()
            return data["choices"][0]["message"]["content"]


class GoogleGeminiAPIAdapter(BaseLLMAdapter):
    """官方 Google AI Studio Gemini REST API（支持免费层 Gemini 2.5 Flash / Pro）"""

    async def generate_text(self, system_prompt: str, user_prompt: str, json_mode: bool = False) -> str:
        if not self.provider.api_key:
            raise ValueError(
                f"模型 [{self.provider.name}] 尚未填写 Google AI Studio API Key。"
                "请用 Google 账号访问 https://aistudio.google.com/apikey 免费创建并填入「模型与 API」。"
            )
        base = (self.provider.base_url or "https://generativelanguage.googleapis.com/v1beta").rstrip("/")
        model = self.provider.model_name or "gemini-2.5-flash"
        url = f"{base}/models/{model}:generateContent"
        gen_cfg: dict[str, Any] = {
            "temperature": float(self.provider.config.get("temperature", 0.5)),
        }
        if json_mode:
            gen_cfg["responseMimeType"] = "application/json"
        payload: dict[str, Any] = {
            "systemInstruction": {"parts": [{"text": system_prompt}]},
            "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
            "generationConfig": gen_cfg,
        }
        async with httpx.AsyncClient(timeout=180.0) as client:
            resp = await client.post(
                url,
                params={"key": self.provider.api_key},
                json=payload,
                headers={"Content-Type": "application/json"},
            )
            if resp.status_code >= 400:
                raise RuntimeError(f"Gemini API 请求失败 ({resp.status_code}): {resp.text[:320]}")
            data = resp.json()
            parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
            text = "".join(p.get("text", "") for p in parts).strip()
            if not text:
                raise RuntimeError("Gemini API 返回为空，请检查提示词或配额。")
            return text


class GeminiCLIAdapter(BaseLLMAdapter):
    """官方 @google/gemini-cli 本地直连（直接用 Google 账号 OAuth 登录，免 API Key）"""

    async def generate_text(self, system_prompt: str, user_prompt: str, json_mode: bool = False) -> str:
        cli = shutil.which("gemini") or shutil.which("gemini.cmd")
        if not cli:
            raise RuntimeError(
                "本机尚未安装官方 Gemini CLI。请在终端执行 `npm install -g @google/gemini-cli` 后运行一次 `gemini` 完成 Google 账号登录；"
                "或者改用「Google AI Studio 免费 API」/「Gemini Pro 网页版一键桥接」。"
            )
        model = self.provider.model_name or "gemini-2.5-pro"
        combined = f"{system_prompt}\n\n{user_prompt}"
        if json_mode:
            combined += "\n\n请仅输出严格合法的 JSON，不要附带任何额外解释。"

        def _run():
            cmd = [cli, "-m", model, "-p", "请严格按标准输入中的指令完成任务并输出结果。"]
            res = subprocess.run(
                cmd,
                input=combined,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="ignore",
                timeout=240,
                **subprocess_no_window_kwargs(),
            )
            if res.returncode != 0:
                raise RuntimeError(f"Gemini CLI 执行失败: {(res.stderr or res.stdout)[-360:]}")
            return res.stdout.strip()

        out = await asyncio.to_thread(_run)
        if not out:
            raise RuntimeError("Gemini CLI 未返回文本内容。")
        return out


# =========================
# 2. Image Adapters
# =========================


class MockImageAdapter(BaseImageAdapter):
    async def generate_image(self, req: ImageGenRequest) -> Path:
        await asyncio.sleep(0.6)
        badge = f"{self.provider.name} · {req.resolution}"
        return render_mock_image(
            output_path=req.output_path,
            title=req.title or "AI 资产图",
            subtitle=req.prompt or req.style_prompt,
            category=req.category,
            ratio=req.ratio,
            badge=badge,
            seed_extra=req.output_path.stem,
        )


class OpenAICompatibleImageAdapter(BaseImageAdapter):
    async def generate_image(self, req: ImageGenRequest) -> Path:
        if not self.provider.base_url or not self.provider.api_key:
            raise ValueError(f"生图模型 [{self.provider.name}] 尚未配置 Base URL 或 API Key。")
        url = self.provider.base_url.rstrip("/") + "/images/generations"
        full_prompt = f"{req.style_prompt}。{req.prompt}".strip("。")
        payload = {
            "model": self.provider.model_name,
            "prompt": full_prompt,
            "size": self.provider.config.get("default_size", "1024x1024"),
            "response_format": "b64_json",
        }
        headers = {
            "Authorization": f"Bearer {self.provider.api_key}",
            "Content-Type": "application/json",
            "User-Agent": "MK-Drama-Studio/1.0",
        }
        async with httpx.AsyncClient(timeout=180.0) as client:
            resp = await client.post(url, json=payload, headers=headers)
            resp.raise_for_status()
            item = resp.json()["data"][0]
            req.output_path.parent.mkdir(parents=True, exist_ok=True)
            if "b64_json" in item and item["b64_json"]:
                req.output_path.write_bytes(base64.b64decode(item["b64_json"]))
            elif "url" in item and item["url"]:
                img_resp = await client.get(item["url"])
                img_resp.raise_for_status()
                req.output_path.write_bytes(img_resp.content)
            return req.output_path


def _resolve_manju_api_key(current_key: str) -> str:
    if (current_key or "").strip():
        return current_key.strip()
    with db_session() as conn:
        row = conn.execute(
            "SELECT api_key FROM model_providers WHERE protocol IN ('manju_image', 'manju_video') AND api_key != '' LIMIT 1"
        ).fetchone()
    return str(row["api_key"]).strip() if row and row["api_key"] else ""


def _resolve_dingdang_api_key(current_key: str) -> str:
    if (current_key or "").strip():
        return current_key.strip()
    with db_session() as conn:
        row = conn.execute(
            "SELECT api_key FROM model_providers WHERE protocol IN ('dingdang_image', 'dingdang_video') AND api_key != '' LIMIT 1"
        ).fetchone()
    return str(row["api_key"]).strip() if row and row["api_key"] else ""


def _encode_media_as_data_uri(path: Path, kind: str = "image", max_bytes: int = 8_500_000) -> str:
    """Encode local lossless image or audio into a data URI, staying safely within Dingdang's 10MB/file limit."""
    ext = path.suffix.lower()
    mime_map = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".m4a": "audio/mp4",
        ".ogg": "audio/ogg",
        ".aac": "audio/aac",
    }
    mime = mime_map.get(ext, "image/png" if kind == "image" else "audio/mpeg")
    raw = path.read_bytes()
    if kind == "image" and len(raw) > max_bytes:
        try:
            import io
            from PIL import Image

            with Image.open(io.BytesIO(raw)) as img:
                rgb = img.convert("RGB")
                # Gently cap longest side to 2560px if huge, and encode high-quality JPEG
                if max(rgb.size) > 2560:
                    rgb.thumbnail((2560, 2560), Image.Resampling.LANCZOS)
                buf = io.BytesIO()
                rgb.save(buf, format="JPEG", quality=92, optimize=True)
                raw = buf.getvalue()
                mime = "image/jpeg"
        except Exception:
            pass
    b64 = base64.b64encode(raw).decode("ascii")
    return f"data:{mime};base64,{b64}"


def _encode_media_batch_under_budget(
    paths: list[str], kind: str = "image", max_count: int = 16, total_budget_bytes: int = 26_000_000
) -> list[str]:
    """Encode up to max_count local files into data URIs while keeping total decoded bytes safely under Dingdang's 30MB cap."""
    valid_paths = [Path(p) for p in paths if p and Path(p).is_file()][:max_count]
    if not valid_paths:
        return []
    per_file_cap = min(8_500_000, max(1_200_000, total_budget_bytes // max(1, len(valid_paths))))
    out: list[str] = []
    used_bytes = 0
    for p in valid_paths:
        uri = _encode_media_as_data_uri(p, kind=kind, max_bytes=per_file_cap)
        approx_bytes = (len(uri) * 3) // 4
        if used_bytes + approx_bytes > total_budget_bytes and out:
            break
        used_bytes += approx_bytes
        out.append(uri)
    return out


class ManjuImageAdapter(BaseImageAdapter):
    """
    manju.my 免费生图适配器（gpt-image-2.6）：
    - 支持本地无损参考图通过 POST /v1/uploads?kind=image 换取临时直链（最多 15 张，单张 ≤ 15MB）
    - 同步调用 POST /v1/images/generations 直接返回出图直链或 b64_json，立刻下载原图落盘
    """

    RATIO_TO_SIZE = {
        "16:9": "1536x864",
        "9:16": "864x1536",
        "1:1": "1024x1024",
        "4:3": "1536x1152",
        "3:4": "1152x1536",
        "3:2": "1536x1024",
        "2:3": "1024x1536",
    }

    async def _upload_ref(self, client: httpx.AsyncClient, base: str, api_key: str, path: Path) -> str:
        ext = path.suffix.lower()
        mime = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
        }.get(ext, "image/png")
        with path.open("rb") as fh:
            resp = await client.post(
                f"{base}/v1/uploads?kind=image",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "User-Agent": "MK-Drama-Studio/1.0",
                },
                files={"file": (path.name, fh, mime)},
            )
        if resp.status_code == 401:
            raise RuntimeError("manju.my API Key 无效或已失效 (401)，请检查「模型与 API」中的密钥。")
        if resp.status_code >= 400:
            raise RuntimeError(f"manju.my 上传参考图失败 ({resp.status_code}): {resp.text[:240]}")
        body = resp.json()
        url = (body.get("data") or {}).get("url") if isinstance(body.get("data"), dict) else body.get("url")
        if not url:
            raise RuntimeError(f"manju.my 上传参考图未返回 URL: {body}")
        return str(url)

    async def generate_image(self, req: ImageGenRequest) -> Path:
        api_key = _resolve_manju_api_key(self.provider.api_key)
        if not api_key:
            raise ValueError("请先在「模型与 API」中为 manju.my 通道填入 API Key (sk-...)。")

        base = (self.provider.base_url or "https://manju.my").rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        model = (self.provider.model_name or "gpt-image-2.6").strip()
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            # 1. Upload ALL local lossless reference images (never silently truncate)
            ref_urls: list[str] = []
            for rp in req.reference_paths:
                p = Path(rp)
                if p.is_file():
                    ref_urls.append(await self._upload_ref(client, base, api_key, p))

            # 2. Compose prompt cleanly
            raw_prompt = (req.prompt or "").strip()
            if req.style_prompt and req.style_prompt[:8] not in raw_prompt and "图片尺寸为：" not in raw_prompt and "画幅" not in raw_prompt:
                full_prompt = f"{req.style_prompt}。{raw_prompt}".strip("。")
            else:
                full_prompt = raw_prompt or req.title or "高质量漫剧设定图"

            ratio = req.ratio or ("1:1" if req.category == "prop" else "16:9")
            size_str = self.RATIO_TO_SIZE.get(ratio, "1024x1024" if req.category == "prop" else "1536x864")

            payload: dict[str, Any] = {
                "model": model,
                "prompt": full_prompt,
                "size": size_str,
                "n": 1,
                "response_format": "url",
            }
            if ref_urls:
                payload["reference_images"] = ref_urls

            # 3. Synchronous generation call
            resp = await client.post(f"{base}/v1/images/generations", json=payload, headers=headers)
            if resp.status_code == 401:
                raise RuntimeError("manju.my API Key 鉴权失败 (401)，请检查密钥是否正确。")
            if resp.status_code == 403:
                raise RuntimeError(f"manju.my 权限不足或余额受限 (403): {resp.text[:240]}")
            if resp.status_code in (429, 503):
                raise RuntimeError(f"manju.my 通道当前繁忙或触发限流 ({resp.status_code})，请稍后重试。")
            if resp.status_code >= 400:
                raise RuntimeError(f"manju.my 生图请求失败 ({resp.status_code}): {resp.text[:300]}")

            data = resp.json()
            items = data.get("data") or []
            if not items or not isinstance(items, list):
                raise RuntimeError(f"manju.my 未返回图片数据: {data}")
            first = items[0]
            req.output_path.parent.mkdir(parents=True, exist_ok=True)
            if first.get("url"):
                img_resp = await client.get(first["url"], headers={"User-Agent": "MK-Drama-Studio/1.0"})
                img_resp.raise_for_status()
                req.output_path.write_bytes(img_resp.content)
            elif first.get("b64_json"):
                req.output_path.write_bytes(base64.b64decode(first["b64_json"]))
            else:
                raise RuntimeError(f"manju.my 响应中缺少图片地址或数据: {first}")
            return req.output_path


class ZZAIImageAdapter(BaseImageAdapter):
    """
    ZZAI (https://api.seedance.nz) 异步生图适配器：
    - 自动通过免费 POST /v1/files/upload 上传本机无损参考图换取 24h 直链
    - 提交 POST /v1/image/generations（非 OpenAI 复数路径）
    - 轮询 GET /v1/image/generations/{task_id} 直至 SUCCESS 并立刻下载原图落盘
    """

    async def _upload_local_file(self, client: httpx.AsyncClient, base: str, headers: dict[str, str], path: Path) -> str:
        ext = path.suffix.lower()
        mime = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
        }.get(ext, "image/png")
        with path.open("rb") as fh:
            files = {"file": (path.name, fh, mime)}
            resp = await client.post(
                f"{base}/v1/files/upload",
                headers={
                    "Authorization": headers["Authorization"],
                    "User-Agent": headers["User-Agent"],
                },
                files=files,
            )
        if resp.status_code >= 400:
            raise RuntimeError(f"ZZAI 上传参考图失败 ({resp.status_code}): {resp.text[:240]}")
        data = resp.json()
        url = data.get("url") or data.get("data", {}).get("url")
        if not url:
            raise RuntimeError(f"ZZAI 上传参考图未返回直链: {data}")
        return str(url)

    async def generate_image(self, req: ImageGenRequest) -> Path:
        if not self.provider.api_key:
            raise ValueError("请先在「模型与 API → 生图模型」填入 ZZAI API Key。")

        base = (self.provider.base_url or "https://api.seedance.nz").rstrip("/")
        model = (self.provider.model_name or "zhenzhen-image-g-v2.5-lowprice").strip()
        headers = {
            "Authorization": f"Bearer {self.provider.api_key}",
            "Content-Type": "application/json",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            # 1. Upload ALL local lossless reference images via free /v1/files/upload (never silently truncate)
            uploaded_urls: list[str] = []
            for rp in req.reference_paths:
                p = Path(rp)
                if p.is_file():
                    uploaded_urls.append(await self._upload_local_file(client, base, headers, p))

            # 2. Compose prompt cleanly (never truncate user prompt)
            raw_prompt = (req.prompt or "").strip()
            if req.style_prompt and req.style_prompt[:8] not in raw_prompt and "图片尺寸为：" not in raw_prompt and "画幅" not in raw_prompt:
                full_prompt = f"{req.style_prompt}。{raw_prompt}".strip("。")
            else:
                full_prompt = raw_prompt or req.title or "高质量漫剧设定图"

            res_lower = (req.resolution or "2K").lower()
            if res_lower not in ("1k", "1.5k", "2k", "4k"):
                res_lower = "2k"

            ratio = req.ratio or ("1:1" if req.category == "prop" else "16:9")
            quality_map = {"低画质": "low", "标准画质": "medium", "高清画质": "high"}
            q_val = quality_map.get(req.quality, "medium")

            # 3. Build model-specific payload strictly matching ZZAI docs
            payload: dict[str, Any]
            if model.startswith("seedream-") or model.startswith("dola-seedream-"):
                # Auto-switch -t2i / -i2i based on whether reference images are present
                if uploaded_urls and model.endswith("-t2i"):
                    model = model[:-4] + "-i2i"
                elif not uploaded_urls and model.endswith("-i2i"):
                    model = model[:-4] + "-t2i"
                sr_res = "2k" if res_lower == "4k" else res_lower
                payload = {
                    "model": model,
                    "prompt": full_prompt,
                    "metadata": {
                        "resolution": sr_res,
                        "output_format": "png",
                    },
                }
                if uploaded_urls:
                    payload["images"] = uploaded_urls[:10]
            elif model == "zhenzhen-image-g-v2.5-lowprice":
                payload = {
                    "model": model,
                    "prompt": full_prompt,
                    "resolution": res_lower if res_lower != "1.5k" else "2k",
                    "size": ratio,
                    "n": 1,
                    "nsfw_check": False,
                }
                if uploaded_urls:
                    payload["images"] = uploaded_urls[:15]
            elif model == "zhenzhen-image-g-v2.6-lowprice":
                payload = {
                    "model": model,
                    "prompt": full_prompt,
                    "resolution": res_lower if res_lower != "1.5k" else "2k",
                    "size": ratio,
                    "quality": q_val,
                    "output_format": "png",
                    "n": 1,
                }
                if uploaded_urls:
                    payload["images"] = uploaded_urls[:16]
            else:
                # Nano Banana Pro / 2.1 / 3 / other zhenzhen-image-* models
                payload = {
                    "model": model,
                    "prompt": full_prompt,
                    "size": ratio,
                    "n": 1,
                    "metadata": {
                        "resolution": res_lower if res_lower != "1.5k" else "2k",
                    },
                }
                if uploaded_urls:
                    payload["images"] = uploaded_urls[:14]

            # 4. Submit async generation task
            submit_resp = await client.post(
                f"{base}/v1/image/generations",
                headers=headers,
                json=payload,
            )
            if submit_resp.status_code >= 400:
                raise RuntimeError(f"ZZAI 生图提交失败 ({submit_resp.status_code}): {submit_resp.text[:360]}")
            submit_data = submit_resp.json()
            task_id = (
                submit_data.get("task_id")
                or submit_data.get("id")
                or (submit_data.get("data") if isinstance(submit_data.get("data"), str) else None)
                or (submit_data.get("data", {}).get("task_id") if isinstance(submit_data.get("data"), dict) else None)
                or (submit_data.get("data", {}).get("id") if isinstance(submit_data.get("data"), dict) else None)
            )
            if not task_id:
                raise RuntimeError(f"ZZAI 未返回 task_id: {str(submit_data)[:300]}")

            # 5. Poll GET /v1/image/generations/{task_id}
            result_url = None
            for _ in range(75):  # up to ~225s
                await asyncio.sleep(3.0)
                poll_resp = await client.get(
                    f"{base}/v1/image/generations/{task_id}",
                    headers={
                        "Authorization": headers["Authorization"],
                        "User-Agent": headers["User-Agent"],
                    },
                )
                if poll_resp.status_code >= 400:
                    continue
                pdata = poll_resp.json()
                inner = pdata.get("data") if isinstance(pdata.get("data"), dict) else pdata
                status = str(inner.get("status") or pdata.get("status") or "").upper()
                if status in ("SUCCESS", "SUCCEEDED", "COMPLETED"):
                    content_node = inner.get("data", {}).get("content", {}) if isinstance(inner.get("data"), dict) else {}
                    img_urls = content_node.get("image_urls") or []
                    result_url = (
                        inner.get("result_url")
                        or content_node.get("image_url")
                        or (img_urls[0] if img_urls else None)
                        or pdata.get("result_url")
                    )
                    if result_url:
                        break
                    raise RuntimeError(f"ZZAI 任务成功但未找到图片直链: {str(pdata)[:300]}")
                if status in ("FAILURE", "FAILED", "ERROR"):
                    reason = inner.get("fail_reason") or inner.get("error") or pdata.get("message") or str(pdata)[:240]
                    raise RuntimeError(f"ZZAI 生图失败（平台自动退费）：{reason}")

            if not result_url:
                raise RuntimeError(f"ZZAI 生图轮询超时（task_id={task_id}），请稍后查看控制台。")

            # 6. Download lossless result immediately to local disk
            img_resp = await client.get(result_url, headers={"User-Agent": headers["User-Agent"]})
            img_resp.raise_for_status()
            req.output_path.parent.mkdir(parents=True, exist_ok=True)
            req.output_path.write_bytes(img_resp.content)
            return req.output_path


class DingdangImageAdapter(BaseImageAdapter):
    """
    叮当共振 (https://api.lk888.ai) 统一异步生图适配器：
    - 支持 tt-image-2.5 / tt-image-2.6 / banana-3 / banana-2.1 / banana-pro / doubao-seedream-5-5 / kling-image-v4 / wan2.7-image 等
    - 参考图通过 data:<mime>;base64,... 内联直传，免图床，自动控制体积在 30MB 安全上限内
    - POST /v1/media/generate -> 轮询 GET /v1/skills/task-status?task_id=... -> 下载无损结果落盘
    """

    async def generate_image(self, req: ImageGenRequest) -> Path:
        api_key = _resolve_dingdang_api_key(self.provider.api_key)
        if not api_key:
            raise ValueError("请先在「模型与 API」中为叮当共振通道填入 API Key (sk-...)。")

        base = (self.provider.base_url or "https://api.lk888.ai").rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        model = (self.provider.model_name or "tt-image-2.5").strip()
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        # Compose prompt cleanly without duplicating style prefix
        raw_prompt = (req.prompt or "").strip()
        if (
            req.style_prompt
            and req.style_prompt[:8] not in raw_prompt
            and "图片尺寸为：" not in raw_prompt
            and "画幅" not in raw_prompt
        ):
            full_prompt = f"{req.style_prompt}。{raw_prompt}".strip("。")
        else:
            full_prompt = raw_prompt or req.title or "高质量漫剧设定图"

        # Encode reference images inline
        if model.startswith("tt-image-"):
            max_refs = 16
        elif model.startswith("banana-"):
            max_refs = 14
        elif model == "mj_imagine":
            max_refs = 4
        else:
            max_refs = 10
        ref_data_uris = _encode_media_batch_under_budget(req.reference_paths, kind="image", max_count=max_refs)

        ratio = (req.ratio or ("1:1" if req.category == "prop" else "16:9")).strip()
        res_upper = (req.resolution or "2K").strip().upper()
        if res_upper not in ("AUTO", "1K", "1.5K", "2K", "4K", "8K"):
            res_upper = "2K"
        quality_map = {"低画质": "low", "标准画质": "medium", "高清画质": "high"}
        q_val = quality_map.get(req.quality, "auto")

        params: dict[str, Any] = {}
        if ref_data_uris:
            params["images"] = ref_data_uris

        if model.startswith("tt-image-"):
            if ratio == "auto" or res_upper == "AUTO":
                params["aspect_ratio"] = "auto"
                params["resolution"] = "auto"
            else:
                params["aspect_ratio"] = ratio
                params["resolution"] = "2K" if res_upper in ("1.5K", "8K") else res_upper
            params["quality"] = q_val
            params["background"] = "opaque"
            if model in ("tt-image-2.5", "tt-image-2.5-token"):
                params["version"] = "flare"
        elif model.startswith("banana-"):
            if ratio and ratio != "auto":
                params["aspectRatio"] = ratio
            params["imageSize"] = "2K" if res_upper in ("AUTO", "1.5K") else res_upper
            if model in ("banana-3", "banana-3-token"):
                params["background"] = "OPAQUE"
        elif model.startswith("doubao-seedream-"):
            if ratio and ratio != "auto":
                params["aspect_ratio"] = ratio
            params["size"] = "2K" if res_upper in ("AUTO", "2K", "4K", "8K") else res_upper
            params["output_format"] = "png"
        elif model.startswith("kling-image-"):
            if ratio and ratio != "auto":
                params["aspect_ratio"] = ratio
            params["resolution"] = "2K" if res_upper in ("AUTO", "1K", "1.5K") else res_upper
        else:
            if ratio and ratio != "auto":
                params["aspect_ratio"] = ratio
            if res_upper != "AUTO":
                params["resolution"] = res_upper

        payload: dict[str, Any] = {
            "model": model,
            "prompt": full_prompt,
            "params": params,
        }

        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            submit_resp = await client.post(f"{base}/v1/media/generate", json=payload, headers=headers)
            if submit_resp.status_code == 401:
                raise RuntimeError("叮当共振 API Key 鉴权失败 (401)，请检查「模型与 API」中的密钥。")
            if submit_resp.status_code == 403:
                raise RuntimeError(f"叮当共振拒绝访问 (403，请检查 IP 白名单或额度): {submit_resp.text[:240]}")
            if submit_resp.status_code >= 400:
                raise RuntimeError(f"叮当共振生图提交失败 ({submit_resp.status_code}): {submit_resp.text[:320]}")

            sdata = submit_resp.json()
            if sdata.get("code") not in (None, 200, 0):
                raise RuntimeError(f"叮当共振生图提交失败：{sdata.get('msg') or sdata}")
            inner_data = sdata.get("data") if isinstance(sdata.get("data"), dict) else {}
            task_id = inner_data.get("task_id") or sdata.get("task_id")
            if not task_id:
                raise RuntimeError(f"叮当共振未返回 task_id: {str(sdata)[:300]}")

            # Poll GET /v1/skills/task-status?task_id=...
            result_url: str | None = None
            for _ in range(85):  # up to ~255s
                await asyncio.sleep(3.0)
                poll_resp = await client.get(
                    f"{base}/v1/skills/task-status",
                    params={"task_id": task_id},
                    headers={"Authorization": f"Bearer {api_key}", "User-Agent": "MK-Drama-Studio/1.0"},
                )
                if poll_resp.status_code >= 500:
                    continue
                if poll_resp.status_code >= 400:
                    continue
                pdata = poll_resp.json()
                state = str(pdata.get("state") or "").lower()
                is_final = bool(pdata.get("is_final"))
                if state == "success" or (is_final and state != "failed"):
                    urls = pdata.get("result_urls") or []
                    result_url = (urls[0] if isinstance(urls, list) and urls else None) or pdata.get("result_url")
                    if result_url:
                        break
                    raise RuntimeError(f"叮当共振生图完成但未返回图片链接: {str(pdata)[:300]}")
                if state == "failed" or is_final:
                    err = pdata.get("error") or pdata.get("status") or str(pdata)[:240]
                    raise RuntimeError(f"叮当共振生图失败：{err}")

            if not result_url:
                raise TimeoutError(f"叮当共振生图轮询超时（task_id={task_id}），请稍后到控制台查看。")

            img_resp = await client.get(result_url, headers={"User-Agent": "MK-Drama-Studio/1.0"})
            img_resp.raise_for_status()
            req.output_path.parent.mkdir(parents=True, exist_ok=True)
            req.output_path.write_bytes(img_resp.content)
            return req.output_path


def _wlzai_normalize_base(raw_base: str) -> str:
    base = (raw_base or "https://wlzai.top/v1").strip().rstrip("/")
    if not base:
        return "https://wlzai.top/v1"
    if not base.endswith("/v1"):
        base = f"{base}/v1"
    return base


def _wlzai_ratio_to_float(ratio_str: str) -> float | None:
    try:
        parts = ratio_str.strip().split(":")
        if len(parts) == 2:
            a, b = float(parts[0]), float(parts[1])
            if a > 0 and b > 0:
                return a / b
    except Exception:
        pass
    return None


def _wlzai_match_ratio(
    req_ratio: str,
    ref_paths: list[str],
    allowed_ratios: list[str],
    category: str,
) -> str:
    """Resolve 'auto' or unsupported aspect ratios to the closest ratio accepted by the target wlzai.top model."""
    clean = (req_ratio or "").strip()
    if clean and clean.lower() != "auto" and clean in allowed_ratios:
        return clean

    target_val: float | None = None
    if clean and clean.lower() != "auto":
        target_val = _wlzai_ratio_to_float(clean)
    else:
        for rp in ref_paths:
            p = Path(rp)
            if p.is_file():
                try:
                    from PIL import Image

                    with Image.open(p) as im:
                        if im.width > 0 and im.height > 0:
                            target_val = im.width / im.height
                            break
                except Exception:
                    pass

    if target_val is None:
        fallback = "1:1" if category == "prop" else "16:9"
        return fallback if fallback in allowed_ratios else allowed_ratios[0]

    best_ratio = allowed_ratios[0]
    best_diff = float("inf")
    for cand in allowed_ratios:
        cv = _wlzai_ratio_to_float(cand)
        if cv is None:
            continue
        diff = abs(cv - target_val)
        if diff < best_diff:
            best_diff = diff
            best_ratio = cand
    return best_ratio


def _prepare_wlzai_multipart_images(
    paths: list[str], max_count: int = 16, total_budget_bytes: int = 13_500_000
) -> list[tuple[str, tuple[str, bytes, str]]]:
    """
    Prepare multipart ('image', (filename, bytes, mime)) tuples for wlzai.top POST /v1/images.
    Enforces wlzai.top's 15MB single & total upload cap and JPEG/PNG/WebP format requirement,
    keeping lossless original bytes whenever total size fits cleanly inside the budget.
    """
    import io
    from PIL import Image

    valid_paths = [Path(p) for p in paths if p and Path(p).is_file()][:max_count]
    if not valid_paths:
        return []

    ext_mime = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
    }

    items: list[tuple[str, bytes, str]] = []
    total_raw = 0
    for p in valid_paths:
        raw = p.read_bytes()
        ext = p.suffix.lower()
        mime = ext_mime.get(ext)
        fname = p.name
        if not mime:
            try:
                with Image.open(io.BytesIO(raw)) as img:
                    buf = io.BytesIO()
                    img.convert("RGB").save(buf, format="PNG")
                    raw = buf.getvalue()
                    mime = "image/png"
                    fname = p.stem + ".png"
            except Exception:
                mime = "image/png"
        items.append((fname, raw, mime))
        total_raw += len(raw)

    # Fast lossless path: every file is <= 13.5MB and combined size <= 13.5MB
    if total_raw <= total_budget_bytes and all(len(b) <= total_budget_bytes for _, b, _ in items):
        return [("image", (fn, b, m)) for fn, b, m in items]

    # Over-budget fallback: gently compress large images to high-quality JPEG so upload never 400s
    per_cap = max(450_000, total_budget_bytes // max(1, len(items)))
    out: list[tuple[str, tuple[str, bytes, str]]] = []
    used = 0
    for fn, raw, mime in items:
        cur_bytes, cur_mime, cur_name = raw, mime, fn
        if len(cur_bytes) > per_cap or used + len(cur_bytes) > total_budget_bytes:
            try:
                with Image.open(io.BytesIO(raw)) as img:
                    rgb = img.convert("RGB")
                    max_side = 2048 if len(items) <= 4 else 1536
                    if max(rgb.size) > max_side:
                        rgb.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
                    for q in (92, 86, 78, 68):
                        buf = io.BytesIO()
                        rgb.save(buf, format="JPEG", quality=q, optimize=True)
                        cand = buf.getvalue()
                        cur_bytes = cand
                        cur_mime = "image/jpeg"
                        cur_name = Path(fn).stem + ".jpg"
                        if len(cur_bytes) <= per_cap:
                            break
            except Exception:
                pass
        if used + len(cur_bytes) > total_budget_bytes and out:
            break
        used += len(cur_bytes)
        out.append(("image", (cur_name, cur_bytes, cur_mime)))
    return out


class WlzaiImageAdapter(BaseImageAdapter):
    """
    微粒子AI生态聚合平台 (https://wlzai.top) 生图适配器：
    - 统一同步接口：POST https://wlzai.top/v1/images（无参考图走 JSON 文生图；有本地参考图走 multipart/form-data 图生图）
    - 支持 WLZ-Lite / WLZ-Flash / WLZ-Pro / Seedream 5.5 / Lyra · Seedream 5.5 / Muse Image 2.0 / Hunyuan 3.5 / MiniMax H3 Image / WCH3 / WCH3 Pro
    - 兼容长请求前导空白与 HTTP 200 内嵌 error 对象校验，兼容 b64_json 与 url 两种返回格式
    """

    WLZ_RATIOS = [
        "16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2",
        "4:5", "5:4", "1:2", "2:1", "3:7", "7:3",
    ]
    SEEDREAM_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "21:9"]
    EXTENDED_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "4:5", "5:4", "21:9"]
    HUNYUAN_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2"]

    MODEL_SPECS: dict[str, dict[str, Any]] = {
        "WLZ-Lite": {"max_images": 16, "resolutions": ["1K", "2K", "4K"], "ratios": WLZ_RATIOS, "supports_image_format": True},
        "WLZ-Flash": {"max_images": 16, "resolutions": ["1K", "2K", "4K"], "ratios": WLZ_RATIOS, "supports_image_format": True},
        "WLZ-Pro": {"max_images": 16, "resolutions": ["1K", "2K", "4K"], "ratios": WLZ_RATIOS, "supports_image_format": True},
        "Seedream 5.5": {"max_images": 10, "resolutions": ["1K", "2K"], "ratios": SEEDREAM_RATIOS, "supports_image_format": False},
        "Lyra · Seedream 5.5": {"max_images": 9, "resolutions": ["1K", "2K"], "ratios": EXTENDED_RATIOS, "supports_image_format": False},
        "Muse Image 2.0": {"max_images": 10, "resolutions": ["1K", "2K"], "ratios": SEEDREAM_RATIOS, "supports_image_format": False},
        "Hunyuan 3.5": {"max_images": 10, "resolutions": ["1K", "2K"], "ratios": HUNYUAN_RATIOS, "supports_image_format": False},
        "MiniMax H3 Image": {"max_images": 6, "resolutions": ["1K", "2K", "4K"], "ratios": EXTENDED_RATIOS, "supports_image_format": False},
        "WCH3": {"max_images": 4, "resolutions": ["1K", "2K", "4K"], "ratios": EXTENDED_RATIOS, "supports_image_format": False},
        "WCH3 Pro": {"max_images": 4, "resolutions": ["1K", "2K", "4K"], "ratios": EXTENDED_RATIOS, "supports_image_format": False},
    }

    async def generate_image(self, req: ImageGenRequest) -> Path:
        api_key = (self.provider.api_key or "").strip()
        if not api_key:
            raise ValueError(
                "请先在「配置 → 生图模型」中为微粒子AI (wlzai.top) 填入 API Key（需使用「图片/视频组」或「全部模型」密钥）。"
            )

        base = _wlzai_normalize_base(self.provider.base_url)
        model = (self.provider.model_name or "WLZ-Lite").strip()
        spec = self.MODEL_SPECS.get(
            model,
            {"max_images": 10, "resolutions": ["1K", "2K", "4K"], "ratios": self.EXTENDED_RATIOS, "supports_image_format": False},
        )

        # Compose prompt cleanly without duplicating style prefix
        raw_prompt = (req.prompt or "").strip()
        if (
            req.style_prompt
            and req.style_prompt[:8] not in raw_prompt
            and "图片尺寸为：" not in raw_prompt
            and "画幅" not in raw_prompt
        ):
            full_prompt = f"{req.style_prompt}。{raw_prompt}".strip("。")
        else:
            full_prompt = raw_prompt or req.title or "高质量漫剧设定图"

        aspect_ratio = _wlzai_match_ratio(
            req.ratio,
            req.reference_paths,
            spec["ratios"],
            req.category,
        )

        supported_res: list[str] = spec["resolutions"]
        req_res = (req.resolution or "2K").strip().upper()
        if req_res == "1.5K":
            req_res = "2K"
        if req_res not in supported_res:
            req_res = "2K" if "2K" in supported_res else supported_res[-1]

        multipart_files = _prepare_wlzai_multipart_images(
            req.reference_paths,
            max_count=int(spec["max_images"]),
        )

        auth_headers = {
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        async with httpx.AsyncClient(timeout=300.0, follow_redirects=True) as client:
            if multipart_files:
                form_data: dict[str, str] = {
                    "model": model,
                    "input.prompt": full_prompt,
                    "output.aspect_ratio": aspect_ratio,
                    "output.quality": req_res,
                    "output.count": "1",
                    "output.format": "url",
                }
                if spec.get("supports_image_format"):
                    wlz_fmt = (req.output_format or "png").strip().lower()
                    form_data["output.image_format"] = "jpeg" if wlz_fmt in ("jpg", "jpeg") else "png"
                resp = await client.post(
                    f"{base}/images",
                    headers=auth_headers,
                    data=form_data,
                    files=multipart_files,
                )
            else:
                output_obj: dict[str, Any] = {
                    "aspect_ratio": aspect_ratio,
                    "quality": req_res,
                    "count": 1,
                    "format": "url",
                }
                if spec.get("supports_image_format"):
                    wlz_fmt = (req.output_format or "png").strip().lower()
                    output_obj["image_format"] = "jpeg" if wlz_fmt in ("jpg", "jpeg") else "png"
                payload: dict[str, Any] = {
                    "model": model,
                    "input": {"prompt": full_prompt},
                    "output": output_obj,
                }
                resp = await client.post(
                    f"{base}/images",
                    headers={**auth_headers, "Content-Type": "application/json"},
                    json=payload,
                )

            raw_text = (resp.text or "").lstrip()
            parsed: dict[str, Any] | None = None
            if raw_text:
                try:
                    obj = json.loads(raw_text)
                    if isinstance(obj, dict):
                        parsed = obj
                except Exception:
                    parsed = None

            # Friendly error handling (including HTTP 200 responses with an embedded error object per wlzai docs)
            err_obj = parsed.get("error") if isinstance(parsed, dict) else None
            if resp.status_code == 401:
                msg = err_obj.get("message") if isinstance(err_obj, dict) else "密钥无效或非图片/视频组"
                raise RuntimeError(f"微粒子AI 鉴权失败 (401)：{msg}")
            if resp.status_code == 402:
                msg = err_obj.get("message") if isinstance(err_obj, dict) else "账户积分不足"
                raise RuntimeError(f"微粒子AI 积分不足 (402)：{msg}")
            if resp.status_code == 429:
                msg = err_obj.get("message") if isinstance(err_obj, dict) else "调用次数超过密钥上限"
                raise RuntimeError(f"微粒子AI 触发限流 (429)：{msg}")
            if resp.status_code >= 400 or err_obj:
                if isinstance(err_obj, dict):
                    code = err_obj.get("code") or resp.status_code
                    msg = err_obj.get("message") or str(err_obj)
                    rid = err_obj.get("request_id") or (parsed.get("request_id") if parsed else "")
                    rid_note = f" (request_id={rid})" if rid else ""
                    raise RuntimeError(f"微粒子AI 生图失败 [{code}]：{msg}{rid_note}")
                raise RuntimeError(f"微粒子AI 生图请求失败 ({resp.status_code})：{raw_text[:300]}")

            if not isinstance(parsed, dict):
                raise RuntimeError(f"微粒子AI 返回内容无法解析为 JSON：{raw_text[:240]}")

            items = parsed.get("data") or []
            if not isinstance(items, list) or not items or not isinstance(items[0], dict):
                raise RuntimeError(f"微粒子AI 未返回图片结果：{str(parsed)[:300]}")

            first = items[0]
            req.output_path.parent.mkdir(parents=True, exist_ok=True)
            b64_val = first.get("b64_json")
            url_val = first.get("url")
            if b64_val:
                b64_str = str(b64_val).strip()
                if "," in b64_str and b64_str.startswith("data:"):
                    b64_str = b64_str.split(",", 1)[1]
                req.output_path.write_bytes(base64.b64decode(b64_str))
            elif url_val:
                img_resp = await client.get(str(url_val), headers={"User-Agent": "MK-Drama-Studio/1.0"})
                img_resp.raise_for_status()
                req.output_path.write_bytes(img_resp.content)
            else:
                raise RuntimeError(f"微粒子AI 响应缺少图片 URL 或 b64_json：{str(first)[:240]}")
            return req.output_path


def _dp_normalize_base(raw_base: str) -> str:
    base = (raw_base or "https://api.dapengyouai.me").strip().rstrip("/")
    for suffix in ("/v1beta", "/v1"):
        if base.endswith(suffix):
            base = base[: -len(suffix)].rstrip("/")
    return base or "https://api.dapengyouai.me"


def _dp_encode_inline_parts(
    paths: list[str], max_count: int = 16, total_budget_bytes: int = 14_500_000
) -> list[dict[str, Any]]:
    """Encode local reference images as Gemini inlineData parts (raw Base64 without data: prefix, total <= 14.5MB)."""
    import io
    from PIL import Image

    valid_paths = [Path(p) for p in paths if p and Path(p).is_file()][:max_count]
    if not valid_paths:
        return []

    ext_mime = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
    }

    raw_items: list[tuple[bytes, str]] = []
    total_raw = 0
    for p in valid_paths:
        raw = p.read_bytes()
        mime = ext_mime.get(p.suffix.lower())
        if not mime:
            try:
                with Image.open(io.BytesIO(raw)) as im:
                    buf = io.BytesIO()
                    im.convert("RGB").save(buf, format="PNG")
                    raw = buf.getvalue()
                    mime = "image/png"
            except Exception:
                mime = "image/png"
        raw_items.append((raw, mime))
        total_raw += len(raw)

    if total_raw <= total_budget_bytes:
        return [
            {"inlineData": {"mimeType": m, "data": base64.b64encode(b).decode("ascii")}}
            for b, m in raw_items
        ]

    per_cap = max(450_000, total_budget_bytes // max(1, len(raw_items)))
    out: list[dict[str, Any]] = []
    used = 0
    for raw, mime in raw_items:
        cur_bytes, cur_mime = raw, mime
        if len(cur_bytes) > per_cap or used + len(cur_bytes) > total_budget_bytes:
            try:
                with Image.open(io.BytesIO(raw)) as im:
                    rgb = im.convert("RGB")
                    max_side = 2048 if len(raw_items) <= 4 else 1536
                    if max(rgb.size) > max_side:
                        rgb.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
                    for q in (92, 85, 76, 68):
                        buf = io.BytesIO()
                        rgb.save(buf, format="JPEG", quality=q, optimize=True)
                        cur_bytes = buf.getvalue()
                        cur_mime = "image/jpeg"
                        if len(cur_bytes) <= per_cap:
                            break
            except Exception:
                pass
        if used + len(cur_bytes) > total_budget_bytes and out:
            break
        used += len(cur_bytes)
        out.append({"inlineData": {"mimeType": cur_mime, "data": base64.b64encode(cur_bytes).decode("ascii")}})
    return out


class DapengyouGeminiAdapter(BaseImageAdapter):
    """
    大朋友 AI (https://api.dapengyouai.me) Gemini 原生生图适配器：
    - 覆盖 banana (Banana 2 / 2.1 / Pro) 与 banana3 (Banana 3 按次 · 支持 8K & Auto 模式)
    - 鉴权：x-goog-api-key；接口：POST /v1beta/models/{MODEL}:generateContent
    - 跳过 thought=true 与纯文本项，支持 fileData.fileUri（无密钥直下）与 inlineData.data 双返回
    """

    STANDARD_RATIOS = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "4:5", "5:4", "21:9"]

    async def generate_image(self, req: ImageGenRequest) -> Path:
        api_key = (self.provider.api_key or "").strip()
        is_b3 = self.provider.protocol == "dapengyou_banana3"
        group_hint = "banana 3-按次" if is_b3 else "banana 2/2.1/pro"
        if not api_key:
            raise ValueError(
                f"请先在「配置 → 生图模型」中为大朋友 AI ({group_hint}) 填入对应分组的 API Key。"
            )

        base = _dp_normalize_base(self.provider.base_url)
        model = (self.provider.model_name or ("gemini-nano-banana-3" if is_b3 else "gemini-nano-banana-2.1")).strip()
        if model.startswith("models/"):
            model = model[len("models/") :]

        raw_prompt = (req.prompt or "").strip()
        if (
            req.style_prompt
            and req.style_prompt[:8] not in raw_prompt
            and "图片尺寸为：" not in raw_prompt
            and "画幅" not in raw_prompt
        ):
            full_prompt = f"{req.style_prompt}。{raw_prompt}".strip("。")
        else:
            full_prompt = raw_prompt or req.title or "高质量漫剧设定图"

        parts = _dp_encode_inline_parts(req.reference_paths, max_count=16)
        parts.append({"text": full_prompt})

        # Resolution normalization (Banana 2/2.1/Pro max 4K; Banana 3 supports 1K/2K/4K/8K)
        allowed_res = ["1K", "2K", "4K", "8K"] if is_b3 else ["1K", "2K", "4K"]
        req_res = (req.resolution or "2K").strip().upper()
        if req_res == "1.5K":
            req_res = "2K"
        if req_res != "AUTO" and req_res not in allowed_res:
            req_res = "4K" if req_res == "8K" and not is_b3 else ("2K" if "2K" in allowed_res else allowed_res[0])

        req_ratio = (req.ratio or "").strip()
        is_ratio_auto = not req_ratio or req_ratio.lower() == "auto"

        gen_cfg: dict[str, Any] = {"responseModalities": ["TEXT", "IMAGE"]}
        image_cfg: dict[str, Any] = {}

        if is_b3 and is_ratio_auto:
            # Section 04B: omit aspectRatio for Banana 3 Auto mode; omit entire imageConfig if resolution is also auto
            if req_res != "AUTO":
                image_cfg["imageSize"] = req_res
        else:
            if req_res != "AUTO":
                image_cfg["imageSize"] = req_res
            if is_ratio_auto:
                resolved = _wlzai_match_ratio("auto", req.reference_paths, self.STANDARD_RATIOS, req.category)
                image_cfg["aspectRatio"] = resolved
            else:
                resolved = (
                    req_ratio
                    if req_ratio in self.STANDARD_RATIOS
                    else _wlzai_match_ratio(req_ratio, req.reference_paths, self.STANDARD_RATIOS, req.category)
                )
                image_cfg["aspectRatio"] = resolved

        if is_b3:
            b3_fmt = (req.output_format or "").strip().lower()
            b3_mime_map = {"png": "image/png", "jpeg": "image/jpeg", "jpg": "image/jpeg", "webp": "image/webp"}
            if b3_fmt in b3_mime_map:
                image_cfg["outputMimeType"] = b3_mime_map[b3_fmt]

        if image_cfg:
            gen_cfg["imageConfig"] = image_cfg

        payload: dict[str, Any] = {
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": gen_cfg,
        }

        url = f"{base}/v1beta/models/{model}:generateContent"
        headers = {
            "x-goog-api-key": api_key,
            "Content-Type": "application/json",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        async with httpx.AsyncClient(timeout=600.0, follow_redirects=True) as client:
            resp = await client.post(url, headers=headers, json=payload)
            req_id = resp.headers.get("X-Request-ID") or resp.headers.get("x-request-id") or ""
            rid_note = f" (request_id={req_id})" if req_id else ""

            if resp.status_code == 401:
                raise RuntimeError(f"大朋友 AI 鉴权失败 (401)，请确认使用的是「{group_hint}」分组的密钥。{rid_note}")
            if resp.status_code == 402:
                raise RuntimeError(f"大朋友 AI 余额不足 (402)，请检查账户余额或密钥限额。{rid_note}")
            if resp.status_code == 403:
                raise RuntimeError(f"大朋友 AI 权限拒绝 (403)，请确认密钥所属分组为「{group_hint}」。{rid_note}")
            if resp.status_code >= 400:
                raise RuntimeError(f"大朋友 AI 生图失败 ({resp.status_code}){rid_note}：{resp.text[:320]}")

            data = resp.json()
            if isinstance(data, dict) and data.get("error"):
                err = data["error"]
                emsg = err.get("message") if isinstance(err, dict) else str(err)
                raise RuntimeError(f"大朋友 AI 生图失败{rid_note}：{emsg}")

            # Iterate all candidates & parts, skipping thought=true and text-only parts
            file_uri: str | None = None
            inline_b64: str | None = None
            finish_reasons: list[str] = []
            text_notes: list[str] = []
            for cand in (data.get("candidates") or []) if isinstance(data, dict) else []:
                if not isinstance(cand, dict):
                    continue
                fr = cand.get("finishReason")
                if fr:
                    finish_reasons.append(str(fr))
                content = cand.get("content") or {}
                for part in (content.get("parts") or []) if isinstance(content, dict) else []:
                    if not isinstance(part, dict) or part.get("thought") is True:
                        continue
                    fd = part.get("fileData")
                    if isinstance(fd, dict) and fd.get("fileUri") and str(fd.get("mimeType") or "image/").startswith("image/"):
                        if not file_uri:
                            file_uri = str(fd["fileUri"])
                        continue
                    ind = part.get("inlineData")
                    if isinstance(ind, dict) and ind.get("data") and str(ind.get("mimeType") or "image/").startswith("image/"):
                        if not inline_b64:
                            inline_b64 = str(ind["data"])
                        continue
                    if isinstance(part.get("text"), str) and part["text"].strip():
                        text_notes.append(part["text"].strip()[:120])

            req.output_path.parent.mkdir(parents=True, exist_ok=True)
            if file_uri:
                # Download without upstream API key per Section 07
                img_resp = await client.get(file_uri, headers={"User-Agent": "MK-Drama-Studio/1.0"})
                img_resp.raise_for_status()
                req.output_path.write_bytes(img_resp.content)
                return req.output_path
            if inline_b64:
                b64_clean = inline_b64.split(",", 1)[1] if inline_b64.startswith("data:") and "," in inline_b64 else inline_b64
                req.output_path.write_bytes(base64.b64decode(b64_clean))
                return req.output_path

            detail = " / ".join(finish_reasons + text_notes) or str(data)[:240]
            raise RuntimeError(f"大朋友 AI 请求成功但未返回图片{rid_note}：{detail}")


def _dp_resolve_size(protocol: str, ratio: str, resolution: str, ref_paths: list[str], category: str) -> str:
    """Resolve WIDTHxHEIGHT size strictly complying with Section 05 (image-4k) or Section 06 (native)."""
    standard_ratios = ["16:9", "9:16", "1:1", "3:4", "4:3", "2:3", "3:2", "21:9"]
    r_clean = (
        ratio.strip()
        if ratio and ratio.strip().lower() != "auto" and ratio.strip() in standard_ratios
        else _wlzai_match_ratio(ratio or "auto", ref_paths, standard_ratios, category)
    )
    res_up = (resolution or "2K").strip().upper()
    if res_up not in ("1K", "2K", "4K"):
        res_up = "2K"

    if protocol == "dapengyou_native":
        # Section 06: multiples of 16, max side <= 3840, 65536 <= w*h <= 8,294,400, ratio in [1:3, 3:1]
        native_map: dict[str, dict[str, tuple[int, int]]] = {
            "1K": {
                "1:1": (1024, 1024),
                "16:9": (1280, 720),
                "9:16": (720, 1280),
                "4:3": (1152, 864),
                "3:4": (864, 1152),
                "3:2": (1200, 800),
                "2:3": (800, 1200),
                "21:9": (1440, 624),
            },
            "2K": {
                "1:1": (2048, 2048),
                "16:9": (2048, 1152),
                "9:16": (1152, 2048),
                "4:3": (2048, 1536),
                "3:4": (1536, 2048),
                "3:2": (2048, 1360),
                "2:3": (1360, 2048),
                "21:9": (2400, 1024),
            },
            "4K": {
                "1:1": (2880, 2880),
                "16:9": (3840, 2160),
                "9:16": (2160, 3840),
                "4:3": (3296, 2480),
                "3:4": (2480, 3296),
                "3:2": (3520, 2352),
                "2:3": (2352, 3520),
                "21:9": (3840, 1648),
            },
        }
        w, h = native_map.get(res_up, native_map["2K"]).get(r_clean, (2048, 2048))
        # Safety guard guaranteeing Section 06 invariants
        w = max(256, min(3840, (w // 16) * 16))
        h = max(256, min(3840, (h // 16) * 16))
        while w * h > 8_294_400:
            w = max(256, ((int(w * 0.96)) // 16) * 16)
            h = max(256, ((int(h * 0.96)) // 16) * 16)
        return f"{w}x{h}"

    # Section 05 (image-4k): exact 1K/2K/4K presets
    image_map: dict[str, dict[str, str]] = {
        "1K": {
            "1:1": "1024x1024",
            "16:9": "1024x576",
            "9:16": "576x1024",
            "4:3": "1024x768",
            "3:4": "768x1024",
            "3:2": "1024x688",
            "2:3": "688x1024",
            "21:9": "1024x432",
        },
        "2K": {
            "1:1": "2048x2048",
            "16:9": "2048x1152",
            "9:16": "1152x2048",
            "4:3": "2048x1536",
            "3:4": "1536x2048",
            "3:2": "2048x1360",
            "2:3": "1360x2048",
            "21:9": "2048x880",
        },
        "4K": {
            "1:1": "4096x4096",
            "16:9": "4096x2304",
            "9:16": "2304x4096",
            "4:3": "4096x3072",
            "3:4": "3072x4096",
            "3:2": "4096x2720",
            "2:3": "2720x4096",
            "21:9": "4096x1760",
        },
    }
    return image_map.get(res_up, image_map["2K"]).get(r_clean, "2048x2048")


class DapengyouOpenAIImageAdapter(BaseImageAdapter):
    """
    大朋友 AI (https://api.dapengyouai.me) OpenAI Images 兼容适配器：
    - 覆盖 image (image-4k, $0.003/张) 与 native (【原生】image 2.5/6, $0.17~$0.40/张)
    - 文生图：POST /v1/images/generations (JSON)；图生图：POST /v1/images/edits (multipart: 单图 image / 多图 image[])
    - 严格按渠道区分 size 规则、quality 映射与首选 response_format (https_url / b64_json)，绝不跨组混用
    """

    async def generate_image(self, req: ImageGenRequest) -> Path:
        api_key = (self.provider.api_key or "").strip()
        is_native = self.provider.protocol == "dapengyou_native"
        group_hint = "【原生】image 2.5/6" if is_native else "image-4k"
        if not api_key:
            raise ValueError(
                f"请先在「配置 → 生图模型」中为大朋友 AI ({group_hint}) 填入对应分组的 API Key。"
            )

        base = _dp_normalize_base(self.provider.base_url)
        model = (self.provider.model_name or ("gpt-image-2.6-flare" if is_native else "gpt-image-2.6")).strip()
        # Strip any local prefix like image/ or native/ if ever present
        if "/" in model and model.split("/", 1)[0] in ("image", "native"):
            model = model.split("/", 1)[1]

        raw_prompt = (req.prompt or "").strip()
        if (
            req.style_prompt
            and req.style_prompt[:8] not in raw_prompt
            and "图片尺寸为：" not in raw_prompt
            and "画幅" not in raw_prompt
        ):
            full_prompt = f"{req.style_prompt}。{raw_prompt}".strip("。")
        else:
            full_prompt = raw_prompt or req.title or "高质量漫剧设定图"

        size_str = _dp_resolve_size(
            self.provider.protocol,
            req.ratio,
            req.resolution,
            req.reference_paths,
            req.category,
        )

        raw_q = (req.quality or "").strip().lower()
        if is_native:
            # Section 06: low / medium / high / xhigh / max (never send hd or standard)
            if raw_q in ("low", "medium", "high", "xhigh", "max"):
                q_val = raw_q
            else:
                q_val = {"低画质": "low", "标准画质": "medium", "高清画质": "high"}.get(req.quality, "medium")
            resp_fmt = "b64_json"
        else:
            # Section 05 (image-4k): auto / medium / high
            if raw_q in ("auto", "medium", "high"):
                q_val = raw_q
            else:
                q_val = {"低画质": "auto", "标准画质": "medium", "高清画质": "high"}.get(req.quality, "auto")
            resp_fmt = "https_url"

        raw_fmt = (req.output_format or "png").strip().lower()
        if raw_fmt == "jpg":
            raw_fmt = "jpeg"
        out_fmt = raw_fmt if raw_fmt in ("png", "jpeg", "webp") else "png"

        valid_refs = [Path(p) for p in req.reference_paths if p and Path(p).is_file()][:16]
        auth_headers = {
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        async with httpx.AsyncClient(timeout=600.0, follow_redirects=True) as client:
            if valid_refs:
                # Section 05 & 06: single image -> 'image', multiple images -> repeated 'image[]'
                raw_tuples = _prepare_wlzai_multipart_images(
                    [str(p) for p in valid_refs],
                    max_count=16,
                    total_budget_bytes=18_000_000,
                )
                field_name = "image" if len(raw_tuples) == 1 else "image[]"
                multipart_files = [(field_name, file_spec) for _, file_spec in raw_tuples]
                form_data = {
                    "model": model,
                    "prompt": full_prompt,
                    "size": size_str,
                    "n": "1",
                    "quality": q_val,
                    "output_format": out_fmt,
                    "response_format": resp_fmt,
                }
                resp = await client.post(
                    f"{base}/v1/images/edits",
                    headers=auth_headers,
                    data=form_data,
                    files=multipart_files,
                )
            else:
                payload: dict[str, Any] = {
                    "model": model,
                    "prompt": full_prompt,
                    "size": size_str,
                    "n": 1,
                    "quality": q_val,
                    "output_format": out_fmt,
                    "response_format": resp_fmt,
                }
                resp = await client.post(
                    f"{base}/v1/images/generations",
                    headers={**auth_headers, "Content-Type": "application/json"},
                    json=payload,
                )

            req_id = resp.headers.get("X-Request-ID") or resp.headers.get("x-request-id") or ""
            rid_note = f" (request_id={req_id})" if req_id else ""

            if resp.status_code == 401:
                raise RuntimeError(f"大朋友 AI 鉴权失败 (401)，请确认使用的是「{group_hint}」分组的密钥。{rid_note}")
            if resp.status_code == 402:
                raise RuntimeError(f"大朋友 AI 余额不足 (402)，请检查账户余额或密钥限额。{rid_note}")
            if resp.status_code == 403:
                raise RuntimeError(f"大朋友 AI 权限拒绝 (403)，请确认密钥所属分组为「{group_hint}」。{rid_note}")
            if resp.status_code >= 400:
                raise RuntimeError(f"大朋友 AI 生图失败 ({resp.status_code}){rid_note}：{resp.text[:320]}")

            data = resp.json()
            if isinstance(data, dict) and data.get("error"):
                err = data["error"]
                emsg = err.get("message") if isinstance(err, dict) else str(err)
                raise RuntimeError(f"大朋友 AI 生图失败{rid_note}：{emsg}")

            items = data.get("data") if isinstance(data, dict) else None
            if not isinstance(items, list) or not items or not isinstance(items[0], dict):
                raise RuntimeError(f"大朋友 AI 未返回图片数据{rid_note}：{str(data)[:260]}")

            first = items[0]
            req.output_path.parent.mkdir(parents=True, exist_ok=True)
            b64_val = first.get("b64_json")
            url_val = first.get("url")
            if b64_val:
                b64_s = str(b64_val).strip()
                if b64_s.startswith("data:") and "," in b64_s:
                    b64_s = b64_s.split(",", 1)[1]
                req.output_path.write_bytes(base64.b64decode(b64_s))
                return req.output_path
            if url_val:
                u = str(url_val).strip()
                if u.startswith("data:") and "," in u:
                    req.output_path.write_bytes(base64.b64decode(u.split(",", 1)[1]))
                else:
                    # Download without upstream API key per Section 07
                    img_resp = await client.get(u, headers={"User-Agent": "MK-Drama-Studio/1.0"})
                    img_resp.raise_for_status()
                    req.output_path.write_bytes(img_resp.content)
                return req.output_path

            raise RuntimeError(f"大朋友 AI 响应缺少 url 或 b64_json{rid_note}：{str(first)[:240]}")


def _aicreate_normalize_base(raw_base: str) -> str:
    base = (raw_base or "https://aicreate.site:9000").strip().rstrip("/")
    for suffix in ("/api/v1", "/v1", "/api"):
        if base.endswith(suffix):
            base = base[: -len(suffix)].rstrip("/")
    return base or "https://aicreate.site:9000"


class AicreateImageAdapter(BaseImageAdapter):
    """
    aicreate (https://aicreate.site:9000) 异步生图适配器：
    - 鉴权：X-API-Key: sk-... / Authorization: Bearer sk-...
    - 本地参考图先通过 POST /api/v1/files（multipart 字段名 file，≤20MB）上传换取永久去重 CDN 链接
    - 提交 POST /api/v1/images -> 轮询 GET /api/v1/images/{id} 直至 completed/succeeded -> 下载原图落盘
    """

    VALID_RATIOS = ["1:1", "3:4", "16:9", "4:3", "9:16", "2:3", "3:2", "21:9"]

    async def _upload_file(self, client: httpx.AsyncClient, base: str, headers: dict[str, str], path: Path) -> str:
        import io
        from PIL import Image

        raw = path.read_bytes()
        ext = path.suffix.lower()
        mime_map = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".gif": "image/gif",
            ".avif": "image/avif",
        }
        mime = mime_map.get(ext, "image/png")
        fname = path.name
        # Keep safely under 20MB per-file upload limit
        if len(raw) > 19_000_000 or ext not in mime_map:
            try:
                with Image.open(io.BytesIO(raw)) as im:
                    rgb = im.convert("RGB")
                    if max(rgb.size) > 3072:
                        rgb.thumbnail((3072, 3072), Image.Resampling.LANCZOS)
                    buf = io.BytesIO()
                    rgb.save(buf, format="JPEG", quality=92, optimize=True)
                    raw = buf.getvalue()
                    mime = "image/jpeg"
                    fname = path.stem + ".jpg"
            except Exception:
                pass

        resp = await client.post(
            f"{base}/api/v1/files",
            headers=headers,
            files={"file": (fname, raw, mime)},
        )
        if resp.status_code == 401:
            raise RuntimeError("aicreate API Key 鉴权失败 (401)，请检查「配置 → 生图模型」中的密钥。")
        if resp.status_code >= 400:
            raise RuntimeError(f"aicreate 上传参考图失败 ({resp.status_code})：{resp.text[:260]}")
        data = resp.json()
        url = data.get("url") or (data.get("data") or {}).get("url")
        if not url:
            raise RuntimeError(f"aicreate 上传参考图未返回 URL：{str(data)[:240]}")
        return str(url)

    async def generate_image(self, req: ImageGenRequest) -> Path:
        api_key = (self.provider.api_key or "").strip()
        if not api_key:
            raise ValueError(
                "请先在「配置 → 生图模型」中为 aicreate (aicreate.site:9000) 填入 API Key (sk-...)。"
            )

        base = _aicreate_normalize_base(self.provider.base_url)
        model = (self.provider.model_name or "seedream-5.5").strip()
        auth_headers = {
            "X-API-Key": api_key,
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        raw_prompt = (req.prompt or "").strip()
        if (
            req.style_prompt
            and req.style_prompt[:8] not in raw_prompt
            and "图片尺寸为：" not in raw_prompt
            and "画幅" not in raw_prompt
        ):
            full_prompt = f"{req.style_prompt}。{raw_prompt}".strip("。")
        else:
            full_prompt = raw_prompt or req.title or "高质量漫剧设定图"

        aspect_ratio = _wlzai_match_ratio(
            req.ratio,
            req.reference_paths,
            self.VALID_RATIOS,
            req.category,
        )
        res_lower = (req.resolution or "2K").strip().lower()
        if res_lower not in ("1k", "1.5k", "2k", "4k"):
            res_lower = "2k"

        async with httpx.AsyncClient(timeout=120.0, follow_redirects=True) as client:
            # 1. Upload local reference images to get persistent CDN URLs (max 10)
            ref_urls: list[str] = []
            for rp in req.reference_paths[:10]:
                p = Path(rp)
                if p.is_file():
                    ref_urls.append(await self._upload_file(client, base, auth_headers, p))

            # 2. Submit async image generation job
            payload: dict[str, Any] = {
                "model": model,
                "prompt": full_prompt,
                "n": 1,
                "ratio": aspect_ratio,
                "size": res_lower,
            }
            if ref_urls:
                payload["images"] = ref_urls

            submit_resp = await client.post(
                f"{base}/api/v1/images",
                headers={**auth_headers, "Content-Type": "application/json"},
                json=payload,
            )
            if submit_resp.status_code == 401:
                raise RuntimeError("aicreate API Key 鉴权失败 (401)，请检查密钥是否有效。")
            if submit_resp.status_code == 402:
                raise RuntimeError(f"aicreate 积分不足 (402)：{submit_resp.text[:200]}")
            if submit_resp.status_code == 429:
                raise RuntimeError(f"aicreate 请求过快或今日配额已达上限 (429)：{submit_resp.text[:200]}")
            if submit_resp.status_code >= 400:
                try:
                    err_j = submit_resp.json()
                    emsg = err_j.get("message") or (err_j.get("error") if isinstance(err_j.get("error"), str) else (err_j.get("error") or {}).get("message")) or submit_resp.text[:260]
                except Exception:
                    emsg = submit_resp.text[:260]
                raise RuntimeError(f"aicreate 生图提交失败 ({submit_resp.status_code})：{emsg}")

            sdata = submit_resp.json()
            task_id = sdata.get("id") or sdata.get("task_id")
            if not task_id:
                raise RuntimeError(f"aicreate 未返回任务 ID：{str(sdata)[:260]}")

            # 3. Poll GET /api/v1/images/{id}
            result_url: str | None = None
            for _ in range(120):  # up to ~300s
                await asyncio.sleep(2.5)
                poll_resp = await client.get(
                    f"{base}/api/v1/images/{task_id}",
                    headers=auth_headers,
                )
                if poll_resp.status_code >= 500:
                    continue
                if poll_resp.status_code >= 400:
                    continue
                pdata = poll_resp.json()
                status = str(pdata.get("status") or "").lower()
                if status in ("completed", "succeeded", "success"):
                    urls = pdata.get("urls") or []
                    data_arr = pdata.get("data") or []
                    result_url = (
                        (urls[0] if isinstance(urls, list) and urls else None)
                        or (data_arr[0].get("url") if isinstance(data_arr, list) and data_arr and isinstance(data_arr[0], dict) else None)
                        or pdata.get("url")
                    )
                    if result_url:
                        break
                    raise RuntimeError(f"aicreate 任务完成但未返回图片地址：{str(pdata)[:260]}")
                if status in ("failed", "failure", "error", "cancelled", "canceled"):
                    err_msg = pdata.get("error") or pdata.get("message") or str(pdata)[:240]
                    raise RuntimeError(f"aicreate 生图失败（积分自动退回）：{err_msg}")

            if not result_url:
                raise TimeoutError(f"aicreate 生图轮询超时（id={task_id}），请稍后查看任务状态。")

            # 4. Download lossless result image to disk
            img_resp = await client.get(str(result_url), headers={"User-Agent": "MK-Drama-Studio/1.0"})
            img_resp.raise_for_status()
            req.output_path.parent.mkdir(parents=True, exist_ok=True)
            req.output_path.write_bytes(img_resp.content)
            return req.output_path


# =========================
# 3. Video Adapters
# =========================


async def _parallel_range_download(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    part_path: Path,
    total_size: int,
    chunk_size: int = 2 * 1024 * 1024,
    concurrency: int = 6,
) -> bool:
    """Fast multi-connection Range download for large MP4s (avoids long-lived single-stream CDN drops)."""
    if total_size < 4 * 1024 * 1024:
        return False
    ranges = [(s, min(s + chunk_size - 1, total_size - 1)) for s in range(0, total_size, chunk_size)]
    with part_path.open("wb") as fh:
        fh.truncate(total_size)
    sem = asyncio.Semaphore(concurrency)

    async def _fetch_chunk(start: int, end: int) -> None:
        expected = end - start + 1
        async with sem:
            last_exc: Exception | None = None
            for attempt in range(1, 6):
                try:
                    buf = bytearray()
                    async with client.stream(
                        "GET",
                        url,
                        headers={**headers, "Range": f"bytes={start}-{end}"},
                        timeout=httpx.Timeout(connect=20.0, read=60.0, write=30.0, pool=20.0),
                    ) as resp:
                        if resp.status_code != 206:
                            raise RuntimeError(f"Range chunk status {resp.status_code}")
                        async for ch in resp.aiter_bytes(chunk_size=131_072):
                            if ch:
                                buf.extend(ch)
                    if len(buf) != expected:
                        raise httpx.RemoteProtocolError(f"分片不完整 ({len(buf)}/{expected})")
                    with part_path.open("r+b") as fh:
                        fh.seek(start)
                        fh.write(buf)
                    return
                except (httpx.HTTPError, OSError, RuntimeError) as exc:
                    last_exc = exc
                    if attempt < 5:
                        await asyncio.sleep(1.5 * attempt)
            raise RuntimeError(f"分片下载失败: {last_exc}")

    await asyncio.gather(*(_fetch_chunk(s, e) for s, e in ranges))
    return part_path.exists() and part_path.stat().st_size == total_size


async def _download_video_with_retry(
    client: httpx.AsyncClient,
    output_path: Path,
    primary_url: str | None,
    primary_headers: dict[str, str] | None = None,
    fallback_url: str | None = None,
    fallback_headers: dict[str, str] | None = None,
    max_attempts: int = 6,
) -> Path:
    """
    Resilient streaming video downloader with parallel Range chunking, sequential Range resume & fallback URL.
    Prevents losing an already-paid 40MB+ generated video when the CDN drops TCP mid-download.
    """
    output_path.parent.mkdir(parents=True, exist_ok=True)
    part_path = output_path.with_suffix(output_path.suffix + ".part")
    candidates: list[tuple[str, dict[str, str]]] = []
    if primary_url:
        candidates.append((primary_url, dict(primary_headers or {"User-Agent": "MK-Drama-Studio/1.0"})))
    if fallback_url and fallback_url != primary_url:
        candidates.append((fallback_url, dict(fallback_headers or {"User-Agent": "MK-Drama-Studio/1.0"})))
    if not candidates:
        raise RuntimeError("视频生成完成但未返回可用的下载地址。")

    last_err: Exception | None = None
    for url, base_headers in candidates:
        if part_path.exists():
            try:
                part_path.unlink()
            except OSError:
                pass

        # Fast path: probe 1-byte Range support -> 6-way parallel 2MB chunk download
        try:
            probe = await client.get(
                url,
                headers={**base_headers, "Range": "bytes=0-0"},
                timeout=httpx.Timeout(connect=20.0, read=30.0, write=20.0, pool=20.0),
            )
            if probe.status_code == 206:
                cr = probe.headers.get("Content-Range") or ""
                m_cr = re.search(r"/(\d+)$", cr)
                if m_cr:
                    total_sz = int(m_cr.group(1))
                    if await _parallel_range_download(client, url, base_headers, part_path, total_sz):
                        part_path.replace(output_path)
                        return output_path
        except (httpx.HTTPError, OSError, RuntimeError) as exc:
            last_err = exc
            if part_path.exists():
                try:
                    part_path.unlink()
                except OSError:
                    pass

        expected_total: int | None = None
        for attempt in range(1, max_attempts + 1):
            downloaded = part_path.stat().st_size if part_path.exists() else 0
            req_headers = dict(base_headers)
            if downloaded > 0:
                req_headers["Range"] = f"bytes={downloaded}-"
            try:
                async with client.stream(
                    "GET",
                    url,
                    headers=req_headers,
                    timeout=httpx.Timeout(connect=30.0, read=120.0, write=60.0, pool=30.0),
                ) as resp:
                    if resp.status_code == 416 and expected_total and downloaded >= expected_total:
                        break
                    if resp.status_code in (401, 403, 404, 410):
                        last_err = RuntimeError(f"视频下载链接失效 ({resp.status_code})")
                        break
                    resp.raise_for_status()

                    if resp.status_code == 206:
                        cr = resp.headers.get("Content-Range") or ""
                        m_cr = re.search(r"/(\d+)$", cr)
                        if m_cr:
                            expected_total = int(m_cr.group(1))
                        mode = "ab"
                    else:
                        cl = resp.headers.get("Content-Length")
                        if cl and cl.isdigit():
                            expected_total = int(cl)
                        downloaded = 0
                        mode = "wb"

                    with part_path.open(mode) as fh:
                        async for chunk in resp.aiter_bytes(chunk_size=262_144):
                            if chunk:
                                fh.write(chunk)
                                downloaded += len(chunk)

                if expected_total is not None and downloaded < expected_total:
                    raise httpx.RemoteProtocolError(
                        f"视频下载不完整 ({downloaded}/{expected_total} bytes)"
                    )
                if downloaded <= 0:
                    raise RuntimeError("下载到的视频文件为空")

                part_path.replace(output_path)
                return output_path
            except (httpx.HTTPError, OSError, RuntimeError) as exc:
                last_err = exc
                if attempt < max_attempts:
                    await asyncio.sleep(min(10.0, 2.0 * attempt))
                    continue
        if part_path.exists() and expected_total and part_path.stat().st_size >= expected_total:
            part_path.replace(output_path)
            return output_path

    if part_path.exists():
        try:
            part_path.unlink()
        except OSError:
            pass
    err_detail = str(last_err).strip() or (type(last_err).__name__ if last_err else "未知网络中断")
    raise RuntimeError(f"视频已生成，但从服务器下载成片多次重试仍中断：{err_detail}")


class MockVideoAdapter(BaseVideoAdapter):
    async def generate_video(self, req: VideoGenRequest) -> Path:
        await asyncio.sleep(0.8)
        poster = Path(req.first_frame_path) if req.first_frame_path and Path(req.first_frame_path).exists() else None
        if not poster and req.reference_paths:
            for rp in req.reference_paths:
                if rp and Path(rp).exists():
                    poster = Path(rp)
                    break
        badge = f"{self.provider.name} · {req.resolution} · {req.duration}s"
        return await asyncio.to_thread(
            render_mock_video,
            req.output_path,
            req.title or "AI 分镜视频",
            req.prompt,
            req.ratio,
            req.duration,
            poster,
            badge,
        )


class ManjuVideoAdapter(BaseVideoAdapter):
    """
    manju.my 视频生成 API 适配器（Seedance 2.6 / 2.5 / 2.0-fast / HappyWan）：
    - 本地无损参考图通过 POST /v1/uploads?kind=image 上传（最多 30/50 张）
    - 同步引用的人物音色音频通过 POST /v1/uploads?kind=audio 上传（最多 10 段）
    - POST /v1/videos 提交异步任务 -> 每 10 秒轮询 GET /v1/videos/{task_id} -> 完成后立即下载成片落盘
    """

    async def _upload_media(
        self, client: httpx.AsyncClient, base: str, api_key: str, path: Path, kind: str
    ) -> str:
        ext = path.suffix.lower()
        mime_map = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".mp3": "audio/mpeg",
            ".wav": "audio/wav",
            ".m4a": "audio/mp4",
            ".mp4": "video/mp4",
            ".mov": "video/quicktime",
        }
        mime = mime_map.get(ext, "image/png" if kind == "image" else "audio/mpeg")
        with path.open("rb") as fh:
            resp = await client.post(
                f"{base}/v1/uploads?kind={kind}",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "User-Agent": "MK-Drama-Studio/1.0",
                },
                files={"file": (path.name, fh, mime)},
            )
        if resp.status_code == 401:
            raise RuntimeError("manju.my API Key 鉴权失败 (401)，请检查密钥是否正确。")
        if resp.status_code >= 400:
            raise RuntimeError(f"manju.my 上传参考{kind}失败 ({resp.status_code}): {resp.text[:240]}")
        body = resp.json()
        url = (body.get("data") or {}).get("url") if isinstance(body.get("data"), dict) else body.get("url")
        if not url:
            raise RuntimeError(f"manju.my 上传参考{kind}未返回 URL: {body}")
        return str(url)

    async def generate_video(self, req: VideoGenRequest) -> Path:
        api_key = _resolve_manju_api_key(self.provider.api_key)
        if not api_key:
            raise ValueError("请先在「模型与 API」中为 manju.my 通道填入 API Key (sk-...)。")

        base = (self.provider.base_url or "https://manju.my").rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        model = (self.provider.model_name or "seedance-2.5").strip()
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            # 1. Upload ALL lossless reference images (never silently truncate)
            image_urls: list[str] = []
            for rp in req.reference_paths:
                p = Path(rp)
                if p.is_file():
                    image_urls.append(await self._upload_media(client, base, api_key, p, "image"))

            # 2. Upload ALL lossless audio references (never silently truncate)
            audio_urls: list[str] = []
            voice_hints: list[str] = []
            prompt = (req.prompt or "").strip()
            if req.audio_reference_paths:
                for idx, item in enumerate(req.audio_reference_paths, start=1):
                    ap = Path(item.get("path") or "")
                    if ap.is_file():
                        audio_urls.append(await self._upload_media(client, base, api_key, ap, "audio"))
                        slot_num = len(audio_urls)
                        cname = item.get("name") or f"音频{slot_num}"
                        if f"@音频{slot_num}" not in prompt:
                            voice_hints.append(f"{cname}声音参考@音频{slot_num}")

            # 3. Compose prompt (append explicit @音频N mapping for synced voices not already inline)
            if voice_hints:
                prompt = f"{prompt}\n【音频参考】{'，'.join(voice_hints)}。".strip()
            if len(prompt) < 5:
                prompt = f"{prompt} 电影级高清漫剧镜头画面".strip()

            # Clamp duration and resolution per model spec
            min_sec = 5 if model in ("seedance-2.5-official", "seedance-2.5-official-1080p") else 4
            max_sec = 15 if model == "seedance-2.0-fast" else (45 if model == "happywan" else 30)
            seconds = max(min_sec, min(max_sec, int(req.duration or 5)))

            res_norm = (req.resolution or "720p").strip().lower()
            if model == "seedance-2.5-official-1080p":
                res_norm = "1080p"
            elif model == "happywan":
                res_norm = "720p" if res_norm in ("720p", "1080p") else "480p"
            else:
                res_norm = "720p"

            ratio = (req.ratio or "9:16").strip()
            if ratio not in ("16:9", "9:16", "1:1", "4:3", "3:4", "21:9"):
                ratio = "9:16"

            payload: dict[str, Any] = {
                "model": model,
                "prompt": prompt,
                "seconds": seconds,
                "ratio": ratio,
                "resolution": res_norm,
            }
            if image_urls:
                payload["reference_images"] = image_urls
            if audio_urls:
                payload["reference_audios"] = audio_urls

            # 4. Submit video task
            submit_resp = await client.post(f"{base}/v1/videos", json=payload, headers=headers)
            if submit_resp.status_code == 401:
                raise RuntimeError("manju.my API Key 鉴权失败 (401)，请检查密钥。")
            if submit_resp.status_code == 403:
                raise RuntimeError(f"manju.my 余额不足或该模型未授权 (403): {submit_resp.text[:240]}")
            if submit_resp.status_code in (429, 503):
                raise RuntimeError(f"manju.my 视频通道繁忙或限流 ({submit_resp.status_code})，请稍后重试。")
            if submit_resp.status_code >= 400:
                raise RuntimeError(f"manju.my 提交视频任务失败 ({submit_resp.status_code}): {submit_resp.text[:300]}")

            task_data = submit_resp.json()
            task_id = task_data.get("id")
            if not task_id:
                raise RuntimeError(f"manju.my 未返回视频任务 ID: {task_data}")
            if callable(req.on_remote_task_created):
                try:
                    req.on_remote_task_created(str(task_id))
                except Exception:
                    pass

            # 5. Poll every 10 seconds until completed or failed (up to 15 min)
            video_url: str | None = None
            for _ in range(90):
                await asyncio.sleep(10.0)
                poll_resp = await client.get(
                    f"{base}/v1/videos/{task_id}",
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "User-Agent": "MK-Drama-Studio/1.0",
                    },
                )
                if poll_resp.status_code >= 500:
                    continue
                if poll_resp.status_code >= 400:
                    raise RuntimeError(f"manju.my 查询任务状态失败 ({poll_resp.status_code}): {poll_resp.text[:240]}")
                pdata = poll_resp.json()
                status = str(pdata.get("status") or "").lower()
                if status == "completed":
                    video_url = pdata.get("url")
                    break
                if status == "failed":
                    err = pdata.get("error") or {}
                    emsg = err.get("message") if isinstance(err, dict) else str(err)
                    raise RuntimeError(f"manju.my 视频生成失败（费用已退回）: {emsg or pdata}")

            if not video_url:
                raise TimeoutError(f"manju.my 视频任务 {task_id} 轮询超时，请稍后到控制台查看。")

            # 6. Download finished MP4 locally immediately with Range resume & retry (links expire in 15-20 min)
            return await _download_video_with_retry(
                client,
                req.output_path,
                primary_url=video_url,
                primary_headers={"User-Agent": "MK-Drama-Studio/1.0"},
                fallback_url=f"{base}/v1/videos/{task_id}/content",
                fallback_headers={
                    "Authorization": f"Bearer {api_key}",
                    "User-Agent": "MK-Drama-Studio/1.0",
                },
            )

    async def recover_video(self, remote_task_id: str, output_path: Path) -> Path:
        api_key = _resolve_manju_api_key(self.provider.api_key)
        if not api_key:
            raise ValueError("manju.my 未配置 API Key。")
        base = (self.provider.base_url or "https://manju.my").rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        auth_headers = {"Authorization": f"Bearer {api_key}", "User-Agent": "MK-Drama-Studio/1.0"}
        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            video_url: str | None = None
            for attempt in range(30):
                poll_resp = await client.get(f"{base}/v1/videos/{remote_task_id}", headers=auth_headers)
                if poll_resp.status_code >= 400:
                    raise RuntimeError(f"查询 manju.my 任务失败 ({poll_resp.status_code}): {poll_resp.text[:200]}")
                pdata = poll_resp.json() or {}
                status = str(pdata.get("status") or "").lower()
                if status == "completed":
                    video_url = pdata.get("url")
                    break
                if status == "failed":
                    err = pdata.get("error") or {}
                    emsg = err.get("message") if isinstance(err, dict) else str(err)
                    raise RuntimeError(f"manju.my 远程任务已失败：{emsg or pdata}")
                if attempt < 29:
                    await asyncio.sleep(10.0)
            return await _download_video_with_retry(
                client,
                output_path,
                primary_url=video_url,
                primary_headers={"User-Agent": "MK-Drama-Studio/1.0"},
                fallback_url=f"{base}/v1/videos/{remote_task_id}/content",
                fallback_headers=auth_headers,
            )


class DingdangVideoAdapter(BaseVideoAdapter):
    """
    叮当共振 (https://api.lk888.ai) 统一异步视频适配器：
    - 支持 Seedance 2.6 / 2.5 / 2.0（满血/全能参考/按秒/按次）、海螺 H3 全能参考、万相 3.0 全能参考、可灵 Omni 等
    - 自动将本机无损参考图与人物音色编码为 data URI 直传，并将 @图片N 自动适配为各模型要求的 @图像N / 图N 语法
    - POST /v1/media/generate -> 轮询 GET /v1/skills/task-status?task_id=... -> 下载 MP4 落盘
    """

    async def generate_video(self, req: VideoGenRequest) -> Path:
        api_key = _resolve_dingdang_api_key(self.provider.api_key)
        if not api_key:
            raise ValueError("请先在「模型与 API」中为叮当共振通道填入 API Key (sk-...)。")

        base = (self.provider.base_url or "https://api.lk888.ai").rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        model = (self.provider.model_name or "seedance-2.5-anmiao-quannengcankao").strip()
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        is_seedance_26 = "seedance-2.6" in model or "seedance-2-6" in model
        is_seedance_25 = "seedance-2.5" in model or "seedance-2-5" in model
        is_seedance_20 = "seedance-2.0" in model or "kwvideo-v2" in model
        is_wan3 = model.startswith("wan3.0")
        is_hailuo = model.startswith("hailuo-") or model.startswith("minimax-")
        is_kling = model.startswith("kling-")

        if is_seedance_26:
            max_images = 10 if "flash" in model else 30
            max_audios = 0 if "anci" in model else (5 if "flash" in model else 10)
            min_sec, max_sec = 4, 30
        elif is_seedance_25:
            max_images = 30
            max_audios = 0 if "anci" in model else 10
            min_sec, max_sec = 4, 30
        elif is_seedance_20:
            max_images = 9
            max_audios = 0 if "anci" in model else 3
            min_sec, max_sec = 4, 15
        elif is_wan3:
            max_images, max_audios = 10, 5
            min_sec, max_sec = 2, 30
        elif is_hailuo:
            max_images, max_audios = 9, 3
            min_sec, max_sec = 4, 15
        elif is_kling:
            max_images, max_audios = (2 if "v4.5" in model else 7), 0
            min_sec, max_sec = (3, 45) if "v4.5" in model else (5, 15)
        else:
            max_images, max_audios = 10, 3
            min_sec, max_sec = 4, 30

        # Prepare ALL local lossless images and audio references as inline data URIs (never silently truncate count)
        audio_paths: list[tuple[str, str]] = []
        if req.audio_reference_paths:
            for item in req.audio_reference_paths:
                ap = str(item.get("path") or "")
                if ap and Path(ap).is_file():
                    audio_paths.append((ap, str(item.get("name") or "")))

        audio_uris = _encode_media_batch_under_budget(
            [p for p, _ in audio_paths],
            kind="audio",
            max_count=max(len(audio_paths), 1),
            total_budget_bytes=8_000_000,
        )
        audio_used_bytes = sum((len(u) * 3) // 4 for u in audio_uris)
        img_budget = max(8_000_000, 26_000_000 - audio_used_bytes)

        use_first_last = req.generation_mode == "first_last_frame" and bool(req.first_frame_path)
        if use_first_last:
            fl_paths = [p for p in [req.first_frame_path, req.last_frame_path] if p and Path(p).is_file()]
            image_uris = _encode_media_batch_under_budget(fl_paths, kind="image", max_count=2, total_budget_bytes=img_budget)
        else:
            image_uris = _encode_media_batch_under_budget(
                req.reference_paths,
                kind="image",
                max_count=max(len(req.reference_paths), 1),
                total_budget_bytes=img_budget,
            )

        # Normalize prompt reference syntax per Dingdang model family
        prompt = (req.prompt or "").strip()
        if is_wan3:
            prompt = re.sub(r"@图片(\d+)", r"图\1", prompt)
            prompt = re.sub(r"@图像(\d+)", r"图\1", prompt)
            prompt = re.sub(r"@音频(\d+)", r"音频\1", prompt)
        elif is_kling:
            prompt = re.sub(r"@图片(\d+)", r"<<<image_\1>>>", prompt)
        else:
            # Seedance & Hailuo use @图像N and @音频N
            prompt = re.sub(r"@图片(\d+)", r"@图像\1", prompt)

        voice_hints: list[str] = []
        for idx in range(len(audio_uris)):
            slot_num = idx + 1
            cname = audio_paths[idx][1] or f"音频{slot_num}"
            marker = f"音频{slot_num}" if (is_wan3 or is_hailuo) else f"@音频{slot_num}"
            if marker not in prompt and f"@音频{slot_num}" not in prompt:
                voice_hints.append(f"{cname}声音参考{marker}")
        if voice_hints:
            prompt = f"{prompt}\n【音频参考】{'，'.join(voice_hints)}。".strip()
        if len(prompt) < 5:
            prompt = f"{prompt} 电影级高清漫剧镜头画面".strip()

        duration = max(min_sec, min(max_sec, int(req.duration or 5)))
        if is_kling and "v3-omni" in model:
            duration = 5 if duration <= 7 else (10 if duration <= 12 else 15)

        ratio = (req.ratio or "9:16").strip()
        if ratio not in ("16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"):
            ratio = "9:16"

        res_raw = (req.resolution or "720P").strip().lower()
        if res_raw not in ("480p", "720p", "768p", "1080p", "2k", "4k"):
            res_raw = "720p"

        params: dict[str, Any] = {
            "duration": duration,
        }
        if is_wan3:
            params["ratio"] = ratio
            params["resolution"] = res_raw.upper() if res_raw in ("480p", "720p", "1080p") else "720P"
            params["audio"] = True
            if image_uris:
                params["image_url"] = image_uris
            if audio_uris:
                params["audio_url"] = audio_uris
        elif is_kling:
            params["aspect_ratio"] = ratio if ratio in ("16:9", "9:16", "1:1") else "9:16"
            if "v4.5" in model:
                params["mode"] = "shouweizhen" if image_uris else "wensheng"
                params["resolution"] = "1080p" if res_raw in ("1080p", "2k", "4k") else "480p"
            else:
                params["mode"] = "pro" if res_raw in ("1080p", "2k", "4k") else "std"
            if image_uris:
                params["images"] = image_uris
        elif is_hailuo:
            params["aspect_ratio"] = ratio
            params["resolution"] = res_raw.upper() if res_raw in ("480p", "720p", "768p", "1080p") else "768P"
            if use_first_last:
                params["mode"] = "shouweizhen"
                if image_uris:
                    params["images"] = image_uris
            else:
                if "quanneng" not in model:
                    params["mode"] = "cankaosheng"
                if image_uris:
                    params["image_url"] = image_uris
            if audio_uris:
                params["audio_url"] = audio_uris
        else:
            # Seedance 2.6 / 2.5 / 2.0 family
            params["aspect_ratio"] = ratio
            if "anci" in model:
                params["resolution"] = "720p"
            else:
                params["resolution"] = "4K" if res_raw == "4k" else (res_raw if res_raw in ("480p", "720p", "1080p") else "720p")

            if "quannengcankao" in model:
                params["_quan_neng_mode"] = "quan_neng"
            elif use_first_last:
                params["mode"] = "shouweizhen"
            elif "guanfang" in model or "anci" in model or "flash" in model:
                params["mode"] = "cankaosheng"

            if model == "seedance-2.0-anci" or use_first_last:
                if image_uris:
                    params["images"] = image_uris
            else:
                if image_uris:
                    params["image_url"] = image_uris

            if audio_uris:
                params["audio_url"] = audio_uris

        payload: dict[str, Any] = {
            "model": model,
            "prompt": prompt,
            "params": params,
        }

        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            submit_resp = await client.post(f"{base}/v1/media/generate", json=payload, headers=headers)
            if submit_resp.status_code == 401:
                raise RuntimeError("叮当共振 API Key 鉴权失败 (401)，请检查密钥。")
            if submit_resp.status_code == 403:
                raise RuntimeError(f"叮当共振拒绝访问 (403，请检查 IP 白名单或余额): {submit_resp.text[:240]}")
            if submit_resp.status_code >= 400:
                raise RuntimeError(f"叮当共振提交视频任务失败 ({submit_resp.status_code}): {submit_resp.text[:320]}")

            sdata = submit_resp.json()
            if sdata.get("code") not in (None, 200, 0):
                raise RuntimeError(f"叮当共振提交视频任务失败：{sdata.get('msg') or sdata}")
            inner_data = sdata.get("data") if isinstance(sdata.get("data"), dict) else {}
            task_id = inner_data.get("task_id") or sdata.get("task_id")
            if not task_id:
                raise RuntimeError(f"叮当共振未返回视频 task_id: {str(sdata)[:300]}")
            if callable(req.on_remote_task_created):
                try:
                    req.on_remote_task_created(str(task_id))
                except Exception:
                    pass

            # Poll GET /v1/skills/task-status?task_id=... every 5s (up to ~15 min)
            video_url: str | None = None
            for _ in range(180):
                await asyncio.sleep(5.0)
                poll_resp = await client.get(
                    f"{base}/v1/skills/task-status",
                    params={"task_id": task_id},
                    headers={"Authorization": f"Bearer {api_key}", "User-Agent": "MK-Drama-Studio/1.0"},
                )
                if poll_resp.status_code >= 500:
                    continue
                if poll_resp.status_code >= 400:
                    continue
                pdata = poll_resp.json()
                state = str(pdata.get("state") or "").lower()
                is_final = bool(pdata.get("is_final"))
                if state == "success" or (is_final and state != "failed"):
                    urls = pdata.get("result_urls") or []
                    video_url = (urls[0] if isinstance(urls, list) and urls else None) or pdata.get("result_url")
                    if video_url:
                        break
                    raise RuntimeError(f"叮当共振视频生成完成但未返回视频链接: {str(pdata)[:300]}")
                if state == "failed" or is_final:
                    err = pdata.get("error") or pdata.get("status") or str(pdata)[:240]
                    raise RuntimeError(f"叮当共振视频生成失败：{err}")

            if not video_url:
                raise TimeoutError(f"叮当共振视频任务 {task_id} 轮询超时，请稍后到控制台查看。")

            return await _download_video_with_retry(
                client,
                req.output_path,
                primary_url=video_url,
                primary_headers={"User-Agent": "MK-Drama-Studio/1.0"},
            )

    async def recover_video(self, remote_task_id: str, output_path: Path) -> Path:
        api_key = _resolve_dingdang_api_key(self.provider.api_key)
        if not api_key:
            raise ValueError("叮当共振未配置 API Key。")
        base = (self.provider.base_url or "https://api.lk888.ai").rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        auth_headers = {"Authorization": f"Bearer {api_key}", "User-Agent": "MK-Drama-Studio/1.0"}
        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            video_url: str | None = None
            for attempt in range(40):
                poll_resp = await client.get(
                    f"{base}/v1/skills/task-status",
                    params={"task_id": remote_task_id},
                    headers=auth_headers,
                )
                if poll_resp.status_code >= 400:
                    raise RuntimeError(f"查询叮当共振任务失败 ({poll_resp.status_code}): {poll_resp.text[:200]}")
                pdata = poll_resp.json() or {}
                state = str(pdata.get("state") or "").lower()
                is_final = bool(pdata.get("is_final"))
                if state == "success" or (is_final and state != "failed"):
                    urls = pdata.get("result_urls") or []
                    video_url = (urls[0] if isinstance(urls, list) and urls else None) or pdata.get("result_url")
                    if video_url:
                        break
                    raise RuntimeError("叮当共振任务已完成但未返回视频链接。")
                if state == "failed" or is_final:
                    err = pdata.get("error") or pdata.get("status") or str(pdata)[:200]
                    raise RuntimeError(f"叮当共振远程任务已失败：{err}")
                if attempt < 39:
                    await asyncio.sleep(5.0)
            return await _download_video_with_retry(
                client,
                output_path,
                primary_url=video_url,
                primary_headers={"User-Agent": "MK-Drama-Studio/1.0"},
            )


class OnionCreateVideoAdapter(BaseVideoAdapter):
    """洋葱创作 (https://ai.onioncreate.xyz) 视频生成 API 适配器（严格遵循官方 v2.5.18 接口文档）"""

    @staticmethod
    def _guess_mime_and_bytes(file_path: Path, kind: str) -> tuple[str, str, bytes]:
        ext = file_path.suffix.lower()
        raw = file_path.read_bytes()
        if kind == "image":
            if ext in (".jpg", ".jpeg"):
                return "image/jpeg", ".jpg", raw
            if ext == ".webp":
                return "image/webp", ".webp", raw
            if ext == ".png":
                return "image/png", ".png", raw
            # Convert exotic image formats (e.g. bmp) to PNG in memory
            from io import BytesIO
            from PIL import Image

            buf = BytesIO()
            with Image.open(BytesIO(raw)) as im:
                im.convert("RGB").save(buf, format="PNG")
            return "image/png", ".png", buf.getvalue()
        else:
            if ext == ".mp3":
                return "audio/mpeg", ".mp3", raw
            if ext in (".m4a", ".mp4"):
                return "audio/mp4", ".m4a", raw
            if ext == ".wav":
                return "audio/wav", ".wav", raw
            if ext == ".webm":
                return "audio/webm", ".webm", raw
            return "audio/mpeg", ".mp3", raw

    async def generate_video(self, req: VideoGenRequest) -> Path:
        api_key = (self.provider.api_key or "").strip()
        if not api_key:
            raise ValueError("请先在「模型与 API → 视频模型」中填入洋葱创作 API Key (vsk_live_...)。")

        base = (self.provider.base_url or "https://ai.onioncreate.xyz").rstrip("/")
        model = (self.provider.model_name or "on-seedance2.6-2").strip()
        auth_headers = {
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "MK-Drama-Studio/1.0",
        }

        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            # 1. Fetch live model capability metadata from GET /v1/models
            model_meta: dict[str, Any] = {}
            try:
                m_resp = await client.get(f"{base}/v1/models", headers=auth_headers, timeout=20.0)
                if m_resp.status_code < 400:
                    for item in (m_resp.json().get("data") or []):
                        if str(item.get("model") or item.get("id") or "") == model:
                            model_meta = item
                            break
            except Exception:
                pass

            # 2. Collect ALL media paths (never silently truncate user's reference images or audios)
            raw_image_paths: list[Path] = []
            if req.generation_mode == "first_last_frame" and req.first_frame_path:
                fp1 = Path(req.first_frame_path)
                if fp1.is_file():
                    raw_image_paths.append(fp1)
                if req.last_frame_path:
                    fp2 = Path(req.last_frame_path)
                    if fp2.is_file():
                        raw_image_paths.append(fp2)
            else:
                for p in req.reference_paths:
                    fp = Path(p)
                    if fp.is_file():
                        raw_image_paths.append(fp)

            raw_audio_items: list[tuple[Path, str]] = []
            for item in (req.audio_reference_paths or []):
                if isinstance(item, dict) and item.get("path"):
                    ap = Path(str(item["path"]))
                    if ap.is_file():
                        raw_audio_items.append((ap, str(item.get("name") or "").strip()))

            # 3. Upload local media via POST /v1/assets (with 3x automatic retry on transient network drops)
            async def _upload_onion_asset(raw_bytes: bytes, mime: str, x_filename: str, label: str) -> str:
                last_exc: Exception | None = None
                for attempt in range(1, 4):
                    try:
                        up_resp = await client.post(
                            f"{base}/v1/assets",
                            content=raw_bytes,
                            headers={
                                **auth_headers,
                                "Content-Type": mime,
                                "X-Filename": x_filename,
                            },
                            timeout=120.0,
                        )
                    except (httpx.TimeoutException, httpx.TransportError, httpx.HTTPError) as exc:
                        last_exc = exc
                        if attempt < 3:
                            await asyncio.sleep(2.0 * attempt)
                            continue
                        err_detail = str(exc).strip() or type(exc).__name__
                        raise RuntimeError(f"洋葱创作上传{label}网络超时/中断：{err_detail}") from exc

                    if up_resp.status_code == 401:
                        raise RuntimeError("洋葱创作 API Key 鉴权失败 (401)，请检查密钥。")
                    if up_resp.status_code in (429, 500, 502, 503, 504) and attempt < 3:
                        await asyncio.sleep(2.0 * attempt)
                        continue
                    if up_resp.status_code >= 400:
                        err_txt = ""
                        try:
                            err_txt = up_resp.json().get("error") or up_resp.text[:240]
                        except Exception:
                            err_txt = up_resp.text[:240]
                        raise RuntimeError(f"洋葱创作上传{label}失败 ({up_resp.status_code}): {err_txt}")
                    aid = (up_resp.json() or {}).get("id")
                    if not aid:
                        raise RuntimeError(f"洋葱创作上传{label}未返回素材 ID: {up_resp.text[:200]}")
                    return str(aid)
                err_detail = str(last_exc).strip() or (type(last_exc).__name__ if last_exc else "网络异常")
                raise RuntimeError(f"洋葱创作上传{label}失败：{err_detail}")

            # Upload images & audios with 4-way concurrency while strictly preserving @imageN / @audioN order
            upload_sem = asyncio.Semaphore(4)

            async def _upload_indexed(idx: int, path_obj: Path, kind: str) -> tuple[int, str]:
                async with upload_sem:
                    mime, ext, raw_bytes = self._guess_mime_and_bytes(path_obj, kind)
                    prefix = "ref_image" if kind == "image" else "ref_audio"
                    label = f"参考图 {idx}" if kind == "image" else f"参考音频 {idx}"
                    aid = await _upload_onion_asset(raw_bytes, mime, f"{prefix}_{idx}{ext}", label)
                    return idx, aid

            image_asset_ids: list[str] = []
            if raw_image_paths:
                img_results = await asyncio.gather(
                    *(_upload_indexed(idx, fp, "image") for idx, fp in enumerate(raw_image_paths, start=1))
                )
                img_results.sort(key=lambda x: x[0])
                image_asset_ids = [aid for _, aid in img_results]

            audio_asset_ids: list[str] = []
            uploaded_audio_names: list[str] = []
            if raw_audio_items:
                aud_results = await asyncio.gather(
                    *(
                        _upload_indexed(idx, ap, "audio")
                        for idx, (ap, _) in enumerate(raw_audio_items, start=1)
                    )
                )
                aud_results.sort(key=lambda x: x[0])
                audio_asset_ids = [aid for _, aid in aud_results]
                uploaded_audio_names = [cname for _, cname in raw_audio_items]

            # 4. Rewrite prompt media references strictly to Onion's @imageN / @audioN syntax
            prompt = (req.prompt or "").strip()

            def _repl_img(m: re.Match) -> str:
                n = int(m.group(1))
                return f"@image{n}" if 1 <= n <= len(image_asset_ids) else ""

            def _repl_aud(m: re.Match) -> str:
                n = int(m.group(1))
                return f"@audio{n}" if 1 <= n <= len(audio_asset_ids) else ""

            prompt = re.sub(r"@(?:图片|图像)(\d+)", _repl_img, prompt)
            prompt = re.sub(r"@音频(\d+)", _repl_aud, prompt)

            voice_hints: list[str] = []
            for idx in range(len(audio_asset_ids)):
                slot = idx + 1
                marker = f"@audio{slot}"
                if marker not in prompt:
                    cname = uploaded_audio_names[idx] or f"音频{slot}"
                    voice_hints.append(f"{cname}声音参考{marker}")
            if voice_hints:
                prompt = f"{prompt}\n【音频参考】{'，'.join(voice_hints)}。".strip()
            if len(prompt) < 3:
                prompt = f"{prompt} 电影级高清漫剧镜头画面".strip()

            # 5. Match duration, aspect_ratio, and resolution against live model metadata
            duration = int(req.duration or 5)
            allowed_durs = [int(d) for d in (model_meta.get("allowed_durations") or []) if str(d).isdigit()]
            if allowed_durs and duration not in allowed_durs:
                longer = [d for d in sorted(allowed_durs) if d >= duration]
                duration = longer[0] if longer else max(allowed_durs)

            ratio = (req.ratio or "9:16").strip()
            allowed_ratios = [str(r) for r in (model_meta.get("allowed_ratios") or []) if r]
            if allowed_ratios and ratio not in allowed_ratios:
                ratio = allowed_ratios[0]

            payload: dict[str, Any] = {
                "model": model,
                "prompt": prompt,
                "duration": duration,
                "aspect_ratio": ratio,
            }

            res_opts = model_meta.get("resolution_options") or []
            res_list = model_meta.get("resolutions") or []
            req_res_low = (req.resolution or "720p").strip().lower()
            if res_opts:
                vals = [str(o.get("value") or "") for o in res_opts if isinstance(o, dict) and o.get("value")]
                matched_res = next((v for v in vals if v.lower() == req_res_low), vals[0] if vals else "")
                if matched_res:
                    payload["resolution"] = matched_res
            elif res_list:
                vals = [str(v) for v in res_list if v]
                matched_res = next((v for v in vals if v.lower() == req_res_low), vals[0] if vals else "")
                if matched_res:
                    payload["resolution"] = matched_res
            elif not model_meta:
                payload["resolution"] = req_res_low if req_res_low in ("480p", "720p", "1080p") else "720p"

            if image_asset_ids:
                payload["image_asset_ids"] = image_asset_ids
            if audio_asset_ids:
                payload["audio_asset_ids"] = audio_asset_ids

            # 6. Submit POST /v1/videos with Idempotency-Key (supports HTTP 201 and HTTP 202)
            import uuid as _uuid

            idem_key = f"mk_{_uuid.uuid4().hex}"
            submit_resp = None
            last_exc: Exception | None = None
            for attempt in range(2):
                try:
                    submit_resp = await client.post(
                        f"{base}/v1/videos",
                        json=payload,
                        headers={
                            **auth_headers,
                            "Content-Type": "application/json",
                            "Idempotency-Key": idem_key,
                        },
                        timeout=120.0,
                    )
                    break
                except (httpx.TimeoutException, httpx.TransportError) as exc:
                    last_exc = exc
                    if attempt == 0:
                        await asyncio.sleep(3.0)
                        continue
                    raise RuntimeError(f"洋葱创作提交视频任务网络异常：{exc}") from exc
            if submit_resp is None:
                raise RuntimeError(f"洋葱创作提交视频任务失败：{last_exc}")

            if submit_resp.status_code == 401:
                raise RuntimeError("洋葱创作 API Key 鉴权失败 (401)，请检查密钥。")
            if submit_resp.status_code == 402:
                raise RuntimeError("洋葱创作积分不足 (402)，请充值后重试。")
            if submit_resp.status_code not in (200, 201, 202):
                err_msg = ""
                try:
                    err_msg = submit_resp.json().get("error") or submit_resp.text[:320]
                except Exception:
                    err_msg = submit_resp.text[:320]
                raise RuntimeError(f"洋葱创作提交视频任务失败 ({submit_resp.status_code}): {err_msg}")

            sdata = submit_resp.json() or {}
            task_id = sdata.get("id") or (sdata.get("data") or {}).get("id")
            if not task_id:
                raise RuntimeError(f"洋葱创作未返回任务 ID: {str(sdata)[:300]}")
            if callable(req.on_remote_task_created):
                try:
                    req.on_remote_task_created(str(task_id))
                except Exception:
                    pass

            # 7. Poll GET /v1/videos/{task_id} every 30s per official API docs (up to 25 minutes)
            content_url: str | None = None
            for _ in range(50):
                await asyncio.sleep(30.0)
                try:
                    poll_resp = await client.get(
                        f"{base}/v1/videos/{task_id}",
                        headers=auth_headers,
                        timeout=30.0,
                    )
                except (httpx.TimeoutException, httpx.TransportError):
                    continue
                if poll_resp.status_code >= 500 or poll_resp.status_code == 429:
                    continue
                if poll_resp.status_code == 401:
                    raise RuntimeError("洋葱创作轮询任务鉴权失败 (401)。")
                if poll_resp.status_code >= 400:
                    continue
                pdata = poll_resp.json() or {}
                data = pdata.get("data") if isinstance(pdata.get("data"), dict) else pdata
                status = str(data.get("status") or "").lower()
                if status == "succeeded":
                    content_url = data.get("content_url")
                    break
                if status in ("failed", "cancelled", "canceled"):
                    err_msg = data.get("error_message") or data.get("error") or f"任务状态：{status}"
                    refund_hint = "（积分已退回）" if data.get("refunded") == 1 else ""
                    raise RuntimeError(f"洋葱创作视频生成失败：{err_msg}{refund_hint}")

            # 8. Download finished video with Range resume & retry (prefer signed content_url, fallback to /content)
            if not content_url:
                try:
                    return await _download_video_with_retry(
                        client,
                        req.output_path,
                        primary_url=f"{base}/v1/videos/{task_id}/content",
                        primary_headers=auth_headers,
                    )
                except Exception as exc:
                    raise TimeoutError(
                        f"洋葱创作视频任务 {task_id} 轮询超时，请稍后到洋葱创作控制台查看。（{exc}）"
                    ) from exc

            return await _download_video_with_retry(
                client,
                req.output_path,
                primary_url=content_url,
                primary_headers={"User-Agent": "MK-Drama-Studio/1.0"},
                fallback_url=f"{base}/v1/videos/{task_id}/content",
                fallback_headers=auth_headers,
            )

    async def recover_video(self, remote_task_id: str, output_path: Path) -> Path:
        api_key = (self.provider.api_key or "").strip()
        if not api_key:
            raise ValueError("洋葱创作未配置 API Key。")
        base = (self.provider.base_url or "https://ai.onioncreate.xyz").rstrip("/")
        auth_headers = {"Authorization": f"Bearer {api_key}", "User-Agent": "MK-Drama-Studio/1.0"}
        async with httpx.AsyncClient(timeout=180.0, follow_redirects=True) as client:
            content_url: str | None = None
            for attempt in range(30):
                poll_resp = await client.get(
                    f"{base}/v1/videos/{remote_task_id}",
                    headers=auth_headers,
                    timeout=30.0,
                )
                if poll_resp.status_code == 404:
                    raise RuntimeError(f"洋葱创作未找到任务 ID「{remote_task_id}」，请核对是否复制完整。")
                if poll_resp.status_code == 401:
                    raise RuntimeError("洋葱创作 API Key 鉴权失败 (401)。")
                if poll_resp.status_code >= 400:
                    raise RuntimeError(f"查询洋葱创作任务失败 ({poll_resp.status_code}): {poll_resp.text[:200]}")
                pdata = poll_resp.json() or {}
                data = pdata.get("data") if isinstance(pdata.get("data"), dict) else pdata
                status = str(data.get("status") or "").lower()
                if status == "succeeded":
                    content_url = data.get("content_url")
                    break
                if status in ("failed", "cancelled", "canceled"):
                    err_msg = data.get("error_message") or data.get("error") or f"任务状态：{status}"
                    raise RuntimeError(f"洋葱创作远程任务已失败：{err_msg}")
                if attempt < 29:
                    await asyncio.sleep(15.0)
            return await _download_video_with_retry(
                client,
                output_path,
                primary_url=content_url,
                primary_headers={"User-Agent": "MK-Drama-Studio/1.0"},
                fallback_url=f"{base}/v1/videos/{remote_task_id}/content",
                fallback_headers=auth_headers,
            )


class CustomAsyncVideoAdapter(BaseVideoAdapter):
    async def generate_video(self, req: VideoGenRequest) -> Path:
        raise NotImplementedError(
            f"自定义视频接口 [{self.provider.name}] 尚未绑定厂商协议代码。"
            f"请把便宜视频 API 文档发给助手，将在 backend/app/adapters/registry.py 中快速接入。"
        )


# =========================
# 4. TTS Adapters
# =========================


class MockTTSAdapter(BaseTTSAdapter):
    async def generate_voice(self, req: TTSGenRequest) -> Path:
        await asyncio.sleep(0.4)
        return render_mock_audio(req.output_path, f"{req.voice_description}-{req.text}")


class CustomTTSAdapter(BaseTTSAdapter):
    async def generate_voice(self, req: TTSGenRequest) -> Path:
        raise NotImplementedError(
            f"自定义音色/TTS 接口 [{self.provider.name}] 尚未绑定厂商协议代码，可先切回 Mock 音色模型体验。"
        )


# =========================
# Factory Resolvers
# =========================


def get_llm_adapter(provider_id: str | None = None) -> tuple[BaseLLMAdapter, ProviderConfig]:
    cfg = load_provider_config("llm", provider_id)
    if cfg.protocol == "openai_compatible":
        return OpenAICompatibleLLMAdapter(cfg), cfg
    if cfg.protocol == "google_gemini":
        return GoogleGeminiAPIAdapter(cfg), cfg
    if cfg.protocol == "gemini_cli":
        return GeminiCLIAdapter(cfg), cfg
    return MockLLMAdapter(cfg), cfg


def get_image_adapter(provider_id: str | None = None) -> tuple[BaseImageAdapter, ProviderConfig]:
    cfg = load_provider_config("image", provider_id)
    if cfg.protocol == "dingdang_image":
        return DingdangImageAdapter(cfg), cfg
    if cfg.protocol == "wlzai_image":
        return WlzaiImageAdapter(cfg), cfg
    if cfg.protocol in ("dapengyou_banana", "dapengyou_banana3"):
        return DapengyouGeminiAdapter(cfg), cfg
    if cfg.protocol in ("dapengyou_image", "dapengyou_native"):
        return DapengyouOpenAIImageAdapter(cfg), cfg
    if cfg.protocol == "aicreate_image":
        return AicreateImageAdapter(cfg), cfg
    if cfg.protocol == "manju_image":
        return ManjuImageAdapter(cfg), cfg
    if cfg.protocol == "zzai_image":
        return ZZAIImageAdapter(cfg), cfg
    if cfg.protocol == "openai_image_compatible":
        return OpenAICompatibleImageAdapter(cfg), cfg
    return MockImageAdapter(cfg), cfg


def get_video_adapter(provider_id: str | None = None) -> tuple[BaseVideoAdapter, ProviderConfig]:
    cfg = load_provider_config("video", provider_id)
    if cfg.protocol == "dingdang_video":
        return DingdangVideoAdapter(cfg), cfg
    if cfg.protocol == "manju_video":
        return ManjuVideoAdapter(cfg), cfg
    if cfg.protocol == "onion_create":
        return OnionCreateVideoAdapter(cfg), cfg
    if cfg.protocol == "custom_async_http":
        return CustomAsyncVideoAdapter(cfg), cfg
    return MockVideoAdapter(cfg), cfg


def get_tts_adapter(provider_id: str | None = None) -> tuple[BaseTTSAdapter, ProviderConfig]:
    cfg = load_provider_config("tts", provider_id)
    if cfg.protocol == "custom_http":
        return CustomTTSAdapter(cfg), cfg
    return MockTTSAdapter(cfg), cfg
