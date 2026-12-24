"""
高质量 Mock 媒体生成工具：
- 使用 Pillow 绘制带风格化构图、四视图角色卡、电影宽幅场景卡、分镜关键帧的真实 PNG 图片
- 使用本机 ffmpeg 将关键帧渲染为带动态推拉镜头(Ken Burns)的真实可播放 H.264 MP4 视频
- 使用标准库 wave 生成可播放的试听音色 WAV 文件
确保空壳阶段的所有预览、抽卡对比、截帧入库和 ffmpeg 拼接导出全部真实可跑通。
"""

import hashlib
import math
import struct
import subprocess
import wave
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageFilter

from ..config import FFMPEG_BIN, subprocess_no_window_kwargs

FONT_CANDIDATES = [
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/arial.ttf",
]


def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def _palette_from_seed(seed_text: str) -> tuple[tuple[int, int, int], tuple[int, int, int], tuple[int, int, int]]:
    h = int(hashlib.md5(seed_text.encode("utf-8")).hexdigest()[:8], 16)
    palettes = [
        ((18, 24, 46), (56, 36, 92), (108, 198, 255)),
        ((28, 18, 34), (92, 32, 64), (255, 134, 178)),
        ((14, 34, 38), (24, 78, 84), (94, 234, 212)),
        ((32, 24, 18), (98, 56, 26), (251, 191, 36)),
        ((18, 26, 38), (38, 62, 102), (147, 197, 253)),
        ((36, 18, 22), (88, 30, 44), (248, 113, 113)),
    ]
    return palettes[h % len(palettes)]


def _dimensions_for_ratio(ratio: str, base: int = 720) -> tuple[int, int]:
    mapping = {
        "9:16": (540, 960),
        "16:9": (960, 540),
        "21:9": (1050, 450),
        "3:4": (600, 800),
        "4:3": (800, 600),
        "1:1": (720, 720),
    }
    w, h = mapping.get(ratio, (540, 960))
    scale = base / 720.0
    return (int(w * scale) // 2 * 2, int(h * scale) // 2 * 2)


def _draw_gradient(w: int, h: int, c1: tuple[int, int, int], c2: tuple[int, int, int]) -> Image.Image:
    img = Image.new("RGB", (w, h), c1)
    draw = ImageDraw.Draw(img)
    for y in range(h):
        t = y / max(1, h - 1)
        r = int(c1[0] * (1 - t) + c2[0] * t)
        g = int(c1[1] * (1 - t) + c2[1] * t)
        b = int(c1[2] * (1 - t) + c2[2] * t)
        draw.line([(0, y), (w, y)], fill=(r, g, b))
    return img


def render_mock_image(
    output_path: Path,
    title: str,
    subtitle: str,
    category: str = "character",
    ratio: str = "9:16",
    badge: str = "MOCK",
    seed_extra: str = "",
) -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    if category == "character" and ratio == "9:16":
        w, h = 960, 540  # Four-view turnaround character sheet
    elif category == "scene":
        w, h = _dimensions_for_ratio(ratio or "16:9", base=720)
    elif category == "prop":
        w, h = 720, 720
    else:
        w, h = _dimensions_for_ratio(ratio or "9:16", base=720)

    c1, c2, accent = _palette_from_seed(f"{title}-{category}-{seed_extra}")
    img = _draw_gradient(w, h, c1, c2)
    draw = ImageDraw.Draw(img, "RGBA")

    # Atmospheric glow orbs
    draw.ellipse((int(w * 0.62), -int(h * 0.15), int(w * 1.15), int(h * 0.45)), fill=(*accent, 34))
    draw.ellipse((-int(w * 0.2), int(h * 0.55), int(w * 0.45), int(h * 1.15)), fill=(*accent, 26))

    # Subtle framing grid
    for gx in range(0, w, 60):
        draw.line([(gx, 0), (gx, h)], fill=(255, 255, 255, 10), width=1)
    for gy in range(0, h, 60):
        draw.line([(0, gy), (w, gy)], fill=(255, 255, 255, 10), width=1)

    if category == "character":
        # Draw 4 stylized turnaround figure silhouettes (正面 / 侧面 / 背面 / 特写)
        views = ["正面全身", "右侧面", "背面", "面部特写"]
        panel_w = (w - 80) // 4
        for idx, label in enumerate(views):
            px = 28 + idx * (panel_w + 8)
            py = 86
            ph = h - 180
            draw.rounded_rectangle((px, py, px + panel_w, py + ph), radius=14, fill=(10, 14, 24, 120), outline=(*accent, 90), width=1)
            cx = px + panel_w // 2
            if idx < 3:
                # Stylized silhouette
                head_r = min(28, panel_w // 6)
                draw.ellipse((cx - head_r, py + 34, cx + head_r, py + 34 + head_r * 2), fill=(*accent, 180))
                draw.rounded_rectangle((cx - head_r - 12, py + 42 + head_r * 2, cx + head_r + 12, py + ph - 64), radius=18, fill=(*accent, 110))
                draw.line([(cx - 10, py + ph - 64), (cx - 14, py + ph - 22)], fill=(*accent, 150), width=8)
                draw.line([(cx + 10, py + ph - 64), (cx + 14, py + ph - 22)], fill=(*accent, 150), width=8)
            else:
                head_r = min(58, panel_w // 3)
                draw.ellipse((cx - head_r, py + 54, cx + head_r, py + 54 + head_r * 2), fill=(*accent, 195))
                draw.arc((cx - head_r - 18, py + 44 + head_r * 2, cx + head_r + 18, py + ph - 10), 180, 360, fill=(*accent, 140), width=14)
            draw.text((px + 12, py + ph - 28), label, fill=(225, 232, 248, 220), font=_load_font(14))
    elif category == "scene":
        # Stylized cinematic horizon & architecture silhouettes
        horizon_y = int(h * 0.62)
        draw.rectangle((0, horizon_y, w, h), fill=(8, 12, 22, 160))
        pts = [(0, horizon_y)]
        for i in range(1, 10):
            bx = int(w * i / 9)
            by = horizon_y - int(40 + ((i * 53 + len(title) * 19) % 130))
            pts.extend([(bx - 28, by), (bx + 24, by), (bx + 36, horizon_y)])
        pts.append((w, horizon_y))
        draw.polygon(pts, fill=(14, 20, 36, 210))
        draw.ellipse((int(w * 0.7), int(h * 0.14), int(w * 0.7) + 84, int(h * 0.14) + 84), fill=(*accent, 175))
    elif category == "prop":
        cx, cy = w // 2, h // 2 - 20
        draw.ellipse((cx - 150, cy - 150, cx + 150, cy + 150), fill=(*accent, 36), outline=(*accent, 140), width=2)
        draw.rounded_rectangle((cx - 88, cy - 64, cx + 88, cy + 64), radius=24, fill=(14, 20, 34, 200), outline=(*accent, 210), width=3)
        draw.line([(cx - 56, cy), (cx + 56, cy)], fill=(*accent, 220), width=6)
        draw.line([(cx, cy - 42), (cx, cy + 42)], fill=(*accent, 180), width=6)
    else:
        # Cinematic shot keyframe layout with 16:9 / 9:16 safe frame guides
        pad = 24
        draw.rounded_rectangle((pad, pad, w - pad, h - pad), radius=12, outline=(*accent, 90), width=2)
        cx, cy = w // 2, int(h * 0.44)
        draw.ellipse((cx - 90, cy - 90, cx + 90, cy + 90), fill=(*accent, 55), outline=(*accent, 175), width=2)
        draw.polygon([(cx - 18, cy - 28), (cx - 18, cy + 28), (cx + 30, cy)], fill=(255, 255, 255, 210))

    # Top badge bar
    f_badge = _load_font(15)
    f_title = _load_font(26)
    f_sub = _load_font(15)
    draw.rounded_rectangle((24, 22, 24 + max(120, len(badge) * 12 + 24), 54), radius=8, fill=(15, 23, 42, 215), outline=(*accent, 180), width=1)
    draw.text((36, 29), badge, fill=(*accent, 255), font=f_badge)

    # Bottom caption glass card
    card_h = 84
    draw.rounded_rectangle((20, h - card_h - 18, w - 20, h - 18), radius=14, fill=(9, 13, 24, 215), outline=(255, 255, 255, 36), width=1)
    draw.text((36, h - card_h - 6), title[:32], fill=(248, 250, 252, 255), font=f_title)
    clean_sub = subtitle.replace("\n", " ").strip()
    if len(clean_sub) > 54:
        clean_sub = clean_sub[:54] + "..."
    draw.text((36, h - card_h + 32), clean_sub, fill=(176, 190, 214, 235), font=f_sub)

    img.save(output_path, format="PNG")
    return output_path


def render_mock_video(
    output_path: Path,
    title: str,
    prompt: str,
    ratio: str = "9:16",
    duration: int = 5,
    poster_image_path: Path | None = None,
    badge: str = "MOCK VIDEO",
) -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    w, h = _dimensions_for_ratio(ratio or "9:16", base=540)
    clip_duration = max(2, min(int(duration or 5), 10))

    temp_poster = output_path.with_suffix(".poster.png")
    if poster_image_path and Path(poster_image_path).exists():
        base_img = Image.open(poster_image_path).convert("RGB")
        base_img = base_img.resize((w, h), Image.Resampling.LANCZOS)
        base_img.save(temp_poster, format="PNG")
    else:
        render_mock_image(
            temp_poster,
            title=title,
            subtitle=prompt,
            category="shot",
            ratio=ratio,
            badge=badge,
            seed_extra=output_path.stem,
        )

    # Create animated MP4 via ffmpeg subtle zoompan + silent AAC audio track so concat works cleanly
    fps = 24
    total_frames = clip_duration * fps
    vf = (
        f"scale={w*2}:{h*2},"
        f"zoompan=z='min(zoom+0.0012,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={total_frames}:s={w}x{h}:fps={fps},"
        f"format=yuv420p"
    )
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-loop",
        "1",
        "-i",
        str(temp_poster),
        "-f",
        "lavfi",
        "-i",
        "anullsrc=channel_layout=stereo:sample_rate=44100",
        "-vf",
        vf,
        "-t",
        str(clip_duration),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        "-movflags",
        "+faststart",
        str(output_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, **subprocess_no_window_kwargs())
    try:
        temp_poster.unlink(missing_ok=True)
    except Exception:
        pass
    if res.returncode != 0:
        raise RuntimeError(f"ffmpeg mock video render failed: {res.stderr[-400:]}")
    return output_path


def render_mock_audio(output_path: Path, seed_text: str, duration_sec: float = 2.6) -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    sample_rate = 22050
    h = int(hashlib.md5(seed_text.encode("utf-8")).hexdigest()[:6], 16)
    base_freq = 220.0 + (h % 260)
    num_samples = int(sample_rate * duration_sec)

    with wave.open(str(output_path), "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(num_samples):
            t = i / sample_rate
            env = math.sin(math.pi * min(1.0, t / duration_sec)) * (0.65 + 0.35 * math.sin(2 * math.pi * 3.2 * t))
            freq = base_freq * (1.0 + 0.08 * math.sin(2 * math.pi * 1.4 * t))
            sample = 0.28 * env * (math.sin(2 * math.pi * freq * t) + 0.35 * math.sin(4 * math.pi * freq * t))
            frames.extend(struct.pack("<h", int(max(-1.0, min(1.0, sample)) * 32767)))
        wf.writeframes(bytes(frames))
    return output_path


def render_mock_enhanced_image(source_path: Path, output_path: Path, label: str = "4K HD") -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.open(source_path).convert("RGB")
    w, h = img.size
    upscaled = img.resize((min(w * 2, 1920), min(h * 2, 1920)), Image.Resampling.LANCZOS)
    upscaled = upscaled.filter(ImageFilter.UnsharpMask(radius=1.5, percent=135, threshold=2))
    draw = ImageDraw.Draw(upscaled, "RGBA")
    draw.rounded_rectangle((upscaled.width - 138, 18, upscaled.width - 18, 52), radius=8, fill=(16, 185, 129, 220))
    draw.text((upscaled.width - 122, 26), label, fill=(255, 255, 255, 255), font=_load_font(16))
    upscaled.save(output_path, format="PNG")
    return output_path
