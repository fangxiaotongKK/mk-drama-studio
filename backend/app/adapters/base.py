"""
可插拔模型 API 适配器基类与标准数据结构。

后续接入第三方便宜 API（如 DeepSeek/豆包/即梦/可灵/海螺/Vidu/Wan/FishAudio/超清服务等）时，
只需继承以下对应能力接口并在 `registry.py` 中按 `protocol` 注册，前端与全流程无需改动。
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class ProviderConfig:
    id: str
    capability: str
    name: str
    protocol: str
    base_url: str
    api_key: str
    model_name: str
    config: dict[str, Any] = field(default_factory=dict)


@dataclass
class ImageGenRequest:
    prompt: str
    output_path: Path
    title: str = ""
    category: str = "character"
    ratio: str = "9:16"
    resolution: str = "2K"
    quality: str = "标准画质"
    output_format: str = ""
    style_prompt: str = ""
    reference_paths: list[str] = field(default_factory=list)
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class VideoGenRequest:
    prompt: str
    output_path: Path
    title: str = ""
    ratio: str = "9:16"
    resolution: str = "720P"
    duration: int = 5
    generation_mode: str = "multi_ref"  # multi_ref | first_last_frame
    first_frame_path: str | None = None
    last_frame_path: str | None = None
    reference_paths: list[str] = field(default_factory=list)
    audio_reference_paths: list[dict[str, str]] = field(default_factory=list)
    extra: dict[str, Any] = field(default_factory=dict)
    on_remote_task_created: Any = None


@dataclass
class TTSGenRequest:
    text: str
    voice_description: str
    output_path: Path
    reference_audio_path: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)


class BaseLLMAdapter(ABC):
    def __init__(self, provider: ProviderConfig):
        self.provider = provider

    @abstractmethod
    async def generate_text(self, system_prompt: str, user_prompt: str, json_mode: bool = False) -> str:
        raise NotImplementedError


class BaseImageAdapter(ABC):
    def __init__(self, provider: ProviderConfig):
        self.provider = provider

    @abstractmethod
    async def generate_image(self, req: ImageGenRequest) -> Path:
        raise NotImplementedError


class BaseVideoAdapter(ABC):
    def __init__(self, provider: ProviderConfig):
        self.provider = provider

    @abstractmethod
    async def generate_video(self, req: VideoGenRequest) -> Path:
        raise NotImplementedError

    async def recover_video(self, remote_task_id: str, output_path: Path) -> Path:
        raise NotImplementedError(f"当前视频通道 [{self.provider.name}] 暂不支持按远程任务 ID 追回下载。")


class BaseTTSAdapter(ABC):
    def __init__(self, provider: ProviderConfig):
        self.provider = provider

    @abstractmethod
    async def generate_voice(self, req: TTSGenRequest) -> Path:
        raise NotImplementedError
