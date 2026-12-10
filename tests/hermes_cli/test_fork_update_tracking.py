"""Tests for fork update tracking: origin/HEAD resolution, worktree commondir, packed-refs,
FETCH_HEAD fallback, fork release URLs, and source_releases / source_check branch defaults.
"""

from __future__ import annotations

import subprocess
from pathlib import Path
from types import SimpleNamespace

from hermes_cli import banner, main_install_repair, source_check, source_releases


def _git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", *args], cwd=cwd, check=True, capture_output=True, text=True, encoding="utf-8",
    )
    return res.stdout.strip()


def test_resolve_origin_branch_standard_worktree_and_packed_refs(tmp_path: Path):
    # 1. Standard checkout with symbolic refs/remotes/origin/HEAD
    std = tmp_path / "std"
    (std / ".git" / "refs" / "remotes" / "origin").mkdir(parents=True)
    (std / ".git" / "refs" / "remotes" / "origin" / "HEAD").write_text(
        "ref: refs/remotes/origin/hermesv20\n", encoding="utf-8"
    )
    assert banner._resolve_origin_branch(std) == "hermesv20"

    # 2. Linked worktree (.git file -> gitdir -> commondir)
    common = tmp_path / "bare-common"
    wt_gitdir = common / "worktrees" / "wt1"
    (common / "refs" / "remotes" / "origin").mkdir(parents=True)
    wt_gitdir.mkdir(parents=True)
    (common / "refs" / "remotes" / "origin" / "HEAD").write_text(
        "ref: refs/remotes/origin/hermesv20\n", encoding="utf-8"
    )
    (wt_gitdir / "commondir").write_text("../..\n", encoding="utf-8")
    wt = tmp_path / "wt1"
    wt.mkdir()
    (wt / ".git").write_text(f"gitdir: {wt_gitdir}\n", encoding="utf-8")
    assert banner._resolve_origin_branch(wt) == "hermesv20"

    # 3. Packed-refs fallback when refs/remotes/origin/HEAD is absent
    packed = tmp_path / "packed"
    (packed / ".git").mkdir(parents=True)
    sha = "a" * 40
    (packed / ".git" / "packed-refs").write_text(
        f"# pack-refs with: peeled fully-peeled sorted\n"
        f"{sha} refs/remotes/origin/HEAD\n"
        f"{sha} refs/remotes/origin/hermesv20\n",
        encoding="utf-8",
    )
    assert banner._resolve_origin_branch(packed) == "hermesv20"

    # 4. Missing origin/HEAD falls back to main
    empty = tmp_path / "empty"
    (empty / ".git").mkdir(parents=True)
    assert banner._resolve_origin_branch(empty) == "main"


def test_resolve_update_branch_and_source_target_follow_fork_default(tmp_path: Path):
    repo = tmp_path / "fork"
    (repo / ".git" / "refs" / "remotes" / "origin").mkdir(parents=True)
    (repo / ".git" / "refs" / "remotes" / "origin" / "HEAD").write_text(
        "ref: refs/remotes/origin/hermesv20\n", encoding="utf-8"
    )

    assert main_install_repair._resolve_update_branch(SimpleNamespace(branch=None), repo_dir=repo) == "hermesv20"
    assert main_install_repair._resolve_update_branch(SimpleNamespace(branch="  "), repo_dir=repo) == "hermesv20"
    assert main_install_repair._resolve_update_branch(SimpleNamespace(branch="custom-dev"), repo_dir=repo) == "custom-dev"

    target = source_releases._resolve_source_target("main", cwd=repo, repository="LAN-TINA-WS/hermesv20")
    assert target.branch == "hermesv20"
    assert target.repository == "LAN-TINA-WS/hermesv20"


def test_banner_state_uses_origin_fork_branch_and_fetch_head_fallback(tmp_path: Path):
    remote = tmp_path / "remote.git"
    _git(tmp_path, "init", "--bare", "-b", "hermesv20", str(remote))

    local = tmp_path / "local"
    _git(tmp_path, "clone", str(remote), str(local))
    _git(local, "config", "user.email", "test@example.com")
    _git(local, "config", "user.name", "Test")
    (local / "README.md").write_text("base\n", encoding="utf-8")
    _git(local, "add", "README.md")
    _git(local, "commit", "-m", "base")
    _git(local, "push", "-u", "origin", "hermesv20")
    _git(local, "remote", "set-head", "origin", "hermesv20")

    # Add one local commit ahead of origin/hermesv20
    (local / "README.md").write_text("ahead\n", encoding="utf-8")
    _git(local, "commit", "-am", "ahead")
    base_short = _git(local, "rev-parse", "--short=8", "origin/hermesv20")
    head_short = _git(local, "rev-parse", "--short=8", "HEAD")

    state = banner._compute_git_banner_state(local)
    assert state == {"upstream": base_short, "local": head_short, "ahead": 1}

    # Remove tracking ref so only FETCH_HEAD remains (H-09)
    _git(local, "fetch", "origin", "hermesv20")
    _git(local, "update-ref", "-d", "refs/remotes/origin/hermesv20")
    state_fh = banner._compute_git_banner_state(local)
    assert state_fh == {"upstream": base_short, "local": head_short, "ahead": 1}


def test_release_url_base_uses_fork_github_origin_and_falls_back(tmp_path: Path):
    repo = tmp_path / "fork-origin"
    _git(tmp_path, "init", "-b", "hermesv20", str(repo))
    _git(repo, "remote", "add", "origin", "https://github.com/LAN-TINA-WS/hermesv20.git")
    assert banner._resolve_release_url_base(repo) == "https://github.com/LAN-TINA-WS/hermesv20/releases/tag"

    no_gh = tmp_path / "non-github"
    _git(tmp_path, "init", "-b", "main", str(no_gh))
    _git(no_gh, "remote", "add", "origin", "https://git.internal.example/team/hermes.git")
    assert banner._resolve_release_url_base(no_gh) == banner._RELEASE_URL_BASE


def test_source_check_heal_deleted_branch_respects_fork_default(tmp_path: Path):
    cfg_path = tmp_path / "desktop.json"
    cfg_path.write_text('{"branch": "old-feature"}\n', encoding="utf-8")
    source_check._heal_deleted_branch(cfg_path, {"branch": "old-feature"}, "hermesv20")
    assert source_check._read_json(cfg_path) == {"branch": "hermesv20"}
