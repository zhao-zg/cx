# -*- coding: utf-8 -*-
"""负担应用单独抓取单测。

锁定：
1. 篇号解析（第01篇 / 第一篇 / 第十二篇）与篇题前缀清理
2. find_chapter_pages 同时支持「篇=训练页直接子页面」与「篇=collection_view 行」
3. parse_burden_page：跳过篇题行/「负担应用：」标签，按序号识别标题层级，
   兼容 Notion 中各篇样式不统一（全部 header_4 / sub_sub_header 等）
4. sync_training_burden：写入 resource/{训练}/training-burden.json，内容未变化不重写
5. download_notion_documents 的 burden_only 模式只抓负担、不扫描/下载文档
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import down_resource  # noqa: E402


def _page_block(block_id, title, content=None):
    return {'value': {'id': block_id, 'type': 'page',
                      'properties': {'title': [[title]]},
                      'content': content or []}}


def _row_block(block_id, title):
    return {'value': {'id': block_id, 'type': 'page',
                      'properties': {'name': [[title]]}}}


def _text_block(block_id, block_type, text):
    return {'value': {'id': block_id, 'type': block_type,
                      'properties': {'title': [[text]]}}}


class ChapterNumberTests(unittest.TestCase):
    def test_parse_arabic_and_chinese_numbers(self):
        cases = {
            '第01篇\u3000门徒': 1,
            '第一篇    “坚定持续地祷告”': 1,
            '第二篇    亚伯拉罕的神见于祂对待亚伯拉罕的事': 2,
            '第九篇    祝福': 9,
            '第十篇 样本': 10,
            '第十二篇 样本': 12,
            '第二十篇 样本': 20,
            '第九十九篇 样本': 99,
            '第100篇 样本': 100,
        }
        for title, expected in cases.items():
            self.assertEqual(down_resource.parse_chapter_number(title), expected, title)

    def test_non_chapter_titles_return_none(self):
        for title in ('鸟瞰交通', '资源', '负担应用', '第一周 神的喜悦', '标语', ''):
            self.assertIsNone(down_resource.parse_chapter_number(title), title)

    def test_strip_chapter_prefix(self):
        self.assertEqual(
            down_resource.strip_chapter_prefix('第二篇\u3000亚伯拉罕的神'),
            '亚伯拉罕的神')
        self.assertEqual(
            down_resource.strip_chapter_prefix('第01篇  门徒、信徒、圣徒和基督徒'),
            '门徒、信徒、圣徒和基督徒')


class FindChapterPagesTests(unittest.TestCase):
    def setUp(self):
        self._saved = {
            'load_page_blocks': down_resource.load_page_blocks,
            'find_collection_view': down_resource.find_collection_view,
            'query_collection_rows': down_resource.query_collection_rows,
        }

    def tearDown(self):
        for name, fn in self._saved.items():
            setattr(down_resource, name, fn)

    def test_direct_page_children(self):
        universe = {
            'training-1': _page_block('training-1', '2026-04 夏季训练',
                                      ['p2', 'note', 'p1']),
            'p1': _page_block('p1', '第一篇\u3000门徒'),
            'p2': _page_block('p2', '第二篇\u3000永远的生命'),
            'note': _page_block('note', '鸟瞰交通'),
        }
        down_resource.load_page_blocks = lambda session, pid: (
            {k: v for k, v in universe.items() if k == pid or k in (universe[pid]['value'].get('content') or [])}
        )
        down_resource.find_collection_view = lambda session, pid: None
        pages = down_resource.find_chapter_pages(None, {'id': 'training-1'})
        self.assertEqual([(p['number'], p['id']) for p in pages], [(1, 'p1'), (2, 'p2')])
        # 篇题行用于后续标题展示与匹配
        self.assertIn('门徒', pages[0]['title'])

    def test_collection_rows(self):
        universe = {
            'training-2': _page_block('training-2', '2026-05 秋季长老训练', ['cv-1']),
            'cv-1': {'value': {'id': 'cv-1', 'type': 'collection_view'}},
        }
        down_resource.load_page_blocks = lambda session, pid: (
            {k: v for k, v in universe.items() if k == pid or k in (universe[pid]['value'].get('content') or [])}
        )
        down_resource.find_collection_view = lambda session, pid: {
            'id': 'cv-1', 'collection_id': 'coll-1', 'space_id': 's-1'}
        rows = [
            _row_block('row-res', '资源'),
            _row_block('row-2', '第二篇    和好的职事'),
            _row_block('row-1', '第一篇    “坚定持续地祷告”'),
        ]
        down_resource.query_collection_rows = (
            lambda session, collection_id, cv_block_id, space_id: rows)
        pages = down_resource.find_chapter_pages(None, {'id': 'training-2'})
        self.assertEqual([(p['number'], p['id']) for p in pages], [(1, 'row-1'), (2, 'row-2')])


class ParseBurdenPageTests(unittest.TestCase):
    def test_header4_page_skips_title_and_label(self):
        """2026-05 第二篇形态：正文和标题全用 header_4，靠序号区分标题/段落。"""
        blocks = {
            'page': _page_block('page', '负担应用', ['b1', 'b2', 'b3', 'b4', 'b5']),
            'b1': _text_block('b1', 'sub_header', '第二篇 亚伯拉罕的神见于祂对待亚伯拉罕的事'),
            'b2': _text_block('b2', 'sub_sub_header', '负担应用：'),
            'b3': _text_block('b3', 'header_4', '一、经历亚伯拉罕的神是荣耀的神——“荣耀的神向他显现”（徒七2）'),
            'b4': _text_block('b4', 'header_4', '神借着一再向亚伯拉罕显现，将祂自己灌输到他里面，使他经历属灵的注入。'),
            'b5': _text_block('b5', 'header_4', '二、经历亚伯拉罕的神是全丰全足的神——对付肉体，享受供应。（创十七）'),
        }
        parsed = down_resource.parse_burden_page(blocks, 'page')
        self.assertEqual(parsed[0], {'type': 'heading', 'level': 1,
                                     'text': '一、经历亚伯拉罕的神是荣耀的神——“荣耀的神向他显现”（徒七2）'})
        self.assertEqual(parsed[1]['type'], 'paragraph')
        self.assertTrue(parsed[1]['text'].startswith('神借着一再向亚伯拉罕显现'))
        self.assertEqual(parsed[2]['type'], 'heading')
        self.assertEqual(parsed[2]['level'], 1)
        # 篇题行和「负担应用：」标签不入内容
        joined = ' '.join(b['text'] for b in parsed)
        self.assertNotIn('第二篇 亚伯拉罕的神见于', joined)
        self.assertNotIn('负担应用：', joined)

    def test_numbered_levels_and_nested_children(self):
        blocks = {
            'page': _page_block('page', '负担应用', ['b1', 'b2', 'b3', 'b4', 'b5', 'b6']),
            'b1': _text_block('b1', 'header', '第一篇 测试篇'),
            'b2': _text_block('b2', 'sub_sub_header', '一、大点。'),
            'b3': _text_block('b3', 'sub_sub_header', '1、第二层小点。'),
            'b4': _text_block('b4', 'sub_sub_header', '（一）第三层小点'),
            'b5': {'value': {'id': 'b5', 'type': 'toggle', 'properties': {'title': [['']]},
                             'content': ['child-1', 'child-2']}},
            'child-1': _text_block('child-1', 'sub_sub_header', '（1）第四层小点'),
            'child-2': _text_block('child-2', 'text', '嵌套容器里的正文段落。'),
            'b6': _text_block('b6', 'sub_sub_header', '　：'),
        }
        parsed = down_resource.parse_burden_page(blocks, 'page')
        self.assertEqual([(b['type'], b.get('level')) for b in parsed],
                         [('heading', 1), ('heading', 2), ('heading', 2),
                          ('heading', 3), ('paragraph', None)])
        self.assertEqual(parsed[-1]['text'], '嵌套容器里的正文段落。')

    def test_short_heading_block_without_number(self):
        blocks = {
            'page': _page_block('page', '负担应用', ['b1', 'b2']),
            'b1': _text_block('b1', 'sub_header', '前言：'),
            'b2': _text_block('b2', 'sub_header', '这是一段没有句号但很长的正文用于确认不会被误判成标题的测试文字内容补充更多字'),
        }
        parsed = down_resource.parse_burden_page(blocks, 'page')
        self.assertEqual(parsed[0]['type'], 'heading')
        self.assertEqual(parsed[1]['type'], 'paragraph')

    def test_empty_page_returns_empty_list(self):
        self.assertEqual(down_resource.parse_burden_page({'page': _page_block('page', '负担应用')}, 'page'), [])

    def test_marks_runs_preserved(self):
        """原始内容的重点标记（加粗/下划线/字体颜色）随 runs 保留；Notion h 标记 → 字体颜色。"""
        blocks = {
            'page': _page_block('page', '负担应用', ['b1', 'b2']),
            'b1': {'value': {'id': 'b1', 'type': 'header_4', 'properties': {'title': [
                ['一、认识神——', [['b'], ['h', 'red']]],
                ['以神作源头。', [['b'], ['h', 'blue']]],
            ]}}},
            'b2': {'value': {'id': 'b2', 'type': 'header_4', 'properties': {'title': [
                ['神借着一再', [['b']]],
                ['向他显现', [['b'], ['_'], ['h', 'teal']]],
                ['，改变一切。', [['b']]],
                ['参考链接', [['a', 'https://example.com'], ['b']]],
            ]}}},
        }
        parsed = down_resource.parse_burden_page(blocks, 'page')
        self.assertEqual(parsed[0]['text'], '一、认识神——以神作源头。')
        self.assertEqual(parsed[0]['runs'], [
            {'text': '一、认识神——', 'marks': ['b', 'color:red']},
            {'text': '以神作源头。', 'marks': ['b', 'color:blue']},
        ])
        self.assertEqual(parsed[1]['text'], '神借着一再向他显现，改变一切。参考链接')
        self.assertEqual(parsed[1]['runs'], [
            {'text': '神借着一再', 'marks': ['b']},
            {'text': '向他显现', 'marks': ['b', 'u', 'color:teal']},
            {'text': '，改变一切。参考链接', 'marks': ['b']},
        ])

    def test_plain_block_has_no_runs_key(self):
        blocks = {
            'page': _page_block('page', '负担应用', ['b1']),
            'b1': _text_block('b1', 'text', '没有格式的正文段落。'),
        }
        parsed = down_resource.parse_burden_page(blocks, 'page')
        self.assertEqual(parsed, [{'type': 'paragraph', 'text': '没有格式的正文段落。'}])
        self.assertNotIn('runs', parsed[0])

    def test_runs_merge_identical_marks_and_normalize_spaces(self):
        blocks = {
            'page': _page_block('page', '负担应用', ['b1']),
            'b1': {'value': {'id': 'b1', 'type': 'text', 'properties': {'title': [
                ['  hello  ', [['b']]],
                [' world', [['b'], ['c', 'red']]],
                ['!', [['b'], ['c', 'red']]],
                ['路径', [['a', 'x'], ['b', 'bad,color']]],
            ]}}},
        }
        parsed = down_resource.parse_burden_page(blocks, 'page')
        self.assertEqual(parsed[0]['runs'], [
            {'text': 'hello ', 'marks': ['b']},
            {'text': 'world!', 'marks': ['b', 'color:red']},
            {'text': '路径', 'marks': ['b']},
        ])
        self.assertEqual(parsed[0]['text'], 'hello world!路径')

    def test_normalize_marks_unknown_or_bad_color_ignored(self):
        self.assertEqual(
            down_resource._normalize_burden_marks([
                ['b'], ['_'], ['i'], ['s'], ['h', 'teal'], ['c', 'red'], ['c'],
                ['h', 'orange_background'], ['h', 'default_background'],
                ['a', 'https://x'], ['bogus'], ['h', 'bad color!'],
            ]),
            ['b', 'u', 'i', 's', 'color:teal', 'color:red', 'code', 'bg:orange', 'bg:default'])


class SyncTrainingBurdenTests(unittest.TestCase):
    def setUp(self):
        self._cwd = os.getcwd()
        self._tmp = tempfile.TemporaryDirectory()
        os.chdir(self._tmp.name)
        self._saved = {
            'build_training_burden': down_resource.build_training_burden,
        }

    def tearDown(self):
        for name, fn in self._saved.items():
            setattr(down_resource, name, fn)
        os.chdir(self._cwd)
        self._tmp.cleanup()

    def test_writes_file_and_skips_unchanged(self):
        payload = {
            'chapters': [
                {'number': 2, 'title': '亚伯拉罕的神', 'page_id': 'p-1',
                 'page_url': 'https://mygoodland.notion.site/p1',
                 'blocks': [{'type': 'heading', 'level': 1, 'text': '一、要点'}]},
            ]
        }
        down_resource.build_training_burden = lambda session, training: payload
        folder = '2026-05 秋季训练'
        down_resource.sync_training_burden(None, {'id': 't-1', 'title': '2026-05 秋季长老训练'}, folder)
        target = Path('resource') / folder / 'training-burden.json'
        self.assertTrue(target.exists())
        import json
        self.assertEqual(json.loads(target.read_text(encoding='utf-8')), payload)

        # 内容未变化：不重写文件（保持 mtime 不变）
        before = target.stat().st_mtime_ns
        down_resource.sync_training_burden(None, {'id': 't-1'}, folder)
        self.assertEqual(target.stat().st_mtime_ns, before)

        # 内容变化：覆盖写入
        payload['chapters'][0]['blocks'][0]['text'] = '一、新要点'
        down_resource.sync_training_burden(None, {'id': 't-1'}, folder)
        self.assertEqual(json.loads(target.read_text(encoding='utf-8'))['chapters'][0]['blocks'][0]['text'],
                         '一、新要点')

    def test_no_content_does_not_write(self):
        down_resource.build_training_burden = lambda session, training: None
        down_resource.sync_training_burden(None, {'id': 't-1'}, '2026-06 感恩节特会')
        self.assertFalse((Path('resource') / '2026-06 感恩节特会' / 'training-burden.json').exists())

    def test_dry_run_does_not_write(self):
        payload = {'chapters': [{'number': 1, 'page_id': 'p', 'blocks': [
            {'type': 'paragraph', 'text': 'x'}]}]}
        down_resource.build_training_burden = lambda session, training: payload
        down_resource.sync_training_burden(None, {'id': 't-1'}, '2026-04 夏季训练', dry_run=True)
        self.assertFalse((Path('resource') / '2026-04 夏季训练' / 'training-burden.json').exists())


class BurdenOnlyModeTests(unittest.TestCase):
    def setUp(self):
        self._saved = {name: getattr(down_resource, name) for name in (
            'create_session', 'find_year_links', 'find_training_links_in_year',
            'sync_training_burden', 'download_documents', 'find_motto_pages',
            'find_resource_pages', 'find_collection_view',
        )}

    def tearDown(self):
        for name, fn in self._saved.items():
            setattr(down_resource, name, fn)

    def test_burden_only_skips_document_scan(self):
        synced = []
        docs_called = []
        down_resource.create_session = lambda: None
        down_resource.find_year_links = lambda session, page_id: [{'id': 'y', 'title': '2026年'}]
        down_resource.find_training_links_in_year = (
            lambda session, year, include_all=False: [
                {'id': 't-1', 'title': '2026-05 秋季长老训练'}])
        down_resource.sync_training_burden = (
            lambda session, training, folder_name, dry_run=False: synced.append((folder_name, dry_run)))
        down_resource.download_documents = lambda *a, **k: docs_called.append(a) or []
        down_resource.find_motto_pages = lambda *a, **k: docs_called.append(a) or None
        down_resource.find_resource_pages = lambda *a, **k: docs_called.append(a) or []

        result = down_resource.download_notion_documents(
            'https://mygoodland.notion.site/11111111222233334444555555555555',
            burden_only=True, dry_run=True)
        self.assertEqual(result, [])
        self.assertEqual(synced, [('2026-05 秋季训练', True)])
        self.assertEqual(docs_called, [], 'burden_only 不应扫描/下载文档')

    def test_normal_mode_syncs_burden_too(self):
        synced = []
        down_resource.create_session = lambda: None
        down_resource.find_year_links = lambda session, page_id: [{'id': 'y', 'title': '2026年'}]
        down_resource.find_training_links_in_year = (
            lambda session, year, include_all=False: [
                {'id': 't-1', 'title': '2026-05 秋季长老训练'}])
        down_resource.sync_training_burden = (
            lambda session, training, folder_name, dry_run=False: synced.append(folder_name))
        down_resource.find_motto_pages = lambda *a, **k: None
        down_resource.find_resource_pages = lambda *a, **k: []
        # collection 兜底：无行 → 直接跳过该训练
        down_resource.find_collection_view = lambda *a, **k: None
        result = down_resource.download_notion_documents(
            'https://mygoodland.notion.site/11111111222233334444555555555555')
        self.assertEqual(result, [])
        self.assertEqual(synced, ['2026-05 秋季训练'])


if __name__ == '__main__':
    unittest.main(verbosity=2)