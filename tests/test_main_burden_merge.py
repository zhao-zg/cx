# -*- coding: utf-8 -*-
"""main.py：training-burden.json → training.json 合并 / 附加 JSON 复制排除测试。"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import main  # noqa: E402


class MergeBurdenTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.batch = self.root / 'resource' / '2026-05 秋季训练'
        self.out = self.root / 'output' / '2026-05'
        self.batch.mkdir(parents=True)
        self.out.mkdir(parents=True)
        self.training = {
            'path': 'local-2026-05',
            'title': '2026-05 秋季训练',
            'chapters': [
                {'number': 1, 'title': '第一篇正题', 'morning_revivals': []},
                {'number': 2, 'title': '第二篇正题', 'morning_revivals': []},
            ],
        }
        self._write_json(self.out / 'training.json', self.training)

    def tearDown(self):
        self._tmp.cleanup()

    @staticmethod
    def _write_json(path, data):
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)

    def _read_training(self):
        with open(self.out / 'training.json', encoding='utf-8') as f:
            return json.load(f)

    def test_merges_by_chapter_number(self):
        self._write_json(self.batch / 'training-burden.json', {
            'chapters': [
                {'number': 1, 'title': '第一篇正题', 'page_id': 'p-1',
                 'page_url': 'https://mygoodland.notion.site/p1',
                 'blocks': [{'type': 'heading', 'level': 1, 'text': '一、要点'},
                            {'type': 'paragraph', 'text': '正文段落'}]},
                {'number': 9, 'page_id': 'p-9', 'blocks': [
                    {'type': 'paragraph', 'text': '不存在的篇'}]},
            ],
        })
        merged = main.merge_burden_into_training(str(self.batch), str(self.out))
        self.assertEqual(merged, 1)
        data = self._read_training()
        ch1, ch2 = data['chapters']
        self.assertEqual(ch1['burden'], {
            'page_id': 'p-1',
            'page_url': 'https://mygoodland.notion.site/p1',
            'blocks': [{'type': 'heading', 'level': 1, 'text': '一、要点'},
                       {'type': 'paragraph', 'text': '正文段落'}],
        })
        self.assertNotIn('burden', ch2)

    def test_missing_burden_file_leaves_training_untouched(self):
        before = (self.out / 'training.json').read_text(encoding='utf-8')
        self.assertEqual(main.merge_burden_into_training(str(self.batch), str(self.out)), 0)
        self.assertEqual((self.out / 'training.json').read_text(encoding='utf-8'), before)

    def test_invalid_burden_json_is_tolerated(self):
        (self.batch / 'training-burden.json').write_text('{bad json', encoding='utf-8')
        self.assertEqual(main.merge_burden_into_training(str(self.batch), str(self.out)), 0)

    def test_empty_chapters_or_blocks_ignored(self):
        self._write_json(self.batch / 'training-burden.json', {
            'chapters': [{'number': 1, 'blocks': []}, {'number': 'x', 'blocks': [{'text': 'a'}]}],
        })
        self.assertEqual(main.merge_burden_into_training(str(self.batch), str(self.out)), 0)
        self.assertNotIn('burden', self._read_training()['chapters'][0])


class CopyExtraJsonsTests(unittest.TestCase):
    def test_training_burden_not_copied_as_extra_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            batch = Path(tmp) / 'batch'
            out = Path(tmp) / 'out'
            batch.mkdir()
            out.mkdir()
            for name in ('training.json', 'training-enchs.json', 'training-burden.json', 'extra-notes.json'):
                (batch / name).write_text('{}', encoding='utf-8')
            copied = main.copy_extra_jsons(str(batch), str(out))
            self.assertEqual(copied, ['extra-notes.json'])
            self.assertTrue((out / 'extra-notes.json').exists())
            for name in ('training.json', 'training-enchs.json', 'training-burden.json'):
                self.assertFalse((out / name).exists(), name)


if __name__ == '__main__':
    unittest.main(verbosity=2)