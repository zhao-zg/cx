# -*- coding: utf-8 -*-
"""签名直链下载（getSignedFileUrls）单测。

背景：Notion 新版附件卡片依赖页面水合后点击，CI 中常因 SSR 降级/中文界面
折叠标题未展开而全部失败。改为优先用附件块规范 URL 换签名直链直接下载，
点击仅作兜底。
"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import down_resource  # noqa: E402


class _FakeResponse:
    def __init__(self, status_code=200, json_data=None, chunks=None):
        self.status_code = status_code
        self._json = json_data or {}
        self._chunks = chunks or []

    def json(self):
        return self._json

    def iter_content(self, chunk_size=1):
        for chunk in self._chunks:
            yield chunk


class _FakeSession:
    def __init__(self, post_response=None, get_response=None):
        self.post_response = post_response
        self.get_response = get_response
        self.posts = []
        self.gets = []

    def post(self, url, json=None, timeout=None):
        self.posts.append({'url': url, 'json': json})
        return self.post_response

    def get(self, url, timeout=None, stream=False):
        self.gets.append(url)
        return self.get_response


class ExtractSourceFilenameTests(unittest.TestCase):
    def test_attachment_source(self):
        value = {'properties': {'source': [['attachment:file-1:2026-ITBC-hwmr-enchs.pdf']]}}
        self.assertEqual(down_resource.extract_source_filename(value), '2026-ITBC-hwmr-enchs.pdf')

    def test_missing_source(self):
        self.assertIsNone(down_resource.extract_source_filename({'properties': {}}))
        self.assertIsNone(down_resource.extract_source_filename(
            {'properties': {'source': [['https://example.com/a.pdf']]}}))


class GetSignedFileDownloadUrlTests(unittest.TestCase):
    def setUp(self):
        down_resource.SIGNED_FILE_URL_CACHE.clear()

    def test_builds_canonical_url_and_permission_record(self):
        session = _FakeSession(post_response=_FakeResponse(
            json_data={'signedUrls': ['https://file.notion.so/f/signed']}))
        url = down_resource.get_signed_file_download_url(
            session, 'file-1', 'block-1', 'space-1', '2026-ITBC-hwmr-enchs.pdf')
        self.assertEqual(url, 'https://file.notion.so/f/signed')
        self.assertEqual(len(session.posts), 1)
        posted = session.posts[0]
        self.assertEqual(posted['url'], down_resource.SIGNED_FILE_URLS_ENDPOINT)
        self.assertEqual(posted['json']['urls'][0]['permissionRecord'],
                         {'id': 'block-1', 'table': 'block'})
        self.assertIn('/space-1/file-1/2026-ITBC-hwmr-enchs.pdf', posted['json']['urls'][0]['url'])

    def test_missing_fields_returns_none_without_request(self):
        session = _FakeSession(post_response=_FakeResponse())
        self.assertIsNone(down_resource.get_signed_file_download_url(
            session, 'file-1', None, 'space-1', 'a.pdf'))
        self.assertEqual(session.posts, [])

    def test_non_200_returns_none(self):
        session = _FakeSession(post_response=_FakeResponse(status_code=400))
        self.assertIsNone(down_resource.get_signed_file_download_url(
            session, 'file-1', 'block-1', 'space-1', 'a.pdf'))


class TryDownloadViaSignedUrlTests(unittest.TestCase):
    def setUp(self):
        down_resource.SIGNED_FILE_URL_CACHE.clear()

    def test_success_writes_target_and_removes_temp(self):
        session = _FakeSession(
            post_response=_FakeResponse(json_data={'signedUrls': ['https://file.notion.so/f/x']}),
            get_response=_FakeResponse(chunks=[b'%PDF-1.7', b'-data']))
        with tempfile.TemporaryDirectory() as tmp:
            temp_path = Path(tmp) / 'tmp' / 'a.pdf'
            target_path = Path(tmp) / 'resource' / 'a.pdf'
            ok = down_resource.try_download_via_signed_url(
                session,
                {'file_id': 'file-1', 'block_id': 'block-1', 'space_id': 'space-1',
                 'source_filename': 'a.pdf'},
                temp_path, target_path)
            self.assertTrue(ok)
            self.assertEqual(target_path.read_bytes(), b'%PDF-1.7-data')
            self.assertFalse(temp_path.exists())

    def test_download_failure_returns_false(self):
        session = _FakeSession(
            post_response=_FakeResponse(json_data={'signedUrls': ['https://file.notion.so/f/x']}),
            get_response=_FakeResponse(status_code=403))
        with tempfile.TemporaryDirectory() as tmp:
            temp_path = Path(tmp) / 'a.pdf'
            target_path = Path(tmp) / 'out.pdf'
            ok = down_resource.try_download_via_signed_url(
                session,
                {'file_id': 'file-1', 'block_id': 'block-1', 'space_id': 'space-1',
                 'source_filename': 'a.pdf'},
                temp_path, target_path)
            self.assertFalse(ok)
            self.assertFalse(target_path.exists())

    def test_missing_metadata_returns_false(self):
        session = _FakeSession()
        with tempfile.TemporaryDirectory() as tmp:
            ok = down_resource.try_download_via_signed_url(
                session, {'file_id': 'file-1'}, Path(tmp) / 't', Path(tmp) / 'o')
            self.assertFalse(ok)
            self.assertEqual(session.posts, [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
