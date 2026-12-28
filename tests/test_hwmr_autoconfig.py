# -*- coding: utf-8 -*-
"""TDD: hwmr 自动配置兜底（从对照 PDF 抽页脚 + OLD 标题，解析/校验不过不落盘）。

运行：python -X utf8 -m unittest tests/test_hwmr_autoconfig.py
"""
import os
import re
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'tools', 'hwmr'))

import autoconfig  # noqa: E402

PDF_2026_06 = os.path.join(ROOT, 'resource', '2026-06 感恩节特会', '晨兴中英对照.pdf')
OLD_2026_06 = os.path.join(ROOT, 'output', '2026-06', 'training.json')


class TestFooterPattern(unittest.TestCase):
    def test_to_pattern_digits_and_variants(self):
        pat = autoconfig._to_pattern('二○二六年感恩节国际相调特会第12周纲要—第3页')
        self.assertEqual(pat, '二[○〇]二六年感恩节国际相调特会第\\d+周纲要—第\\d+[页頁]')

    def test_to_pattern_traditional_page(self):
        pat = autoconfig._to_pattern('二○二五年第1周晨兴圣言-第2頁')
        self.assertIn('[页頁]', pat)
        self.assertTrue(re.search(pat, '二〇二五年第9周晨兴圣言-第12頁'))

    @unittest.skipUnless(os.path.exists(PDF_2026_06), '缺少 2026-06 对照 PDF')
    def test_derive_from_real_pdf_covers_all_footers(self):
        pat = autoconfig.derive_footer_filter(PDF_2026_06)
        rx = re.compile(pat)
        self.assertIn('纲要', pat)
        self.assertIn('晨兴圣言', pat)
        self.assertTrue(rx.search('二○二六年感恩节国际相调特会第3周纲要—第12页'))
        self.assertTrue(rx.search('二○二六年感恩节国际相调特会-第6周晨兴圣言-第5页'))
        self.assertFalse(rx.search('二○二六年感恩节国际相调特会正文随选'))
        for line in autoconfig._footer_lines(PDF_2026_06):
            self.assertTrue(rx.search(line), f'页脚未被模板覆盖: {line}')

    def test_missing_footer_raises(self):
        # 不存在的 PDF 直接抛 pdfplumber 异常，属于生成失败路径
        with self.assertRaises(Exception):
            autoconfig.derive_footer_filter(os.path.join(ROOT, 'resource', 'no-such.pdf'))


class TestBuildConfig(unittest.TestCase):
    @unittest.skipUnless(os.path.exists(PDF_2026_06) and os.path.exists(OLD_2026_06),
                         '缺少 2026-06 PDF/OLD 底座')
    def test_meta_from_old_and_marker(self):
        import json
        with open(OLD_2026_06, encoding='utf-8') as f:
            old = json.load(f)
        folder = os.path.join(ROOT, 'resource', '2026-06 感恩节特会')
        cfg = autoconfig.build_config(folder, '2026-06', OLD_2026_06, PDF_2026_06, ROOT)
        self.assertTrue(cfg['_auto_generated'])
        self.assertEqual(cfg['pdf'], 'resource/2026-06 感恩节特会/晨兴中英对照.pdf')
        self.assertEqual(cfg['short_name'], '2026-06')
        self.assertEqual(cfg['meta']['title'], old['title'])
        self.assertEqual(cfg['meta']['subtitle'], old['subtitle'])
        self.assertEqual(cfg['meta']['year'], str(old['year']))
        self.assertTrue(cfg['meta']['has_listen_block'])
        self.assertEqual(cfg['title_fixes'], [])
        self.assertEqual(cfg['seg_rules'], {})
        self.assertTrue(cfg['footer_filter'])


class TestValidateAutoResult(unittest.TestCase):
    def _old(self):
        return {'chapters': [
            {'title': '一', 'morning_revivals': [{}, {}]},
            {'title': '二', 'morning_revivals': [{}, {}]},
        ]}

    def _new(self):
        return {'chapters': [
            {'title': '一', 'morning_revivals': [{}, {}]},
            {'title': '二', 'morning_revivals': [{}, {}]},
        ]}

    def test_pass(self):
        self.assertEqual(
            autoconfig.validate_auto_result(self._new(), self._old(), 0, []), [])

    def test_reject_parse_problems(self):
        errs = autoconfig.validate_auto_result(self._new(), self._old(), 2, [])
        self.assertTrue(any('异常预警' in e for e in errs))

    def test_reject_chapter_count_mismatch(self):
        new = self._new()
        new['chapters'].pop()
        errs = autoconfig.validate_auto_result(new, self._old(), 0, [])
        self.assertTrue(any('篇章数不一致' in e for e in errs))

    def test_reject_day_count_mismatch(self):
        new = self._new()
        new['chapters'][0]['morning_revivals'].pop()
        errs = autoconfig.validate_auto_result(new, self._old(), 0, [])
        self.assertTrue(any('晨兴天数不一致' in e for e in errs))

    def test_reject_empty_title(self):
        new = self._new()
        new['chapters'][1]['title'] = '  '
        errs = autoconfig.validate_auto_result(new, self._old(), 0, [])
        self.assertTrue(any('标题为空' in e for e in errs))

    def test_reject_isomorphism_problems(self):
        errs = autoconfig.validate_auto_result(
            self._new(), self._old(), 0, ['ch1d1  CN 3 vs EN 5'])
        self.assertTrue(any('同构真差异' in e for e in errs))

    def test_reject_footer_contamination(self):
        clean = self._new()
        self.assertEqual(
            autoconfig.validate_auto_result(clean, self._old(), 0, []), [])
        new = self._new()
        new['chapters'][0]['outline_sections'] = [
            {'title': '正文二○二六年感恩节国际相调特会第1周纲要—第2页后续'}]
        errs = autoconfig.validate_auto_result(new, self._old(), 0, [])
        self.assertTrue(any('残留页脚文案' in e for e in errs))
        new2 = self._new()
        new2['chapters'][0]['outline_en'] = [
            {'title': 'text - Week 1 Morning Revival - Page 2'}]
        new2['chapters'][0]['outline_sections'] = [
            {'title': '正文晨兴圣言-第3页残留'}]
        errs2 = autoconfig.validate_auto_result(new2, self._old(), 0, [])
        self.assertTrue(any('残留页脚文案' in e for e in errs2))


if __name__ == '__main__':
    unittest.main()