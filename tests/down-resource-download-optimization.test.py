# -*- coding: utf-8 -*-
"""自动下载优化（排除音视频 / 扫描去重与缓存）单测。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import down_resource  # noqa: E402


def _row_block(title: str, row_id: str = 'row-1') -> dict:
    return {'value': {'id': row_id, 'type': 'page',
                      'properties': {'name': [[title]]}}}


def _page(block_id, title, content, name_prop=False):
    return {'value': {'id': block_id, 'type': 'page',
                      'properties': {('name' if name_prop else 'title'): [[title]]},
                      'content': content}}


def _media(block_id, block_type, file_id, filename):
    return {'value': {'id': block_id, 'type': block_type,
                      'properties': {'source': [[f'attachment:{file_id}:{filename}']]}}}


class ExcludeDefaultMediaTests(unittest.TestCase):
    def test_unused_media_excluded_by_default(self):
        docs = [{'doc_type': t, 'filename': f'x.{t}'} for t in
                ('video', 'audio', 'ppt', 'pdf', 'image', 'doc')]
        docs += [{'doc_type': t, 'filename': f'x.{t}'} for t in
                 ('epub', 'zip', '晨兴pdf', '晨兴', '经文', '听抄', 'pdb')]
        kept = down_resource.exclude_docs_by_default(docs, [])
        self.assertEqual([d['doc_type'] for d in kept],
                         ['epub', 'zip', '晨兴pdf', '晨兴', '经文', '听抄', 'pdb'])

    def test_explicit_only_video_keeps_video(self):
        docs = [{'doc_type': 'video', 'filename': 'a.mp4'},
                {'doc_type': 'audio', 'filename': 'b.mp3'},
                {'doc_type': 'pdf', 'filename': 'c.pdf'}]
        kept = down_resource.exclude_docs_by_default(docs, ['video'])
        self.assertEqual([d['doc_type'] for d in kept], ['video'])

    def test_explicit_only_pdf_keeps_only_pdf(self):
        docs = [{'doc_type': 'video', 'filename': 'a.mp4'},
                {'doc_type': 'audio', 'filename': 'b.mp3'},
                {'doc_type': 'pdf', 'filename': 'c.pdf'},
                {'doc_type': 'image', 'filename': 'd.png'},
                {'doc_type': 'doc', 'filename': 'e.docx'}]
        kept = down_resource.exclude_docs_by_default(docs, ['pdf'])
        self.assertEqual([d['doc_type'] for d in kept], ['pdf'])

    def test_only_non_media_still_excludes_other_media(self):
        docs = [{'doc_type': 'video', 'filename': 'a.mp4'},
                {'doc_type': 'audio', 'filename': 'b.mp3'},
                {'doc_type': 'pdf', 'filename': 'c.pdf'},
                {'doc_type': 'doc', 'filename': 'd.docx'},
                {'doc_type': 'epub', 'filename': 'e.epub'}]
        kept = down_resource.exclude_docs_by_default(docs, ['epub'])
        self.assertEqual([d['doc_type'] for d in kept], ['epub'])


class SubPageDedupAndCacheTests(unittest.TestCase):
    def setUp(self):
        self.original = down_resource.load_page_blocks

    def tearDown(self):
        down_resource.load_page_blocks = self.original

    def test_cyclic_page_reference_terminates_and_drills_once(self):
        universe = {
            'row-1': _page('row-1', '第一篇', ['cat-1'], name_prop=True),
            'cat-1': _page('cat-1', '分类', ['week-1']),
            'week-1': _page('week-1', '周', ['cat-1', 'audio-1']),
            'audio-1': _media('audio-1', 'audio', 'a1', 'msg.mp3'),
        }
        calls = []

        def fake_load(session, page_id):
            calls.append(page_id)
            page = universe.get(page_id)
            if not page:
                return {}
            result = {page_id: page}
            for child_id in page['value'].get('content') or []:
                if child_id in universe:
                    result[child_id] = universe[child_id]
            return result

        down_resource.load_page_blocks = fake_load
        documents = down_resource.process_collection_row(None, _row_block('第一篇'), set())
        self.assertEqual(calls, ['row-1', 'cat-1', 'week-1'])
        self.assertEqual(len(documents.get('audio', [])), 1)

    def test_subpage_cache_reused_across_rows(self):
        universe = {
            'row-1': _page('row-1', '第一篇', ['cat-1'], name_prop=True),
            'row-2': _page('row-2', '第二篇', ['cat-1'], name_prop=True),
            'cat-1': _page('cat-1', '共享分类', ['vid-1']),
            'vid-1': _media('vid-1', 'video', 'v1', 'sharing.mp4'),
        }
        calls = []

        def fake_load(session, page_id):
            calls.append(page_id)
            page = universe.get(page_id)
            if not page:
                return {}
            result = {page_id: page}
            for child_id in page['value'].get('content') or []:
                if child_id in universe:
                    result[child_id] = universe[child_id]
            return result

        down_resource.load_page_blocks = fake_load
        rows = [_row_block('第一篇'), _row_block('第二篇', row_id='row-2')]
        down_resource.process_collection_rows(None, rows)
        self.assertEqual(calls.count('cat-1'), 1, '共享子页应只下钻请求一次')


if __name__ == '__main__':
    unittest.main(verbosity=2)