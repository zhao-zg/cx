#!/usr/bin/env python3
"""
从 SQLite 数据（.db 文件，或可选 SQL dump）导出四份 JSON：
- bible-text.json   经文（带 {注解序号} / [串珠字母] 标记）
- bible-notes.json  注解
- bible-xrefs.json  串珠
- bible-refs.json   注解/串珠的预解析引用（对齐 bible 项目：
                     footnote_link 正版可点区间、串珠权威引用、
                     注解指针/结构化区间/书卷索引，供前端精确跳转）
                     注：noteRanges/notePointers 未导出——其 x/n 值已内嵌在
                     noteRefs 的区间项里，前端直接消费，单独导出属死重。

默认读取 resource/bible-db/zh_rcv.db（来自 bible 项目的新版主库，
含 footnote_link 正版可点区间；旧 CG.db 已废弃删除，zh_rcv 完全覆盖其数据）。
如需从 SQL dump 导出，请显式传入 --sql-dump。
输出默认到 output/data-sql/，避免覆盖现有 src/static/data/。
"""

from __future__ import annotations

import argparse
import bisect
import json
import re
import sqlite3
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple


HERE = Path(__file__).resolve().parent
DEFAULT_SQL_DUMP: Optional[Path] = None
DEFAULT_SQLITE_DB_CANDIDATES = [
    HERE / "resource" / "bible-db" / "zh_rcv.db",
]
DEFAULT_OUT_DIR = HERE / "output" / "data-sql"


def resolve_default_sqlite_db() -> Optional[Path]:
    for p in DEFAULT_SQLITE_DB_CANDIDATES:
        if p.exists():
            return p
    return None


@dataclass(frozen=True)
class VerseKey:
    book_index: int
    chapter: int
    section: int


def _clean_sql_dump_text(sql_text: str) -> str:
    # sqlite_sequence 是 SQLite 内部表，不能在内存库里显式 CREATE。
    sql_text = re.sub(
        r'DROP TABLE IF EXISTS "sqlite_sequence";\s*CREATE TABLE "sqlite_sequence"\s*\([^;]*?\);',
        "",
        sql_text,
        flags=re.S,
    )
    sql_text = re.sub(r'INSERT INTO "sqlite_sequence" VALUES \([^;]*?\);', "", sql_text)
    return sql_text


def open_db(sql_dump: Optional[Path], sqlite_db: Optional[Path]) -> sqlite3.Connection:
    if sqlite_db:
        return sqlite3.connect(str(sqlite_db))

    if not sql_dump or not sql_dump.exists():
        raise FileNotFoundError(f"SQL dump not found: {sql_dump}")

    conn = sqlite3.connect(":memory:")
    sql_text = sql_dump.read_text(encoding="utf-8")
    sql_text = _clean_sql_dump_text(sql_text)
    conn.executescript(sql_text)
    return conn


def load_book_acronym_map(conn: sqlite3.Connection) -> Dict[int, str]:
    """取 1..66 书卷简称，优先中文简称。"""
    rows = conn.execute(
        """
        SELECT book_index, acronym_name, name, _id
        FROM book_name
        WHERE book_index BETWEEN 1 AND 66
        ORDER BY book_index, _id
        """
    ).fetchall()

    grouped: Dict[int, List[Tuple[str, str]]] = defaultdict(list)
    for book_index, acronym_name, name, _id in rows:
        grouped[int(book_index)].append((str(acronym_name or ""), str(name or "")))

    result: Dict[int, str] = {}
    han_re = re.compile(r"[\u4e00-\u9fff]")

    for book_index in range(1, 67):
        candidates = grouped.get(book_index, [])
        if not candidates:
            result[book_index] = str(book_index)
            continue

        chosen = None
        for acro, _name in candidates:
            if han_re.search(acro):
                chosen = acro
                break
        if not chosen:
            chosen = candidates[0][0]
        result[book_index] = chosen

    # 兼容性修正：DB 中约翰三书（book_index=64）简称为「约参」，
    # 而前端 ref-detector.js 识别键名为「约叁」（SINGLE_BOOK 正则），
    # 旧版 bible-text.json 也统一用「约叁」。若不修正，scripture-popup.js
    # 查询「约叁1:9」会落空并回退显示「（未收录）」。
    if result.get(64) == "约参":
        result[64] = "约叁"

    return result


def cn_num_to_int(s: str) -> Optional[int]:
    if s is None:
        return None
    s = s.strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)

    cn = {
        "零": 0,
        "〇": 0,
        "○": 0,
        "一": 1,
        "二": 2,
        "三": 3,
        "四": 4,
        "五": 5,
        "六": 6,
        "七": 7,
        "八": 8,
        "九": 9,
    }

    if "百" in s or "十" in s:
        val = 0
        if "百" in s:
            i = s.index("百")
            h = s[:i]
            val += (cn.get(h, 1) if h else 1) * 100
            s = s[i + 1 :]
        if "十" in s:
            i = s.index("十")
            t = s[:i]
            val += (cn.get(t, 0) if t else 1) * 10
            s = s[i + 1 :]
        for ch in s:
            val += cn.get(ch, 0)
        return val

    digits: List[int] = []
    for ch in s:
        d = cn.get(ch)
        if d is None:
            return None
        digits.append(d)
    if len(digits) == 1:
        return digits[0]
    if len(digits) == 2:
        return digits[0] * 10 + digits[1]
    if len(digits) == 3:
        return digits[0] * 100 + digits[1] * 10 + digits[2]
    return None


def build_book_token_map(book_map: Dict[int, str]) -> Dict[str, str]:
    """构造串珠文本里的书卷识别映射（尽量覆盖常见别名）。"""
    token_map: Dict[str, str] = {}
    for _idx, abbr in book_map.items():
        token_map[abbr] = abbr

    # 常见别名补充
    # 注意：串珠文本中用「约+中文章号」表示约翰福音（如「约二十22」=约20:22），
    # 而「约壹/约贰/约叁」专指约翰壹/贰/叁书。
    # 因此【禁止】加入「约一/约二/约三」这类别名——它们会把约翰福音的中文章号
    # （如「约二一16」=约21:16）误识别为约翰壹/贰/叁书（如约贰1:16）。
    aliases = {
        "约壹": "约壹",
        "约贰": "约贰",
        "约叁": "约叁",
        "王上": "王上",
        "王下": "王下",
        "撒上": "撒上",
        "撒下": "撒下",
        "代上": "代上",
        "代下": "代下",
        "林前": "林前",
        "林后": "林后",
        "帖前": "帖前",
        "帖后": "帖后",
        "提前": "提前",
        "提后": "提后",
        "彼前": "彼前",
        "彼后": "彼后",
    }
    token_map.update(aliases)
    return token_map


def normalize_xrefs(raw: str, token_map: Dict[str, str]) -> str:
    """将串珠原文尽量归一为 '书1:1,书1:2' 形式。

    注意：该归一是启发式，复杂写法（如多重区间、夹注）可能仍保留原貌。
    """
    if not raw:
        return ""

    text = raw.strip()
    text = re.sub(r"^[参见]\s*", "", text)
    text = (
        text.replace("，", ",")
        .replace("；", ",")
        .replace("、", ",")
        .replace("。", "")
        .replace("：", ":")
        .replace("～", "-")
    )

    parts = [p.strip() for p in text.split(",") if p.strip()]
    out: List[str] = []
    cur_book: Optional[str] = None
    cur_chapter: Optional[int] = None

    # 从长到短匹配书卷 token
    tokens = sorted(token_map.keys(), key=len, reverse=True)

    for part in parts:
        p = re.sub(r"^[参见]\s*", "", part)
        if not p:
            continue

        # 提取书卷 token
        book = None
        for tk in tokens:
            if p.startswith(tk):
                book = token_map[tk]
                p = p[len(tk) :]
                break

        if book:
            cur_book = book

        # 尝试 chapter:verse
        m = re.match(r"^([一二三四五六七八九十百零〇○\d]+):([一二三四五六七八九十百零〇○\d]+(?:-[一二三四五六七八九十百零〇○\d]+)?)$", p)
        if m:
            ch = cn_num_to_int(m.group(1))
            if ch is None:
                out.append(part)
                continue
            cur_chapter = ch
            vr = m.group(2)
            # verse 或 verse-range
            if "-" in vr:
                a, b = vr.split("-", 1)
                va = cn_num_to_int(a)
                vb = cn_num_to_int(b)
                if va is None or vb is None or not cur_book:
                    out.append(part)
                else:
                    out.append(f"{cur_book}{ch}:{va}-{vb}")
            else:
                vv = cn_num_to_int(vr)
                if vv is None or not cur_book:
                    out.append(part)
                else:
                    out.append(f"{cur_book}{ch}:{vv}")
            continue

        # 尝试 chapter+verse（如 约一1、太二十22）
        # 串珠数据库惯例：中文章号 + 阿拉伯节号（如 "二十22" = 20章22节）
        # 第一组限为纯中文数字，第二组限为纯阿拉伯数字，避免贪婪回溯歧义
        # （旧写法两组同用 [中文+\d] 会把 "二十22" 错拆为 "二十2"+"2" → 202:2）
        m = re.match(r"^([一二三四五六七八九十百零〇○]+)(\d+(?:-\d+)?[上中下]?)$", p)
        if m and cur_book:
            ch = cn_num_to_int(m.group(1))
            if ch is not None:
                cur_chapter = ch
                vr = m.group(2)
                # 剥除上/中/下修饰符，便于拆分数字
                mod = ""
                if vr and vr[-1] in "上中下":
                    mod = vr[-1]
                    vr = vr[:-1]
                if "-" in vr:
                    a, b = vr.split("-", 1)
                    va = cn_num_to_int(a)
                    vb = cn_num_to_int(b)
                    if va is not None and vb is not None:
                        out.append(f"{cur_book}{ch}:{va}-{vb}")
                        continue
                else:
                    vv = cn_num_to_int(vr)
                    if vv is not None:
                        out.append(f"{cur_book}{ch}:{vv}{mod}")
                        continue

        # 尝试 阿拉伯章+中文节（如 "20二十二"）或 纯阿拉伯章+阿拉伯节（如 "2022"）
        m = re.match(r"^(\d+)([一二三四五六七八九十百零〇○]+(?:-[一二三四五六七八九十百零〇○]+)?)$", p)
        if m and cur_book:
            ch = cn_num_to_int(m.group(1))
            if ch is not None:
                cur_chapter = ch
                vr = m.group(2)
                if "-" in vr:
                    a, b = vr.split("-", 1)
                    va = cn_num_to_int(a)
                    vb = cn_num_to_int(b)
                    if va is not None and vb is not None:
                        out.append(f"{cur_book}{ch}:{va}-{vb}")
                        continue
                else:
                    vv = cn_num_to_int(vr)
                    if vv is not None:
                        out.append(f"{cur_book}{ch}:{vv}")
                        continue

        # 尝试仅 verse（继承 book + chapter）
        m = re.match(r"^([一二三四五六七八九十百零〇○\d]+(?:-[一二三四五六七八九十百零〇○\d]+)?)$", p)
        if m and cur_book and cur_chapter is not None:
            vr = m.group(1)
            if "-" in vr:
                a, b = vr.split("-", 1)
                va = cn_num_to_int(a)
                vb = cn_num_to_int(b)
                if va is not None and vb is not None:
                    out.append(f"{cur_book}{cur_chapter}:{va}-{vb}")
                    continue
            else:
                vv = cn_num_to_int(vr)
                if vv is not None:
                    out.append(f"{cur_book}{cur_chapter}:{vv}")
                    continue

        # 无法归一，保留原串
        out.append(part)

    return ",".join(out)


def apply_markers(
    verse_text: str,
    note_rows: Iterable[Tuple[int, int]],
    bead_rows: Iterable[Tuple[int, str]],
) -> str:
    """将 {seq} / [letter] 按 location 插入经文中。

    location 按 1-based 解释：插入在第 location 个字符前。
    """
    if not verse_text:
        return verse_text

    events: Dict[int, List[Tuple[int, str]]] = defaultdict(list)

    for location, seq in note_rows:
        if location is None or seq is None:
            continue
        events[int(location)].append((0, "{" + str(seq) + "}"))

    for location, letter in bead_rows:
        if location is None or letter is None:
            continue
        events[int(location)].append((1, "[" + str(letter) + "]"))

    chars = list(verse_text)
    out: List[str] = []

    # i 为当前“将要输出的字符”位置（1-based）
    for i, ch in enumerate(chars, start=1):
        if i in events:
            for _prio, token in sorted(events[i], key=lambda x: x[0]):
                out.append(token)
        out.append(ch)

    # 若有超出文本长度的标记，附加在末尾
    tail_positions = [p for p in events.keys() if p > len(chars)]
    for p in sorted(tail_positions):
        for _prio, token in sorted(events[p], key=lambda x: x[0]):
            out.append(token)

    return "".join(out)


# ──────────────────────────── 预解析引用管线（移植自 bible 项目） ────────────────
# 以下函数与 ref_link_parser.py 协同，产出 bible-refs.json 所需数据：
# 注解内可点区间（footnote_link）、串珠权威引用、注解指针与结构化区间。

_REGION_CHAPTER_OVERRIDES = {(62, 1, 6, "7、8、9、10、22"): 3}
_BEAD_POINTER_RE = re.compile(r"^[参见參見]\s*(\d{1,3})([a-z])$")


def build_region_context(conn: sqlite3.Connection) -> dict:
    """区间解析要用的两张索引：各节注号表（「X与注」取全部注解）、串珠原文（「见6a」）。"""
    note_nums: Dict[Tuple[int, int, int], List[int]] = defaultdict(list)
    for b, ch, sec, seq in conn.execute(
        "SELECT book_index, chapter, section, seq FROM footnote "
        "WHERE note IS NOT NULL AND TRIM(note) != '' "
        "ORDER BY book_index, chapter, section, seq"
    ):
        key = (int(b), int(ch), int(sec))
        if int(seq) not in note_nums[key]:
            note_nums[key].append(int(seq))
    beads: Dict[Tuple[int, int, int, str], str] = {}
    for b, ch, sec, seq, bead in conn.execute(
        "SELECT book_index, chapter, section, seq, bead FROM bead ORDER BY _id"
    ):
        beads.setdefault((int(b), int(ch), int(sec), str(seq)), str(bead or ""))
    return {"note_nums": note_nums, "note_keys": sorted(note_nums), "beads": beads}


def _note_targets(parser, n, ctx: Optional[dict]) -> List[List[int]]:
    """注解指针 → [[书, 章, 节, 注号, 段号], ...]。

    不带注号的「X注 / X与注」展开为 X 范围内的全部注解（正版 searchRangeFootnote）。
    """
    if n.num and not n.to:
        return [[n.book, n.chapter, n.verse, n.num, n.para or 0]]
    if not ctx:
        return [[n.book, n.chapter, n.verse, n.num, n.para or 0]] if n.num else []
    if n.num:                              # 「26注1至28注1」：两端之间的全部注解
        lo, hi = (n.book, n.chapter, n.verse), (n.book, n.chapter, n.to[0])
        keys = ctx["note_keys"]
        out = []
        for i in range(bisect.bisect_left(keys, lo), bisect.bisect_right(keys, hi)):
            for num in ctx["note_nums"][keys[i]]:
                if (keys[i] == lo and num < n.num) or (keys[i] == hi and num > n.to[1]):
                    continue
                out.append([keys[i][0], keys[i][1], keys[i][2], num, 0])
        return out
    if n.scope is None:
        return []
    rng = _range_of(parser, n.scope)
    if len(rng) == 2:                      # 篇题
        lo = hi = (rng[0], rng[1], 0)
    elif len(rng) in (3, 4):               # 单节 / 整章
        lo, hi = (rng[0], rng[1], rng[2] or 1), (rng[0], rng[1], rng[2] or 999)
    elif len(rng) == 6:
        lo, hi = (rng[0], rng[1], rng[2] or 1), (rng[3], rng[4], rng[5] or 999)
    elif len(rng) == 8:
        lo, hi = (rng[0], rng[1], rng[2]), (rng[4], rng[5], rng[6] or 999)
    else:
        return []
    keys = ctx["note_keys"]
    out: List[List[int]] = []
    for i in range(bisect.bisect_left(keys, lo), bisect.bisect_right(keys, hi)):
        b, ch, sec = keys[i]
        out.extend([b, ch, sec, num, 0] for num in ctx["note_nums"][keys[i]])
    return out


def resolve_region(parser, book: int, chapter: int, verse: int, text: str,
                   ctx: Optional[dict] = None, _depth: int = 0) -> List[dict]:
    """解析正版的一个可点区间（或一条串珠原文）。

    与正版一致：区间文本整体是引用串，以该注解/串珠所属的 (书, 章, 节) 为上下文
    独立解析，区间之间互不继承。返回按位置排序、互不重叠的
    [{s, e, r?, x?, n?}]（s/e 为 text 内坐标）。
    """
    if parser is None or not text:
        return []
    bare = text.strip().strip('"').strip()
    m = _BEAD_POINTER_RE.match(bare)
    if m:
        target = (ctx or {}).get("beads", {}).get((book, chapter, int(m.group(1)), m.group(2)))
        if not target or _depth >= 3:
            return []
        sub = resolve_region(parser, book, chapter, verse, target, ctx, _depth + 1)
        merged = _join_items(sub)
        if merged:
            merged.update(s=0, e=len(text))
        return [merged] if merged else []

    ctx_chapter = chapter
    for (ob, oc, ov, prefix), och in _REGION_CHAPTER_OVERRIDES.items():
        if (ob, oc, ov) == (book, chapter, verse) and bare.startswith(prefix):
            ctx_chapter = och
    try:
        result = parser.parse(text, book, ctx_chapter, region=True, ctx_verse=verse)
    except Exception:
        return []
    off = getattr(result, "offset", 0) or 0
    items: List[dict] = []
    for r in result.refs:
        item = {"s": r.lo + off, "e": r.hi + off, "r": _ref_token(parser, r)}
        rng = _range_of(parser, r)
        if rng:
            item["x"] = _encode_ranges([rng])
        items.append(item)
    for n in result.notes:
        targets = _note_targets(parser, n, ctx)
        if targets:
            items.append({"s": n.lo + off, "e": n.hi + off, "n": _encode_ranges(targets)})
    items = [it for it in items if 0 <= it["s"] < it["e"] <= len(text)]
    items.sort(key=lambda it: (it["s"], it["e"]))
    out: List[dict] = []
    for it in items:                       # 前端不渲染重叠区间：重叠的并成一个
        if out and it["s"] < out[-1]["e"]:
            merged = _join_items([out[-1], it])
            merged.update(s=out[-1]["s"], e=max(out[-1]["e"], it["e"]))
            out[-1] = merged
        else:
            out.append(it)
    return out


def _join_items(items: List[dict]) -> dict:
    """把若干区间项的目标合成一项（去重、保持顺序）。"""
    merged: dict = {}
    for key, sep in (("r", ","), ("x", ";"), ("n", ";")):
        parts: List[str] = []
        for it in items:
            for p in str(it.get(key) or "").split(sep):
                if p and p not in parts:
                    parts.append(p)
        if parts:
            merged[key] = sep.join(parts)
    return merged


def _preload_note_refs(
    conn: sqlite3.Connection,
    parser,
    region_ctx: Optional[dict] = None,
) -> Dict[int, List[dict]]:
    """预解析注解内可点的引经区间（正版 footnote_link 表）。

    可点位置完全取自正版：footnote_link 表的 (note_id, start, end) 区间，
    每个区间以注解所属的 (书, 章, 节) 为上下文独立解析——正版区间之外的
    文字一律不可点，一个区间只生成一个可点 span。

    返回 { footnote._id: [ {s,e,r,x,n} ] }：
      s/e = 注文（去首尾空白后）内的字符区间（0-based，end 排他）
      r   = 该区间的引用串（如 "弗1:10"）
      x   = 结构化区间编码（前端检索用）
      n   = 注解指针编码（如「创十九37注2一段」→ "1,19,37,2,1"）
    """
    if parser is None:
        return {}
    try:
        links = conn.execute(
            "SELECT note_id, start, end FROM footnote_link ORDER BY note_id, start"
        ).fetchall()
    except sqlite3.Error:
        links = []
    if not links:
        print("  ⚠ 缺少 footnote_link（正版可点区间），bible-refs.json 降级为仅串珠引用")
        return {}
    if region_ctx is None:
        region_ctx = build_region_context(conn)

    notes = {
        int(nid): (int(b), int(ch), int(sec), str(note or ""))
        for nid, b, ch, sec, note in conn.execute(
            "SELECT _id, book_index, chapter, section, note FROM footnote"
        )
    }
    out: Dict[int, List[dict]] = defaultdict(list)
    for note_id, start, end in links:
        meta = notes.get(int(note_id))
        if meta is None:
            continue
        b, ch, sec, raw = meta
        start, end = int(start), int(end)
        if not (0 <= start < end <= len(raw)):
            continue
        lead = len(raw) - len(raw.lstrip())      # 导出的注文会 strip()
        item = _join_items(resolve_region(parser, b, ch, sec, raw[start:end], region_ctx))
        if item and start >= lead:
            item.update(s=start - lead, e=end - lead)
            out[int(note_id)].append(item)
    return dict(out)


def _parse_text(parser, book: int, chapter: int, text: str):
    """解析一次，供引用串 / 区间 / 注解指针三种产物共用。"""
    if parser is None or not text:
        return None
    try:
        return parser.parse(text, book, chapter)
    except Exception:
        return None


def _ref_token(parser, r) -> str:
    """单条引用 → 前端可直接使用的引用串（与 data-refs 同款语法）。"""
    acr = parser.books.get(r.book, ("", str(r.book), 1))[1]
    p1 = r.part if r.part in ("上", "中", "下") else ""
    p2 = r.part2 if r.part2 in ("上", "中", "下") else ""
    if r.v1 == 0:  # 整章；诗篇篇题（part=标题）只显示标题行
        if r.chapter2:
            acr2 = parser.books[r.book2][1] if r.book2 else acr
            token = f"{acr}{r.chapter}-{acr2}{r.chapter2}"
        elif r.part == "标题":
            token = f"{acr}{r.chapter}:0T"
        else:
            token = f"{acr}{r.chapter}:0"
    elif r.chapter2 or (p1 and r.v2 and r.v2 != r.v1):
        # 跨章节区间 / 起点带半节的区间：书c:v1[半节]-书c2:v2[半节]
        token = (f"{acr}{r.chapter}:{r.v1}{p1}"
                 f"-{acr}{r.chapter2 or r.chapter}:{r.v2}{p2}")
    elif r.v2 and r.v2 != r.v1:
        token = f"{acr}{r.chapter}:{r.v1}-{r.v2}{p2}"
    else:
        token = f"{acr}{r.chapter}:{r.v1}{p1}"
    return token


_REF_UNIT = {"上": 1, "下": 2}   # 与 content.flag 一致；中无数据，按整节处理


def _range_of(parser, r) -> List[int]:
    """单条引用 → 结构化区间（变长编码）。空表示不可用。"""
    if not parser.valid(r):
        return []
    u1 = _REF_UNIT.get(r.part or "", 0)
    u2 = _REF_UNIT.get(r.part2 or "", 0)
    if r.v1 == 0 and r.part == "标题" and not r.chapter2:
        rng = [r.book, r.chapter]       # 仅篇题
    elif r.v1 == 0:                     # 整章 / 章范围（可跨卷）
        b2 = r.book2 or r.book
        c2 = r.chapter2 or r.chapter
        rng = [r.book, r.chapter, 0] if (b2 == r.book and c2 == r.chapter) else \
              [r.book, r.chapter, 0, b2, c2, 0]
    elif r.chapter2:                    # 跨章节区间
        rng = [r.book, r.chapter, r.v1, u1,
               r.book, r.chapter2, r.v2 or 0, u2]
        if not rng[3] and not rng[7]:
            rng = [rng[0], rng[1], rng[2], rng[4], rng[5], rng[6]]
    elif r.v2 and r.v2 != r.v1:         # 同章节区间
        rng = [r.book, r.chapter, r.v1, r.book, r.chapter, r.v2]
        if u1 or u2:
            rng = [r.book, r.chapter, r.v1, u1, r.book, r.chapter, r.v2, u2]
    else:                               # 单节
        rng = [r.book, r.chapter, r.v1, u1] if u1 else [r.book, r.chapter, r.v1]
    if r.v1 and r.v2 and r.v2 < r.v1 and not r.chapter2:
        return []                       # 源区间被截断（如「腓二5～1」）：与权威 App 的 BETWEEN 结果一致为空
    return rng


def _encode_ranges(ranges: List[List[int]]) -> str:
    """把区间数组编码为紧凑字符串："b,c,v;b,c,v1,b2,c2,v2"。"""
    return ";".join(",".join(str(n) for n in rng) for rng in ranges)


def _preload_footnotes(
    conn: sqlite3.Connection,
) -> Tuple[
    Dict[Tuple[int, int, int, int], List[Tuple[int, int]]],
    Dict[VerseKey, Dict[str, str]],
    Dict[VerseKey, Dict[str, int]],
]:
    """预取全部 footnote 数据，返回 (标记映射, 注解内容映射, 注文 _id 映射)。"""
    footnote_by_flag: Dict[Tuple[int, int, int, int], List[Tuple[int, int]]] = defaultdict(list)
    notes_by_base: Dict[VerseKey, Dict[str, str]] = defaultdict(dict)
    noteid_by_base: Dict[VerseKey, Dict[str, int]] = defaultdict(dict)

    rows = conn.execute(
        """
        SELECT _id, book_index, chapter, section, flag, location, seq, note
        FROM footnote
        ORDER BY book_index, chapter, section, flag, seq, location
        """
    ).fetchall()
    for nid, b, ch, sec, flag, loc, seq, note in rows:
        key_flag = (int(b), int(ch), int(sec), int(flag))
        if loc is not None and seq is not None:
            footnote_by_flag[key_flag].append((int(loc), int(seq)))
        if note is not None:
            note_text = str(note).strip()
            if note_text:
                base = VerseKey(int(b), int(ch), int(sec))
                notes_by_base[base][str(seq)] = note_text
                if nid is not None:
                    noteid_by_base[base][str(seq)] = int(nid)

    return footnote_by_flag, notes_by_base, noteid_by_base


def _preload_beads(
    conn: sqlite3.Connection,
    token_map: Dict[str, str],
    do_normalize: bool,
    ref_parser=None,
    region_ctx: Optional[dict] = None,
) -> Tuple[
    Dict[Tuple[int, int, int, int], List[Tuple[int, str]]],
    Dict[VerseKey, Dict[str, str]],
    Dict[VerseKey, Dict[str, Dict[str, object]]],
]:
    """预取全部 bead 数据，返回 (标记映射, 串珠内容映射, 权威引用映射)。

    串珠内容（bead 字段）保持既有归一化行为；
    权威引用映射形如 {base: {seq: {"r": "约1:1", "x": "43,1,1", "n": "43,1,2,1,0"}}}，
    每条串珠原文按正版口径整条解析（resolve_region，与注解可点区间同一入口）。
    """
    bead_by_flag: Dict[Tuple[int, int, int, int], List[Tuple[int, str]]] = defaultdict(list)
    xrefs_by_base: Dict[VerseKey, Dict[str, str]] = defaultdict(dict)
    bead_refs_by_base: Dict[VerseKey, Dict[str, Dict[str, object]]] = defaultdict(dict)
    if ref_parser is not None and region_ctx is None:
        region_ctx = build_region_context(conn)

    rows = conn.execute(
        """
        SELECT book_index, chapter, section, flag, location, seq, bead
        FROM bead
        ORDER BY book_index, chapter, section, flag, seq, location
        """
    ).fetchall()
    for b, ch, sec, flag, loc, seq, bead_text in rows:
        key_flag = (int(b), int(ch), int(sec), int(flag))
        if loc is not None and seq is not None:
            bead_by_flag[key_flag].append((int(loc), str(seq)))
        if bead_text is not None:
            raw = str(bead_text).strip()
            if raw:
                base = VerseKey(int(b), int(ch), int(sec))
                text = normalize_xrefs(raw, token_map) if do_normalize else raw
                xrefs_by_base[base][str(seq)] = text
                entry = _join_items([
                    it for it in resolve_region(ref_parser, int(b), int(ch), int(sec), raw, region_ctx)
                    if it.get("x") or it.get("n")      # 越界/不存在的引用不进串珠列表
                ])
                if entry:
                    bead_refs_by_base[base][str(seq)] = {
                        "r": entry.get("r", ""), "x": entry.get("x", ""), "n": entry.get("n", ""),
                    }

    return bead_by_flag, xrefs_by_base, bead_refs_by_base


def export_json(
    conn: sqlite3.Connection,
    out_dir: Path,
    normalize_xref: bool,
    book_map: Dict[int, str],
    token_map: Dict[str, str],
    footnote_by_flag: Dict,
    notes_by_base: Dict,
    noteid_by_base: Dict,
    bead_by_flag: Dict,
    xrefs_by_base: Dict,
    refs_by_note_id: Dict[int, List[dict]],
    bead_refs_by_base: Dict,
) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)

    # 预取（footnote / bead / refs）由 main 传入（见 _preload_footnotes / _preload_beads / _preload_note_refs）

    # 导出 text
    bible_text: Dict[str, str] = {}
    content_rows = conn.execute(
        """
        SELECT book_index, chapter, section, flag, content
        FROM content
        ORDER BY book_index, chapter, section, flag
        """
    ).fetchall()

    for b, ch, sec, flag, content in content_rows:
        b = int(b)
        ch = int(ch)
        sec = int(sec)
        flag = int(flag)
        verse = str(content or "")

        suffix = ""
        if flag == 1:
            suffix = "上"
        elif flag == 2:
            suffix = "下"
        elif flag == 3:
            suffix = "中"

        book_abbr = book_map.get(b, str(b))
        key = f"{book_abbr}{ch}:{sec}{suffix}"

        # 文本标记只按同 flag 注入，另兼容 flag=0 的公共标记。
        note_rows = list(footnote_by_flag.get((b, ch, sec, flag), []))
        if flag != 0:
            note_rows.extend(footnote_by_flag.get((b, ch, sec, 0), []))

        bead_rows2 = list(bead_by_flag.get((b, ch, sec, flag), []))
        if flag != 0:
            bead_rows2.extend(bead_by_flag.get((b, ch, sec, 0), []))

        bible_text[key] = apply_markers(verse, note_rows, bead_rows2)

    # 导出 notes/xrefs：统一使用 base key（不带 上/下）
    bible_notes: Dict[str, Dict[str, str]] = {}
    for base, seq_map in notes_by_base.items():
        if not seq_map:
            continue
        book_abbr = book_map.get(base.book_index, str(base.book_index))
        key = f"{book_abbr}{base.chapter}:{base.section}"
        sorted_items = sorted(seq_map.items(), key=lambda kv: int(kv[0]))
        bible_notes[key] = [v for _, v in sorted_items]

    bible_xrefs: Dict[str, Dict[str, str]] = {}
    for base, seq_map in xrefs_by_base.items():
        if not seq_map:
            continue
        book_abbr = book_map.get(base.book_index, str(base.book_index))
        key = f"{book_abbr}{base.chapter}:{base.section}"
        sorted_items = sorted(seq_map.items(), key=lambda kv: kv[0])
        bible_xrefs[key] = {k: v for k, v in sorted_items}

    # 导出 refs：注解/串珠预解析引用（对齐 bible 项目分片提取结构）
    #   noteRefs[key][seq]    = [{s,e,r,x,n}]（注解内可点区间，来自正版 footnote_link；
    #                            x/n 值内嵌在区间项里，前端 renderNoteWithSpans 直接消费）
    #   xrefRefs/xrefRanges/xrefPointers[key][letter] = 串珠权威引用（r / x / n）
    #   bookIndex = {书卷缩写: book_index}
    book_index_map: Dict[str, int] = {acr: bi for bi, acr in book_map.items()}

    # note_id → (base, seq) 反查（noteid_by_base: {VerseKey: {seq: _id}}）
    id_to_where: Dict[int, Tuple[VerseKey, str]] = {}
    for base, seq_map in noteid_by_base.items():
        for seq, nid in seq_map.items():
            id_to_where[int(nid)] = (base, str(seq))

    note_refs: Dict[str, Dict[str, List[dict]]] = {}
    for note_id, items in refs_by_note_id.items():
        where = id_to_where.get(int(note_id))
        if not where:
            continue
        base, seq = where
        key = f"{book_map.get(base.book_index, str(base.book_index))}{base.chapter}:{base.section}"
        bucket = note_refs.setdefault(key, {})
        if seq in bucket:
            # 同 (节, seq) 多行 footnote：合并区间后重排（同 note 的区间互不重叠，跨行按 s 排序即可）
            bucket[seq] = sorted(bucket[seq] + items, key=lambda it: (it.get("s", 0), it.get("e", 0)))
        else:
            bucket[seq] = items

    xref_refs: Dict[str, Dict[str, str]] = {}
    xref_ranges: Dict[str, Dict[str, str]] = {}
    xref_pointers: Dict[str, Dict[str, str]] = {}
    for base, seq_map in bead_refs_by_base.items():
        if not seq_map:
            continue
        key = f"{book_map.get(base.book_index, str(base.book_index))}{base.chapter}:{base.section}"
        for seq, entry in seq_map.items():
            if entry.get("r"):
                xref_refs.setdefault(key, {})[seq] = str(entry["r"])
            if entry.get("x"):
                xref_ranges.setdefault(key, {})[seq] = str(entry["x"])
            if entry.get("n"):
                xref_pointers.setdefault(key, {})[seq] = str(entry["n"])

    bible_refs: Dict[str, dict] = {
        "noteRefs": note_refs,
        "xrefRefs": xref_refs,
        "xrefRanges": xref_ranges,
        "xrefPointers": xref_pointers,
        "bookIndex": book_index_map,
    }

    p_text = out_dir / "bible-text.json"
    p_notes = out_dir / "bible-notes.json"
    p_xrefs = out_dir / "bible-xrefs.json"
    p_refs = out_dir / "bible-refs.json"

    p_text.write_text(json.dumps(bible_text, ensure_ascii=False, indent=2), encoding="utf-8")
    p_notes.write_text(json.dumps(bible_notes, ensure_ascii=False, indent=2), encoding="utf-8")
    p_xrefs.write_text(json.dumps(bible_xrefs, ensure_ascii=False, indent=2), encoding="utf-8")
    p_refs.write_text(json.dumps(bible_refs, ensure_ascii=False, indent=2), encoding="utf-8")

    def _mb(p: Path) -> float:
        return p.stat().st_size / 1024.0 / 1024.0

    print(f"导出完成：{out_dir}")
    print(f"  bible-text.json   : {len(bible_text)} 节, {_mb(p_text):.2f} MB")
    print(f"  bible-notes.json  : {len(bible_notes)} 节, {_mb(p_notes):.2f} MB")
    print(f"  bible-xrefs.json  : {len(bible_xrefs)} 节, {_mb(p_xrefs):.2f} MB")
    print(f"  bible-refs.json   : 注解区间 {sum(len(v) for v in note_refs.values())} 条 / "
          f"串珠引用 {sum(len(v) for v in xref_refs.values())} 条, {_mb(p_refs):.2f} MB")


def export_en_text(out_dir: Path, book_map: Dict[int, str]) -> None:
    """从 en_rcv.db 导出英文恢复本经文，键空间与 bible-text.json 完全一致
    （中文书卷缩写+章:节），供前端英文模式下弹窗经文显示英文：

    - bible-text-en.json : { "创1:1": "In the beginning God created ...", ... }
    - bible-books-en.json: { "创": "Gen", "出": "Ex", ... }（中文缩写→英文缩写，
      弹窗引用标签「创1:1」→「Gen 1:1」）

    en_rcv.db 只有经文（无注解/串珠/半节 flag），半节键（创1:1上）在英文
    数据中不存在，前端查不到时自动回退中文文本。缺库时打印并跳过。
    """
    en_db = HERE / "resource" / "bible-db" / "en_rcv.db"
    if not en_db.exists():
        print("  ⚠ en_rcv.db 不存在，跳过英文经文导出")
        return

    conn = sqlite3.connect(str(en_db))
    try:
        # main 表：id（书号 1-66）→ engs（英文缩写 Gen/Ex/John…）
        engs_by_idx: Dict[int, str] = {}
        for row_id, engs in conn.execute("SELECT id, engs FROM main ORDER BY id"):
            engs_by_idx[int(row_id)] = str(engs or "").strip()

        if not engs_by_idx:
            print("  ⚠ en_rcv.db main 表为空，跳过英文经文导出")
            return

        # 反查：engs → 书号
        idx_by_engs = {e: bi for bi, e in engs_by_idx.items()}

        # 英文经文：engs+chap+sec → 中文缩写键
        bible_text_en: Dict[str, str] = {}
        for engs, chap, sec, txt in conn.execute(
            "SELECT engs, chap, sec, txt FROM rcv_verse_eng ORDER BY engs, chap, sec"
        ):
            book_idx = idx_by_engs.get(str(engs or "").strip())
            if book_idx is None:
                continue
            abbr = book_map.get(book_idx)
            if not abbr:
                continue
            key = f"{abbr}{int(chap)}:{int(sec)}"
            bible_text_en[key] = str(txt or "")
    finally:
        conn.close()

    # 中文缩写 → 英文缩写（供前端标签替换）
    books_en: Dict[str, str] = {}
    for bi, abbr in book_map.items():
        e = engs_by_idx.get(bi)
        if e:
            books_en[abbr] = e

    p_text_en = out_dir / "bible-text-en.json"
    p_books_en = out_dir / "bible-books-en.json"
    p_text_en.write_text(json.dumps(bible_text_en, ensure_ascii=False, indent=2), encoding="utf-8")
    p_books_en.write_text(json.dumps(books_en, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"  bible-text-en.json : {len(bible_text_en)} 节, {p_text_en.stat().st_size / 1024 / 1024:.2f} MB")
    print(f"  bible-books-en.json: {len(books_en)} 卷")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="从 SQL 数据导出圣经 JSON")
    p.add_argument("--sql-dump", type=Path, default=DEFAULT_SQL_DUMP, help="可选：SQL dump 路径")
    p.add_argument("--sqlite-db", type=Path, default=None, help="直接读取 sqlite db 文件；提供时优先于 --sql-dump")
    p.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR, help="输出目录（默认 output/data-sql）")
    p.add_argument("--normalize-xrefs", action="store_true", help="启用串珠文本归一（启发式）")
    return p.parse_args()


def main() -> None:
    args = parse_args()
    sqlite_db = args.sqlite_db
    if sqlite_db is None:
        sqlite_db = resolve_default_sqlite_db()

    if sqlite_db is not None:
        print(f"数据源：SQLite DB -> {sqlite_db}")
    else:
        print(f"数据源：SQL dump -> {args.sql_dump}")

    conn = open_db(args.sql_dump, sqlite_db)
    try:
        book_map = load_book_acronym_map(conn)
        token_map = build_book_token_map(book_map)

        print("预加载数据...")
        footnote_by_flag, notes_by_base, noteid_by_base = _preload_footnotes(conn)

        # 预解析注解内可点区间（正版 footnote_link；缺表/缺解析器时降级为空）
        ref_parser = None
        region_ctx = None
        refs_by_note_id: Dict[int, List[dict]] = {}
        try:
            from ref_link_parser import RefParser  # 同目录模块（复制自 bible 项目）
            ref_parser = RefParser.from_project_db(str(sqlite_db))
            region_ctx = build_region_context(conn)
            refs_by_note_id = _preload_note_refs(conn, ref_parser, region_ctx)
            total_refs = sum(len(v) for v in refs_by_note_id.values())
            print(f"  注解引经区间：{total_refs} 个（{len(refs_by_note_id)} 条注）")
        except Exception as exc:  # 解析器或表缺失都不应阻断导出
            print(f"  注解引经区间：跳过（{exc}）")

        bead_by_flag, xrefs_by_base, bead_refs_by_base = _preload_beads(
            conn, token_map, args.normalize_xrefs, ref_parser, region_ctx,
        )
        if bead_refs_by_base:
            total = sum(len(v) for v in bead_refs_by_base.values())
            print(f"  串珠权威引用：{total} 条")

        export_json(
            conn, args.out_dir,
            normalize_xref=args.normalize_xrefs,
            book_map=book_map,
            token_map=token_map,
            footnote_by_flag=footnote_by_flag,
            notes_by_base=notes_by_base,
            noteid_by_base=noteid_by_base,
            bead_by_flag=bead_by_flag,
            xrefs_by_base=xrefs_by_base,
            refs_by_note_id=refs_by_note_id,
            bead_refs_by_base=bead_refs_by_base,
        )

        # 英文恢复本经文（en_rcv.db；缺库静默跳过，前端英文模式自动回退中文）
        export_en_text(args.out_dir, book_map)
    finally:
        conn.close()


if __name__ == "__main__":
    main()
