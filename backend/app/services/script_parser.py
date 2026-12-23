import io
import re
from pathlib import Path

from docx import Document
from docx.oxml.table import CT_Tbl
from docx.oxml.text.paragraph import CT_P
from docx.table import Table
from docx.text.paragraph import Paragraph
from pypdf import PdfReader


def _extract_docx_text(content_bytes: bytes) -> str:
    doc = Document(io.BytesIO(content_bytes))
    lines: list[str] = []

    def _collect_table(tbl: Table) -> None:
        for row in tbl.rows:
            seen_tc = set()
            row_cells: list[str] = []
            for cell in row.cells:
                if cell._tc in seen_tc:
                    continue
                seen_tc.add(cell._tc)
                cell_lines = [p.text.strip() for p in cell.paragraphs if p.text.strip()]
                if cell_lines:
                    row_cells.append("\n".join(cell_lines))
            if row_cells:
                # If a single wide cell holds a whole episode/paragraph, keep newlines intact
                lines.append(" | ".join(row_cells) if len(row_cells) > 1 else row_cells[0])

    # Walk top-level document body in exact reading order (paragraphs + tables)
    for child in doc.element.body.iterchildren():
        if isinstance(child, CT_P):
            p = Paragraph(child, doc)
            txt = p.text.strip()
            if txt:
                lines.append(txt)
            # Also collect text inside Word text boxes (w:txbxContent) if present
            for txbx in child.iter():
                if txbx.tag.endswith("}txbxContent"):
                    for sub in txbx.iter():
                        if sub.tag.endswith("}p"):
                            sub_txt = "".join(
                                t.text for t in sub.iter() if t.tag.endswith("}t") and t.text
                            ).strip()
                            if sub_txt and sub_txt != txt:
                                lines.append(sub_txt)
        elif isinstance(child, CT_Tbl):
            _collect_table(Table(child, doc))

    return "\n".join(lines).strip()


def extract_text_from_upload(filename: str, content_bytes: bytes) -> str:
    ext = Path(filename).suffix.lower()
    if ext == ".docx":
        try:
            return _extract_docx_text(content_bytes)
        except Exception as exc:
            raise ValueError(f"DOCX 文档读取失败（请确认文件未加密且非旧版 .doc 改后缀）：{exc}") from exc
    if ext == ".pdf":
        reader = PdfReader(io.BytesIO(content_bytes))
        return "\n".join((page.extract_text() or "") for page in reader.pages).strip()
    # Default txt / md / doc fallback
    for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
        try:
            return content_bytes.decode(enc)
        except Exception:
            continue
    return content_bytes.decode("utf-8", errors="ignore")


_CN_DIGITS = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}


def _parse_ep_num(raw: str) -> int | None:
    s = (raw or "").strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    total = 0
    curr = 0
    for ch in s:
        if ch in _CN_DIGITS:
            curr = _CN_DIGITS[ch]
        elif ch == "十":
            total += (curr if curr else 1) * 10
            curr = 0
        elif ch == "百":
            total += (curr if curr else 1) * 100
            curr = 0
    total += curr
    return total if total > 0 else None


_SCENE_SIGNAL_RE = re.compile(
    r"(?:^|\n)\s*(?:\d{1,3}-\d{1,3}\s|[△∆]|人物\s*[：:]|场景\s*[：:]|INT\.|EXT\.|【场次)",
    re.IGNORECASE,
)

_SCRIPT_BODY_SECTION_RE = re.compile(
    r"(?m)^\s*(?:[一二三四五六七八九十\d]+[、.\s]+)?(?:第?\s*\d+\s*[-~～到至]\s*\d+\s*集\s*剧本|剧本正文|分集剧本(?:正文)?|正文部分)\s*[:：]?\s*$"
)

_EP_HEADING_RE = re.compile(
    r"(?m)^(?:\s*[#*【\[（(\-—=]*\s*)"
    r"(第\s*([0-9一二三四五六七八九十百零两]+)\s*集([^\n]*)|"
    r"Episode\s*#?\s*(\d+)([^\n]*)|"
    r"Ep\.?\s*#?\s*(\d+)([^\n]*)|"
    r"E\s*0?(\d{1,3})(?:(\s*[:：\-—\s][^\n]*))?)"
    r"\s*$",
    re.IGNORECASE,
)


def _clean_heading(raw_heading: str) -> str:
    h = re.sub(r"[\s#*]+$", "", (raw_heading or "").strip())
    # Strip trailing colon like "第一集："
    h = re.sub(r"[：:]\s*$", "", h).strip()
    # Only strip unmatched trailing bracket/paren
    if h.endswith("】") and "【" not in h:
        h = h[:-1].strip()
    if h.endswith("）") and "（" not in h:
        h = h[:-1].strip()
    if h.endswith(")") and "(" not in h:
        h = h[:-1].strip()
    return h


def split_script_with_front_matter(raw_text: str, start_number: int = 1) -> tuple[str, list[dict]]:
    """
    Split a full short-drama script into (front_matter, episodes).
    Automatically skips front-matter summaries such as 分集投流点 / 分集大纲 / 目录
    so only real script episodes enter the episode directory, while preserving
    front-matter (人物表/地点表/道具表/集纲/投流点) for AI asset & summary parsing.
    """
    text = raw_text.replace("\r\n", "\n").strip()
    if not text:
        return "", [{"episode_number": start_number, "title": f"第{start_number}集", "script_content": ""}]

    front_matter = ""
    search_text = text

    # 1. If document has an explicit script-body section heading (e.g. "四、1-36 集剧本" / "剧本正文"),
    #    jump straight to it and keep everything above as front_matter.
    sec_matches = list(_SCRIPT_BODY_SECTION_RE.finditer(text))
    if sec_matches:
        sec_m = sec_matches[-1]
        after_sec = text[sec_m.end() :].strip()
        if len(list(_EP_HEADING_RE.finditer(after_sec))) >= 1:
            front_matter = text[: sec_m.start()].strip()
            search_text = after_sec

    matches = list(_EP_HEADING_RE.finditer(search_text))
    if not matches:
        return front_matter, [{"episode_number": start_number, "title": f"第{start_number}集", "script_content": search_text}]

    # 2. Annotate each candidate match with parsed episode number, trailing tail, and body metrics
    candidates: list[dict] = []
    for idx, m in enumerate(matches):
        body_start = m.end()
        body_end = matches[idx + 1].start() if idx + 1 < len(matches) else len(search_text)
        raw_num = m.group(2) or m.group(4) or m.group(6) or m.group(7) or ""
        tail = (m.group(3) or m.group(5) or m.group(8) or "").strip()
        ep_num = _parse_ep_num(raw_num)
        body = search_text[body_start:body_end].strip()
        has_scene = bool(_SCENE_SIGNAL_RE.search(body))
        # A summary/投流点/目录 line typically has a long sentence after "第X集：" and empty/tiny body without scene markers
        tail_after_colon = re.sub(r"^[：:\s]+", "", tail)
        is_oneliner_summary = (
            (len(body) < 160 and not has_scene)
            or (len(tail_after_colon) >= 18 and not has_scene and len(body) < 400)
        )
        candidates.append(
            {
                "match": m,
                "ep_num": ep_num,
                "heading": _clean_heading(m.group(1)),
                "body": body,
                "has_scene": has_scene,
                "is_summary": is_oneliner_summary,
            }
        )

    # 3. If episodes restart (e.g. summaries 1..27 followed by real script 1..36), keep the real script sequence
    real_start_idx = 0
    for idx, c in enumerate(candidates):
        if idx > 0 and c["ep_num"] == 1 and not c["is_summary"]:
            prev_summaries = sum(1 for p in candidates[:idx] if p["is_summary"])
            if prev_summaries >= max(1, idx // 2):
                real_start_idx = idx
                break

    if real_start_idx > 0:
        extra_front = search_text[: candidates[real_start_idx]["match"].start()].strip()
        front_matter = f"{front_matter}\n\n{extra_front}".strip() if front_matter else extra_front
        candidates = candidates[real_start_idx:]
    else:
        # Filter out isolated summary lines only if real script episodes also exist
        non_summary = [c for c in candidates if not c["is_summary"]]
        if non_summary and len(non_summary) < len(candidates):
            first_real = non_summary[0]["match"].start()
            extra_front = search_text[:first_real].strip()
            if extra_front:
                front_matter = f"{front_matter}\n\n{extra_front}".strip() if front_matter else extra_front
            candidates = non_summary

    # Also capture any preface before the first real episode inside search_text as front_matter (not mixed into Episode 1)
    if candidates and candidates[0]["match"].start() > 0:
        lead = search_text[: candidates[0]["match"].start()].strip()
        if lead and lead not in front_matter:
            front_matter = f"{front_matter}\n\n{lead}".strip() if front_matter else lead

    episodes: list[dict] = []
    for idx, c in enumerate(candidates):
        ep_number = start_number + idx
        heading = c["heading"] or f"第{ep_number}集"
        body = c["body"] or heading
        episodes.append(
            {
                "episode_number": ep_number,
                "title": heading,
                "script_content": body,
            }
        )
    return front_matter, episodes


def split_script_into_episodes(raw_text: str, start_number: int = 1) -> list[dict]:
    _, episodes = split_script_with_front_matter(raw_text, start_number=start_number)
    return episodes
