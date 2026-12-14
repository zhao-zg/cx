# -*- coding: utf-8 -*-
"""顾念微工定时开放：config 规整 + Cloudflare Pages middleware 生成测试"""
import os
import sys
import tempfile
import unittest

# 被测函数会打印 ✓ 等符号；Windows GBK 控制台会抛 UnicodeEncodeError
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding='utf-8')
    except Exception:
        pass

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from main import normalize_sponsor_schedule, generate_sponsor_middleware  # noqa: E402


class TestNormalizeSchedule(unittest.TestCase):
    def test_defaults(self):
        s = normalize_sponsor_schedule({})
        self.assertFalse(s['enabled'])
        self.assertEqual(s['timezone_offset'], 8)
        self.assertEqual(s['allow_start'], 8)
        self.assertEqual(s['allow_end'], 24)
        self.assertIsInstance(s['allow_days'], list)
        self.assertEqual(s['daily_schedule'], {})

    def test_none_and_garbage(self):
        self.assertFalse(normalize_sponsor_schedule(None)['enabled'])
        self.assertFalse(normalize_sponsor_schedule('oops')['enabled'])

    def test_coercion_and_filtering(self):
        s = normalize_sponsor_schedule({
            'enabled': 'true',
            'timezone_offset': '9',
            'allow_start': '6',
            'allow_end': 'bad',
            'allow_days': [1, '2', 9, -1, 1, 'x'],
            'daily_schedule': {'0': {'start': '22', 'end': '2'}, '8': {'start': 1}, 'x': {}},
        })
        self.assertTrue(s['enabled'])
        self.assertEqual(s['timezone_offset'], 9)
        self.assertEqual(s['allow_start'], 6)
        self.assertEqual(s['allow_end'], 24)          # 非法值回退默认
        self.assertEqual(s['allow_days'], [1, 2])     # 去重、去非法
        self.assertEqual(s['daily_schedule'], {'0': {'start': 22, 'end': 2}})

    def test_overnight_window_preserved(self):
        s = normalize_sponsor_schedule({'enabled': True, 'allow_start': 22, 'allow_end': 2})
        self.assertGreater(s['allow_start'], s['allow_end'])


class TestMiddleware(unittest.TestCase):
    def _config(self, enabled=True):
        return {
            'sponsor_schedule': {
                'enabled': enabled,
                'allow_start': 8,
                'allow_end': 18,
                'allow_days': [1, 2, 3, 4, 5],
                'daily_schedule': {'0': {'start': 20, 'end': 22}},
            },
            'sponsor_images': {'wx': 'qr-wx-7k2m.png', 'zfb': 'qr-zfb-3f8a.jpg'},
        }

    def test_enabled_generates_image_only_middleware(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, 'output')
            paths = generate_sponsor_middleware(self._config(True), project_root=tmp, output_dir=out)
            mw = os.path.join(tmp, 'functions', '_middleware.js')
            self.assertEqual(paths[0], mw)
            self.assertTrue(os.path.exists(mw))
            self.assertTrue(os.path.exists(os.path.join(out, 'functions', '_middleware.js')))

            with open(mw, encoding='utf-8') as f:
                js = f.read()
            # 只拦截赞助二维码图片，站点其余请求放行
            self.assertIn('const IMAGE_PREFIX = "/images/";', js)
            self.assertIn('const NAME_PREFIX = "qr-";', js)
            self.assertIn('name.startsWith(NAME_PREFIX)', js)
            self.assertIn('context.next()', js)
            self.assertIn('status: 404', js)
            self.assertNotIn('403', js)
            self.assertNotIn('cx_admin_auth', js)   # 旧整站访问限制已废弃
            self.assertNotIn('BLOCKED', js)
            # 配置已下发到常量
            self.assertIn('const DAILY_SCHEDULE = {"0":[20,22]};', js)
            self.assertIn('const ALLOW_DAYS = [1, 2, 3, 4, 5];', js)
            self.assertIn('const SPONSOR_IMAGES = ["qr-wx-7k2m.png", "qr-zfb-3f8a.jpg"];', js)

    def test_disabled_removes_existing_middleware(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, 'output')
            generate_sponsor_middleware(self._config(True), project_root=tmp, output_dir=out)
            self.assertTrue(os.path.exists(os.path.join(tmp, 'functions', '_middleware.js')))
            self.assertEqual(generate_sponsor_middleware(self._config(False), project_root=tmp, output_dir=out), [])
            self.assertFalse(os.path.exists(os.path.join(tmp, 'functions', '_middleware.js')))
            self.assertFalse(os.path.exists(os.path.join(out, 'functions', '_middleware.js')))

    def test_empty_config_enabled_uses_wide_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            generate_sponsor_middleware({'sponsor_schedule': {'enabled': True}},
                                        project_root=tmp, output_dir=os.path.join(tmp, 'output'))
            with open(os.path.join(tmp, 'functions', '_middleware.js'), encoding='utf-8') as f:
                js = f.read()
            self.assertIn('const ALLOW_START = 8;', js)
            self.assertIn('const ALLOW_END = 24;', js)


if __name__ == '__main__':
    unittest.main()
