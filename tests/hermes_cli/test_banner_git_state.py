from unittest.mock import MagicMock, patch




def test_format_banner_version_label_on_upstream_main():
    from hermes_cli import banner

    with patch.object(
        banner,
        "get_git_banner_state",
        return_value={"upstream": "b2f477a3", "local": "b2f477a3", "ahead": 0},
    ):
        value = banner.format_banner_version_label()

    assert value.endswith("· upstream b2f477a3")
    assert "local" not in value


def test_get_git_banner_state_reads_origin_and_head(tmp_path):
    from hermes_cli import banner

    repo_dir = tmp_path / "repo"
    (repo_dir / ".git").mkdir(parents=True)

    results = {
        ("git", "rev-parse", "--short=8", "origin/main"): MagicMock(returncode=0, stdout="b2f477a3\n"),
        ("git", "rev-parse", "--short=8", "HEAD"): MagicMock(returncode=0, stdout="af8aad31\n"),
        ("git", "rev-list", "--count", "origin/main..HEAD"): MagicMock(returncode=0, stdout="3\n"),
    }

    def fake_run(cmd, **kwargs):
        key = tuple(cmd)
        if key not in results:
            raise AssertionError(f"unexpected command: {cmd}")
        return results[key]

    with patch("hermes_cli.banner.subprocess.run", side_effect=fake_run):
        state = banner.get_git_banner_state(repo_dir)

    assert state == {"upstream": "b2f477a3", "local": "af8aad31", "ahead": 3}


def test_get_git_banner_state_follows_origin_head_branch(tmp_path):
    from hermes_cli import banner

    repo_dir = tmp_path / "repo"
    origin_head = repo_dir / ".git" / "refs" / "remotes" / "origin" / "HEAD"
    origin_head.parent.mkdir(parents=True)
    origin_head.write_text("ref: refs/remotes/origin/hermesv20\n", encoding="utf-8")

    results = {
        ("git", "rev-parse", "--short=8", "origin/hermesv20"): MagicMock(returncode=0, stdout="d07acb11\n"),
        ("git", "rev-parse", "--short=8", "HEAD"): MagicMock(returncode=0, stdout="d5f1fe2f\n"),
        ("git", "rev-list", "--count", "origin/hermesv20..HEAD"): MagicMock(returncode=0, stdout="3\n"),
    }

    def fake_run(cmd, **kwargs):
        key = tuple(cmd)
        if key not in results:
            raise AssertionError(f"unexpected command: {cmd}")
        return results[key]

    with patch("hermes_cli.banner.subprocess.run", side_effect=fake_run):
        state = banner.get_git_banner_state(repo_dir)

    assert state == {"upstream": "d07acb11", "local": "d5f1fe2f", "ahead": 3}


def _git(cwd, *args):
    import subprocess

    res = subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    return res.stdout.strip()


def test_resolve_origin_branch_worktree_commondir_real_git(tmp_path):
    """H-08: Linked worktree resolves shared commondir origin/HEAD and detects behind count."""
    from hermes_cli import banner

    bare = tmp_path / "remote.git"
    bare.mkdir()
    _git(bare, "init", "--bare", "--initial-branch=hermesv20")

    seed = tmp_path / "seed"
    _git(tmp_path, "clone", str(bare), str(seed))
    _git(seed, "config", "user.email", "test@example.com")
    _git(seed, "config", "user.name", "Test")
    _git(seed, "checkout", "-b", "hermesv20")
    (seed / "README.md").write_text("v1\n", encoding="utf-8")
    _git(seed, "add", "README.md")
    _git(seed, "commit", "-m", "initial")
    _git(seed, "push", "-u", "origin", "hermesv20")
    _git(bare, "symbolic-ref", "HEAD", "refs/heads/hermesv20")

    clone = tmp_path / "clone"
    _git(tmp_path, "clone", str(bare), str(clone))

    worktree = tmp_path / "wt-hermesv20"
    _git(clone, "worktree", "add", "-b", "wt-local", str(worktree), "HEAD")

    # Advance origin/hermesv20 by 1 commit from seed.
    (seed / "README.md").write_text("v2\n", encoding="utf-8")
    _git(seed, "add", "README.md")
    _git(seed, "commit", "-m", "upstream advance")
    _git(seed, "push", "origin", "hermesv20")

    assert (worktree / ".git").is_file()
    assert banner._resolve_origin_branch(worktree) == "hermesv20"
    assert banner._check_via_local_git(worktree) == 1

    state = banner.get_git_banner_state(worktree)
    assert state is not None
    assert state["upstream"] == _git(worktree, "rev-parse", "--short=8", "origin/hermesv20")
    assert state["local"] == _git(worktree, "rev-parse", "--short=8", "HEAD")
    assert state["ahead"] == 0


def test_resolve_origin_branch_worktree_relative_commondir_no_subprocess(tmp_path):
    """H-08: Relative gitdir + relative commondir resolve without spawning git."""
    from hermes_cli import banner

    main_git = tmp_path / "main" / ".git"
    wt_git = main_git / "worktrees" / "wt1"
    wt_git.mkdir(parents=True)
    (wt_git / "commondir").write_text("../..\n", encoding="utf-8")

    origin_head = main_git / "refs" / "remotes" / "origin" / "HEAD"
    origin_head.parent.mkdir(parents=True)
    origin_head.write_text("ref: refs/remotes/origin/hermesv20\n", encoding="utf-8")

    worktree = tmp_path / "wt1"
    worktree.mkdir()
    (worktree / ".git").write_text("gitdir: ../main/.git/worktrees/wt1\n", encoding="utf-8")

    with patch("hermes_cli.banner.subprocess.run", side_effect=AssertionError("must not spawn git")):
        assert banner._resolve_origin_branch(worktree) == "hermesv20"


def test_resolve_origin_branch_packed_refs_fallback_no_subprocess(tmp_path):
    """H-08: packed-refs fallback resolves origin/HEAD when loose symref is absent."""
    from hermes_cli import banner

    repo = tmp_path / "repo"
    git_dir = repo / ".git"
    git_dir.mkdir(parents=True)
    sha = "1234567890abcdef1234567890abcdef12345678"
    (git_dir / "packed-refs").write_text(
        "# pack-refs with: peeled fully-peeled sorted\n"
        f"{sha} refs/remotes/origin/HEAD\n"
        f"{sha} refs/remotes/origin/hermesv20\n",
        encoding="utf-8",
    )

    with patch("hermes_cli.banner.subprocess.run", side_effect=AssertionError("must not spawn git")):
        assert banner._resolve_origin_branch(repo) == "hermesv20"
