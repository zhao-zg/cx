# -*- coding: utf-8 -*-

import tempfile
from pathlib import Path

from main import find_matching_epub_in_history


def test_find_matching_epub_supports_zero_padded_and_unpadded_seq():
    with tempfile.TemporaryDirectory() as tmp:
        resource_dir = Path(tmp)
        history_dir = resource_dir / "历史合辑" / "2026"
        history_dir.mkdir(parents=True)
        (history_dir / "2026-01-国际华语特会.epub").write_bytes(b"epub")
        (history_dir / "2026-2-春季训练.epub").write_bytes(b"epub")

        assert find_matching_epub_in_history(
            "2026-01 国际华语特会",
            str(resource_dir),
        ) == str(history_dir / "2026-01-国际华语特会.epub")
        assert find_matching_epub_in_history(
            "2026-02 春季训练",
            str(resource_dir),
        ) == str(history_dir / "2026-2-春季训练.epub")


def test_find_matching_epub_returns_none_without_match():
    with tempfile.TemporaryDirectory() as tmp:
        resource_dir = Path(tmp)
        history_dir = resource_dir / "历史合辑" / "2026"
        history_dir.mkdir(parents=True)
        (history_dir / "2026-03-国殇节特会.epub").write_bytes(b"epub")

        assert find_matching_epub_in_history(
            "2026-04 夏季训练",
            str(resource_dir),
        ) is None
