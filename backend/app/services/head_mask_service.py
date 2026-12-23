from __future__ import annotations

import math
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from ..config import BASE_DIR

# Model files shared with frontend offline vision engine (prefer dist for portable sharing)
_DIST_MODELS_DIR = BASE_DIR.parent.parent / "frontend" / "dist" / "vision" / "models"
_PUB_MODELS_DIR = BASE_DIR.parent.parent / "frontend" / "public" / "vision" / "models"
MODELS_DIR = _DIST_MODELS_DIR if _DIST_MODELS_DIR.is_dir() else _PUB_MODELS_DIR
YOLO_MODEL_PATH = MODELS_DIR / "yolov8n.onnx"
YUNET_MODEL_PATH = MODELS_DIR / "face_yunet.onnx"

YOLO_INPUT_SIZE = 640
YUNET_INPUT_SIZE = 640
PERSON_CLASS_ID = 0

_lock = threading.Lock()
_yolo_session = None
_yunet_session = None


def _get_sessions():
    global _yolo_session, _yunet_session
    if _yolo_session is not None and _yunet_session is not None:
        return _yolo_session, _yunet_session
    with _lock:
        if _yolo_session is not None and _yunet_session is not None:
            return _yolo_session, _yunet_session
        import onnxruntime as ort

        if not YOLO_MODEL_PATH.is_file() or not YUNET_MODEL_PATH.is_file():
            raise FileNotFoundError(f"ONNX 视觉模型缺失: {MODELS_DIR}")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        _yolo_session = ort.InferenceSession(
            str(YOLO_MODEL_PATH), sess_options=opts, providers=["CPUExecutionProvider"]
        )
        _yunet_session = ort.InferenceSession(
            str(YUNET_MODEL_PATH), sess_options=opts, providers=["CPUExecutionProvider"]
        )
        return _yolo_session, _yunet_session


def _compute_iou(a: dict[str, float], b: dict[str, float]) -> float:
    x1 = max(a["x"], b["x"])
    y1 = max(a["y"], b["y"])
    x2 = min(a["x"] + a["w"], b["x"] + b["w"])
    y2 = min(a["y"] + a["h"], b["y"] + b["h"])
    iw = max(0.0, x2 - x1)
    ih = max(0.0, y2 - y1)
    inter = iw * ih
    if inter <= 0.0:
        return 0.0
    union = a["w"] * a["h"] + b["w"] * b["h"] - inter
    return inter / union if union > 0.0 else 0.0


def _apply_nms(boxes: list[dict[str, Any]], iou_threshold: float) -> list[dict[str, Any]]:
    ordered = sorted(boxes, key=lambda item: float(item.get("score", 0.0)), reverse=True)
    kept: list[dict[str, Any]] = []
    for box in ordered:
        if all(_compute_iou(box, k) <= iou_threshold for k in kept):
            kept.append(box)
    return kept


def _detect_persons(yolo_sess, pil_img: Image.Image, score_threshold: float = 0.24) -> list[dict[str, float]]:
    img_w, img_h = pil_img.size
    scale = min(YOLO_INPUT_SIZE / img_w, YOLO_INPUT_SIZE / img_h)
    new_w = max(1, int(round(img_w * scale)))
    new_h = max(1, int(round(img_h * scale)))
    pad_x = (YOLO_INPUT_SIZE - new_w) // 2
    pad_y = (YOLO_INPUT_SIZE - new_h) // 2

    canvas = Image.new("RGB", (YOLO_INPUT_SIZE, YOLO_INPUT_SIZE), (114, 114, 114))
    resized = pil_img.resize((new_w, new_h), Image.Resampling.BILINEAR)
    canvas.paste(resized, (pad_x, pad_y))

    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    inp = np.transpose(arr, (2, 0, 1))[None, ...]

    input_name = yolo_sess.get_inputs()[0].name
    output = yolo_sess.run(None, {input_name: inp})[0]
    if output.ndim == 3 and output.shape[1] < output.shape[2]:
        # [1, 84, 8400] -> [8400, 84]
        preds = output[0].T
    else:
        preds = output[0]

    scores = preds[:, 4 + PERSON_CLASS_ID]
    mask = scores >= score_threshold
    sel = preds[mask]
    sel_scores = scores[mask]

    candidates: list[dict[str, float]] = []
    for row, sc in zip(sel, sel_scores):
        cx, cy, bw, bh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
        if cx <= 1.5 and cy <= 1.5 and bw <= 1.5 and bh <= 1.5:
            cx *= YOLO_INPUT_SIZE
            cy *= YOLO_INPUT_SIZE
            bw *= YOLO_INPUT_SIZE
            bh *= YOLO_INPUT_SIZE
        x1 = max(0.0, min(1.0, (cx - bw / 2.0 - pad_x) / scale / img_w))
        y1 = max(0.0, min(1.0, (cy - bh / 2.0 - pad_y) / scale / img_h))
        x2 = max(0.0, min(1.0, (cx + bw / 2.0 - pad_x) / scale / img_w))
        y2 = max(0.0, min(1.0, (cy + bh / 2.0 - pad_y) / scale / img_h))
        w = x2 - x1
        h = y2 - y1
        if w >= 0.015 and h >= 0.025:
            candidates.append({"x": x1, "y": y1, "w": w, "h": h, "score": float(sc)})

    nms_boxes = _apply_nms(candidates, 0.48)
    final_boxes: list[dict[str, float]] = []
    for box in nms_boxes:
        area_b = max(1e-6, box["w"] * box["h"])
        is_nested = False
        for kept in final_boxes:
            ix1 = max(box["x"], kept["x"])
            iy1 = max(box["y"], kept["y"])
            ix2 = min(box["x"] + box["w"], kept["x"] + kept["w"])
            iy2 = min(box["y"] + box["h"], kept["y"] + kept["h"])
            iw = max(0.0, ix2 - ix1)
            ih = max(0.0, iy2 - iy1)
            containment = (iw * ih) / area_b
            horiz_overlap = iw / max(1e-6, box["w"])
            if containment >= 0.80 and horiz_overlap >= 0.78 and (abs(box["y"] - kept["y"]) < 0.08 or box["score"] < 0.55):
                is_nested = True
                break
        if not is_nested:
            final_boxes.append(box)

    final_boxes.sort(key=lambda b: b["x"] + b["w"] / 2.0)
    return final_boxes


def _detect_faces_pil(yunet_sess, pil_img: Image.Image, score_threshold: float = 0.28) -> list[dict[str, float]]:
    src_w, src_h = pil_img.size
    if src_w < 8 or src_h < 8:
        return []
    scale = min(YUNET_INPUT_SIZE / src_w, YUNET_INPUT_SIZE / src_h)
    new_w = max(1, int(round(src_w * scale)))
    new_h = max(1, int(round(src_h * scale)))
    pad_x = (YUNET_INPUT_SIZE - new_w) // 2
    pad_y = (YUNET_INPUT_SIZE - new_h) // 2

    canvas = Image.new("RGB", (YUNET_INPUT_SIZE, YUNET_INPUT_SIZE), (0, 0, 0))
    resized = pil_img.resize((new_w, new_h), Image.Resampling.BILINEAR)
    canvas.paste(resized, (pad_x, pad_y))

    # YuNet 2023mar expects BGR [0..255]
    rgb = np.asarray(canvas, dtype=np.float32)
    bgr = rgb[:, :, ::-1]
    inp = np.transpose(bgr, (2, 0, 1))[None, ...].copy()

    input_name = yunet_sess.get_inputs()[0].name
    out_names = [o.name for o in yunet_sess.get_outputs()]
    raw_outs = yunet_sess.run(out_names, {input_name: inp})
    outputs = dict(zip(out_names, raw_outs))

    candidates: list[dict[str, float]] = []
    for stride in (8, 16, 32):
        cls = outputs.get(f"cls_{stride}")
        obj = outputs.get(f"obj_{stride}")
        bbox = outputs.get(f"bbox_{stride}")
        if cls is None or obj is None or bbox is None:
            continue
        cls_f = cls.reshape(-1)
        obj_f = obj.reshape(-1)
        bbox_f = bbox.reshape(-1, 4)

        scores = np.sqrt(np.clip(cls_f, 0.0, 1.0) * np.clip(obj_f, 0.0, 1.0))
        idxs = np.where(scores >= score_threshold)[0]
        cols = YUNET_INPUT_SIZE // stride
        for idx in idxs:
            r = int(idx) // cols
            c = int(idx) % cols
            dx, dy, dw, dh = bbox_f[idx]
            cx = (c + float(dx)) * stride
            cy = (r + float(dy)) * stride
            bw = math.exp(float(dw)) * stride
            bh = math.exp(float(dh)) * stride

            x = max(0.0, (cx - bw / 2.0 - pad_x) / scale)
            y = max(0.0, (cy - bh / 2.0 - pad_y) / scale)
            w = min(src_w - x, bw / scale)
            h = min(src_h - y, bh / scale)
            if w < 8.0 or h < 8.0:
                continue
            candidates.append({"x": x, "y": y, "w": w, "h": h, "score": float(scores[idx])})

    return _apply_nms(candidates, 0.35)


def _analyze_head_pixels(
    rgb_arr: np.ndarray,
    img_w: int,
    img_h: int,
    nx1: float,
    ny1: float,
    nx2: float,
    ny2: float,
) -> dict[str, Any]:
    px1 = max(0, int(math.floor(nx1 * img_w)))
    py1 = max(0, int(math.floor(ny1 * img_h)))
    px2 = min(img_w - 1, int(math.ceil(nx2 * img_w)))
    py2 = min(img_h - 1, int(math.ceil(ny2 * img_h)))
    if px2 <= px1 or py2 <= py1:
        return {"fg_count": 0, "skin_count": 0, "skin_ratio": 0.0, "fg_box": None, "skin_box": None}

    step = max(1, min(img_w, img_h) // 720)
    patch = rgb_arr[py1 : py2 + 1 : step, px1 : px2 + 1 : step, :]
    r = patch[:, :, 0].astype(np.float32)
    g = patch[:, :, 1].astype(np.float32)
    b = patch[:, :, 2].astype(np.float32)

    max_c = np.maximum(np.maximum(r, g), b)
    min_c = np.minimum(np.minimum(r, g), b)
    is_bg = (r > 235) & (g > 235) & (b > 235) & ((max_c - min_c) <= 12)
    fg_mask = ~is_bg
    fg_count = int(np.count_nonzero(fg_mask))

    cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b
    y_luma = 0.299 * r + 0.587 * g + 0.114 * b
    skin_mask = (
        fg_mask
        & (y_luma > 65.0)
        & (y_luma < 248.0)
        & (cb >= 75.0)
        & (cb <= 130.0)
        & (cr >= 131.0)
        & (cr <= 178.0)
        & (r > g)
        & (r > b)
        & ((r - b) >= 8.0)
    )
    skin_count = int(np.count_nonzero(skin_mask))

    fg_box = None
    if fg_count > 10:
        ys, xs = np.nonzero(fg_mask)
        fg_box = {
            "x1": (px1 + int(xs.min()) * step) / img_w,
            "y1": (py1 + int(ys.min()) * step) / img_h,
            "x2": (px1 + int(xs.max()) * step) / img_w,
            "y2": (py1 + int(ys.max()) * step) / img_h,
        }

    skin_box = None
    if skin_count > 8:
        ys, xs = np.nonzero(skin_mask)
        skin_box = {
            "x1": (px1 + int(xs.min()) * step) / img_w,
            "y1": (py1 + int(ys.min()) * step) / img_h,
            "x2": (px1 + int(xs.max()) * step) / img_w,
            "y2": (py1 + int(ys.max()) * step) / img_h,
        }

    return {
        "fg_count": fg_count,
        "skin_count": skin_count,
        "skin_ratio": (skin_count / fg_count) if fg_count > 0 else 0.0,
        "fg_box": fg_box,
        "skin_box": skin_box,
    }


def detect_small_heads_boxes(pil_img: Image.Image) -> list[dict[str, Any]]:
    yolo_sess, yunet_sess = _get_sessions()
    rgb_img = pil_img.convert("RGB")
    img_w, img_h = rgb_img.size
    rgb_arr = np.asarray(rgb_img)

    persons = _detect_persons(yolo_sess, rgb_img, 0.24)
    full_faces_px = _detect_faces_pil(yunet_sess, rgb_img, 0.28)
    full_faces = [
        {
            "x": f["x"] / img_w,
            "y": f["y"] / img_h,
            "w": f["w"] / img_w,
            "h": f["h"] / img_h,
            "score": f["score"],
        }
        for f in full_faces_px
    ]

    max_face_h = max((f["h"] for f in full_faces), default=0.0)
    protected_faces: list[dict[str, float]] = []
    protected_regions: list[dict[str, float]] = []
    for f in full_faces:
        is_large = f["h"] >= 0.17 or f["w"] >= 0.105 or (max_face_h >= 0.17 and f["h"] >= max_face_h * 0.55)
        if is_large:
            protected_faces.append(f)
            protected_regions.append(
                {
                    "x": max(0.0, f["x"] - f["w"] * 0.9),
                    "y": max(0.0, f["y"] - f["h"] * 0.8),
                    "w": min(1.0, f["w"] * 2.8),
                    "h": min(1.0, f["h"] * 3.0),
                }
            )

    def is_protected_person(p: dict[str, float]) -> bool:
        pcx = p["x"] + p["w"] / 2.0
        for pf in protected_faces:
            fcx = pf["x"] + pf["w"] / 2.0
            fcy = pf["y"] + pf["h"] / 2.0
            if (
                p["x"] - 0.03 <= fcx <= p["x"] + p["w"] + 0.03
                and p["y"] - 0.03 <= fcy <= p["y"] + p["h"] + 0.03
            ):
                return True
        # Protect left 40% portrait zone (both old 1/3 portrait and new 6-view 40% 3-portrait column)
        if pcx < 0.39 and (p["w"] >= 0.18 or p["h"] < 0.55):
            return True
        return False

    def has_real_face_skin(f: dict[str, float]) -> bool:
        stat = _analyze_head_pixels(
            rgb_arr,
            img_w,
            img_h,
            max(0.0, f["x"]),
            max(0.0, f["y"]),
            min(1.0, f["x"] + f["w"]),
            min(1.0, f["y"] + f["h"]),
        )
        return stat["skin_count"] >= 18 and stat["skin_ratio"] >= 0.14

    def detect_face_in_person_head(p: dict[str, float]) -> dict[str, float] | None:
        cx1 = max(0, int(math.floor((p["x"] - p["w"] * 0.10) * img_w)))
        cy1 = max(0, int(math.floor((p["y"] - p["h"] * 0.04) * img_h)))
        cx2 = min(img_w, int(math.ceil((p["x"] + p["w"] * 1.10) * img_w)))
        cy2 = min(img_h, int(math.ceil((p["y"] + p["h"] * 0.28) * img_h)))
        cw, ch = cx2 - cx1, cy2 - cy1
        if cw < 16 or ch < 16:
            return None

        up_scale = max(1.0, min(3.0, 320.0 / max(cw, ch)))
        w_sc = int(round(cw * up_scale))
        h_sc = int(round(ch * up_scale))
        crop = rgb_img.crop((cx1, cy1, cx2, cy2)).resize((w_sc, h_sc), Image.Resampling.BILINEAR)
        flip_crop = crop.transpose(Image.Transpose.FLIP_LEFT_RIGHT)

        norm_faces = _detect_faces_pil(yunet_sess, crop, 0.42)
        flip_faces_raw = _detect_faces_pil(yunet_sess, flip_crop, 0.42)
        flip_faces = [{**f, "x": w_sc - (f["x"] + f["w"])} for f in flip_faces_raw]

        all_faces = [
            {
                "x": (cx1 + f["x"] / up_scale) / img_w,
                "y": (cy1 + f["y"] / up_scale) / img_h,
                "w": (f["w"] / up_scale) / img_w,
                "h": (f["h"] / up_scale) / img_h,
                "score": f["score"],
            }
            for f in (norm_faces + flip_faces)
        ]

        valid = []
        for f in all_faces:
            fcx = f["x"] + f["w"] / 2.0
            fcy = f["y"] + f["h"] / 2.0
            if f["h"] >= 0.17 or f["w"] >= 0.105:
                continue
            if fcx < p["x"] - 0.02 or fcx > p["x"] + p["w"] + 0.02:
                continue
            if fcy > p["y"] + p["h"] * 0.24:
                continue
            if has_real_face_skin(f):
                valid.append(f)

        if not valid:
            return None
        valid.sort(key=lambda item: item["score"], reverse=True)
        return valid[0]

    masks: list[dict[str, Any]] = []
    standing = [
        p
        for p in persons
        if not is_protected_person(p)
        and p["h"] >= 0.40
        and ((p["h"] * img_h) / max(1.0, p["w"] * img_w)) >= 1.15
    ]

    # Reference top Y among standing figures (e.g. back view WITH head sits near y≈0.02;
    # if front/side view is ALREADY headless, its top sits at shoulder height ~0.12+ lower!)
    min_standing_y = min((s["y"] for s in standing), default=0.0)
    max_standing_h = max((s["h"] for s in standing), default=0.8)

    for idx, p in enumerate(standing):
        already_headless = len(standing) >= 2 and (p["y"] - min_standing_y) >= max(0.075, max_standing_h * 0.085)
        if already_headless:
            continue

        is_rightmost_back_view = len(standing) >= 3 and idx == len(standing) - 1
        face = detect_face_in_person_head(p)
        if face is not None and (not is_rightmost_back_view or face["score"] >= 0.72):
            head_bottom = min(p["y"] + p["h"] * 0.162, face["y"] + face["h"] * 1.12)
            head_scan = _analyze_head_pixels(
                rgb_arr,
                img_w,
                img_h,
                max(0.0, p["x"] - p["w"] * 0.06),
                max(0.0, p["y"] - p["h"] * 0.02),
                min(1.0, p["x"] + p["w"] * 1.06),
                min(1.0, head_bottom),
            )
            x1 = max(0.0, face["x"] - face["w"] * 0.62)
            x2 = min(1.0, face["x"] + face["w"] * 1.62)
            y1 = max(0.0, min(p["y"] - p["h"] * 0.015, face["y"] - face["h"] * 0.58))
            y2 = min(1.0, min(p["y"] + p["h"] * 0.195, face["y"] + face["h"] * 1.15))

            fg = head_scan["fg_box"]
            if fg:
                min_bx = max(0.0, p["x"] - p["w"] * 0.04)
                max_bx = min(1.0, p["x"] + p["w"] * 1.04)
                x1 = min(x1, max(min_bx, fg["x1"] - 0.005))
                x2 = max(x2, min(max_bx, fg["x2"] + 0.005))
                y1 = min(y1, max(0.0, fg["y1"] - 0.006))

            masks.append(
                {
                    "x": max(0.0, x1),
                    "y": max(0.0, y1),
                    "w": max(0.02, min(1.0, x2) - max(0.0, x1)),
                    "h": max(0.02, min(1.0, y2) - max(0.0, y1)),
                    "kind": "face_detected",
                    "score": round(face["score"], 3),
                    "label": "全身人脸",
                }
            )
            continue

        # Never run heuristic skin-ratio fallback on the rightmost back-view figure
        # (short-haired male characters have exposed ears/nape skin on their back view!)
        if is_rightmost_back_view:
            continue

        # 90° side profile fallback vs back view (require stronger upper-face skin ratio)
        head_zone = _analyze_head_pixels(
            rgb_arr,
            img_w,
            img_h,
            max(0.0, p["x"] - p["w"] * 0.03),
            max(0.0, p["y"] + p["h"] * 0.02),
            min(1.0, p["x"] + p["w"] * 1.03),
            min(1.0, p["y"] + p["h"] * 0.125),
        )
        if head_zone["skin_ratio"] >= 0.14 and head_zone["skin_count"] >= 28 and head_zone["fg_box"]:
            full_head = _analyze_head_pixels(
                rgb_arr,
                img_w,
                img_h,
                max(0.0, p["x"] - p["w"] * 0.04),
                max(0.0, p["y"] - p["h"] * 0.015),
                min(1.0, p["x"] + p["w"] * 1.04),
                min(1.0, p["y"] + p["h"] * 0.155),
            )
            box = full_head["fg_box"] or head_zone["fg_box"]
            skin_box = head_zone["skin_box"]
            x1 = max(0.0, box["x1"] - 0.006)
            y1 = max(0.0, min(p["y"] - p["h"] * 0.01, box["y1"] - 0.006))
            x2 = min(1.0, box["x2"] + 0.006)
            y2_cand = max(box["y2"], skin_box["y2"] + 0.008) if skin_box else box["y2"]
            y2 = min(1.0, min(p["y"] + p["h"] * 0.162, y2_cand + 0.006))
            masks.append(
                {
                    "x": x1,
                    "y": y1,
                    "w": max(0.02, x2 - x1),
                    "h": max(0.02, y2 - y1),
                    "kind": "side_profile",
                    "score": round(head_zone["skin_ratio"], 3),
                    "label": "全身侧脸",
                }
            )

    # High-confidence full-image YuNet fallback (strict skin check; never mask left 40% portrait zone or lower-half portraits)
    for f in full_faces:
        if f in protected_faces or f["h"] >= 0.17 or f["w"] >= 0.105:
            continue
        if f["score"] < 0.42 or not has_real_face_skin(f):
            continue
        fcx = f["x"] + f["w"] / 2.0
        fcy = f["y"] + f["h"] / 2.0
        if fcx < 0.39 or fcy > 0.35:
            continue
        if any(r["x"] <= fcx <= r["x"] + r["w"] and r["y"] <= fcy <= r["y"] + r["h"] for r in protected_regions):
            continue
        if any(m["x"] <= fcx <= m["x"] + m["w"] and m["y"] <= fcy <= m["y"] + m["h"] for m in masks):
            continue
        x1 = max(0.0, f["x"] - f["w"] * 0.62)
        y1 = max(0.0, f["y"] - f["h"] * 0.58)
        x2 = min(1.0, f["x"] + f["w"] * 1.62)
        y2 = min(1.0, f["y"] + f["h"] * 1.18)
        masks.append(
            {
                "x": x1,
                "y": y1,
                "w": max(0.02, x2 - x1),
                "h": max(0.02, y2 - y1),
                "kind": "full_image_face",
                "score": round(f["score"], 3),
                "label": "小脸识别",
            }
        )

    return sorted(_apply_nms(masks, 0.35), key=lambda m: m["x"])


def auto_mask_small_heads_file(src_path: Path, dst_path: Path) -> dict[str, Any]:
    """
    Detect small front/side heads on a character turnaround image.
    If detected, draw pure-white masking rectangles and save lossless PNG to dst_path.
    Never modifies src_path so raw original remains preserved in history.
    """
    t0 = time.perf_counter()
    try:
        with Image.open(src_path) as im:
            rgb = im.convert("RGB")
            masks = detect_small_heads_boxes(rgb)
            if not masks:
                return {
                    "masked": False,
                    "count": 0,
                    "masks": [],
                    "elapsed_ms": int((time.perf_counter() - t0) * 1000),
                }
            img_w, img_h = rgb.size
            draw = ImageDraw.Draw(rgb)
            for m in masks:
                x1 = max(0, int(round(m["x"] * img_w)))
                y1 = max(0, int(round(m["y"] * img_h)))
                x2 = min(img_w, int(round((m["x"] + m["w"]) * img_w)))
                y2 = min(img_h, int(round((m["y"] + m["h"]) * img_h)))
                draw.rectangle([x1, y1, x2, y2], fill=(255, 255, 255))
            dst_path.parent.mkdir(parents=True, exist_ok=True)
            rgb.save(dst_path, format="PNG")
            return {
                "masked": True,
                "count": len(masks),
                "masks": masks,
                "elapsed_ms": int((time.perf_counter() - t0) * 1000),
            }
    except Exception as exc:
        return {
            "masked": False,
            "count": 0,
            "masks": [],
            "error": str(exc),
            "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        }
