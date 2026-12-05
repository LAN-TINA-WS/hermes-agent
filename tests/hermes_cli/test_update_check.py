"""Tests for the update check mechanism in hermes_cli.banner."""

import json
import os
import threading
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest




def test_check_for_updates_uses_cache(tmp_path, monkeypatch):
    """When cache is fresh, check_for_updates should return cached value without calling git."""
    from hermes_cli.banner import check_for_updates
    from hermes_cli import __version__

    # Create a fake git repo and fresh cache
    repo_dir = tmp_path / "hermes-agent"
    repo_dir.mkdir()
    (repo_dir / ".git").mkdir()

    cache_file = tmp_path / ".update_check"
    cache_file.write_text(json.dumps({"ts": time.time(), "behind": 3, "ver": __version__}))

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    with patch("hermes_cli.banner.subprocess.run") as mock_run:
        result = check_for_updates()

    assert result == 3
    mock_run.assert_not_called()






def test_prefetch_non_blocking():
    """prefetch_update_check() should return immediately without blocking."""
    import hermes_cli.banner as banner

    # Reset module state
    banner._update_result = None
    banner._update_check_done = threading.Event()

    with patch.object(banner, "check_for_updates", return_value=5):
        start = time.monotonic()
        banner.prefetch_update_check()
        elapsed = time.monotonic() - start

        # Should return almost immediately (well under 1 second)
        assert elapsed < 1.0

        # Wait for the background thread to finish
        banner._update_check_done.wait(timeout=5)
        assert banner._update_result == 5


def test_check_for_updates_supports_linked_worktree(tmp_path, monkeypatch):
    """H-08: check_for_updates() detects linked worktrees and resolves commondir origin/HEAD."""
    import subprocess
    import hermes_cli.banner as banner

    def git(cwd, *args):
        subprocess.run(
            ["git", *args],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )

    bare = tmp_path / "remote.git"
    bare.mkdir()
    git(bare, "init", "--bare", "--initial-branch=hermesv20")

    seed = tmp_path / "seed"
    git(tmp_path, "clone", str(bare), str(seed))
    git(seed, "config", "user.email", "test@example.com")
    git(seed, "config", "user.name", "Test")
    git(seed, "checkout", "-b", "hermesv20")
    (seed / "file.txt").write_text("one\n", encoding="utf-8")
    git(seed, "add", "file.txt")
    git(seed, "commit", "-m", "c1")
    git(seed, "push", "-u", "origin", "hermesv20")
    git(bare, "symbolic-ref", "HEAD", "refs/heads/hermesv20")

    clone = tmp_path / "clone"
    git(tmp_path, "clone", str(bare), str(clone))

    worktree = tmp_path / "wt"
    git(clone, "worktree", "add", "-b", "wt-branch", str(worktree), "HEAD")

    (seed / "file.txt").write_text("two\n", encoding="utf-8")
    git(seed, "add", "file.txt")
    git(seed, "commit", "-m", "c2")
    git(seed, "push", "origin", "hermesv20")

    fake_banner_file = worktree / "hermes_cli" / "banner.py"
    fake_banner_file.parent.mkdir(parents=True, exist_ok=True)
    fake_banner_file.write_text("# stub\n", encoding="utf-8")

    hermes_home = tmp_path / "home"
    hermes_home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(hermes_home))
    monkeypatch.delenv("HERMES_REVISION", raising=False)
    monkeypatch.setattr(banner, "__file__", str(fake_banner_file))
    monkeypatch.setattr("hermes_cli.config.detect_install_method", lambda _root=None: "git")

    assert (worktree / ".git").is_file()
    assert banner._resolve_repo_dir() == worktree.resolve()
    assert banner.check_for_updates() == 1
