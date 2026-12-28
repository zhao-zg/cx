#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""简化版 Notion 训练资源下载器，可选通过 Playwright 获取 token_v2。"""

import hashlib
import os
import re
import shutil
import sys
import time
import zipfile
from argparse import ArgumentParser
from json import dumps, loads
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple
from urllib.parse import quote, urlparse

import requests

NOTION_CHUNK_URL = "https://www.notion.so/api/v3/loadPageChunk"
NOTION_QUERY_URL = "https://www.notion.so/api/v3/queryCollection"
NOTION_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Content-Type': 'application/json',
    'Notion-Version': '2022-06-28'
}
SIGNED_URL_ENDPOINT = "https://www.notion.so/api/v3/getSignedUrls"
SIGNED_FILE_URLS_ENDPOINT = "https://www.notion.so/api/v3/getSignedFileUrls"
NOTION_S3_BASE = "https://prod-files-secure.s3.us-west-2.amazonaws.com"
DOWNLOAD_HEADERS = {
    'Content-Type': 'application/json',
    'Notion-Version': '2022-06-28'
}
BASE_URL = "https://mygoodland.notion.site/b1935b21f2874bc4a928cae9385f717d"
# 负担应用：每篇下的子页面「负担应用」，单独抓取到 resource/{训练}/training-burden.json
BURDEN_FILE_NAME = 'training-burden.json'
BURDEN_PAGE_KEYWORD = '负担'
NOTION_PAGE_BASE_URL = 'https://mygoodland.notion.site/'
TARGET_EXTENSIONS = ('.doc', '.docx')
PDB_EXTENSIONS = ('.pdb', '.pdb.zip')
ZIP_EXTENSIONS = ('.zip',)
EPUB_EXTENSIONS = ('.epub',)
# 需要从 zip 内提取的目标扩展名
ZIP_TARGET_EXTENSIONS = TARGET_EXTENSIONS + PDB_EXTENSIONS + EPUB_EXTENSIONS + ('.txt',)
ALL_EXTENSIONS = TARGET_EXTENSIONS + PDB_EXTENSIONS + ZIP_EXTENSIONS + EPUB_EXTENSIONS
MIN_TRAINING_YEAR = 2025
MIN_TRAINING_MONTH = 4
# 新增媒体类型（2026-05 起部分训练把资源挂在 collection_view 数据库行里）
# 下载后直接落在批次目录（resource/{folder}/）保持 Notion 原文件名
MEDIA_EXTENSIONS = ('.pptx', '.ppt', '.mp4', '.mp3', '.png', '.jpg', '.jpeg', '.webp', '.pdf', '.docx', '.doc')
# 新增 doc_type 集合（与 documents/aggregated 初始化、type_labels、--only 帮助文本保持同步）
MEDIA_DOC_TYPES = ('ppt', 'pdf', 'video', 'audio', 'image', 'doc')
# 自动下载默认排除站点生成不消费的资源类型（不入库；用户显式 --only 指定时仍可下载）：
# 音视频体积大；ppt/pdf/图片/collection 行 Word 仅作原文素材，生成器不读取，
# 且 collection 行 Word 与既有文档同名时（如 经文.docx）会覆盖批次目录中的标准文档
DEFAULT_EXCLUDED_DOC_TYPES = ('video', 'audio', 'ppt', 'pdf', 'image', 'doc')
# 已存在且超过该大小的文件跳过重复下载 MD5 校验（避免每次全量重下大文件）
MAX_MD5_RECHECK_BYTES = 2 * 1024 * 1024
# 子页下钻请求间隔（秒）；429 由 load_page_blocks 指数退避兜底
DRILL_DELAY_SECONDS = 0.2
# 页面水合/点击下载超时（毫秒）
INTERACTIVE_WAIT_TIMEOUT_S = 30
DOWNLOAD_START_TIMEOUT_MS = 12000
CLICK_TIMEOUT_MS = 5000
NOTION_TOKEN = os.getenv('NOTION_TOKEN', 'v03%3AeyJhbGciOiJkaXIiLCJraWQiOiJwcm9kdWN0aW9uOnRva2VuLXYzOjIwMjQtMTEtMDciLCJlbmMiOiJBMjU2Q0JDLUhTNTEyIn0..ST-Isd0_hRgIVz7FFliobA.gJdJhpEgvTHQWQlAsMENC6E1LAB46Y94LlziqE6Z6II-KTUv8X2ywrq_7hioHPSXzDFLGje9Uggd3jl5MfOUho8C8O8IiscKqogJJZQICwypZXQs3Yuev7J_5ta95u43Plfqsnp6NNaNKh2UeFNsO32ep3mCSOglmnSMb94yRaI6xhTnyRZq9V7RTPGrVaPNbpaIr3fRJtH3NQ5eFTyDgrg7hTBX6Lpcn5hv3R7ECan8SSn1ZSHRFoXNpxYNXKx56RWF-BxdpwAz0bITzdCBJJXn54AmbaQqP_YJh1i7sPFJIcGX_9Hq_cRDR74fbjKh3GKHO14ZpOQVE41WpwMMVhMt-HDvwJUwRadBYRTHdTE.4GPzA8xpek2Et5k0lTbQyFJdszLayX0L5pVKDlsRzVw')
SIGNED_URL_CACHE: Dict[str, str] = {}
SIGNED_FILE_URL_CACHE: Dict[str, str] = {}

# ── 块类型常量（process_resource_page / scan_page_for_pdb 共用）─────────────
# Notion API: header(h1), sub_header(h2), sub_sub_header(h3) — legacy
# Notion API: header_1~header_6 — newer pages
# Notion DOM: notion-header_4-block → API type "header_4" (renders as h5)
HEADING_TYPES = frozenset({
    'header', 'sub_header', 'sub_sub_header',
    'sub_sub_sub_header',  # h4 (legacy)
    'header_1', 'header_2', 'header_3',
    'header_4', 'header_5', 'header_6',
})
# 可能包裹文件的容器类型
CONTAINER_TYPES = frozenset({'bulleted_list', 'numbered_list', 'toggle', 'toggle_heading'})


def is_collapsible_heading(btype: Optional[str], value: Dict[str, Any]) -> bool:
    """判断是否为折叠标题（toggle heading）。

    Notion 折叠标题的 API type 仍是 sub_sub_header / header_N 等普通 heading，
    但带 content 子块（网页渲染为可折叠分区）。2026-06 起训练资源（打包 zip）
    挂在折叠标题下，不递归 content 子块会整批漏扫。
    普通标题不带 content，此判据安全。
    """
    return btype in HEADING_TYPES and bool(value.get('content'))

try:
    from playwright.sync_api import Error, sync_playwright
    PLAYWRIGHT_AVAILABLE = True
except ImportError:  # pragma: no cover
    PLAYWRIGHT_AVAILABLE = False
    sync_playwright = None  # type: ignore
    Error = RuntimeError


def create_session() -> requests.Session:
    session = requests.Session()
    session.headers.update(NOTION_HEADERS)
    if NOTION_TOKEN:
        session.cookies.set('token_v2', NOTION_TOKEN, domain='.notion.so')
        session.cookies.set('token_v2', NOTION_TOKEN, domain='mygoodland.notion.site')
    return session


def extract_page_id(url: str) -> Optional[str]:
    parsed = urlparse(url)
    path = parsed.path.strip('/')
    if not path:
        return None

    candidate = path.split('-')[-1].split('?')[0].split('#')[0].lower()
    if len(candidate) == 32:
        return f"{candidate[0:8]}-{candidate[8:12]}-{candidate[12:16]}-{candidate[16:20]}-{candidate[20:32]}"
    if re.match(r'^[0-9a-f-]{36}$', candidate):
        return candidate
    return None


def load_page_blocks(session: requests.Session, page_id: str) -> Dict[str, Any]:
    """加载页面的所有 blocks（支持分页，不限数量）。

    429 限流退避：Notion loadPageChunk 在密集请求（如逐行子页下钻）时
    容易触发 429。优先遵循 Retry-After 响应头；无该头时按 2/4/8/16/32 秒
    指数退避，最多重试 5 次，仍失败则抛出原异常。
    """
    result: Dict[str, Any] = {}
    cursor: Dict[str, Any] = {"stack": []}
    chunk_num = 0
    backoff = 0
    while True:
        payload = {
            "pageId": page_id,
            "chunkNumber": chunk_num,
            "limit": 100,
            "cursor": cursor,
            "verticalColumns": False
        }
        while True:
            try:
                response = session.post(NOTION_CHUNK_URL, json=payload, timeout=30)
                response.raise_for_status()
                break
            except requests.HTTPError as err:
                status = err.response.status_code if err.response is not None else 0
                if status != 429 or backoff >= 5:
                    raise
                retry_after = (err.response.headers.get('Retry-After') or '').strip()
                if retry_after.replace('.', '', 1).isdigit():
                    wait = min(float(retry_after) + 1.0, 120.0)
                else:
                    wait = float(2 ** (backoff + 1))
                print(f"      [限流] 429，等待 {wait:.0f}s 后重试 (第 {backoff + 1}/5 次)")
                time.sleep(wait)
                backoff += 1
        backoff = 0
        data = response.json()
        raw_blocks = data.get('recordMap', {}).get('block', {})
        # API wraps block data as {spaceId: ..., value: {value: {actual_data}}}
        # Normalize to the expected {value: {actual_data}} flat structure
        for bid, b in raw_blocks.items():
            inner = b.get('value', {})
            if isinstance(inner, dict) and 'value' in inner:
                result[bid] = {'value': inner['value']}
            else:
                result[bid] = b
        # Check if there are more chunks
        cursor = data.get('cursor', {})
        if not cursor or not cursor.get('stack'):
            break
        chunk_num += 1
        if chunk_num > 50:  # Safety limit
            break
    return result


def get_children(blocks: Dict[str, Any], block_id: str) -> Iterable[str]:
    return blocks.get(block_id, {}).get('value', {}).get('content') or []


def get_block_title(block: Dict[str, Any]) -> str:
    value = block.get('value', {})
    title_props = value.get('properties', {}).get('title') or []
    return ''.join(part[0] for part in title_props if part and part[0])


def training_in_range(title: str) -> bool:
    match = re.search(r"(\d{4})-(\d{2})", title)
    if not match:
        return False
    year = int(match.group(1))
    month = int(match.group(2))
    return year > MIN_TRAINING_YEAR or (year == MIN_TRAINING_YEAR and month >= MIN_TRAINING_MONTH)


def find_year_links(session: requests.Session, page_id: str) -> List[Dict[str, str]]:
    blocks = load_page_blocks(session, page_id)
    year_links = []
    for child_id in get_children(blocks, page_id):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'page':
            continue
        title = get_block_title(block)
        if re.search(r'\d{4}年?$', title):
            year_links.append({'id': child_id, 'title': title})
    return year_links


def find_training_links_in_year(session: requests.Session, year_info: Dict[str, str], include_all: bool = False) -> List[Dict[str, str]]:
    blocks = load_page_blocks(session, year_info['id'])
    trainings = []
    for child_id in get_children(blocks, year_info['id']):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'page':
            continue
        title = get_block_title(block)
        if include_all or training_in_range(title):
            trainings.append({'id': child_id, 'title': title})
    return trainings


def find_resource_pages(session: requests.Session, training: Dict[str, str]) -> List[Dict[str, str]]:
    blocks = load_page_blocks(session, training['id'])
    resource_pages = []
    for child_id in get_children(blocks, training['id']):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'page':
            continue
        title = get_block_title(block)
        if '资源' in title:
            resource_pages.append({'id': child_id, 'title': title})
    return resource_pages


def query_collection_rows(session: requests.Session, collection_id: str, cv_block_id: str,
                          space_id: str, limit: int = 100) -> List[Dict[str, Any]]:
    """查询 collection_view 数据库的所有行。

    载荷与 recordMap 双层解包参照 load_page_blocks（95-100 行）——
    queryCollection 的 recordMap 同样是 {spaceId: ..., value: {value: {...}}} 套壳。
    """
    payload = {
        "source": {"type": "collection", "id": collection_id, "spaceId": space_id},
        "collectionView": {"id": cv_block_id, "spaceId": space_id},
        "loader": {"type": "reducer",
                   "reducers": {"collection_group_results": {"type": "results", "limit": limit}},
                   "searchQuery": "", "userTimeZone": "Asia/Shanghai"},
    }
    try:
        response = session.post(NOTION_QUERY_URL, json=payload, timeout=30)
        response.raise_for_status()
    except Exception as e:
        print(f"      queryCollection 请求失败: {e}")
        return []
    data = response.json()
    raw_blocks = data.get('recordMap', {}).get('block', {})
    rows: Dict[str, Any] = {}
    for rid, rb in raw_blocks.items():
        inner = rb.get('value', {})
        if isinstance(inner, dict) and 'value' in inner:
            rows[rid] = {'value': inner['value']}
        else:
            rows[rid] = rb
    row_ids = (data.get('result', {}).get('reducerResults', {})
               .get('collection_group_results', {}).get('blockIds') or [])
    return [rows[rid] for rid in row_ids if rid in rows]


def find_collection_view(session: requests.Session, page_id: str) -> Optional[Dict[str, str]]:
    """在页面直接子块中查找 collection_view 块，返回其 collection_id / 块 id / space_id。

    space_id 从页面块本身取（probe10b 验证可行）。
    """
    blocks = load_page_blocks(session, page_id)
    page_block = blocks.get(page_id, {}).get('value', {})
    space_id = page_block.get('space_id') or ''
    for child_id in get_children(blocks, page_id):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'collection_view':
            continue
        collection_id = block.get('value', {}).get('collection_id')
        if collection_id:
            return {'id': child_id, 'collection_id': collection_id, 'space_id': space_id}
    return None


def filter_rows_by_title(rows: List[Dict[str, Any]], keyword: Optional[str]) -> List[Dict[str, Any]]:
    """按标题子串过滤 collection 行（--only-row 参数用）。

    keyword 为空（None/''）时不过滤，原样返回全部行。
    """
    if not keyword:
        return rows
    return [row for row in rows if keyword in get_row_title(row)]


def get_row_title(block: Dict[str, Any]) -> str:
    """collection 行标题在 name 属性（非 title），取不到再回退 title。"""
    props = block.get('value', {}).get('properties', {}) or {}
    name = props.get('name') or props.get('title') or []
    return ''.join(part[0] for part in name if part and part[0])


def find_all_child_pages(session: requests.Session, parent_id: str) -> List[Dict[str, str]]:
    """查找父页面下的所有子页面（不限标题）。"""
    blocks = load_page_blocks(session, parent_id)
    pages = []
    for child_id in get_children(blocks, parent_id):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'page':
            continue
        title = get_block_title(block)
        pages.append({'id': child_id, 'title': title or '(untitled)'})
    return pages


# ── 负担应用（单独抓取）───────────────────────────────────────────────────

_CN_DIGIT = {'〇': 0, '零': 0, '一': 1, '二': 2, '三': 3, '四': 4,
             '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}
_CHAPTER_TITLE_RE = re.compile(r'^\s*第\s*(?P<num>\d+|[〇零一二三四五六七八九十百]+)\s*篇')
_BURDEN_HEADING_PATTERNS = (
    (1, re.compile(r'^[一二三四五六七八九十百]+[、.．]')),
    (2, re.compile(r'^\d{1,2}[、.．)）]')),
    (2, re.compile(r'^[（(][一二三四五六七八九十百]+[）)]')),
    (3, re.compile(r'^[（(]\d{1,2}[）)]')),
    (3, re.compile(r'^[a-zA-Z][、.．)）]')),
)
_BURDEN_MARK_CODES = {'b': 'b', 'i': 'i', 's': 's', '_': 'u'}
_BURDEN_COLOR_NAME_RE = re.compile(r'^[a-z_]+$')


def _cn_number_to_int(text: str) -> Optional[int]:
    """中文/阿拉伯数字序号 → int（仅支持 0-999 的常见写法，如 九、十二、二十）。"""
    text = (text or '').strip()
    if not text:
        return None
    if text.isdigit():
        return int(text)
    if text == '十':
        return 10
    if '百' in text:
        left, _, right = text.partition('百')
        hundreds = _cn_number_to_int(left) if left else 1
        rest = _cn_number_to_int(right) if right else 0
        if hundreds is None or rest is None:
            return None
        return hundreds * 100 + rest
    if '十' in text:
        left, _, right = text.partition('十')
        tens = _cn_number_to_int(left) if left else 1
        ones = _cn_number_to_int(right) if right else 0
        if tens is None or ones is None:
            return None
        return tens * 10 + ones
    value = 0
    for ch in text:
        if ch not in _CN_DIGIT:
            return None
        value = value * 10 + _CN_DIGIT[ch]
    return value


def _normalize_burden_text(text: str) -> str:
    """归一化 block 文本：不换行空格/全角空格转普通空格，多空白合并。"""
    text = (text or '').replace('\u00a0', ' ').replace('\u3000', ' ')
    return re.sub(r'\s+', ' ', text).strip()


def _normalize_burden_marks(raw_marks) -> List[str]:
    """Notion marks → 紧凑 token：b 粗体 / i 斜体 / s 删除线 / u 下划线 /
    color:<color> 字体颜色 / bg:<color> 背景色 / code 行内代码。

    Notion loadPageChunk 的 marks 形如 [['b'], ['h', 'teal'], ['_']]；
    经原页面核实，`h` 非 `_background` 值对应文字颜色（文字变色、无背景），
    `h` 为 `<color>_background` 时对应背景色；`c` 带颜色同字体色、无值视为行内代码。
    链接（a）只保留文字，未知标记忽略。
    """
    if not isinstance(raw_marks, (list, tuple)):
        return []
    tokens: List[str] = []
    for mark in raw_marks:
        code, value = '', None
        if isinstance(mark, str):
            code = mark
        elif isinstance(mark, (list, tuple)) and mark:
            code = mark[0]
            if len(mark) > 1:
                value = mark[1]
        if code in _BURDEN_MARK_CODES:
            token = _BURDEN_MARK_CODES[code]
        elif code in ('h', 'c'):
            if code == 'c' and not value:
                token = 'code'
            else:
                raw_color = str(value or 'default').strip().lower()
                is_bg = raw_color.endswith('_background')
                base = (raw_color[:-len('_background')] if is_bg else raw_color) or 'default'
                if not _BURDEN_COLOR_NAME_RE.match(base):
                    continue
                token = f'bg:{base}' if is_bg else f'color:{base}'
        elif code in ('code', 'pre'):
            token = 'code'
        else:
            continue
        if token not in tokens:
            tokens.append(token)
    return tokens


def _extract_burden_runs(block: Dict[str, Any]) -> List[Dict[str, Any]]:
    """提取 block 的富文本片段并归一化空白，保留重点标记（加粗/下划线/字体颜色等）。

    返回 [{'text': '...', 'marks': ['b', 'color:teal']}]；相邻同 marks 片段合并。
    """
    props = (block.get('value', {}) or {}).get('properties', {}) or {}
    raw_runs: List[Dict[str, Any]] = []
    for part in props.get('title') or []:
        if not part:
            continue
        if isinstance(part, (list, tuple)):
            text = part[0]
            marks = _normalize_burden_marks(part[1] if len(part) > 1 else [])
        else:
            text = part
            marks = []
        if text is None or text == '':
            continue
        raw_runs.append({'text': str(text), 'marks': marks})
    cleaned: List[Dict[str, Any]] = []
    for run in raw_runs:
        t = run['text'].replace('\u00a0', ' ').replace('\u3000', ' ')
        t = re.sub(r'[ \t\r\n]+', ' ', t)
        if not t:
            continue
        if cleaned and cleaned[-1]['text'].endswith(' ') and t.startswith(' '):
            t = t.lstrip(' ')
            if not t:
                continue
        cleaned.append({'text': t, 'marks': run['marks']})
    while cleaned and not cleaned[0]['text'].strip():
        cleaned.pop(0)
    if cleaned:
        cleaned[0]['text'] = cleaned[0]['text'].lstrip()
    while cleaned and not cleaned[-1]['text'].strip():
        cleaned.pop()
    if cleaned:
        cleaned[-1]['text'] = cleaned[-1]['text'].rstrip()
    merged: List[Dict[str, Any]] = []
    for run in cleaned:
        if merged and merged[-1]['marks'] == run['marks']:
            merged[-1]['text'] += run['text']
        else:
            merged.append({'text': run['text'], 'marks': list(run['marks'])})
    return merged


def parse_chapter_number(title: str) -> Optional[int]:
    """从「第一篇 …」「第01篇 …」解析篇号；非篇标题返回 None。"""
    match = _CHAPTER_TITLE_RE.match(title or '')
    if not match:
        return None
    return _cn_number_to_int(match.group('num'))


def strip_chapter_prefix(title: str) -> str:
    """去掉篇标题的「第N篇」前缀，返回正题。"""
    text = _normalize_burden_text(title)
    match = _CHAPTER_TITLE_RE.match(text)
    if match:
        text = text[match.end():]
    return text.strip()


def find_chapter_pages(session: requests.Session, training: Dict[str, str]) -> List[Dict[str, Any]]:
    """查找训练下的所有「第N篇」页面（直接子页面或 collection_view 数据库行），按篇号排序。

    两种 Notion 结构都支持：
      - 2026-01/03/04 等：篇页面直接挂在训练页下（page 子块）
      - 2026-05/06 等：篇是训练页 collection_view 数据库的行（page 块）
    """
    blocks = load_page_blocks(session, training['id'])
    pages: List[Dict[str, Any]] = []
    for child_id in get_children(blocks, training['id']):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'page':
            continue
        title = get_block_title(block)
        number = parse_chapter_number(title)
        if number is not None:
            pages.append({'id': child_id, 'title': title, 'number': number})
    if not pages:
        cv = find_collection_view(session, training['id'])
        if cv:
            rows = query_collection_rows(session, cv['collection_id'], cv['id'], cv['space_id'])
            for row in rows:
                title = get_row_title(row)
                number = parse_chapter_number(title)
                row_id = row.get('value', {}).get('id')
                if number is not None and row_id:
                    pages.append({'id': row_id, 'title': title, 'number': number})
    pages.sort(key=lambda item: (item['number'] is None, item['number']))
    return pages


def find_burden_child_page(session: requests.Session,
                           chapter_page: Dict[str, Any]) -> Optional[Dict[str, str]]:
    """在篇页面下查找「负担应用」子页面（标题含「负担」）。"""
    blocks = load_page_blocks(session, chapter_page['id'])
    for child_id in get_children(blocks, chapter_page['id']):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'page':
            continue
        title = get_block_title(block).strip()
        if BURDEN_PAGE_KEYWORD in title:
            return {'id': child_id, 'title': title}
    return None


def _classify_burden_block(block_type: str, text: str) -> Dict[str, Any]:
    """把负担应用的一个 block 归类为标题（带层级）或正文段落。

    Notion 中各篇「负担应用」的 block 样式不统一（有的全用 sub_sub_header，
    有的全用 header_4，有的用 header + sub_header），不能只信 block 类型；
    优先按文本序号（一、 / 1、 / （一） / （1） / a.）判标题，其次对短行
    标题样式块判小标题，其余为正文。
    """
    for level, pattern in _BURDEN_HEADING_PATTERNS:
        if pattern.match(text):
            return {'type': 'heading', 'level': level, 'text': text}
    if block_type in HEADING_TYPES:
        if len(text) <= 36 and not re.search(r'[。！？!?]', text):
            level = 1 if block_type in ('header', 'header_1') else 2
            return {'type': 'heading', 'level': level, 'text': text}
    return {'type': 'paragraph', 'text': text}


def parse_burden_page(blocks: Dict[str, Any], page_id: str) -> List[Dict[str, Any]]:
    """解析「负担应用」页面 blocks → 标题/正文段落（保留重点标记 runs）。

    每项形如 {'type':'heading','level':N,'text':...} 或 {'type':'paragraph','text':...}；
    若原始内容带格式（加粗/下划线/高亮/颜色等）则额外带 'runs' 富文本片段。
    跳过篇题行（第N篇 …）和「负担应用：」标签；容器块递归展开。
    """
    items: List[Tuple[str, str, List[Dict[str, Any]]]] = []
    seen_title = False

    def walk(block_id: str, depth: int = 0) -> None:
        nonlocal seen_title
        if depth > 10:
            return
        block = blocks.get(block_id)
        if not block:
            return
        value = block.get('value', {}) or {}
        block_type = value.get('type')
        if block_type == 'page':
            return
        runs = _extract_burden_runs(block)
        text = ''.join(run['text'] for run in runs)
        if text:
            if not seen_title and _CHAPTER_TITLE_RE.match(text):
                seen_title = True
            elif re.fullmatch(r'负担应用[：:]?', text):
                pass
            elif not re.fullmatch(r'[\s：:，,。.、；;·\-—…]*', text):
                items.append((block_type, text, runs))
        for child_id in value.get('content') or []:
            walk(child_id, depth + 1)

    for child_id in get_children(blocks, page_id):
        walk(child_id)
    result: List[Dict[str, Any]] = []
    for block_type, text, runs in items:
        item = _classify_burden_block(block_type, text)
        if any(run['marks'] for run in runs):
            item['runs'] = runs
        result.append(item)
    return result


def build_training_burden(session: requests.Session, training: Dict[str, str]) -> Optional[Dict[str, Any]]:
    """抓取一个训练下各篇的「负担应用」内容；无任何结果时返回 None。"""
    chapters = find_chapter_pages(session, training)
    if not chapters:
        return None
    out_chapters: List[Dict[str, Any]] = []
    for chapter in chapters:
        time.sleep(DRILL_DELAY_SECONDS)
        burden_page = find_burden_child_page(session, chapter)
        if not burden_page:
            continue
        time.sleep(DRILL_DELAY_SECONDS)
        blocks = load_page_blocks(session, burden_page['id'])
        parsed = parse_burden_page(blocks, burden_page['id'])
        if not parsed:
            continue
        page_id = burden_page['id']
        out_chapters.append({
            'number': chapter['number'],
            'title': strip_chapter_prefix(chapter['title']),
            'page_id': page_id,
            'page_url': NOTION_PAGE_BASE_URL + page_id.replace('-', ''),
            'blocks': parsed,
        })
    if not out_chapters:
        return None
    return {'chapters': out_chapters}


def sync_training_burden(session: requests.Session, training: Dict[str, str], folder_name: str,
                         dry_run: bool = False) -> Optional[Dict[str, Any]]:
    """抓取并写入 resource/{folder_name}/training-burden.json（内容未变化不写盘）。"""
    payload = build_training_burden(session, training)
    if not payload:
        print('  [负担] 未找到「负担应用」内容')
        return None
    numbers = [ch['number'] for ch in payload['chapters']]
    target = Path('resource') / folder_name / BURDEN_FILE_NAME
    if dry_run:
        print(f"  [负担] 发现 {len(payload['chapters'])} 篇（dry-run 不写盘）: {numbers}")
        return payload
    existing = None
    if target.exists():
        try:
            existing = loads(target.read_text(encoding='utf-8'))
        except Exception:
            existing = None
    if existing == payload:
        print(f"  [负担] {len(payload['chapters'])} 篇，内容未变化，跳过写盘: {numbers}")
        return payload
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')
    print(f"  [负担] 已写入 {target}（{len(payload['chapters'])} 篇: {numbers}）")
    return payload


def scan_page_for_pdb(session: requests.Session, page: Dict[str, str]) -> List[Dict[str, Any]]:
    """扫描页面中的 PDB 文件（含递归遍历容器）。"""
    blocks = load_page_blocks(session, page['id'])
    documents = {'pdb': []}

    # 扫描当前页面的 file blocks
    for child_id in get_children(blocks, page['id']):
        block = blocks.get(child_id)
        if not block:
            continue
        value = block.get('value', {})
        block_type = value.get('type')
        if block_type == 'file':
            collect_file(block, documents, 'pdb')
        elif block_type in CONTAINER_TYPES or is_collapsible_heading(block_type, value):
            # 递归遍历容器 / 折叠标题（与 process_resource_page 保持一致；
            # 折叠标题孙块懒加载由 _scan_container_for_pdb 下钻补载）
            _scan_container_for_pdb(blocks, value, documents, depth=0, session=session)

    return documents.get('pdb', [])


def _scan_container_for_pdb(blocks, value, documents, depth=0, session=None):
    """递归扫描容器中的 PDB 文件。

    折叠标题（heading + content）的孙块不随页面 loadPageChunk 返回
    （Notion 懒加载），缺失时以该块 id 下钻单独请求（与
    process_resource_page._collect_from_block 的下钻逻辑同构）。
    """
    if depth > 10:
        return
    # 孙块缺失（懒加载）时以该块 id 下钻补载
    missing = [cid for cid in (value.get('content') or []) if cid not in blocks]
    if missing and value.get('id'):
        time.sleep(1.0)  # 下钻限速，降低 429 概率
        sub = load_page_blocks(session, value['id'])
        if sub:
            merged = dict(blocks)
            merged.update(sub)
            blocks = merged
    for item_id in value.get('content', []):
        child_block = blocks.get(item_id)
        if not child_block:
            continue
        child_val = child_block.get('value', {})
        child_type = child_val.get('type')
        if child_type == 'file':
            collect_file(child_block, documents, 'pdb')
        elif child_type in CONTAINER_TYPES or is_collapsible_heading(child_type, child_val):
            _scan_container_for_pdb(blocks, child_val, documents, depth + 1, session)


def find_motto_pages(session: requests.Session, training: Dict[str, str]) -> Optional[Dict[str, str]]:
    """查找训练下的标语页面"""
    blocks = load_page_blocks(session, training['id'])
    for child_id in get_children(blocks, training['id']):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'page':
            continue
        title = get_block_title(block)
        if '标语' in title:
            return {'id': child_id, 'title': title}
    return None


def process_resource_page(session: requests.Session, resource: Dict[str, str],
                          *, row_context: bool = False) -> Dict[str, List[Dict[str, Any]]]:
    blocks = load_page_blocks(session, resource['id'])
    documents = {'经文': [], '听抄': [], '晨兴': [], 'pdb': [], 'zip': [], 'epub': []}
    current_section = '经文'

    def _collect_from_block(block, section, depth=0, blocks_map=None):
        """递归遍历 block 及其嵌套容器，收集文件。

        blocks_map 为当前层可用的块表（默认页面加载结果）。折叠标题
        （heading + content）的孙块不随页面 loadPageChunk 返回（Notion
        懒加载），缺失时以该块 id 下钻单独请求。
        """
        if not block or depth > 10:
            return
        if blocks_map is None:
            blocks_map = blocks
        val = block.get('value', {})
        btype = val.get('type')
        if btype == 'file':
            collect_file(block, documents, section, row_context=row_context)
            return
        if btype in CONTAINER_TYPES or is_collapsible_heading(btype, val):
            # 容器（toggle/列表）或折叠标题（带 content 的 heading 块）
            container_title = get_block_title(block)
            container_section = classify_document_type(container_title) if container_title else section
            if container_title and depth < 2:
                print(f"    [DEBUG] {'  ' * depth}容器: {container_title}, classified={container_section}")
            child_map = blocks_map
            missing = [cid for cid in (val.get('content') or []) if cid not in blocks_map]
            if missing:
                # 孙块未随页面加载返回（loadPageChunk 只含页面+直接子块；
                # 2026-06 起折叠标题下的打包 zip 是懒加载）：以该块 id 下钻
                print(f"    [DEBUG] {'  ' * depth}下钻加载「{container_title or btype}」的 {len(missing)} 个懒加载子块")
                time.sleep(1.0)  # 下钻限速，降低 429 概率
                child_map = load_page_blocks(session, val.get('id'))
            for child_id in val.get('content', []):
                child_block = child_map.get(child_id) or blocks_map.get(child_id)
                if child_block:
                    _collect_from_block(child_block, container_section, depth + 1, child_map)

    for child_id in get_children(blocks, resource['id']):
        block = blocks.get(child_id)
        if not block:
            continue
        value = block.get('value', {})
        block_type = value.get('type')

        # 调试：打印每个 block 的类型和标题
        block_title = get_block_title(block)
        if block_type != 'text':
            print(f"    [DEBUG] block type={block_type}, title={block_title[:60] if block_title else '(empty)'}")

        if block_type in HEADING_TYPES:
            section_title = get_block_title(block)
            new_section = classify_document_type(section_title)
            if new_section != '经文' or any(kw in section_title for kw in ['经文', 'verses', '纲目附']):
                current_section = new_section
                print(f"    [DEBUG] 切换分区: {section_title} -> {current_section}")
            # 折叠标题：分区切换后仍需递归收集 content 里的文件（2026-06 起
            # 打包 zip 挂在折叠标题下，懒加载孙块由 _collect_from_block 下钻）
            if get_children(blocks, child_id):
                print(f"    [DEBUG] 折叠标题 {section_title} 带子块，递归收集")
                _collect_from_block(block, current_section)
            continue

        if block_type in CONTAINER_TYPES:
            _collect_from_block(block, current_section)
            continue

        if block_type == 'file':
            collect_file(block, documents, current_section, row_context=row_context)

    # 听抄：多文件时优先保留含 "transcript" 的文件，找不到则保留全部
    tingchao = documents['听抄']
    if len(tingchao) > 1:
        transcript_files = [d for d in tingchao if 'transcript' in d['filename'].lower()]
        if transcript_files:
            documents['听抄'] = transcript_files

    # 打印汇总
    for doc_type, doc_list in documents.items():
        if doc_list:
            print(f"    [{doc_type}] 找到 {len(doc_list)} 个文件: {[d['filename'] for d in doc_list]}")
        else:
            print(f"    [{doc_type}] 未找到文件")

    return documents


def process_collection_row(session: requests.Session, row: Dict[str, Any],
                           seen_audio_ids: Set[str],
                           blocks_cache: Optional[Dict[str, Dict[str, Any]]] = None) -> Dict[str, List[Dict[str, Any]]]:
    """处理 collection_view 数据库的一行。

    资源行（标题含「资源」）：标题含「资源」时直接走 process_resource_page 的
    行上下文模式，其直接子块包含 pdb/zip/epub/PDF/pptx 等打包文件。
    其他行（鸟瞰交通、第一~九篇）：递归收集 audio/video/image/file/embed 块。

    seen_audio_ids：audio 按 file_id 全局去重（纲目/听抄共享同一文件时只保留
    首次出现）。
    """
    title = get_row_title(row)
    row_id = row.get('value', {}).get('id', '')
    documents: Dict[str, List[Dict[str, Any]]] = {}

    if '资源' in title:
        print(f"      [行] {title} -> 资源行，扫描打包文件")
        documents = process_resource_page(session, {'id': row_id, 'title': title},
                                          row_context=True)
        return documents

    print(f"      [行] {title} -> 递归收集媒体资源")
    if blocks_cache is None:
        blocks_cache = {}
    blocks = load_page_blocks(session, row_id)
    media_types = ('audio', 'video', 'image', 'embed')
    visited: Set[str] = set()

    def _walk_media(block, blocks_map, depth=0):
        if not block or depth > 12:
            return
        val = block.get('value', {})
        btype = val.get('type')
        block_id = val.get('id')
        # 去重：同一块（含循环引用/多路径可达）只遍历一次
        if block_id:
            if block_id in visited:
                return
            visited.add(block_id)
        if btype == 'file':
            collect_file(block, documents, '', row_context=True)
            return
        if btype in media_types:
            props = val.get('properties', {}) or {}
            source = (props.get('source') or [['']])[0][0] if props.get('source') else ''
            # 只收 attachment 源（本地文件），外链（http 开头）跳过
            if not (isinstance(source, str) and source.startswith('attachment:')):
                return
            parts = source.split(':', 2)
            if len(parts) < 3:
                return
            file_id, filename = parts[1], parts[2]
            if not filename:
                return
            if btype == 'audio':
                # audio 按 file_id 全局去重（纲目/听抄共享同一文件）
                if file_id in seen_audio_ids:
                    print(f"        [跳过] 重复 audio: {filename} (file_id={file_id})")
                    return
                seen_audio_ids.add(file_id)
                doc_type = 'audio'
            elif btype == 'video':
                doc_type = 'video'
            elif btype == 'image':
                doc_type = 'image'
            else:  # embed
                doc_type = 'pdf'
            if doc_type not in documents:
                documents[doc_type] = []
            documents[doc_type].append({
                'filename': filename,
                'title': filename,
                'file_id': file_id,
                'block_id': block_id,
                'space_id': val.get('space_id'),
                'source_filename': filename,
                'url': build_attachment_url(file_id, block_id, filename)
            })
            return
        # 子页（page 块）：行级 loadPageChunk 只返回行块+直接子块，不含孙辈，
        # 故 blocks_map 里取不到 page 子页内部的媒体块，必须 load_page_blocks 下钻
        # （晨兴喂养等分区下音频挂在周天子页 page 块内；分类页内部还有分类子页）
        if btype == 'page' and val.get('content'):
            # 子页下钻结果缓存跨行复用；同页只请求一次，降低扫描耗时
            cached = blocks_cache.get(block_id)
            if cached is None:
                time.sleep(DRILL_DELAY_SECONDS)
                cached = load_page_blocks(session, block_id)
                blocks_cache[block_id] = cached
            for sub_child_id in get_children(cached, block_id):
                _walk_media(cached.get(sub_child_id), cached, depth + 1)
            return
        # 容器（toggle/列表）/列布局等：在当前 blocks_map 里递归遍历含 content 的块
        for child_id in val.get('content', []) or []:
            _walk_media(blocks_map.get(child_id), blocks_map, depth + 1)

    for child_id in get_children(blocks, row_id):
        _walk_media(blocks.get(child_id), blocks)

    # 打印本行汇总
    for doc_type, doc_list in documents.items():
        if doc_list:
            print(f"      [{doc_type}] {len(doc_list)} 个: {[d['filename'] for d in doc_list]}")
    return documents


def process_collection_rows(session: requests.Session, rows: List[Dict[str, Any]]) -> Dict[str, List[Dict[str, Any]]]:
    """处理 collection_view 的全部行，聚合文档。audio 按 file_id 全局去重。"""
    seen_audio_ids: Set[str] = set()
    blocks_cache: Dict[str, Dict[str, Any]] = {}
    aggregated: Dict[str, List[Dict[str, Any]]] = {}
    for row in rows:
        docs = process_collection_row(session, row, seen_audio_ids, blocks_cache=blocks_cache)
        for key, value in docs.items():
            if value:
                aggregated.setdefault(key, [])
                aggregated[key].extend(value)
    return aggregated


def collect_file(block: Dict[str, Any], documents: Dict[str, List[Dict[str, Any]]], section_type: str,
                 *, row_context: bool = False) -> None:
    """收集 file 块。

    row_context=True 表示来自 collection_view 数据库行（无 heading 分区上下文），
    新媒体类型判定先于 section 门控处理（新类型不依赖分区）。
    """
    value = block.get('value', {})
    filename = extract_filename(value)
    if not filename:
        return
    lower_name = filename.lower()
    is_pdb = lower_name.endswith('.pdb') or lower_name.endswith('.pdb.zip')
    is_zip = lower_name.endswith('.zip') and not is_pdb  # 排除 .pdb.zip
    is_epub = lower_name.endswith('.epub')
    is_word = lower_name.endswith(TARGET_EXTENSIONS)
    is_pdf = is_hwmr_enchs_pdf(filename)  # 仅中英对照晨兴 PDF
    # 新媒体类型（2026-05 collection 行）：pptx/pdf/mp4/mp3/图片/消息行 Word
    is_media = lower_name.endswith(MEDIA_EXTENSIONS)
    # HWMR 中英对照 PDF 属于现有晨兴pdf 通道；其余 PDF 在行上下文中作为新类型 pdf 收集
    is_row_pdf = row_context and lower_name.endswith('.pdf') and not is_pdf
    if not (is_pdb or is_word or is_zip or is_epub or is_pdf or is_row_pdf
            or (row_context and is_media)):
        return
    # 行上下文：collection_view 数据库行，无 heading 分区。
    # 新媒体类型（ppt/pdf/video/audio/image/doc）保持 Notion 原名；
    # pdb/zip/epub/HWMR PDF 沿用原有类型通道（绕过分区门控），简体中文检查保持一致。
    if row_context:
        if is_pdf:
            doc_type = '晨兴pdf'
        elif is_pdb:
            doc_type = 'pdb'
        elif is_epub:
            doc_type = 'epub'
        elif is_zip:
            doc_type = 'zip'
        elif lower_name.endswith(('.pptx', '.ppt')):
            doc_type = 'ppt'
        elif lower_name.endswith('.pdf'):
            doc_type = 'pdf'
        elif lower_name.endswith('.mp4'):
            doc_type = 'video'
        elif lower_name.endswith('.mp3'):
            doc_type = 'audio'
        elif lower_name.endswith(('.png', '.jpg', '.jpeg', '.webp')):
            doc_type = 'image'
        else:
            doc_type = 'doc'
        if doc_type in ('pdb', 'zip', 'epub') and not is_simplified_chinese(filename):
            return
        file_id = get_file_id(value)
        if not file_id:
            return
        if doc_type not in documents:
            documents[doc_type] = []
        documents[doc_type].append({
            'filename': filename,
            'title': filename,
            'file_id': file_id,
            'block_id': value.get('id'),
            'space_id': value.get('space_id'),
            'source_filename': extract_source_filename(value),
            'url': build_attachment_url(file_id, value.get('id'), filename)
        })
        return
    # PDB 文件: 只检查简体中文，不检查 with verses
    if is_pdb:
        if not is_simplified_chinese(filename):
            return
        doc_type = 'pdb'
    elif is_pdf:
        # 中英对照晨兴 PDF：必须在晨兴分区上下文中，避免误收其他分区下的 PDF
        if section_type != '晨兴':
            return
        doc_type = '晨兴pdf'
    elif is_epub:
        if not is_simplified_chinese(filename):
            return
        doc_type = 'epub'
    elif is_zip:
        # 通用 ZIP：统一标记为 zip，下载后扫描内容再分类
        if not is_simplified_chinese(filename):
            return
        doc_type = 'zip'
    else:
        if not is_simplified_chinese(filename) or (section_type == '经文' and not is_with_verses_s(filename)):
            return
        doc_type = section_type if section_type in documents else '经文'
    # 新类型可能不在 documents 中，初始化
    if doc_type not in documents:
        documents[doc_type] = []
    file_id = get_file_id(value)
    if not file_id:
        return
    documents[doc_type].append({
        'filename': filename,
        'title': filename,
        'file_id': file_id,
        'block_id': value.get('id'),
        'space_id': value.get('space_id'),
        'source_filename': extract_source_filename(value),
        'url': build_attachment_url(file_id, value.get('id'), filename)
    })


def classify_document_type(title: str, *, strict: bool = False) -> Optional[str]:
    """根据标题/文件名关键字判断文档类型。
    
    Args:
        title: 标题或文件名
        strict: 严格模式——无法识别时返回 None 而非默认'经文'。
                用于 ZIP 解压场景（无上下文，无法识别则丢弃）。
    
    Returns:
        '经文' / '听抄' / '晨兴'，strict=True 时可能返回 None
    """
    lower = title.lower()
    if '听抄' in title or 'transcript' in lower:
        return '听抄'
    if '晨兴' in title or 'hwmr' in lower or 'morning' in lower:
        return '晨兴'
    # 经文需显式关键字匹配（中英文均可）
    if '经文' in title or 'verses' in lower or 'with verses' in lower or '纲目附' in title:
        return '经文'
    if strict:
        return None
    return '经文'


def is_hwmr_enchs_pdf(filename: str) -> bool:
    """识别中英对照晨兴圣言 PDF（HWMR enchs，双语 PDF）。
    
    实测样本：'（0724）2026-JST-HWMR-en&chs.pdf'（全角括号 + en&chs）。
    需同时满足：PDF + hwmr + chs（chinese 缩写，中英对照标记）。
    纲目（OS-en&chs）、英文单语 HWMR（HWMR-en）均不算。
    """
    lower = filename.lower()
    if not lower.endswith('.pdf'):
        return False
    return 'hwmr' in lower and 'chs' in lower


def extract_filename(value: Dict[str, Any]) -> Optional[str]:
    title_props = value.get('properties', {}).get('title') or []
    title = ''.join(part[0] for part in title_props if part and part[0])
    if title:
        return title
    source_props = value.get('properties', {}).get('source', [])
    for entry in source_props:
        if entry and entry[0]:
            parts = entry[0].split(':')
            if len(parts) >= 3:
                return parts[-1]
    return value.get('id')


def extract_source_filename(value: Dict[str, Any]) -> Optional[str]:
    """从 properties.source（attachment:<file_id>:<filename>）取原始文件名。"""
    source_props = value.get('properties', {}).get('source', [])
    for entry in source_props:
        if entry and entry[0] and entry[0].startswith('attachment:'):
            parts = entry[0].split(':', 2)
            if len(parts) >= 3 and parts[2]:
                return parts[2]
    return None


def get_file_id(value: Dict[str, Any]) -> Optional[str]:
    file_ids = value.get('file_ids') or []
    if file_ids:
        return file_ids[0]
    source_props = value.get('properties', {}).get('source', [])
    for entry in source_props:
        if entry and entry[0].startswith('attachment:'):
            return entry[0].split(':')[1]
    return None


def build_attachment_url(file_id: str, block_id: str, filename: str) -> str:
    safe_filename = quote(filename)
    return f"https://www.notion.so/attachment/{file_id}/{safe_filename}?table=block&id={block_id}&cache=v2"


def is_simplified_chinese(filename: str) -> bool:
    lower = filename.lower()
    # PDB 文件（含 .pdb.zip）不检查 -s 后缀
    if lower.endswith('.pdb') or lower.endswith('.pdb.zip'):
        if '-t.' in lower or '-e.' in lower:
            return False
        return True
    # ZIP/EPUB 文件：不检查 -s 后缀（zip 内容由预检查筛选）
    if lower.endswith('.zip') or lower.endswith('.epub'):
        if '-t.' in lower or '-e.' in lower:
            return False
        return True
    if lower.endswith('-s.doc') or lower.endswith('-s.docx'):
        return True
    if '-t.' in lower or '-e.' in lower:
        return False
    return True


def is_with_verses_s(filename: str) -> bool:
    return 'with verses-s' in filename.lower()


def calculate_file_md5(file_path: Path) -> Optional[str]:
    """计算文件的MD5值"""
    if not file_path.exists() or not file_path.is_file():
        return None
    try:
        md5_hash = hashlib.md5()
        with open(file_path, 'rb') as f:
            for chunk in iter(lambda: f.read(4096), b''):
                md5_hash.update(chunk)
        return md5_hash.hexdigest()
    except Exception as e:
        print(f"  计算MD5失败 {file_path}: {e}")
        return None


# ── 标语诗歌图片感知哈希（dHash）────────────────────────────────────────────
# 背景：Notion 图片 CDN 对同一 attachment 在不同请求/节点返回两个字节级不同
# 但像素内容相同的编码版本，导致 MD5 每日振荡、误判「内容变化」而重写文件，
# 引发无意义的 git 提交与全量部署。dHash 只比较亮度梯度，对编码字节差异
# 免疫，同时仍能识别真实的内容替换（换图 → Hamming 距离显著增大）。
DHASH_SIMILAR_THRESHOLD = 10  # Hamming 距离 ≤ 10 视为同一张图（64 bit 中 15%）


def calculate_image_dhash(data: bytes) -> Optional[int]:
    """计算图片的 dHash 感知哈希（64-bit）。

    灰度化 → 缩放 9x8 → 逐行比较相邻像素亮度 → 64 bit 指纹。
    解码失败（损坏/非图片）返回 None，由调用方降级 MD5 逻辑。
    """
    try:
        from io import BytesIO
        from PIL import Image
        img = Image.open(BytesIO(data))
        img = img.convert('L').resize((9, 8), Image.LANCZOS)
        pixels = list(img.getdata())
        bits = 0
        for row in range(8):
            base = row * 9
            for col in range(8):
                bits = (bits << 1) | (1 if pixels[base + col + 1] > pixels[base + col] else 0)
        return bits
    except Exception as e:
        print(f"  计算dHash失败: {e}")
        return None


def dhash_distance(h1: int, h2: int) -> int:
    """两个 64-bit dHash 的 Hamming 距离"""
    return bin(h1 ^ h2).count('1')


def is_white_background(data: bytes, sample_ratio: float = 0.1) -> bool:
    """检测图片是否为白底素版（四角采样，RGB 三通道均 > 200 视为白）。

    标语诗歌页面可能同时提供白底素版与蓝底标注版两种配色；为保持应用内
    只保留一种配色（白底素版），蓝底版一律不落盘。
    解码失败返回 True（保守：不因检测失败而丢弃可能是白版的图）。
    """
    try:
        from io import BytesIO
        from PIL import Image
        im = Image.open(BytesIO(data)).convert('RGB')
        w, h = im.size
        if w < 4 or h < 4:
            return True
        corners = [(1, 1), (w - 2, 1), (1, h - 2), (w - 2, h - 2)]
        # 四角都接近白色才判白底；标注版（深蓝/彩色边）任一角落不白即非白底
        for x, y in corners:
            r, g, b = im.getpixel((x, y))
            if r < 200 or g < 200 or b < 200:
                return False
        return True
    except Exception:
        return True


def decode_zip_filename(info) -> str:
    """解码 zip 成员文件名：UTF-8 优先 → GBK → 保留原始 CP437。
    
    Windows 压缩工具常用 GBK 编码文件名，标准 zip 用 UTF-8 (flag_bits 0x800)。
    """
    name = info.filename
    if info.flag_bits & 0x800:
        # 有 UTF-8 标记，文件名已是正确编码
        return name
    # 无 UTF-8 标记：先尝试 UTF-8，再 GBK
    try:
        name = info.filename.encode('cp437').decode('utf-8')
    except (UnicodeDecodeError, UnicodeEncodeError):
        try:
            name = info.filename.encode('cp437').decode('gbk')
        except (UnicodeDecodeError, UnicodeEncodeError):
            pass
    return name


# macOS 元数据文件过滤规则：跳过 ._ 前缀（AppleDouble）和 __MACOSX 目录
_MACOS_PREFIX = '._'
_MACOSX_DIR = '__MACOSX/'

# 需要类型识别的扩展名（Word 重命名，EPUB 保留原名但需识别）
_RENAMEABLE_EXTENSIONS = ('.doc', '.docx', '.epub')


def _is_macos_junk(name: str) -> bool:
    """判断是否为 macOS 元数据垃圾文件（AppleDouble / __MACOSX）"""
    base = Path(name).name
    return base.startswith(_MACOS_PREFIX) or name.startswith(_MACOSX_DIR) or '/' + _MACOSX_DIR in name


def inspect_zip_contents(zip_path: Path) -> List[Dict[str, Any]]:
    """检查 zip 文件内部资源列表，返回包含目标资源的成员信息。
    
    只返回 ZIP_TARGET_EXTENSIONS 中匹配的文件，跳过目录、macOS 元数据文件和无关文件。
    Word/EPUB 文件还需通过 classify_document_type(strict=True) 类型识别才算目标资源。
    当 ZIP 内文件名无法识别类型时，用 ZIP 文件名作为上下文 fallback（类似 Notion heading 上下文）。
    每个成员信息包含: name(解码后文件名), size(压缩后大小), is_target(是否为目标资源),
    doc_type(识别的文档类型，用于后续重命名)。
    """
    if not zip_path.exists():
        return []
    
    # 从 ZIP 文件名推断类型上下文（类似 Notion heading 提供的分区上下文）
    zip_stem = zip_path.stem  # e.g. "05 Transcripts", "06 HWMR", "02 Outlines with Verses"
    zip_doc_type = classify_document_type(zip_stem, strict=True)
    zip_has_verses = 'with verses' in zip_stem.lower()
    
    try:
        with zipfile.ZipFile(zip_path, 'r') as zf:
            results = []
            for info in zf.infolist():
                if info.is_dir():
                    continue
                name = decode_zip_filename(info)
                # 跳过 macOS 元数据垃圾文件
                if _is_macos_junk(name):
                    continue
                lower_name = name.lower()
                is_target = any(lower_name.endswith(ext) for ext in ZIP_TARGET_EXTENSIONS)
                
                # Word/EPUB 需通过筛选才算目标资源（与 Notion 单文件下载一致）
                base_name = Path(name).name
                is_renameable = any(lower_name.endswith(ext) for ext in _RENAMEABLE_EXTENSIONS)
                doc_type = None
                if is_renameable and is_target:
                    if not is_simplified_chinese(base_name):
                        is_target = False
                    elif lower_name.endswith('.epub'):
                        pass  # EPUB 只需简体中文检查，不需要类型识别
                    else:
                        # Word：类型识别 + 经文需 with verses-s
                        doc_type = classify_document_type(base_name, strict=True)
                        if not doc_type and zip_doc_type:
                            # fallback: 用 ZIP 文件名上下文推断类型
                            doc_type = zip_doc_type
                        if not doc_type:
                            is_target = False
                        elif doc_type == '经文':
                            # 经文需 with verses-s 检查
                            # 文件名含 with verses-s 或 ZIP 名含 with verses 均可通过
                            if not is_with_verses_s(base_name) and not zip_has_verses:
                                is_target = False
                
                results.append({
                    'name': name,
                    'size': info.file_size,
                    'compressed_size': info.compress_size,
                    'is_target': is_target,
                    'doc_type': doc_type,
                    'info': info,
                })
            return results
    except zipfile.BadZipFile:
        print(f"  [ERROR] 无效的 zip 文件: {zip_path.name}")
        return []
    except Exception as e:
        print(f"  [ERROR] 检查 zip 内容失败: {zip_path.name}: {e}")
        return []




def process_downloaded_file(file_path: Path, doc_type: str) -> List[Path]:
    """下载后处理文件：根据文件类型决定是否需要检查/解压。
    
    - .zip（含 .pdb.zip）: 检查 zip 内容，只解压需要的资源
      - zip 内的 .pdb/.pdb.zip → resource/pdb/{training}/
      - zip 内的 .epub/.doc/.docx/.txt → resource/{training}/
    - .epub: 直接保留（EPUB 本身就是 zip 格式，由构建流程处理）
    - 其他: 不需要处理
    
    Returns:
        处理后的文件路径列表
    """
    lower_name = file_path.name.lower()
    
    # EPUB 文件：直接保留，不做解压
    if lower_name.endswith('.epub'):
        size_kb = file_path.stat().st_size / 1024
        print(f"  [OK] EPUB 保留: {file_path.name} ({size_kb:.1f} KB)")
        return [file_path]
    
    # ZIP 文件（含 .pdb.zip）：检查内容后选择性解压
    if lower_name.endswith('.zip'):
        # 先检查 zip 内有哪些目标资源
        contents = inspect_zip_contents(file_path)
        target_files = [c for c in contents if c['is_target']]
        if not target_files:
            print(f"  [WARN] zip 内无目标资源，跳过: {file_path.name}")
            file_path.unlink()
            return []
        
        print(f"  zip 预检查: {len(target_files)} 个目标资源 / {len(contents)} 个总文件")
        for f in target_files:
            print(f"    - {f['name']} ({f['size'] / 1024:.1f} KB)")
        
        # 按内容分类解压
        return smart_unzip_by_content(file_path)
    
    # 其他文件（Word/PDB 等）：不做额外处理
    return [file_path]


def _extract_entry(zf: zipfile.ZipFile, info, target_path: Path) -> bool:
    """解压单个 ZIP 条目到目标路径，含 MD5 增量检查。
    
    Returns:
        True 成功，False 跳过（内容相同）。
    """
    target_path.parent.mkdir(parents=True, exist_ok=True)
    
    if target_path.exists() and target_path.stat().st_size > 0:
        existing_md5 = calculate_file_md5(target_path)
        tmp_path = target_path.with_suffix(target_path.suffix + '.tmp')
        with zf.open(info) as src, open(tmp_path, 'wb') as dst:
            dst.write(src.read())
        new_md5 = calculate_file_md5(tmp_path)
        if existing_md5 == new_md5:
            tmp_path.unlink()
            return False  # 内容相同
        else:
            shutil.move(str(tmp_path), str(target_path))
            return True
    else:
        with zf.open(info) as src, open(target_path, 'wb') as dst:
            dst.write(src.read())
        return True


def smart_unzip_by_content(zip_path: Path) -> List[Path]:
    """智能解压 zip：按内容类型分类输出目录，可识别的文件按类型重命名。
    
    - .pdb / .pdb.zip → resource/pdb/{training}/
    - .epub → 保留原始文件名（需通过类型识别，否则丢弃）
    - .doc / .docx → 按类型重命名（经文.docx / 听抄.doc / 晨兴.doc / 晨兴2.doc...）
    - .txt → 保留原始文件名
    - 无法识别类型的 Word/EPUB 文件直接丢弃
    
    当 ZIP 内文件名无法识别类型时，用 ZIP 文件名作为上下文 fallback（类似 Notion heading 上下文）。
    """
    if not zip_path.exists():
        return []
    
    training_folder = zip_path.parent.name
    extracted: List[Path] = []
    
    # 从 ZIP 文件名推断类型上下文（类似 Notion heading 提供的分区上下文）
    zip_stem = zip_path.stem
    zip_doc_type = classify_document_type(zip_stem, strict=True)
    zip_has_verses = 'with verses' in zip_stem.lower()
    
    # 收集阶段：先识别所有目标文件，按类型分组
    # 解压阶段：同类型按文件名排序后统一编号重命名，避免 ZIP 条目顺序乱序
    pending_word: Dict[str, List[Tuple[str, Any, str]]] = {}  # doc_type -> [(base_name, info, name), ...]
    pending_extract: List[Tuple[str, Any, str, str, Path]] = []  # (base_name, info, name, out_label, out_dir)

    try:
        with zipfile.ZipFile(zip_path, 'r') as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                name = decode_zip_filename(info)
                if _is_macos_junk(name):
                    continue
                lower_name = name.lower()

                # 跳过非目标文件
                is_target = any(lower_name.endswith(ext) for ext in ZIP_TARGET_EXTENSIONS)
                if not is_target:
                    continue

                base_name = Path(name).name
                is_word = any(lower_name.endswith(ext) for ext in ('.doc', '.docx'))
                is_epub = lower_name.endswith('.epub')
                is_pdb = lower_name.endswith('.pdb') or lower_name.endswith('.pdb.zip')

                # PDB / TXT：保留原名，按类型决定输出目录（无编号问题，直接解压）
                if is_pdb:
                    out_dir = Path('resource') / 'pdb' / training_folder
                    out_dir.mkdir(parents=True, exist_ok=True)
                    target_path = out_dir / base_name
                    if _extract_entry(zf, info, target_path):
                        size_kb = target_path.stat().st_size / 1024
                        print(f"  [OK] 已解压: {out_dir.name}/{base_name} ({size_kb:.1f} KB)")
                    else:
                        print(f"  [OK] 已存在且相同，跳过: {base_name}")
                    extracted.append(target_path)
                    continue

                if lower_name.endswith('.txt'):
                    out_dir = zip_path.parent
                    target_path = out_dir / base_name
                    if _extract_entry(zf, info, target_path):
                        size_kb = target_path.stat().st_size / 1024
                        print(f"  [OK] 已解压: {out_dir.name}/{base_name} ({size_kb:.1f} KB)")
                    else:
                        print(f"  [OK] 已存在且相同，跳过: {base_name}")
                    extracted.append(target_path)
                    continue

                # Word / EPUB：与 Notion 单文件下载一致
                # EPUB 只检查简体中文，不需要类型识别（与 collect_file 一致）
                doc_type = None
                if is_epub:
                    if not is_simplified_chinese(base_name):
                        print(f"  [SKIP] EPUB 非简体中文，跳过: {base_name}")
                        continue
                else:
                    # Word：检查简体中文 → 类型识别 → 经文需 with verses-s
                    if not is_simplified_chinese(base_name):
                        print(f"  [SKIP] 非简体中文，跳过: {base_name}")
                        continue
                    doc_type = classify_document_type(base_name, strict=True)
                    if not doc_type and zip_doc_type:
                        # fallback: 用 ZIP 文件名上下文推断类型
                        doc_type = zip_doc_type
                    if not doc_type:
                        print(f"  [SKIP] 无法识别类型，跳过: {base_name}")
                        continue
                    if doc_type == '经文':
                        if not is_with_verses_s(base_name) and not zip_has_verses:
                            print(f"  [SKIP] 经文缺少 with verses-s，跳过: {base_name}")
                            continue

                if is_word:
                    # 收集到待重命名列表，稍后排序统一编号
                    pending_word.setdefault(doc_type, []).append((base_name, info, name))
                elif is_epub:
                    # EPUB 保留原名，直接解压
                    out_dir = zip_path.parent
                    out_dir.mkdir(parents=True, exist_ok=True)
                    target_path = out_dir / base_name
                    if _extract_entry(zf, info, target_path):
                        size_kb = target_path.stat().st_size / 1024
                        print(f"  [OK] 已解压: {out_dir.name}/{base_name} ({size_kb:.1f} KB)")
                    else:
                        print(f"  [OK] 已存在且相同，跳过: {base_name}")
                    extracted.append(target_path)

            # 解压阶段：同类型按文件名自然排序后统一编号重命名
            # 排序规则：文件名末尾的数字序号优先（_1 < _2 < _10），无数字按字母序
            import re as _re
            def _sort_key(item):
                base = item[0].lower()
                # 提取末尾数字（如 hw_26_st_a4_1.doc -> 1），无数字返回 0
                m = _re.search(r'(\d+)\.\w+$', base)
                num = int(m.group(1)) if m else 0
                return (num, base)

            out_dir = zip_path.parent
            out_dir.mkdir(parents=True, exist_ok=True)
            for doc_type, items in pending_word.items():
                items.sort(key=_sort_key)
                for idx, (base_name, info, name) in enumerate(items):
                    lower_name = name.lower()
                    ext = '.docx' if lower_name.endswith('.docx') else '.doc'
                    renamed = f"{doc_type}{ext}" if idx == 0 else f"{doc_type}{idx + 1}{ext}"
                    target_path = out_dir / renamed
                    if _extract_entry(zf, info, target_path):
                        size_kb = target_path.stat().st_size / 1024
                        label = f"{renamed} (原: {base_name})" if renamed != base_name else renamed
                        print(f"  [OK] 已解压: {out_dir.name}/{label} ({size_kb:.1f} KB)")
                    else:
                        print(f"  [OK] 已存在且相同，跳过: {renamed}")
                    extracted.append(target_path)
        
        # 删除 zip
        zip_path.unlink()
    except zipfile.BadZipFile:
        print(f"  [ERROR] 无效的 zip 文件: {zip_path.name}")
    except Exception as e:
        print(f"  [ERROR] 解压 zip 失败: {zip_path.name}: {e}")
    
    return extracted


def get_signed_download_url(session: requests.Session, file_id: str) -> Optional[str]:
    if not file_id:
        return None
    if file_id in SIGNED_URL_CACHE:
        return SIGNED_URL_CACHE[file_id]
    payload = {'files': [{'id': file_id, 'table': 'block'}]}
    response = session.post(SIGNED_URL_ENDPOINT, json=payload, timeout=15)
    if response.status_code != 200:
        return None
    results = response.json().get('results', [])
    if not results:
        return None
    signed_url = results[0].get('signedUrl')
    if signed_url:
        SIGNED_URL_CACHE[file_id] = signed_url
    return signed_url


def get_signed_file_download_url(session: requests.Session, file_id: Optional[str],
                                 block_id: Optional[str], space_id: Optional[str],
                                 source_filename: Optional[str]) -> Optional[str]:
    """通过 getSignedFileUrls 换取附件直链（不依赖 Playwright 点击卡片）。

    Notion 新版附件块 properties.source 为 attachment:<file_id>:<filename>，
    规范 URL 形如 prod-files-secure.s3.../<space_id>/<file_id>/<filename>，
    再以块 id 作为 permissionRecord 签名，返回 file.notion.so 临时直链。
    """
    if not (file_id and block_id and space_id and source_filename):
        return None
    if block_id in SIGNED_FILE_URL_CACHE:
        return SIGNED_FILE_URL_CACHE[block_id]
    file_url = f"{NOTION_S3_BASE}/{space_id}/{file_id}/{quote(source_filename)}"
    payload = {'urls': [{'url': file_url, 'permissionRecord': {'id': block_id, 'table': 'block'}}]}
    try:
        response = session.post(SIGNED_FILE_URLS_ENDPOINT, json=payload, timeout=20)
    except Exception:
        return None
    if response.status_code != 200:
        return None
    signed_urls = response.json().get('signedUrls') or []
    if not signed_urls:
        return None
    SIGNED_FILE_URL_CACHE[block_id] = signed_urls[0]
    return signed_urls[0]


def try_download_via_signed_url(session: requests.Session, doc: Dict[str, Any],
                                temp_path: Path, target_path: Path) -> bool:
    """优先用签名直链下载到临时文件并移动到目标路径；失败返回 False 交由点击兜底。"""
    signed_url = get_signed_file_download_url(
        session, doc.get('file_id'), doc.get('block_id'),
        doc.get('space_id'), doc.get('source_filename'))
    if not signed_url:
        return False
    try:
        response = session.get(signed_url, timeout=120, stream=True)
        if response.status_code != 200:
            return False
        temp_path.parent.mkdir(parents=True, exist_ok=True)
        size = 0
        with open(temp_path, 'wb') as fh:
            for chunk in response.iter_content(chunk_size=256 * 1024):
                if chunk:
                    fh.write(chunk)
                    size += len(chunk)
        if size == 0:
            temp_path.unlink(missing_ok=True)
            return False
        target_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(temp_path), str(target_path))
        return True
    except Exception:
        if temp_path.exists():
            temp_path.unlink()
        return False


def download_documents(session: requests.Session, documents: Dict[str, List[Dict[str, Any]]], folder_name: str, training_id: str, resource_id: str) -> List[Dict[str, Any]]:
    """Collect all documents for Playwright download (skip requests to avoid 404)."""
    all_docs: List[Dict[str, Any]] = []
    
    for doc_type, doc_list in documents.items():
        if not doc_list:
            continue
        for idx, doc in enumerate(doc_list, 1):
            lower_filename = doc['filename'].lower()
            if doc_type in MEDIA_DOC_TYPES:
                # 2026-05 collection 行新类型：保持 Notion 原文件名；
                # image 同名时按序号消歧（image.png / image2.png / image3.png）
                new_name = doc['filename']
                if doc_type == 'image':
                    same_prefix = [d for d in doc_list
                                   if d['filename'].lower() == lower_filename]
                    if len(same_prefix) > 1:
                        pos = same_prefix.index(doc) + 1
                        if pos > 1:
                            stem, _, ext = doc['filename'].rpartition('.')
                            new_name = f"{stem}{pos}.{ext}" if ext else f"{doc['filename']}{pos}"
            elif doc_type == 'pdb':
                # PDB 文件保持原始文件名，存放到 pdb/ 子目录
                new_name = doc['filename']
            elif doc_type == '晨兴pdf':
                # 中英对照晨兴 PDF：统一命名（与晨兴.doc/晨兴2.doc 风格一致）
                new_name = f'晨兴中英对照{idx}.pdf' if idx > 1 else '晨兴中英对照.pdf'
            elif lower_filename.endswith('.zip') or lower_filename.endswith('.epub'):
                # zip/epub 格式保持原始文件名
                new_name = doc['filename']
            else:
                ext = '.docx' if lower_filename.endswith('.docx') else '.doc'
                if len(doc_list) == 1:
                    new_name = f"{doc_type}{ext}"
                else:
                    # 多文件命名: 晨兴.doc, 晨兴2.doc, 晨兴3.doc...
                    suffix = idx if idx == 1 else str(idx)
                    new_name = f"{doc_type}{suffix}{ext}" if idx > 1 else f"{doc_type}{ext}"
            
            all_docs.append({
                'file_id': doc['file_id'],
                'filename': new_name,
                'folder': folder_name,
                'doc_type': doc_type,
                'original_filename': doc['filename'],
                'training_id': training_id,
                'resource_id': resource_id,
                'block_id': doc.get('block_id'),
                'space_id': doc.get('space_id'),
                'source_filename': doc.get('source_filename') or doc.get('filename'),
            })
    
    # 统计各类型数量
    type_counts = {}
    for d in all_docs:
        t = d['doc_type']
        type_counts[t] = type_counts.get(t, 0) + 1
    parts = []
    type_labels = {
        '经文': '个经文文档', '听抄': '个听抄文档', '晨兴': '个晨兴文档',
        'pdb': '个PDB文件', 'epub': '个EPUB文件', 'zip': '个ZIP压缩包',
        '晨兴pdf': '个中英对照晨兴PDF',
        'ppt': '个PPT文件', 'pdf': '个PDF文件', 'video': '个视频文件',
        'audio': '个音频文件', 'image': '个图片文件', 'doc': '个Word文件',
    }
    for t, count in type_counts.items():
        label = type_labels.get(t, f'个{t}')
        parts.append(f"{count} {label}")
    print(f"收集到 {', '.join(parts)}，将使用 Playwright 下载...")
    return all_docs


def download_motto_image(session: requests.Session, motto_page: Dict[str, str], folder_name: str) -> bool:
    """下载标语诗歌图片"""
    import urllib.parse
    
    blocks = load_page_blocks(session, motto_page['id'])
    images = []
    
    for child_id in get_children(blocks, motto_page['id']):
        block = blocks.get(child_id)
        if not block or block.get('value', {}).get('type') != 'image':
            continue
        
        value = block.get('value', {})
        properties = value.get('properties', {})
        source = properties.get('source', [['']])
        
        if not source or not source[0] or not source[0][0]:
            continue
        
        source_url = source[0][0]
        if not source_url.startswith('attachment:'):
            continue
        
        # 解析 attachment:file_id:filename
        parts = source_url.split(':', 2)
        if len(parts) < 3:
            continue
        
        file_id, filename = parts[1], parts[2]
        space_id = value.get('space_id', '')
        block_id = value.get('id', '')
        
        if not all([file_id, filename, space_id, block_id]):
            continue
        
        # 构造Notion重定向URL
        attachment_str = f"attachment:{file_id}:{filename}"
        encoded_attachment = urllib.parse.quote(attachment_str, safe='')
        redirect_url = f"https://www.notion.so/image/{encoded_attachment}?table=block&id={block_id}&spaceId={space_id}&width=2000&userId=&cache=v2"
        
        try:
            response = session.get(redirect_url, allow_redirects=True, timeout=30)
            if response.status_code == 200:
                images.append({
                    'data': response.content,
                    'size': len(response.content),
                    'ext': Path(filename).suffix or '.png'
                })
        except Exception:
            continue
    
    if not images:
        return False

    folder_path = Path('resource') / folder_name
    folder_path.mkdir(parents=True, exist_ok=True)

    # 收集目录内已有的所有标语图片（任意扩展名），用于跨扩展名内容判重：
    # Notion 页面可能同一内容同时挂多种编码/格式（png/jpg），且 CDN 字节振荡
    # 也会产生内容相同的新文件；只与同路径同扩展名比较会漏判并重复落盘。
    existing_motto: List[Path] = []
    for p in folder_path.iterdir():
        if p.is_file() and p.stat().st_size > 0 and p.name.startswith('标语诗歌'):
            existing_motto.append(p)

    def find_similar_existing(data: bytes) -> Optional[Path]:
        """在目录内所有已有标语图中找内容相同的那张，找不到返回 None。

        优先 dHash（跨扩展名内容级匹配）；dHash 不可用（解码失败，如损坏/
        非图片字节）时降级为 MD5 字节比较，保证幂等与向后兼容。
        """
        new_hash = calculate_image_dhash(data)
        for p in existing_motto:
            try:
                with open(p, 'rb') as f:
                    old_data = f.read()
            except OSError:
                continue
            if new_hash is not None:
                old_hash = calculate_image_dhash(old_data)
                if old_hash is not None and dhash_distance(new_hash, old_hash) <= DHASH_SIMILAR_THRESHOLD:
                    return p
            else:
                # dHash 不可用 → MD5 字节兜底
                if hashlib.md5(data).hexdigest() == hashlib.md5(old_data).hexdigest():
                    return p
        return None

    # 保存所有图片：第1张命名为"标语诗歌.ext"，后续命名为"标语诗歌2.ext"、"标语诗歌3.ext"...
    for idx, img in enumerate(images):
        suffix = '' if idx == 0 else str(idx + 1)
        image_path = folder_path / f"标语诗歌{suffix}{img['ext']}"

        # 1) 与目录内所有已有标语图做跨扩展名 dHash 判重
        similar = find_similar_existing(img['data'])
        if similar is not None:
            if similar.name == image_path.name and similar.stat().st_size == img['size']:
                print(f"  [SKIP] 图片已存在且内容相同(dHash): {image_path}")
            else:
                print(f"  [SKIP] 与已有 {similar.name} 内容相同(dHash)，跳过: {image_path}")
            continue

        # 2) 白底素版优先：蓝底标注版内容不同但属另一配色，不落盘
        if not is_white_background(img['data']):
            print(f"  [SKIP] 非白底（标注版配色），保留白底素版: {image_path}")
            continue

        image_path.write_bytes(img['data'])
        size_kb = img['size'] / 1024
        print(f"  [OK] {folder_name}/标语诗歌{suffix}{img['ext']}: {size_kb:.2f} KB")
    return True


def exclude_docs_by_default(docs: List[Dict[str, Any]], only_types: Sequence[str]) -> List[Dict[str, Any]]:
    """默认排除站点生成不消费的资源类型；用户显式 --only 指定某类型时保留该类型。"""
    explicitly_requested = {t.strip() for t in only_types if t.strip()}
    excluded = set(DEFAULT_EXCLUDED_DOC_TYPES) - explicitly_requested
    if not excluded:
        return docs
    return [d for d in docs if d.get('doc_type') not in excluded]


def filter_docs_by_type(all_docs: List[Dict[str, Any]], only_types: Sequence[str]) -> List[Dict[str, Any]]:
    """按 doc_type 过滤文档清单（--only 参数用）。
    
    标语诗歌图片不走此链路，不受影响。
    """
    if not only_types:
        return all_docs
    wanted = {t.strip() for t in only_types if t.strip()}
    known_types = {'经文', '听抄', '晨兴', '晨兴pdf', 'pdb', 'zip', 'epub'} | set(MEDIA_DOC_TYPES)
    unknown = wanted - known_types
    if unknown:
        print(f"[WARN] 未知的 --only 类型将被忽略: {', '.join(sorted(unknown))}"
              f"（可选值：经文/听抄/晨兴/晨兴pdf/pdb/zip/epub/ppt/pdf/video/audio/image/doc）")
        wanted -= unknown
    if not wanted:
        return []
    return [d for d in all_docs if d['doc_type'] in wanted]


def download_notion_documents(base_url: str, only_images: bool = False, pdb_mode: bool = False,
                              only_types: Optional[Sequence[str]] = None,
                              only_row: Optional[str] = None,
                              burden_only: bool = False,
                              dry_run: bool = False) -> List[Dict[str, Any]]:
    page_id = extract_page_id(base_url)
    if not page_id:
        print("无法解析页面 ID")
        return []
    print(f"页面 ID: {page_id}")
    session = create_session()
    year_links = find_year_links(session, page_id)
    if not year_links:
        print("未找到任何年份页面，请检查 Notion 页面结构或认证 Token")
        return []
    print(f"找到 {len(year_links)} 个年份页面: {[y['title'] for y in year_links]}")
    all_trainings = []
    for year in year_links:
        # PDB 模式: 包含所有年份的训练
        trainings = find_training_links_in_year(session, year, include_all=pdb_mode)
        print(f"  {year['title']}: 找到 {len(trainings)} 个训练")
        for t in trainings:
            print(f"    - {t['title']}")
        all_trainings.extend(trainings)
    if not all_trainings:
        if pdb_mode:
            print("未找到任何训练")
        else:
            print(f"未找到符合范围的训练（>= {MIN_TRAINING_YEAR}-{MIN_TRAINING_MONTH:02d}）")
        return []
    print(f"\n共 {len(all_trainings)} 个训练待处理")
    all_docs: List[Dict[str, Any]] = []
    for training in all_trainings:
        folder_name = re.sub(r'[<>:\\"/|?*]', '_', training['title'])
        # 目录名映射：避免与历史产出目录名不一致（2026-05 秋季长老训练 -> 2026-05 秋季训练）
        folder_name = folder_name.replace('秋季长老训练', '秋季训练')
        print(f"\n处理训练: {training['title']}")
        
        # 负担应用：单独抓取每篇下的「负担应用」子页面 → resource/{训练}/training-burden.json
        if burden_only:
            try:
                sync_training_burden(session, training, folder_name, dry_run=dry_run)
            except Exception as e:
                print(f"  ⚠ 负担应用抓取失败: {e}")
            time.sleep(0.5)
            continue
        if not pdb_mode and not only_images and not only_row and not only_types:
            try:
                sync_training_burden(session, training, folder_name, dry_run=dry_run)
            except Exception as e:
                print(f"  ⚠ 负担应用抓取失败: {e}")
        
        # 下载标语诗歌图片 (PDB 模式跳过；--only 指定类型时也跳过，保持语义纯粹；
        # --only-row 行级过滤时同样跳过)
        if not pdb_mode and not only_types and not only_row:
            motto_page = find_motto_pages(session, training)
            if motto_page:
                print(f"  找到标语页面: {motto_page['title']}")
                download_motto_image(session, motto_page, folder_name)
            else:
                print(f"  未找到标语页面")
        
        # 如果只下载图片，跳过文档
        if only_images:
            time.sleep(1)
            continue
        
        if only_row and not pdb_mode:
            # --only-row 行级过滤：只处理 collection_view 数据库中标题匹配的行
            # （如 2026-05 的「资源」行打包文件）。老结构（普通「资源」子页面）
            # 的训练整体跳过，避免已存在文件走 MD5 对比慢路径。
            resource_pages = find_resource_pages(session, training)
            if resource_pages:
                print(f"  [ONLY-ROW] 跳过老结构训练（资源挂普通子页面，无 collection 行过滤意义）")
                time.sleep(0.5)
                continue
            cv = find_collection_view(session, training['id'])
            if not cv:
                print(f"  [ONLY-ROW] 未找到 collection_view，跳过")
                continue
            rows = query_collection_rows(session, cv['collection_id'], cv['id'], cv['space_id'])
            if not rows:
                print(f"  [ONLY-ROW] collection 行为空，跳过")
                continue
            selected = filter_rows_by_title(rows, only_row)
            if not selected:
                print(f"  [ONLY-ROW] 无标题含「{only_row}」的行，跳过（共 {len(rows)} 行）")
                time.sleep(1)
                continue
            print(f"  [ONLY-ROW] {len(rows)} 行中选中 {len(selected)} 行: "
                  f"{[get_row_title(r) for r in selected]}")
            # 逐行处理：download_documents 的 resource_id 必须是「行 id」而非训练页 id。
            # Playwright 用 resource_id 打开页面找文件卡片——传训练页 id 会打开训练页，
            # 页面上没有资源行文件 → 点击/附件 URL 全部 404。
            seen_audio_ids: Set[str] = set()
            only_row_blocks_cache: Dict[str, Dict[str, Any]] = {}
            for row in selected:
                row_id = row.get('value', {}).get('id', '')
                aggregated = process_collection_row(session, row, seen_audio_ids,
                                                    blocks_cache=only_row_blocks_cache)
                if any(aggregated.values()):
                    all_docs.extend(download_documents(session, aggregated, folder_name,
                                                       training['id'], row_id))
            time.sleep(1)
            continue

        if pdb_mode:
            # PDB 模式: 只补充扫描正常模式未覆盖的老训练（< 2025-04）
            if training_in_range(training['title']):
                print(f"  跳过（已由正常模式覆盖）")
                time.sleep(0.5)
                continue
            resource_pages = find_resource_pages(session, training)
            if not resource_pages:
                print(f"  未找到资源页面")
                continue
            all_pdb: List[Dict[str, Any]] = []
            for resource in resource_pages:
                print(f"  扫描资源页面: {resource['title']}")
                page_pdb = scan_page_for_pdb(session, resource)
                if page_pdb:
                    print(f"    找到 {len(page_pdb)} 个PDB: {[d['filename'] for d in page_pdb]}")
                    all_pdb.extend(page_pdb)
            if all_pdb:
                all_docs.extend(download_documents(session, {'pdb': all_pdb}, folder_name, training['id'], training['id']))
            else:
                print(f"  未找到PDB文件")
        else:
            # 正常模式: 只处理资源页面
            resource_pages = find_resource_pages(session, training)
            if not resource_pages:
                # 兜底：资源不挂在普通子页面时（如 2026-05 秋季训练），扫描训练页下
                # collection_view 数据库行。
                cv = find_collection_view(session, training['id'])
                if not cv:
                    print(f"  未找到资源页面")
                    continue
                rows = query_collection_rows(session, cv['collection_id'], cv['id'], cv['space_id'])
                if not rows:
                    print(f"  未找到资源页面（collection 行为空）")
                    continue
                print(f"  未找到资源页面，改用 collection_view 模式: {len(rows)} 行")
                aggregated = process_collection_rows(session, rows)
                if any(aggregated.values()):
                    all_docs.extend(download_documents(session, aggregated, folder_name, training['id'], training['id']))
                time.sleep(1)
                continue
            print(f"  找到 {len(resource_pages)} 个资源页面")
            
            for resource in resource_pages:
                aggregated: Dict[str, List[Dict[str, Any]]] = {
                    '经文': [], '听抄': [], '晨兴': [], 'pdb': [], 'zip': [], 'epub': [], '晨兴pdf': [],
                    # 2026-05 collection 行新类型（缺 key 会在下方合并时被静默丢弃）
                    'ppt': [], 'pdf': [], 'video': [], 'audio': [], 'image': [], 'doc': [],
                }
                docs = process_resource_page(session, resource)
                for key, value in docs.items():
                    if key in aggregated:
                        aggregated[key].extend(value)
                if any(aggregated.values()):
                    all_docs.extend(download_documents(session, aggregated, folder_name, training['id'], resource['id']))
        time.sleep(1)
    return all_docs


def parse_playwright_downloads(values: Optional[Sequence[str]]) -> Sequence[Tuple[str, Optional[str]]]:
    if not values:
        return []
    parsed: List[Tuple[str, Optional[str]]] = []
    for entry in values:
        file_id, _, filename = entry.partition('=')
        parsed.append((file_id.strip(), filename.strip() or None))
    return parsed


def ensure_playwright_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


class NotionPlaywrightHelper:
    def __init__(self, url: str, headless: bool = True):
        self.url = url
        self.headless = headless

    def run(self, downloads: Sequence[Tuple[str, Optional[str]]], output_dir: Path) -> None:
        if not PLAYWRIGHT_AVAILABLE or sync_playwright is None:
            print("Playwright 未安装，先执行 `pip install playwright` 并运行 `playwright install chromium`. ")
            return
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=self.headless)
            context = browser.new_context()
            page = context.new_page()
            page.goto(self.url, wait_until='domcontentloaded')
            time.sleep(2)  # 等待页面加载完成
            
            if downloads:
                download_dir = ensure_playwright_dir(output_dir)
                download_using_playwright(context, downloads, download_dir)
            
            browser.close()


def download_using_playwright(context, downloads: Sequence[Tuple[str, Optional[str]]], output_dir: Path) -> None:
    for file_id, override in downloads:
        signed_url = fetch_signed_url_from_request(context.request, file_id)
        if not signed_url:
            continue
        save_file_from_request(context.request, signed_url, override, output_dir)


def fetch_signed_url_from_request(request, file_id: str) -> Optional[str]:
    body = {'files': [{'id': file_id, 'table': 'block'}]}
    try:
        response = request.post(SIGNED_URL_ENDPOINT, headers=DOWNLOAD_HEADERS, data=dumps(body))
    except Exception as exc:  # pragma: no cover
        print(f"签名请求失败：{exc}")
        return None
    if response.status != 200:
        text = getattr(response, 'text', '')
        print(f"签名 URL 请求失败 ({response.status})：{text}")
        return None
    results = response.json().get('results', [])
    if not results:
        print(f"签名结果为空：{file_id}")
        return None
    signed_url = results[0].get('signedUrl')
    if not signed_url:
        print(f"签名 URL 为空：{file_id}")
    return signed_url


def save_file_from_request(request, url: str, override_name: Optional[str], output_dir: Path) -> None:
    filename = override_name or Path(url).name
    target = output_dir / filename
    
    # 如果文件已存在,先计算MD5
    existing_md5 = None
    if target.exists() and target.stat().st_size > 0:
        existing_md5 = calculate_file_md5(target)
        print(f"文件已存在: {filename}, MD5: {existing_md5}")
    
    response = request.get(url)
    if response.status != 200:
        print(f"下载失败 ({response.status})：{url}")
        return
    
    # 计算新文件的MD5
    new_content = response.body()
    new_md5 = hashlib.md5(new_content).hexdigest()
    
    # 如果MD5相同,跳过
    if existing_md5 and existing_md5 == new_md5:
        print(f"[OK] MD5相同，跳过: {target}")
        return
    
    # MD5不同或文件不存在,写入新文件
    target.write_bytes(new_content)
    if existing_md5:
        print(f"Playwright 已更新（MD5不同）：{target}")
    else:
        print(f"Playwright 已下载：{target}")


# 浏览器可执行文件覆盖（NOTION_BROWSER_EXECUTABLE）：
# Playwright 默认下载的 headless shell 缺失时（如下载中断/受限环境），
# 可指定本机已有的完整版 Chromium chrome.exe 路径；CI 未设置时行为不变。
BROWSER_EXECUTABLE = os.getenv('NOTION_BROWSER_EXECUTABLE') or None


def _launch_chromium(p):
    if BROWSER_EXECUTABLE:
        print(f"使用指定浏览器: {BROWSER_EXECUTABLE}")
        return p.chromium.launch(headless=True, executable_path=BROWSER_EXECUTABLE)
    return p.chromium.launch(headless=True)


def _page_interactive(page) -> bool:
    """页面是否水合为交互版（有 button 元素）。

    Notion 公开站有两条渲染路径：完整水合版（文件卡片为 button、
    可点击下载）与 SSR 静态版（无 button，仅展示）。自动化浏览器
    偶尔被判定为低性能客户端（PageLoader: loserAborted）只给 SSR 版。
    """
    try:
        # Notion 新版按钮为 div[role=button]，并非原生 <button>
        return page.evaluate('document.querySelectorAll("button, [role=button]").length') > 0
    except Exception:
        return False


def wait_for_interactive_page(page, timeout_s: int = INTERACTIVE_WAIT_TIMEOUT_S) -> bool:
    """轮询等待页面水合为交互版，期间滚动触发懒渲染。

    Notion 渲染是渐进式的：SSR HTML 先出，JS 接管与虚拟列表渲染
    较慢；实测滚动能触发文件卡片渲染（SSR 版等待 45s 无按钮、
    滚动后即可点击）。每 5 秒滚动一轮直到出现 button。
    """
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if _page_interactive(page):
            return True
        scroll_full_page(page)
        if _page_interactive(page):
            return True
        time.sleep(3)
    return _page_interactive(page)


def expand_collapsed_toggles(page) -> None:
    """展开所有折叠标题（toggle heading）：折叠内容不在 DOM 中，
    文件卡片按钮找不到（2026-06 起资源 zip 挂折叠标题下）。
    兼容中英文界面（Open / 打开）；按钮展开后名称变为 Close / 关闭。
    """
    open_buttons = re.compile(r'^(Open|打开)$')
    for _ in range(100):
        clicked = False
        try:
            opens = page.get_by_role('button', name=open_buttons)
            if opens.count() > 0:
                opens.first.click(timeout=3000)
                time.sleep(0.2)
                clicked = True
        except Exception:
            clicked = False
        if not clicked:
            break


def scroll_full_page(page) -> None:
    """步进滚动触发虚拟列表全量渲染。"""
    try:
        h = page.evaluate("document.body.scrollHeight")
        for y in range(0, h + 2000, 2000):
            page.evaluate(f"window.scrollTo(0, {y})")
            time.sleep(0.2)
        page.evaluate("window.scrollTo(0, 0)")
        time.sleep(0.8)
    except Exception:
        pass


def click_file_download(page, filename: str):
    """点击文件卡片触发下载，返回下载对象或 None。

    2026-06 起公开站水合后文件卡片是 <button>（非旧版 <a> 标签），
    优先按 accessible name 匹配 button；旧 DOM 场景回退 text 选择器。
    """
    candidates = [
        ('role-button', lambda: page.get_by_role('button', name=filename).first),
        ('text', lambda: page.locator(f'text={filename}').first),
        ('a-has-text', lambda: page.locator(f'a:has-text("{filename}")').first),
    ]
    for label, get_locator in candidates:
        try:
            locator = get_locator()
            if locator.count() == 0:
                continue
            locator.scroll_into_view_if_needed(timeout=CLICK_TIMEOUT_MS)
            time.sleep(0.4)
            with page.expect_download(timeout=DOWNLOAD_START_TIMEOUT_MS) as dl_info:
                locator.click(timeout=CLICK_TIMEOUT_MS, force=True)
            return dl_info.value
        except Exception as e:
            print(f"    点击下载（{label}）失败: {str(e)[:70]}")
            continue
    return None


def playwright_downloads(all_docs: List[Dict[str, Any]]) -> None:
    """Download all documents using Playwright (primary download method)."""
    if not all_docs:
        print("没有需要下载的文档。")
        return
    if not PLAYWRIGHT_AVAILABLE or sync_playwright is None:
        print("Playwright 未安装，无法下载（`pip install playwright && playwright install chromium`）。")
        return

    print(f"开始使用 Playwright 下载 {len(all_docs)} 个文档...")
    total_success = 0
    total_failed = 0
    session = create_session()
    
    # 按 resource_id 分组文档
    from collections import defaultdict
    docs_by_resource: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for doc in all_docs:
        docs_by_resource[doc['resource_id']].append(doc)
    
    with sync_playwright() as p:
        browser = _launch_chromium(p)
        context = browser.new_context(accept_downloads=True)
        
        # 注入 token_v2 认证 cookie — Notion 文件下载必须认证
        # 公开页面可浏览但附件 URL 返回 404，getSignedUrls 也需要登录态
        if NOTION_TOKEN:
            context.add_cookies([
                {'name': 'token_v2', 'value': NOTION_TOKEN, 'domain': '.notion.so', 'path': '/'},
            ])
        page = context.new_page()
        
        # 对每个 resource 分组下载
        for resource_id, docs in docs_by_resource.items():
            # 访问该资源页面（包含附件的页面）
            resource_url = f"https://mygoodland.notion.site/{resource_id.replace('-', '')}"
            print(f"\n访问资源页面: {resource_url}")
            try:
                page.goto(resource_url, wait_until='domcontentloaded', timeout=60000)
                page.wait_for_load_state('domcontentloaded')
                # 等待水合为交互版（边等边滚触发懒渲染）
                if not wait_for_interactive_page(page, timeout_s=INTERACTIVE_WAIT_TIMEOUT_S):
                    print("[WARN] 页面未水合为交互版（Notion SSR/loser 降级），点击下载可能失败")
                # 展开折叠标题 + 再滚动一轮（展开会新增内容，需重新触发渲染）
                expand_collapsed_toggles(page)
                scroll_full_page(page)
            except Exception as e:
                print(f"访问页面失败: {e}")
                total_failed += len(docs)
                continue
            
            # 下载该资源页面下的所有文档
            for doc in docs:
                # 先下载到临时目录 tmp_downloads
                temp_download_dir = Path('tmp_downloads') / doc['folder']
                if not temp_download_dir.exists():
                    temp_download_dir.mkdir(parents=True, exist_ok=True)
                
                # 最终目标路径: PDB/ZIP 文件存放到对应子目录
                if doc['doc_type'] == 'pdb':
                    download_dir = Path('resource') / 'pdb' / doc['folder']
                else:
                    download_dir = Path('resource') / doc['folder']
                if not download_dir.exists():
                    download_dir.mkdir(parents=True, exist_ok=True)
                filename = doc['filename']
                original_filename = doc['original_filename']
                target_path = download_dir / filename
                temp_path = temp_download_dir / filename
                
                # 检查文件是否已存在
                if target_path.exists() and target_path.stat().st_size > 0:
                    # 大文件已存在直接跳过，避免每次重新下载做 MD5 校验
                    if target_path.stat().st_size > MAX_MD5_RECHECK_BYTES:
                        print(f"  [OK] 已存在且为大文件，跳过重复校验: {filename}")
                        total_success += 1
                        continue
                    print(f"  文件已存在: {filename}, 检查MD5...")
                    existing_md5 = calculate_file_md5(target_path)
                    try:
                        dl = click_file_download(page, original_filename)
                        if dl is not None:
                            dl.save_as(temp_path)
                            new_md5 = calculate_file_md5(temp_path)
                            if existing_md5 == new_md5:
                                print(f"  [OK] MD5相同，跳过: {filename}")
                                temp_path.unlink()
                                total_success += 1
                                continue
                            print(f"  MD5不同，从临时目录移动到resource: {filename}")
                            shutil.move(str(temp_path), str(target_path))
                            print(f"  [OK] 已更新：{target_path}")
                            process_downloaded_file(target_path, doc['doc_type'])
                            total_success += 1
                            continue
                        print(f"  临时下载失败，保留现有文件")
                        total_success += 1
                        continue
                    except Exception as e:
                        print(f"  MD5校验失败: {e}, 保留现有文件")
                        if temp_path.exists():
                            temp_path.unlink()
                        total_success += 1
                        continue

                try:
                    print(f"  准备下载: {original_filename}")
                    downloaded = False

                    # 优先签名直链（不依赖页面水合/点击卡片，CI 中最稳）
                    if try_download_via_signed_url(session, doc, temp_path, target_path):
                        print(f"  [OK] 签名直链下载成功：{target_path}")
                        process_downloaded_file(target_path, doc['doc_type'])
                        total_success += 1
                        downloaded = True
                    else:
                        # 兜底：点击文件卡片触发下载。
                        dl = click_file_download(page, original_filename)
                        if dl is None:
                            # 重试一次：等待水合/展开/滚动后再点（渐进渲染下
                            # 首次点击可能早于卡片渲染完成）
                            wait_for_interactive_page(page, timeout_s=10)
                            expand_collapsed_toggles(page)
                            scroll_full_page(page)
                            dl = click_file_download(page, original_filename)
                        if dl is not None:
                            dl.save_as(temp_path)
                            shutil.move(str(temp_path), str(target_path))
                            print(f"  [OK] 点击下载成功：{target_path}")
                            process_downloaded_file(target_path, doc['doc_type'])
                            total_success += 1
                            downloaded = True

                    if not downloaded:
                        total_failed += 1
                        print(f"  [FAIL] 点击下载失败: {original_filename}")
                        print(f"         （页面未水合为交互版，或元素未渲染。")
                        print(f"          签名直链与点击兜底均失败。）")

                except Exception as e:
                    print(f"  下载失败 {filename}: {e}")
                    total_failed += 1

                time.sleep(0.3)
        
        browser.close()
    
    # 清理临时下载目录
    tmp_dir = Path('tmp_downloads')
    if tmp_dir.exists():
        try:
            shutil.rmtree(tmp_dir)
            print(f"\n[OK] 已清理临时目录: {tmp_dir}")
        except Exception as e:
            print(f"\n⚠ 清理临时目录失败: {e}")
    
    print('=' * 80)
    print(f"Playwright 下载完成: 成功 {total_success}，失败 {total_failed}")
    print('=' * 80)


def main() -> None:
    parser = ArgumentParser(description="Notion 文档下载器（自动使用 Playwright 回退下载）")
    parser.add_argument('--url', default=BASE_URL, help='Notion 页面 URL')
    parser.add_argument('--only-images', action='store_true', help='只下载标语诗歌图片，跳过Word文档')
    parser.add_argument('--only', action='append', default=[], metavar='TYPE',
                        help='只下载指定类型文档，可多次传入（可选值：经文/听抄/晨兴/晨兴pdf/pdb/zip/epub/ppt/pdf/video/audio/image/doc）')
    parser.add_argument('--only-row', default=None, metavar='KEYWORD',
                        help='只处理 collection_view 数据库中标题含指定关键词的行（如「资源」，下载打包文件不下载媒体）')
    parser.add_argument('--pdb', action='store_true', help='补充下载PDB文件（仅 < 2025-04 的老训练，正常模式已覆盖新训练）')
    parser.add_argument('--only-burden', action='store_true',
                        help='只抓取每篇「负担应用」内容到 resource/{训练}/training-burden.json，不处理文档')
    parser.add_argument('--dry-run', action='store_true', help='只扫描 Notion 页面，不实际下载（用于调试）')
    args = parser.parse_args()
    print('=' * 80)
    print('Notion文档下载器启动')
    print('=' * 80)
    if args.pdb:
        print('目标: 补充下载老训练（< 2025-04）的 PDB 文件')
        print('保存位置: resource/pdb/{training}/')
    elif args.only_burden:
        print('目标: 只抓取每篇「负担应用」内容')
        print('保存位置: resource/{training}/training-burden.json')
    elif args.only_images:
        print('目标: 下载标语诗歌图片')
    elif args.only_row:
        print(f'目标: 只下载 collection 数据库中标题含「{args.only_row}」的行（打包文件，不含媒体）')
    else:
        print('目标: 下载训练资源（Word文档 + PDB + EPUB + 标语诗歌图片；默认跳过 ppt/pdf/图片/Word/音视频）')
        print('类型: 经文、听抄、晨兴、晨兴pdf、PDB、EPUB、ZIP、标语诗歌（媒体类型需显式 --only 才下载）')
    if args.dry_run:
        print('模式: DRY-RUN（只扫描，不下载）')
    print('=' * 80)
    start_time = time.time()
    all_docs: List[Dict[str, Any]] = []
    try:
        all_docs = download_notion_documents(args.url, args.only_images, args.pdb,
                                              args.only, only_row=args.only_row,
                                              burden_only=args.only_burden,
                                              dry_run=args.dry_run)
    except KeyboardInterrupt:
        print('\n\n用户中断下载')
    except Exception as error:
        print(f"\n\n程序异常: {error}")
        import traceback
        traceback.print_exc()
    else:
        elapsed = time.time() - start_time
        print('=' * 80)
        print(f"扫描完成, 耗时: {elapsed:.1f} 秒")
        print('=' * 80)
    
    if all_docs and not args.only_images:
        filtered = filter_docs_by_type(all_docs, args.only)
        if args.only:
            dropped = len(all_docs) - len(filtered)
            print(f"[ONLY] 类型过滤: {len(all_docs)} -> {len(filtered)} 个（跳过 {dropped} 个其他类型）")
        # 自动下载默认排除站点生成不消费的媒体/文档类型（仓库不保存，避免每次白下载）
        before_exclude = len(filtered)
        filtered = exclude_docs_by_default(filtered, args.only)
        if len(filtered) != before_exclude:
            print(f"[SKIP] 默认排除未使用资源类型（{'/'.join(DEFAULT_EXCLUDED_DOC_TYPES)}）: "
                  f"跳过 {before_exclude - len(filtered)} 个"
                  f"（如需下载请显式使用 --only TYPE）")
        if args.dry_run:
            print(f"\n[DRY-RUN] 共找到 {len(filtered)} 个待下载文档:")
            for doc in filtered[:20]:
                print(f"  [{doc['doc_type']}] {doc['folder']}/{doc['filename']}")
            if len(filtered) > 20:
                print(f"  ... 还有 {len(filtered) - 20} 个")
        elif filtered:
            playwright_downloads(filtered)


if __name__ == '__main__':
    try:
        main()
    except Error as error:
        print(f'Playwright 错误: {error}')
        sys.exit(1)
