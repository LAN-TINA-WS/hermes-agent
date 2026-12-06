"""Regression tests for Windows case-folding and bws_cache parity in agent/file_safety.py."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

from agent.file_safety import (
    get_read_block_error,
    get_write_denied_error,
    is_write_denied,
)


class TestBwsCacheReadWriteParity:
    """Both bws_cache.json and bws_cache.enc.json must be blocked for read AND write."""

    @pytest.mark.parametrize("filename", ["bws_cache.json", "bws_cache.enc.json"])
    def test_bws_cache_blocked_for_read_and_write(self, tmp_path: Path, filename: str):
        hermes_home = tmp_path / "hermes_home"
        hermes_root = tmp_path / "hermes_root"
        (hermes_home / "cache").mkdir(parents=True)
        (hermes_root / "cache").mkdir(parents=True)

        home_target = hermes_home / "cache" / filename
        root_target = hermes_root / "cache" / filename

        with (
            patch("agent.file_safety._hermes_home_path", return_value=hermes_home),
            patch("agent.file_safety._hermes_root_path", return_value=hermes_root),
        ):
            assert is_write_denied(str(home_target)) is True
            assert is_write_denied(str(root_target)) is True
            assert get_read_block_error(str(home_target)) is not None
            assert get_read_block_error(str(root_target)) is not None


@pytest.mark.skipif(sys.platform != "win32", reason="Windows case-folding regression")
class TestWindowsCaseInsensitiveFileSafety:
    """Non-existent uppercase credential/safe-root paths must never bypass denylists on Windows."""

    @pytest.mark.parametrize(
        "rel_path",
        [
            ".NETRC",
            ".GIT-CREDENTIALS",
            ".NPMRC",
            ".PYPIRC",
            ".PGPASS",
            os.path.join(".SSH", "AUTHORIZED_KEYS"),
            os.path.join(".AWS", "CREDENTIALS"),
        ],
    )
    def test_uppercase_home_credentials_write_denied(self, rel_path: str):
        home = os.path.expanduser("~")
        target = os.path.join(home, rel_path)
        assert is_write_denied(target) is True, f"Expected {target} to be write-denied"

    def test_lowercase_drive_and_uppercase_hermes_state_denied(self, tmp_path: Path):
        hermes_home = tmp_path / "hermes_home"
        hermes_home.mkdir()
        state_db_upper = str(hermes_home / "STATE.DB")
        # Also lowercase drive letter
        if len(state_db_upper) >= 2 and state_db_upper[1] == ":":
            state_db_lower_drive = state_db_upper[0].lower() + state_db_upper[1:]
        else:
            state_db_lower_drive = state_db_upper

        with (
            patch("agent.file_safety._hermes_home_path", return_value=hermes_home),
            patch("agent.file_safety._hermes_root_path", return_value=hermes_home),
        ):
            assert is_write_denied(state_db_upper) is True
            assert is_write_denied(state_db_lower_drive) is True
            assert is_write_denied(str(hermes_home / "MCP-TOKENS" / "tok.json")) is True
            assert is_write_denied(str(hermes_home / "PAIRING" / "p.json")) is True
            assert is_write_denied(str(hermes_home / "CACHE" / "BWS_CACHE.JSON")) is True
            assert is_write_denied(str(hermes_home / "CACHE" / "BWS_CACHE.ENC.JSON")) is True

    def test_safe_write_root_case_insensitive_match_and_display(self, tmp_path: Path, monkeypatch):
        safe_root = tmp_path / "SafeWorkspace"
        safe_root.mkdir()
        monkeypatch.setenv("HERMES_WRITE_SAFE_ROOT", str(safe_root))

        # Different casing inside safe root must be ALLOWED
        inside_upper = str(safe_root).upper() + os.sep + "NEW_FILE.TXT"
        assert is_write_denied(inside_upper) is False

        # Outside safe root must still be DENIED and preserve readable display path
        outside = str(tmp_path / "OtherDir" / "file.txt")
        err = get_write_denied_error(outside)
        assert err is not None
        assert "outside HERMES_WRITE_SAFE_ROOT" in err
        assert str(safe_root) in err
