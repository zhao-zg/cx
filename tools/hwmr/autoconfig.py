# -*- coding: utf-8 -*-
"""autoconfig.py: 从「晨兴中英对照.pdf」自动推导 hwmr 批次基础配置。

仅当 tools/hwmr/batches/<短名>.json 不存在、但批次目录已有对照 PDF 时由
hwmr.py autoconfig 调用（main.py 构建时兜底触发）。只推导可稳定自动获取的字段：

- footer_filter：扫描 PDF 页脚区（左栏 bottom 50pt），收集含「纲要/纲目/晨兴圣言」+
  「第N页」的行，数字折叠为 \\d+、页/頁与○/〇归一后合并为交替正则；
  找不到 ≥2 次重复的页脚文案则报错，不做猜测。
- meta：取自 OLD 中文底座（output/<短名>/training.json）顶层字段，不猜标题。

title_fixes / seg_rules / ch9d2_special 留空；若自动配置解析或校验不通过，
hwmr.py all 会以非零退出且不安装 training-enchs.json，需要人工核对后再补配置。
"""
import json
import os
import re
from collections import Counter

import pdfplumber

COL_SPLIT_X = 350   # 与 parser.py 一致的 CN/EN 栏切分
FOOT_H = 50         # 页脚区高度（与 parser.py FOOT_H 一致）
ROW_TOL = 4.0       # 行聚类容差

# 解析结果中出现即视为页脚文案残留（与具体 footer_filter 无关，防正则漏配/版式变化）
FOOTER_CONTAM_RE = re.compile(
    r'(?:第\d+周\s*(?:纲要|綱要|纲目|綱目))'
    r'|(?:(?:晨兴圣言|晨興聖言)\s*[-—]?\s*第?\s*\d+\s*[页頁])'
)


class AutoConfigError(RuntimeError):
    """自动配置无法可靠推导。"""


def _footer_lines(pdf_path):
    """逐页提取左栏页脚区候选行（无空格拼接）。"""
    out = []
    with pdfplumber.open(pdf_path) as pdf:
        for page in pdf.pages:
            y_from = max(0.0, page.height - FOOT_H)
            words = [w for w in page.extract_words()
                     if w['x0'] < COL_SPLIT_X and w['top'] >= y_from]
            if not words:
                continue
            words.sort(key=lambda w: (w['top'], w['x0']))
            rows = []
            for w in words:
                if rows and abs(rows[-1][0] - w['top']) < ROW_TOL:
                    rows[-1][1].append(w)
                else:
                    rows.append((w['top'], [w]))
            for _, grp in rows:
                grp.sort(key=lambda x: x['x0'])
                line = re.sub(r'\s+', '', ''.join(x['text'] for x in grp))
                if not line:
                    continue
                if ('页' not in line and '頁' not in line):
                    continue
                if not any(k in line for k in ('纲要', '綱要', '纲目', '綱目',
                                               '晨兴圣言', '晨興聖言')):
                    continue
                if not re.search(r'第\s*\d+\s*[页頁]', line):
                    continue
                out.append(line)
    return out


def _to_pattern(line):
    """页脚样本文案 → 数字通配正则片段（字面量转义，数字变 \\d+）。"""
    t = line.replace('頁', '页').replace('〇', '○')
    esc = re.escape(t)
    esc = esc.replace('页', '[页頁]').replace('○', '[○〇]')
    esc = re.sub(r'\d+', r'\\d+', esc)
    return esc


def derive_footer_filter(pdf_path):
    """从 PDF 页脚提取稳定页脚正则；无法可靠提取时抛 AutoConfigError。"""
    lines = _footer_lines(pdf_path)
    if not lines:
        raise AutoConfigError('PDF 页脚区未找到含「纲要/晨兴圣言」+「第N页」的页脚行')
    counts = Counter(_to_pattern(ln) for ln in lines)
    # 只保留出现 ≥2 次的模板（同一模板覆盖各周/各页重复页脚），过滤单页噪声
    stable = [p for p, c in counts.most_common() if c >= 2]
    if not stable:
        raise AutoConfigError('PDF 页脚文案未形成重复模板（每类仅出现 1 次）')
    if len(stable) > 8:
        raise AutoConfigError(f'PDF 页脚模板异常多（{len(stable)} 类），拒绝自动生成')
    try:
        re.compile('(?:' + '|'.join(stable) + ')')
    except re.error as e:
        raise AutoConfigError(f'自动生成的页脚正则非法: {e}')
    return '(?:' + '|'.join(stable) + ')' if len(stable) > 1 else stable[0]


def build_config(batch_folder, short_name, old_training_path, pdf_path, project_root):
    """根据 PDF + OLD 底座组装基础批次配置（不写盘）。"""
    if not os.path.exists(old_training_path):
        raise AutoConfigError(f'OLD 中文底座不存在: {old_training_path}')
    with open(old_training_path, encoding='utf-8') as f:
        old = json.load(f)
    footer_filter = derive_footer_filter(pdf_path)
    has_listen = any(bool(ch.get('has_listen_block')) for ch in old.get('chapters') or [])
    meta = {
        'path': old.get('path') or f'local-{short_name}',
        'title': old.get('title') or os.path.basename(batch_folder),
        'subtitle': old.get('subtitle') or '',
        'year': str(old.get('year') or short_name[:4]),
        'season': old.get('season') or '',
        'has_listen_block': has_listen,
    }
    rel_pdf = os.path.relpath(pdf_path, project_root).replace('\\', '/')
    return {
        '_comment': '自动生成的 hwmr 基础配置（main.py 兜底）；仅含页脚正则与 OLD 顶层 meta，'
                    'title_fixes/seg_rules 留空，解析/校验不过不会落盘，必要时人工核对补齐。',
        '_auto_generated': True,
        'batch_name': os.path.basename(batch_folder),
        'pdf': rel_pdf,
        'short_name': short_name,
        'meta': meta,
        'title_fixes': [],
        'footer_filter': footer_filter,
        'seg_rules': {},
        'ch9d2_special': None,
        'verify': {'exclude_version': True},
    }


def _count_footer_matches(obj, footer_re, count=0):
    """递归统计解析结果任意字符串中残留的页脚文案命中数。"""
    if isinstance(obj, str):
        return count + (1 if footer_re.search(obj) else 0)
    if isinstance(obj, dict):
        for v in obj.values():
            count = _count_footer_matches(v, footer_re, count)
        return count
    if isinstance(obj, list):
        for v in obj:
            count = _count_footer_matches(v, footer_re, count)
        return count
    return count


def validate_auto_result(result, old, parse_problems, iso_problems=None):
    """自动配置门禁：返回错误列表；非空则不得安装 training-enchs.json。"""
    errors = []
    if parse_problems:
        errors.append(f'解析异常预警 {parse_problems} 处')
    footer_hits = _count_footer_matches(result, FOOTER_CONTAM_RE)
    if footer_hits:
        errors.append(f'解析结果残留页脚文案 {footer_hits} 处'
                      f'（footer_filter 未覆盖或 PDF 版式变化）')
    chapters = result.get('chapters') or []
    old_chapters = old.get('chapters') or []
    if not chapters:
        errors.append('PDF 未解析出任何篇章')
    if len(chapters) != len(old_chapters):
        errors.append(f'篇章数不一致: PDF={len(chapters)} OLD={len(old_chapters)}')
    for i, ch in enumerate(chapters):
        if not str(ch.get('title') or '').strip():
            errors.append(f'第{i + 1}篇标题为空')
        if i < len(old_chapters):
            old_ch = old_chapters[i]
            n_old = len(old_ch.get('morning_revivals') or [])
            n_new = len(ch.get('morning_revivals') or [])
            if n_new != n_old:
                errors.append(f'第{i + 1}篇晨兴天数不一致: PDF={n_new} OLD={n_old}')
    if iso_problems:
        sample = '; '.join(str(x) for x in iso_problems[:3])
        errors.append(f'中英树同构真差异 {len(iso_problems)} 处: {sample}')
    return errors


def _find_batch_folder(project_root, short_name):
    resource_dir = os.path.join(project_root, 'resource')
    if not os.path.isdir(resource_dir):
        raise AutoConfigError(f'resource 目录不存在: {resource_dir}')
    cands = []
    for name in sorted(os.listdir(resource_dir)):
        folder = os.path.join(resource_dir, name)
        if not os.path.isdir(folder):
            continue
        if name == short_name or name.startswith(short_name + ' '):
            cands.append(folder)
    for folder in cands:
        if os.path.exists(os.path.join(folder, '晨兴中英对照.pdf')):
            return folder
    raise AutoConfigError(
        f'未找到含 晨兴中英对照.pdf 的批次目录（resource/{short_name}*）')


def generate_for_short_name(short_name, project_root):
    """CLI 入口逻辑：生成并写入 tools/hwmr/batches/<短名>.json，返回配置 dict。"""
    cfg_path = os.path.join(project_root, 'tools', 'hwmr', 'batches', f'{short_name}.json')
    if os.path.exists(cfg_path):
        raise AutoConfigError(f'批次配置已存在，不覆盖: {cfg_path}')
    batch_folder = _find_batch_folder(project_root, short_name)
    pdf_path = os.path.join(batch_folder, '晨兴中英对照.pdf')
    old_training = os.path.join(project_root, 'output', short_name, 'training.json')
    cfg = build_config(batch_folder, short_name, old_training, pdf_path, project_root)
    os.makedirs(os.path.dirname(cfg_path), exist_ok=True)
    with open(cfg_path, 'w', encoding='utf-8') as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
        f.write('\n')
    return cfg