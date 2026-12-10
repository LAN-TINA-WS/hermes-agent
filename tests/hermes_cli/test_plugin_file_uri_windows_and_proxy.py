"""Tests for #167242 (Windows MSYS file:// plugin clone) and #166635 (dotenv proxy env forwarding)."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from hermes_cli import default_plugins, plugins_cmd_git


def test_normalize_windows_file_clone_url_handles_drive_uris_and_leaves_others():
    src, no_local = plugins_cmd_git._normalize_windows_file_clone_url(
        "file:///C:/Users/Test%20User/my-plugin", is_windows=True
    )
    assert src == r"C:\Users\Test User\my-plugin"
    assert no_local is True

    src2, no_local2 = plugins_cmd_git._normalize_windows_file_clone_url(
        "file://localhost/D:/repos/plug", is_windows=True
    )
    assert src2 == r"D:\repos\plug"
    assert no_local2 is True

    # Non-Windows, HTTPS, and UNC file:// URIs stay untouched.
    assert plugins_cmd_git._normalize_windows_file_clone_url(
        "file:///C:/Users/Test/plug", is_windows=False
    ) == ("file:///C:/Users/Test/plug", False)
    assert plugins_cmd_git._normalize_windows_file_clone_url(
        "https://github.com/NousResearch/hermes-official-plugins", is_windows=True
    ) == ("https://github.com/NousResearch/hermes-official-plugins", False)
    assert plugins_cmd_git._normalize_windows_file_clone_url(
        "file://server/share/repo", is_windows=True
    ) == ("file://server/share/repo", False)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows MSYS file:// clone test")
def test_clone_windows_file_uri_succeeds_under_msys_no_pathconv(tmp_path: Path, monkeypatch):
    git_exe = shutil.which("git")
    assert git_exe, "git is required"

    origin = tmp_path / "origin-plugin"
    origin.mkdir()
    for args in (
        ["init", "-q", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init"],
    ):
        subprocess.run([git_exe, *args], cwd=origin, check=True, capture_output=True)
    head = subprocess.run(
        [git_exe, "rev-parse", "HEAD"], cwd=origin, check=True, capture_output=True, text=True
    ).stdout.strip()

    # Reproduce Git Bash / Hermes terminal MSYS path-conversion vars (#167242).
    monkeypatch.setenv("MSYS_NO_PATHCONV", "1")
    monkeypatch.setenv("MSYS2_ARG_CONV_EXCL", "*")

    dest = tmp_path / "cloned"
    cloned_head = plugins_cmd_git._clone_plugin_repo(dest, origin.as_uri(), head)
    assert cloned_head == head
    remote_url = subprocess.run(
        [git_exe, "remote", "get-url", "origin"], cwd=dest, check=True, capture_output=True, text=True
    ).stdout.strip()
    assert Path(remote_url).resolve() == origin.resolve()


def test_apply_dotenv_proxy_env_forwards_only_proxy_keys_without_clobbering(tmp_path: Path):
    (tmp_path / ".env").write_text(
        "# comment\n"
        "HTTPS_PROXY=http://127.0.0.1:7890\n"
        "export HTTP_PROXY='http://127.0.0.1:7890'\n"
        "NO_PROXY=localhost,127.0.0.1\n"
        "OPENAI_API_KEY=sk-never-touch\n",
        encoding="utf-8",
    )
    target_env = {"HTTP_PROXY": "http://explicit.proxy:8080"}
    applied = default_plugins._apply_dotenv_proxy_env(tmp_path, environ=target_env)
    assert applied == ["HTTPS_PROXY", "NO_PROXY"]
    assert target_env["HTTPS_PROXY"] == "http://127.0.0.1:7890"
    assert target_env["HTTP_PROXY"] == "http://explicit.proxy:8080"
    assert target_env["NO_PROXY"] == "localhost,127.0.0.1"
    assert "OPENAI_API_KEY" not in target_env
