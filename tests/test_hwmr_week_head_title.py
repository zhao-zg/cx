# -*- coding: utf-8 -*-
"""周首页英文篇题提取：多行居中标题须完整拼接。

2026-05 实测版式（Georgia-Bold，2~3 行）：
    Knowing and Experiencing the God of Abraham,
    the God of Isaac, and the God of Jacob
    to Become the Israel of God
旧逻辑只取 top<120 的首行，篇题被截成 '…Abraham,'；本测试锁定修复。
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'tools', 'hwmr'))
import parser as hwmr_parser  # noqa: E402


def week_page(en_bold, en_all=None):
    """构造 parse_week_head 所需的最小页面结构。"""
    en_all = en_all if en_all is not None else en_bold
    return {
        'cn_all': [],
        'cn_font': {'kai': []},
        'en_all': en_all,
        'en_font': {'enB': en_bold},
    }


class TestWeekHeadTitleEn(unittest.TestCase):

    def test_multiline_title_after_comma_is_complete(self):
        p = week_page([
            (58.5, 535.4, 'Week One'),
            (93.8, 371.3, 'Knowing and Experiencing the God of Abraham,'),
            (121.2, 416.3, 'the God of Isaac, and the God of Jacob'),
            (148.5, 462.2, 'to Become the Israel of God'),
        ])
        _, title_en, _, _, _, _ = hwmr_parser.parse_week_head(p, [])
        self.assertEqual(
            title_en,
            'Knowing and Experiencing the God of Abraham, '
            'the God of Isaac, and the God of Jacob '
            'to Become the Israel of God')

    def test_title_stops_before_day_marker(self):
        p = week_page([
            (58.5, 535.4, 'Week One'),
            (93.8, 410.1, 'Christ as Our Virtues, the Peace of God,'),
            (123.2, 392.7, 'Our Secret, and the One Who Empowers Us'),
            (225.9, 555.6, '§ Day 1'),
            (256.5, 360.0, 'I. The virtues of Christ for our experience'),
        ])
        _, title_en, _, _, _, _ = hwmr_parser.parse_week_head(p, [])
        self.assertEqual(
            title_en,
            'Christ as Our Virtues, the Peace of God, '
            'Our Secret, and the One Who Empowers Us')

    def test_title_starting_with_open_quote(self):
        p = week_page([
            (58.5, 535.4, 'Week One'),
            (93.8, 492.7, '\u201cSteadfastly in Prayer'),
            (123.2, 448.8, 'and in the Ministry of the Word\u201d'),
        ])
        _, title_en, _, _, _, _ = hwmr_parser.parse_week_head(p, [])
        self.assertEqual(
            title_en,
            '\u201cSteadfastly in Prayer and in the Ministry of the Word\u201d')

    def test_emdash_line_break_joins_without_space(self):
        p = week_page([
            (58.5, 535.4, 'Week One'),
            (93.8, 400.0, 'The Line of Life with Noah\u2014'),
            (121.2, 410.0, 'the Life and Work That Change the Age'),
        ])
        _, title_en, _, _, _, _ = hwmr_parser.parse_week_head(p, [])
        self.assertEqual(
            title_en,
            'The Line of Life with Noah\u2014the Life and Work That Change the Age')
        self.assertNotIn('\u2014 ', title_en)

    def test_single_line_title_unchanged(self):
        p = week_page([
            (58.5, 535.4, 'Week One'),
            (93.8, 407.2, 'Disciples, Believers, Saints, and Christians'),
        ])
        _, title_en, _, _, _, _ = hwmr_parser.parse_week_head(p, [])
        self.assertEqual(title_en, 'Disciples, Believers, Saints, and Christians')

    def test_fallback_when_no_bold_title(self):
        p = week_page(
            [(58.5, 535.4, 'Week One')],
            en_all=[
                (58.5, 535.4, 'Week One'),
                (93.8, 400.0, 'The Up-to-date, Instant, and Living Vision'),
            ],
        )
        _, title_en, _, _, _, _ = hwmr_parser.parse_week_head(p, [])
        self.assertEqual(title_en, 'The Up-to-date, Instant, and Living Vision')


if __name__ == '__main__':
    unittest.main()