# -*- coding: utf-8 -*-
"""折叠标题（toggle heading）资源收集的单测。

背景：2026-06 起训练资源页把打包 zip 挂在折叠标题下（网页渲染为可折叠
分区），Notion API 里折叠标题的 type 仍是 sub_sub_header / header_N 等
普通 heading，但带 content 子块。原实现只把 heading 当分区标题（continue），
content 里的 file 块（zip）整批漏扫 —— 每日定时下载任务因此拿不到资源。

另一个关键点：loadPageChunk 只返回「页面/块 + 直接子块」，折叠标题的孙块
是懒加载（不在页面响应里），必须以该块 id 下钻单独请求（与
process_collection_row._walk_media 对 page 子页的处理同理）。

真实样本（2026-06 感恩节特会「资源」行，id=43366d91-b505-8022-...）：
  [sub_sub_header] 'Chinese 中文'  content = [4 个 file zip]（懒加载）
  [sub_sub_header] 'English'       content = [2 个 file zip]（懒加载）
  [header_4]       '纲目要点'       content = []
  [file]           '2026-6感恩節.pptx'
  [text]

本测试锁定：
1. is_collapsible_heading 的判据（heading + content）
2. process_resource_page 递归收集折叠标题 content 里的 file（含懒加载下钻）
3. 普通标题（无 content）不递归，原有行为不变
4. 嵌套折叠标题也能递归
5. scan_page_for_pdb 同步支持折叠标题（含懒加载下钻）
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import down_resource  # noqa: E402


def _heading_block(block_type: str, title: str, content=None, block_id: str = 'h-1') -> dict:
    """构造 heading 块（可带 content 模拟折叠标题）。"""
    return {'value': {'id': block_id, 'type': block_type,
                      'properties': {'title': [[title]]},
                      'content': content or []}}


def _file_block(filename: str, file_id: str, block_id: str) -> dict:
    """构造 Notion file block。"""
    return {'value': {'id': block_id, 'type': 'file',
                      'file_ids': [file_id],
                      'properties': {'title': [[filename]]}}}


class IsCollapsibleHeadingTests(unittest.TestCase):
    """is_collapsible_heading 判据。"""

    def test_heading_with_content_is_collapsible(self):
        blk = _heading_block('sub_sub_header', 'Chinese 中文', content=['f-1'])
        self.assertTrue(down_resource.is_collapsible_heading(
            'sub_sub_header', blk['value']))

    def test_plain_heading_without_content_is_not(self):
        blk = _heading_block('header_4', '纲目要点')
        self.assertFalse(down_resource.is_collapsible_heading(
            'header_4', blk['value']))

    def test_container_is_not_heading(self):
        val = {'type': 'toggle', 'content': ['f-1']}
        self.assertFalse(down_resource.is_collapsible_heading('toggle', val))

    def test_non_heading_with_content_is_not(self):
        val = {'type': 'text', 'content': ['f-1']}
        self.assertFalse(down_resource.is_collapsible_heading('text', val))


class ProcessResourcePageCollapsibleTests(unittest.TestCase):
    """process_resource_page：折叠标题 content 里的 file 必须被收集。

    mock load_page_blocks 返回 2026-06「资源」行的真实结构。
    """

    def _run(self, universe, page_id='res-1', **kwargs):
        saved = down_resource.load_page_blocks
        try:
            def fake(session, pid):
                page_block = universe.get(pid)
                if not page_block:
                    return {}
                result = {pid: page_block}
                for child_id in page_block['value'].get('content') or []:
                    if child_id in universe:
                        result[child_id] = universe[child_id]
                return result
            down_resource.load_page_blocks = fake
            return down_resource.process_resource_page(
                None, {'id': page_id, 'title': '资源'}, **kwargs)
        finally:
            down_resource.load_page_blocks = saved

    def test_collects_zips_under_collapsible_heading_row_context(self):
        """2026-06 真实结构（row_context）：4 中文 zip + 2 英文 zip + 1 pptx 全部扫到。"""
        universe = {
            'res-1': {'value': {'id': 'res-1', 'type': 'page',
                                'properties': {'name': [['资源']]},
                                'content': ['h-zh', 'h-en', 'h-og', 'f-ppt', 't-1']}},
            # 折叠标题「Chinese 中文」带 4 个 zip 子块（懒加载）
            'h-zh': _heading_block('sub_sub_header', 'Chinese 中文',
                                   content=['f-z1', 'f-z2', 'f-z5', 'f-z6'],
                                   block_id='h-zh'),
            'f-z1': _file_block('1 纲目.zip', 'id-z1', 'f-z1'),
            'f-z2': _file_block('2 纲目带经节.zip', 'id-z2', 'f-z2'),
            'f-z5': _file_block('5 听抄稿.zip', 'id-z5', 'f-z5'),
            'f-z6': _file_block('6 晨兴圣言.zip', 'id-z6', 'f-z6'),
            # 折叠标题「English」带 2 个 zip 子块（懒加载）
            'h-en': _heading_block('sub_sub_header', 'English',
                                   content=['f-e1', 'f-e2'], block_id='h-en'),
            'f-e1': _file_block('1 Outlines.zip', 'id-e1', 'f-e1'),
            'f-e2': _file_block('2 Outlines with Verses.zip', 'id-e2', 'f-e2'),
            # 普通标题（无 content）不递归
            'h-og': _heading_block('header_4', '纲目要点'),
            'f-ppt': _file_block('2026-6感恩節.pptx', 'id-ppt', 'f-ppt'),
            't-1': {'value': {'id': 't-1', 'type': 'text'}},
        }
        docs = self._run(universe, row_context=True)
        # 4 个中文 zip + 2 个英文 zip（英文 zip 下载后由解压预检查丢弃）
        self.assertEqual(len(docs['zip']), 6)
        zip_names = {d['filename'] for d in docs['zip']}
        self.assertEqual(zip_names, {'1 纲目.zip', '2 纲目带经节.zip',
                                    '5 听抄稿.zip', '6 晨兴圣言.zip',
                                    '1 Outlines.zip', '2 Outlines with Verses.zip'})
        # pptx 走新媒体通道
        self.assertEqual(len(docs['ppt']), 1)
        self.assertEqual(docs['ppt'][0]['filename'], '2026-6感恩節.pptx')

    def test_collects_zips_without_row_context(self):
        """非 row_context（普通资源子页面）折叠标题下的 zip 同样收集。"""
        universe = {
            'res-1': {'value': {'id': 'res-1', 'type': 'page',
                                'properties': {'title': [['资源']]},
                                'content': ['h-zh']}},
            'h-zh': _heading_block('sub_header', 'Chinese 中文',
                                   content=['f-z6'], block_id='h-zh'),
            'f-z6': _file_block('6 晨兴圣言.zip', 'id-z6', 'f-z6'),
        }
        docs = self._run(universe, row_context=False)
        self.assertEqual(len(docs['zip']), 1)
        self.assertEqual(docs['zip'][0]['filename'], '6 晨兴圣言.zip')

    def test_plain_heading_children_not_scanned(self):
        """普通标题无 content：子块不存在，无回归（原有行为）。"""
        universe = {
            'res-1': {'value': {'id': 'res-1', 'type': 'page',
                                'properties': {'title': [['资源']]},
                                'content': ['h-1']}},
            'h-1': _heading_block('sub_sub_header', '晨兴'),
        }
        docs = self._run(universe, row_context=False)
        self.assertEqual(docs['zip'], [])

    def test_nested_collapsible_heading_recursion(self):
        """嵌套折叠标题：h3 折叠套 h4 折叠套 file。"""
        universe = {
            'res-1': {'value': {'id': 'res-1', 'type': 'page',
                                'properties': {'name': [['资源']]},
                                'content': ['h-outer']}},
            'h-outer': _heading_block('sub_sub_header', 'Chinese 中文',
                                       content=['h-inner'], block_id='h-outer'),
            'h-inner': _heading_block('header_4', '晨兴喂养',
                                      content=['f-z6'], block_id='h-inner'),
            'f-z6': _file_block('6 晨兴圣言.zip', 'id-z6', 'f-z6'),
        }
        docs = self._run(universe, row_context=True)
        self.assertEqual(len(docs['zip']), 1)

    def test_collapsible_heading_inside_container(self):
        """容器（toggle）内套折叠标题，也要递归到 file。"""
        universe = {
            'res-1': {'value': {'id': 'res-1', 'type': 'page',
                                'properties': {'name': [['资源']]},
                                'content': ['tog-1']}},
            'tog-1': {'value': {'id': 'tog-1', 'type': 'toggle',
                                'properties': {'title': [['分区']]},
                                'content': ['h-inner']}},
            'h-inner': _heading_block('header_4', '晨兴喂养',
                                      content=['f-z6'], block_id='h-inner'),
            'f-z6': _file_block('6 晨兴圣言.zip', 'id-z6', 'f-z6'),
        }
        docs = self._run(universe, row_context=True)
        self.assertEqual(len(docs['zip']), 1)


class ScanPageForPdbCollapsibleTests(unittest.TestCase):
    """scan_page_for_pdb：折叠标题 content 里的 PDB 文件同步支持。"""

    def test_pdb_under_collapsible_heading(self):
        universe = {
            'res-1': {'value': {'id': 'res-1', 'type': 'page',
                                'properties': {'title': [['资源']]},
                                'content': ['h-zh']}},
            'h-zh': _heading_block('sub_sub_header', 'Chinese 中文',
                                   content=['f-pdb'], block_id='h-zh'),
            'f-pdb': _file_block('2026-07-TGC.pdb', 'id-pdb', 'f-pdb'),
        }
        saved = down_resource.load_page_blocks

        def fake(session, pid):
            page_block = universe.get(pid)
            if not page_block:
                return {}
            result = {pid: page_block}
            for child_id in page_block['value'].get('content') or []:
                if child_id in universe:
                    result[child_id] = universe[child_id]
            return result

        down_resource.load_page_blocks = fake
        try:
            pdb_docs = down_resource.scan_page_for_pdb(
                None, {'id': 'res-1', 'title': '资源'})
        finally:
            down_resource.load_page_blocks = saved
        self.assertEqual(len(pdb_docs), 1)
        self.assertEqual(pdb_docs[0]['filename'], '2026-07-TGC.pdb')


if __name__ == '__main__':
    unittest.main(verbosity=2)
