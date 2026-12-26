"""
离线语音对词引擎（faster-whisper small + 逐词时间戳序列对齐）：
- 只提取视频音轨（ffmpeg 16kHz 单声道 PCM，零黑框），完全不识别画面；
- 优先加载随安装包内置的 runtime/models/whisper-small 离线模型；若旧安装版未内置则自动从镜像站下载一次缓存到本地；
- 智能解析本集原剧本的场次、动作描写与中/英文台词，结合当前分镜提示词锚定本片段应说台词；
- 将识别出的带逐词时间戳语音与原剧本逐词对齐，输出实时高亮时间区间、准确/偏差/漏词判定、逐词红绿 Diff 及多说/瞎编片段。
"""

from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import subprocess
import threading
from pathlib import Path
from typing import Any

import numpy as np

from ..config import BASE_DIR, DATA_DIR, FFMPEG_BIN, subprocess_no_window_kwargs

REPO_ROOT = BASE_DIR.parent.parent
BUNDLED_WHISPER_DIR = REPO_ROOT / "runtime" / "models" / "whisper-small"
FALLBACK_WHISPER_DIR = DATA_DIR / "models" / "whisper-small"

_model_lock = threading.Lock()
_whisper_model = None
_loaded_model_dir: str | None = None

_CONTRACTIONS: dict[str, list[str]] = {
    "i'm": ["i", "am"],
    "i'll": ["i", "will"],
    "i've": ["i", "have"],
    "i'd": ["i", "would"],
    "you're": ["you", "are"],
    "you'll": ["you", "will"],
    "you've": ["you", "have"],
    "you'd": ["you", "would"],
    "he's": ["he", "is"],
    "she's": ["she", "is"],
    "it's": ["it", "is"],
    "we're": ["we", "are"],
    "we'll": ["we", "will"],
    "we've": ["we", "have"],
    "they're": ["they", "are"],
    "they'll": ["they", "will"],
    "they've": ["they", "have"],
    "that's": ["that", "is"],
    "there's": ["there", "is"],
    "here's": ["here", "is"],
    "what's": ["what", "is"],
    "who's": ["who", "is"],
    "let's": ["let", "us"],
    "don't": ["do", "not"],
    "doesn't": ["does", "not"],
    "didn't": ["did", "not"],
    "won't": ["will", "not"],
    "can't": ["can", "not"],
    "cannot": ["can", "not"],
    "couldn't": ["could", "not"],
    "wouldn't": ["would", "not"],
    "shouldn't": ["should", "not"],
    "isn't": ["is", "not"],
    "aren't": ["are", "not"],
    "wasn't": ["was", "not"],
    "weren't": ["were", "not"],
    "haven't": ["have", "not"],
    "hasn't": ["has", "not"],
    "hadn't": ["had", "not"],
    "gonna": ["going", "to"],
    "wanna": ["want", "to"],
    "gotta": ["got", "to"],
    "ok": ["okay"],
}

_NON_SPEAKER_PREFIXES = {
    "人物",
    "角色",
    "时间",
    "地点",
    "场景",
    "备注",
    "字幕",
    "道具",
    "服装",
    "音乐",
    "音效",
    "bgm",
    "sfx",
}


def _resolve_or_download_model_dir() -> Path:
    for cand in (BUNDLED_WHISPER_DIR, FALLBACK_WHISPER_DIR):
        if (cand / "model.bin").is_file() and (cand / "config.json").is_file():
            return cand

    # Legacy installations without bundled whisper-small: auto-download once with China mirror fallback
    FALLBACK_WHISPER_DIR.mkdir(parents=True, exist_ok=True)
    from huggingface_hub import snapshot_download

    allow = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt", "preprocessor_config.json"]
    last_exc: Exception | None = None
    for endpoint in (os.environ.get("HF_ENDPOINT"), "https://hf-mirror.com", "https://huggingface.co"):
        if not endpoint:
            continue
        try:
            snapshot_download(
                repo_id="Systran/faster-whisper-small",
                local_dir=str(FALLBACK_WHISPER_DIR),
                allow_patterns=allow,
                endpoint=endpoint,
            )
            if (FALLBACK_WHISPER_DIR / "model.bin").is_file():
                return FALLBACK_WHISPER_DIR
        except Exception as exc:
            last_exc = exc
            continue
    raise RuntimeError(f"离线语音模型缺失且自动下载失败，请检查网络连接：{last_exc}")


def _get_whisper_model():
    global _whisper_model, _loaded_model_dir
    if _whisper_model is not None:
        return _whisper_model
    with _model_lock:
        if _whisper_model is not None:
            return _whisper_model
        from faster_whisper import WhisperModel

        model_dir = _resolve_or_download_model_dir()
        cpu_threads = max(2, min(6, (os.cpu_count() or 4)))
        _whisper_model = WhisperModel(
            str(model_dir),
            device="cpu",
            compute_type="int8",
            cpu_threads=cpu_threads,
            local_files_only=True,
        )
        _loaded_model_dir = str(model_dir)
        return _whisper_model


def _extract_audio_f32_16k(video_path: Path) -> np.ndarray:
    cmd = [
        FFMPEG_BIN,
        "-nostdin",
        "-i",
        str(video_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "f32le",
        "-acodec",
        "pcm_f32le",
        "pipe:1",
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **subprocess_no_window_kwargs())
    if res.returncode != 0 or not res.stdout:
        err = (res.stderr or b"").decode("utf-8", errors="ignore")[-300:]
        if "does not contain any stream" in err or "matches no streams" in err:
            raise ValueError("当前视频没有音轨，无法进行语音对词。")
        raise RuntimeError(f"提取视频音轨失败：{err}")
    audio = np.frombuffer(res.stdout, dtype=np.float32).copy()
    if audio.size < 1600:
        raise ValueError("当前视频音轨过短或为空。")
    return audio


def _detect_text_lang(text: str) -> str:
    cjk = len(re.findall(r"[\u4e00-\u9fff]", text))
    latin = len(re.findall(r"[A-Za-z]", text))
    if latin >= max(4, cjk * 2):
        return "en"
    if cjk > 0:
        return "zh"
    return "en" if latin > 0 else "other"


def _tokenize_with_display(text: str, lang: str) -> tuple[list[str], list[str]]:
    """
    Returns (norm_tokens, display_tokens) of equal length.
    For English, expands common contractions into normalized comparison tokens while keeping clean display words.
    For Chinese, splits into CJK characters + alphanumeric runs.
    """
    s = (text or "").replace("’", "'").replace("‘", "'").replace("`", "'")
    norm: list[str] = []
    disp: list[str] = []
    if lang == "en":
        raw_words = re.findall(r"[A-Za-z]+(?:'[A-Za-z]+)?|\d+", s)
        for w in raw_words:
            low = w.lower()
            if low in _CONTRACTIONS:
                parts = _CONTRACTIONS[low]
                for idx, p in enumerate(parts):
                    norm.append(p)
                    disp.append(w if idx == 0 else "")
            else:
                norm.append(low)
                disp.append(w)
    else:
        for m in re.finditer(r"[\u4e00-\u9fff]|[A-Za-z0-9]+", s):
            tok = m.group(0)
            norm.append(tok.lower())
            disp.append(tok)
    return norm, disp


def _norm_only(text: str, lang: str) -> list[str]:
    norm, _ = _tokenize_with_display(text, lang)
    return norm


def parse_episode_script_lines(script_content: str) -> list[dict[str, Any]]:
    """Parse raw episode script into ordered structured items (scene / action / dialogue)."""
    items: list[dict[str, Any]] = []
    for idx, raw_line in enumerate((script_content or "").splitlines()):
        text = raw_line.strip()
        if not text:
            continue
        # Scene header
        if re.match(r"^(?:【场次[^】]*】\s*)?\d{1,3}-\d{1,3}\s+", text):
            items.append(
                {
                    "index": idx,
                    "kind": "scene",
                    "raw": text,
                    "speaker": "",
                    "speech": "",
                    "lang": _detect_text_lang(text),
                }
            )
            continue

        # Action / direction line
        if text.startswith(("△", "▲", "【场景", "【字幕", "字幕：", "字幕:", "（", "(")):
            items.append(
                {
                    "index": idx,
                    "kind": "action",
                    "raw": text,
                    "speaker": "",
                    "speech": "",
                    "lang": _detect_text_lang(text),
                }
            )
            continue

        # Dialogue pattern: "Speaker (parenthetical): dialogue..." or "【画外音】玛雅（...）：台词..."
        m_dlg = re.match(r"^(?:【[^】]{1,12}】\s*)?([^:：]{1,70}?)[：:]\s*(.+)$", text)
        if m_dlg:
            raw_sp = m_dlg.group(1).strip()
            speech = m_dlg.group(2).strip()
            clean_sp = re.sub(r"（[^）]*）|\([^)]*\)|【[^】]*】", "", raw_sp).strip()
            if (
                clean_sp
                and clean_sp.lower() not in _NON_SPEAKER_PREFIXES
                and len(clean_sp) <= 24
                and not clean_sp.startswith("△")
                and speech
            ):
                items.append(
                    {
                        "index": idx,
                        "kind": "dialogue",
                        "raw": text,
                        "speaker": clean_sp,
                        "speech": speech,
                        "lang": _detect_text_lang(speech),
                    }
                )
                continue

        items.append(
            {
                "index": idx,
                "kind": "action",
                "raw": text,
                "speaker": "",
                "speech": "",
                "lang": _detect_text_lang(text),
            }
        )
    return items


def _extract_expected_quotes_from_prompt(shot_prompt: str) -> list[str]:
    quotes: list[str] = []
    # Match Chinese smart quotes “...” or ASCII "..."
    for m in re.finditer(r"[“\"]([^”\"\n]{2,400})[”\"]", shot_prompt or ""):
        q = m.group(1).strip()
        if not q or q in ("无台词", "无", "静音", "继续", "同意"):
            continue
        # Skip short CJK non-dialogue labels like “救命药” or “玛雅” when it's an English shot
        if len(q) <= 4 and re.fullmatch(r"[\u4e00-\u9fff]+", q):
            continue
        quotes.append(q)
    return quotes


def _line_similarity(a_tokens: list[str], b_tokens: list[str]) -> float:
    if not a_tokens or not b_tokens:
        return 0.0
    return difflib.SequenceMatcher(None, a_tokens, b_tokens).ratio()


def _build_word_diff(expected_text: str, spoken_text: str, lang: str) -> tuple[list[dict[str, str]], float]:
    """Produce word-level diff ops for UI highlighting and normalized match score."""
    exp_norm, exp_disp = _tokenize_with_display(expected_text, lang)
    spk_norm, spk_disp = _tokenize_with_display(spoken_text, lang)
    if not exp_norm:
        return [], 1.0
    if not spk_norm:
        return [{"op": "delete", "text": expected_text}], 0.0

    sm = difflib.SequenceMatcher(None, exp_norm, spk_norm)
    matched = sum(block.size for block in sm.get_matching_blocks())
    # Recall + balanced F1-like ratio so both missing words and extra hallucinated words are penalized
    recall = matched / max(1, len(exp_norm))
    precision = matched / max(1, len(spk_norm))
    score = (2 * recall * precision / (recall + precision)) if (recall + precision) > 0 else 0.0

    joiner = " " if lang == "en" else ""
    ops: list[dict[str, str]] = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            txt = joiner.join(t for t in exp_disp[i1:i2] if t)
            if txt:
                ops.append({"op": "equal", "text": txt})
        elif tag == "delete":
            txt = joiner.join(t for t in exp_disp[i1:i2] if t)
            if txt:
                ops.append({"op": "delete", "text": txt})
        elif tag == "insert":
            txt = joiner.join(t for t in spk_disp[j1:j2] if t)
            if txt:
                ops.append({"op": "insert", "text": txt})
        elif tag == "replace":
            e_txt = joiner.join(t for t in exp_disp[i1:i2] if t)
            s_txt = joiner.join(t for t in spk_disp[j1:j2] if t)
            if e_txt:
                ops.append({"op": "delete", "text": e_txt})
            if s_txt:
                ops.append({"op": "insert", "text": s_txt})
    return ops, round(score, 4)


def _cache_path_for_video(video_path: Path) -> Path:
    return video_path.with_suffix(".dialogue_check.json")


def _build_cache_fingerprint(video_path: Path, script_content: str, shot_prompt: str) -> str:
    st = video_path.stat()
    raw = f"v1|{st.st_size}|{st.st_mtime_ns}|{hashlib.md5((script_content or '').encode('utf-8')).hexdigest()}|{hashlib.md5((shot_prompt or '').encode('utf-8')).hexdigest()}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def get_cached_dialogue_check(video_path: Path, script_content: str, shot_prompt: str) -> dict[str, Any] | None:
    if not video_path.is_file():
        return None
    cp = _cache_path_for_video(video_path)
    if not cp.is_file():
        return None
    try:
        data = json.loads(cp.read_text(encoding="utf-8"))
        if data.get("fingerprint") == _build_cache_fingerprint(video_path, script_content, shot_prompt):
            return data
    except Exception:
        pass
    return None


def analyze_shot_dialogue(
    video_path: Path,
    script_content: str,
    shot_prompt: str,
    force: bool = False,
) -> dict[str, Any]:
    if not video_path.is_file():
        raise FileNotFoundError("当前片段尚未生成可播放的视频文件。")

    if not force:
        cached = get_cached_dialogue_check(video_path, script_content, shot_prompt)
        if cached:
            return cached

    # 1. Parse full episode script & identify expected lines for this shot
    script_items = parse_episode_script_lines(script_content)
    expected_quotes = _extract_expected_quotes_from_prompt(shot_prompt)

    # Infer target spoken language hint (prioritize expected quotes, else let Whisper auto-detect)
    lang_hint: str | None = None
    if expected_quotes:
        en_q = sum(1 for q in expected_quotes if _detect_text_lang(q) == "en")
        zh_q = sum(1 for q in expected_quotes if _detect_text_lang(q) == "zh")
        if en_q > zh_q:
            lang_hint = "en"
        elif zh_q > en_q:
            lang_hint = "zh"

    # 2. Extract 16kHz PCM audio & run offline faster-whisper
    audio = _extract_audio_f32_16k(video_path)
    audio_duration = round(float(audio.size) / 16000.0, 2)
    model = _get_whisper_model()
    seg_iter, info = model.transcribe(
        audio,
        language=lang_hint,
        beam_size=5,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 280},
    )

    detected_lang = "en" if str(getattr(info, "language", "") or lang_hint or "en").startswith("en") else "zh"

    spoken_segments: list[dict[str, Any]] = []
    spoken_word_stream: list[dict[str, Any]] = []  # normalized tokens with timestamps
    for seg in seg_iter:
        seg_text = (seg.text or "").strip()
        if not seg_text:
            continue
        seg_words_raw = list(seg.words or [])
        spoken_segments.append(
            {
                "start": round(float(seg.start), 2),
                "end": round(float(seg.end), 2),
                "text": seg_text,
            }
        )
        if seg_words_raw:
            for wobj in seg_words_raw:
                wtxt = (wobj.word or "").strip()
                if not wtxt:
                    continue
                norm_toks, disp_toks = _tokenize_with_display(wtxt, detected_lang)
                for nt, dt in zip(norm_toks, disp_toks):
                    spoken_word_stream.append(
                        {
                            "norm": nt,
                            "disp": dt,
                            "start": round(float(wobj.start), 2),
                            "end": round(float(wobj.end), 2),
                        }
                    )
        else:
            norm_toks, disp_toks = _tokenize_with_display(seg_text, detected_lang)
            dur = max(0.1, float(seg.end) - float(seg.start))
            n_tot = max(1, len(norm_toks))
            for k, (nt, dt) in enumerate(zip(norm_toks, disp_toks)):
                t0 = float(seg.start) + dur * (k / n_tot)
                t1 = float(seg.start) + dur * ((k + 1) / n_tot)
                spoken_word_stream.append(
                    {
                        "norm": nt,
                        "disp": dt,
                        "start": round(t0, 2),
                        "end": round(t1, 2),
                    }
                )

    # 3. Map expected shot quotes to specific dialogue lines in the episode script
    dlg_indices = [i for i, it in enumerate(script_items) if it["kind"] == "dialogue" and it["lang"] == detected_lang]
    if not dlg_indices:
        dlg_indices = [i for i, it in enumerate(script_items) if it["kind"] == "dialogue"]

    target_line_indices: list[int] = []
    used_dlg_set: set[int] = set()
    if expected_quotes and dlg_indices:
        for q in expected_quotes:
            if _detect_text_lang(q) != detected_lang and any(_detect_text_lang(x) == detected_lang for x in expected_quotes):
                continue
            q_toks = _norm_only(q, detected_lang)
            if not q_toks:
                continue
            best_idx = None
            best_score = 0.0
            for i in dlg_indices:
                if i in used_dlg_set:
                    continue
                l_toks = _norm_only(script_items[i]["speech"], detected_lang)
                sim = _line_similarity(q_toks, l_toks)
                # Also boost if quote is a clean substring of script line (or vice versa)
                if len(q_toks) >= 3 and len(l_toks) >= 3:
                    joined_q = " ".join(q_toks)
                    joined_l = " ".join(l_toks)
                    if joined_q in joined_l or joined_l in joined_q:
                        sim = max(sim, 0.92)
                if sim > best_score:
                    best_score = sim
                    best_idx = i
            if best_idx is not None and best_score >= 0.45:
                used_dlg_set.add(best_idx)
                target_line_indices.append(best_idx)
        target_line_indices.sort()

    # Fallback if prompt had no quotes: pick the best matching contiguous window of episode dialogue lines
    if not target_line_indices and dlg_indices and spoken_word_stream:
        spk_norms_all = [w["norm"] for w in spoken_word_stream]
        scored_hits: list[tuple[int, float]] = []
        for i in dlg_indices:
            lt = _norm_only(script_items[i]["speech"], detected_lang)
            if not lt:
                continue
            # Check best sliding window overlap in spoken_word_stream
            best_w = 0.0
            win_len = len(lt)
            for s0 in range(0, max(1, len(spk_norms_all) - win_len + 1)):
                sub = spk_norms_all[s0 : s0 + win_len + 2]
                r = _line_similarity(lt, sub)
                if r > best_w:
                    best_w = r
            if best_w >= 0.45:
                scored_hits.append((i, best_w))
        if scored_hits:
            first_i = min(x[0] for x in scored_hits)
            last_i = max(x[0] for x in scored_hits)
            target_line_indices = [i for i in dlg_indices if first_i <= i <= last_i]

    # 4. Align the target script dialogue lines against the continuous spoken word stream
    exp_stream_norm: list[str] = []
    line_spans: list[tuple[int, int, int]] = []  # (script_item_idx, tok_start, tok_end)
    for item_idx in target_line_indices:
        toks = _norm_only(script_items[item_idx]["speech"], detected_lang)
        s0 = len(exp_stream_norm)
        exp_stream_norm.extend(toks)
        line_spans.append((item_idx, s0, len(exp_stream_norm)))

    spk_stream_norm = [w["norm"] for w in spoken_word_stream]

    # Map each expected line index -> list of aligned spoken word indices
    line_spoken_indices: dict[int, list[int]] = {idx: [] for idx in target_line_indices}
    covered_spoken: set[int] = set()

    if exp_stream_norm and spk_stream_norm:
        sm = difflib.SequenceMatcher(None, exp_stream_norm, spk_stream_norm, autojunk=False)
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag == "equal":
                for offset in range(i2 - i1):
                    ei = i1 + offset
                    sj = j1 + offset
                    for item_idx, s0, s1 in line_spans:
                        if s0 <= ei < s1:
                            line_spoken_indices[item_idx].append(sj)
                            covered_spoken.add(sj)
                            break
            elif tag == "replace":
                # Attribute replaced spoken tokens proportionally to the overlapping script line(s)
                overlapping = [
                    (item_idx, max(i1, s0), min(i2, s1))
                    for item_idx, s0, s1 in line_spans
                    if max(i1, s0) < min(i2, s1)
                ]
                if overlapping:
                    total_e = max(1, i2 - i1)
                    total_s = j2 - j1
                    cursor_s = j1
                    for o_idx, (item_idx, ov0, ov1) in enumerate(overlapping):
                        share = (
                            (j2 - cursor_s)
                            if o_idx == len(overlapping) - 1
                            else round(total_s * ((ov1 - ov0) / total_e))
                        )
                        for sj in range(cursor_s, min(j2, cursor_s + share)):
                            line_spoken_indices[item_idx].append(sj)
                            covered_spoken.add(sj)
                        cursor_s = min(j2, cursor_s + share)

    # 5. Build per-line verification results
    joiner = " " if detected_lang == "en" else ""
    checked_map: dict[int, dict[str, Any]] = {}
    summary = {"total": len(target_line_indices), "matched": 0, "mismatched": 0, "missing": 0}

    for item_idx in target_line_indices:
        expected_text = script_items[item_idx]["speech"]
        s_idxs = sorted(set(line_spoken_indices.get(item_idx, [])))
        if not s_idxs:
            summary["missing"] += 1
            checked_map[item_idx] = {
                "in_shot": True,
                "status": "missing",
                "start": None,
                "end": None,
                "spoken_text": "",
                "similarity": 0.0,
                "diff": [{"op": "delete", "text": expected_text}],
            }
            continue

        # Expand tiny 1-2 word gaps inside the same line's spoken span (inserted filler/misheard words)
        span_lo, span_hi = s_idxs[0], s_idxs[-1]
        full_span: list[int] = []
        for k in range(span_lo, span_hi + 1):
            if k in s_idxs or (k not in covered_spoken):
                full_span.append(k)
                covered_spoken.add(k)

        spoken_text = joiner.join(
            spoken_word_stream[k]["disp"] for k in full_span if spoken_word_stream[k]["disp"]
        ).strip()
        start_sec = spoken_word_stream[full_span[0]]["start"]
        end_sec = spoken_word_stream[full_span[-1]]["end"]
        diff_ops, score = _build_word_diff(expected_text, spoken_text, detected_lang)

        has_real_diff = any(op["op"] != "equal" for op in diff_ops)
        if not has_real_diff or score >= 0.88:
            status = "match"
            summary["matched"] += 1
        elif not spoken_text:
            status = "missing"
            summary["missing"] += 1
        else:
            status = "mismatch"
            summary["mismatched"] += 1

        checked_map[item_idx] = {
            "in_shot": True,
            "status": status,
            "start": start_sec,
            "end": end_sec,
            "spoken_text": spoken_text,
            "similarity": score,
            "diff": diff_ops,
        }

    # 6. Collect any uncovered extra/hallucinated spoken blocks (>= 3 words)
    extra_segments: list[dict[str, Any]] = []
    cur_extra: list[int] = []
    for k in range(len(spoken_word_stream)):
        if k not in covered_spoken:
            if cur_extra and spoken_word_stream[k]["start"] - spoken_word_stream[cur_extra[-1]]["end"] > 1.5:
                if len(cur_extra) >= 3:
                    extra_segments.append(
                        {
                            "start": spoken_word_stream[cur_extra[0]]["start"],
                            "end": spoken_word_stream[cur_extra[-1]]["end"],
                            "text": joiner.join(spoken_word_stream[x]["disp"] for x in cur_extra if spoken_word_stream[x]["disp"]),
                        }
                    )
                cur_extra = [k]
            else:
                cur_extra.append(k)
        else:
            if len(cur_extra) >= 3:
                extra_segments.append(
                    {
                        "start": spoken_word_stream[cur_extra[0]]["start"],
                        "end": spoken_word_stream[cur_extra[-1]]["end"],
                        "text": joiner.join(spoken_word_stream[x]["disp"] for x in cur_extra if spoken_word_stream[x]["disp"]),
                    }
                )
            cur_extra = []
    if len(cur_extra) >= 3:
        extra_segments.append(
            {
                "start": spoken_word_stream[cur_extra[0]]["start"],
                "end": spoken_word_stream[cur_extra[-1]]["end"],
                "text": joiner.join(spoken_word_stream[x]["disp"] for x in cur_extra if spoken_word_stream[x]["disp"]),
            }
        )

    # Merge check data back onto script_items
    enriched_lines: list[dict[str, Any]] = []
    for i, it in enumerate(script_items):
        entry = dict(it)
        if i in checked_map:
            entry.update(checked_map[i])
        else:
            entry.update(
                {
                    "in_shot": False,
                    "status": None,
                    "start": None,
                    "end": None,
                    "spoken_text": "",
                    "similarity": None,
                    "diff": [],
                }
            )
        enriched_lines.append(entry)

    result = {
        "fingerprint": _build_cache_fingerprint(video_path, script_content, shot_prompt),
        "language": detected_lang,
        "duration": audio_duration,
        "summary": summary,
        "lines": enriched_lines,
        "spoken_segments": spoken_segments,
        "extra_segments": extra_segments,
    }

    try:
        _cache_path_for_video(video_path).write_text(
            json.dumps(result, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    except Exception:
        pass

    return result
