"""Backend git operations for the desktop coding rail + Codex-style review pane.

The desktop's git affordances (coding-rail status, worktree lanes, review pane,
branch switch) run as Electron-local git on the user's machine. On a *remote*
gateway those would operate on the wrong filesystem, so this module mirrors them
over the dashboard's authenticated REST surface — the same pattern as ``/api/fs``.

Everything shells out to the system ``git`` (and ``gh`` for ship info / PRs).
Reads degrade to ``None`` / empty on a non-repo; mutations raise so the renderer
can surface a toast. Callers pass an already path-hardened ``cwd``.
"""

from __future__ import annotations

import copy
import json
import os
import re
import shutil
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from hermes_cli._subprocess_compat import noninteractive_git_env

_GIT_TIMEOUT = 30
_GH_TIMEOUT = 30
_MAX_BUFFER = 32 * 1024 * 1024
_MAX_DIFF_CHARS = 2 * 1024 * 1024
_UNTRACKED_LINE_MAX_BYTES = 1024 * 1024
_UNTRACKED_SCAN_CAP = 500
_COMMIT_CONTEXT_DIFF_MAX_CHARS = 120_000
_COMMIT_CONTEXT_UNTRACKED_MAX = 80
_TRUNK_BRANCHES = ("main", "master")

# Thread-safe short-TTL caches to avoid spawning 4-10 git/gh subprocesses per poll.
_DEFAULT_BRANCH_TTL_SECONDS = 300.0
_GH_AUTH_TTL_SECONDS = 300.0
_GH_PR_TTL_SECONDS = 45.0
_REPO_STATUS_TTL_SECONDS = 3.0
_REVIEW_LIST_TTL_SECONDS = 3.0
_BASE_BRANCH_LIST_TTL_SECONDS = 20.0
_MAX_CACHE_ENTRIES = 64

_git_cache_lock = threading.Lock()
_default_branch_name_cache: dict[tuple[Any, ...], tuple[float, str | None]] = {}
_default_branch_cache: dict[tuple[Any, ...], tuple[float, str]] = {}
_gh_auth_cache: dict[tuple[Any, ...], tuple[float, bool]] = {}
_gh_pr_cache: dict[tuple[Any, ...], tuple[float, dict | None]] = {}
_repo_status_cache: dict[tuple[Any, ...], tuple[float, dict]] = {}
_review_list_cache: dict[tuple[Any, ...], tuple[float, dict]] = {}
_base_branch_list_cache: dict[tuple[Any, ...], tuple[float, list[dict]]] = {}


def _cache_set(
    cache: dict,
    key: Any,
    value: Any,
    *,
    ttl: float | None = None,
    max_entries: int = _MAX_CACHE_ENTRIES,
) -> None:
    """Insert *key* into a bounded LRU cache dict (caller must hold ``_git_cache_lock``)."""
    cache.pop(key, None)
    if ttl is not None and len(cache) >= max_entries:
        now = time.monotonic()
        expired = [k for k, v in cache.items() if now - v[0] >= ttl]
        for k in expired:
            cache.pop(k, None)
    while len(cache) >= max_entries:
        cache.pop(next(iter(cache)), None)
    cache[key] = value


def _cap_diff(text: str, limit: int = _MAX_DIFF_CHARS) -> str:
    """Bound diff payloads returned over REST so multi-MB diffs never freeze clients."""
    if not text or len(text) <= limit:
        return text
    omitted = len(text) - limit
    cut = text.rfind("\n", 0, limit)
    prefix = text[:cut] if cut > 0 else text[:limit]
    return f"{prefix}\n... [diff truncated: {omitted} chars omitted]\n"


def _find_git_root(cwd: str) -> str | None:
    """Locate the enclosing git working-tree root without spawning git."""
    try:
        cur = Path(cwd).resolve()
    except OSError:
        cur = Path(cwd)
    for parent in (cur, *cur.parents):
        dot_git = parent / ".git"
        try:
            if dot_git.is_dir() or dot_git.is_file():
                return str(parent)
        except OSError:
            continue
    return None


def _resolve_git_cwd(cwd: str) -> str:
    """Return the enclosing git root when *cwd* is a subdirectory of a repo."""
    return _find_git_root(cwd) or cwd


def _repo_cache_key(cwd: str) -> str:
    target = _resolve_git_cwd(cwd)
    try:
        return os.path.normcase(os.path.realpath(target))
    except OSError:
        return os.path.normcase(target)


def _stat_sig(path: Path) -> tuple[bool, int, int]:
    try:
        st = path.stat()
        return (True, st.st_mtime_ns, st.st_size)
    except OSError:
        return (False, 0, 0)


def _find_git_dirs(cwd: str) -> tuple[Path | None, Path | None]:
    """Locate (git_dir, common_dir) without spawning git."""
    try:
        cur = Path(cwd).resolve()
    except OSError:
        cur = Path(cwd)
    for parent in (cur, *cur.parents):
        dot_git = parent / ".git"
        try:
            if dot_git.is_dir():
                return dot_git, dot_git
            if dot_git.is_file():
                raw = dot_git.read_text(encoding="utf-8", errors="replace").strip()
                if raw.lower().startswith("gitdir:"):
                    rel = raw.split(":", 1)[1].strip()
                    git_dir = Path(rel)
                    if not git_dir.is_absolute():
                        git_dir = (parent / git_dir).resolve()
                    common_dir = git_dir
                    commondir_file = git_dir / "commondir"
                    if commondir_file.is_file():
                        cd_raw = commondir_file.read_text(
                            encoding="utf-8", errors="replace"
                        ).strip()
                        if cd_raw:
                            cd_path = Path(cd_raw)
                            common_dir = (
                                cd_path
                                if cd_path.is_absolute()
                                else (git_dir / cd_path).resolve()
                            )
                    return git_dir, common_dir
        except OSError:
            continue
    return None, None


def _head_and_index_sig(cwd: str) -> tuple[str, tuple[bool, int, int], str] | None:
    """Return ``(head_sig, index_sig, branch_or_head)`` via fast fs reads."""
    git_dir, common_dir = _find_git_dirs(cwd)
    if git_dir is None or common_dir is None:
        return None
    head_file = git_dir / "HEAD"
    try:
        head_raw = head_file.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None
    branch = ""
    head_sig = head_raw
    if head_raw.startswith("ref:"):
        ref_name = head_raw[4:].strip()
        if ref_name.startswith("refs/heads/"):
            branch = ref_name[len("refs/heads/"):]
        else:
            branch = ref_name
        ref_sha = ""
        for base_dir in (git_dir, common_dir):
            ref_path = base_dir / ref_name
            try:
                if ref_path.is_file():
                    ref_sha = ref_path.read_text(
                        encoding="utf-8", errors="replace"
                    ).strip()
                    break
            except OSError:
                continue
        if not ref_sha:
            packed_sig = _stat_sig(common_dir / "packed-refs")
            ref_sha = f"packed:{packed_sig[1]}:{packed_sig[2]}"
        head_sig = f"{head_raw}|{ref_sha}"
    index_sig = _stat_sig(git_dir / "index")
    return (head_sig, index_sig, branch)


def _refs_mtime_sig(cwd: str) -> tuple[Any, ...] | None:
    """Stat signature of .git/refs and .git/packed-refs for base_branch_list cache."""
    git_dir, common_dir = _find_git_dirs(cwd)
    if git_dir is None or common_dir is None:
        return None
    return (
        _stat_sig(common_dir / "packed-refs"),
        _stat_sig(common_dir / "refs"),
        _stat_sig(common_dir / "refs" / "heads"),
        _stat_sig(common_dir / "refs" / "remotes"),
        _stat_sig(common_dir / "refs" / "remotes" / "origin"),
        _stat_sig(common_dir / "refs" / "remotes" / "origin" / "HEAD"),
        _stat_sig(git_dir / "HEAD"),
    )


def _invalidate_repo_caches(cwd: str) -> None:
    """Evict cached status/review/branch/PR entries for a repository after a write."""
    repo_key = _repo_cache_key(cwd)
    with _git_cache_lock:
        for cache in (
            _repo_status_cache,
            _review_list_cache,
            _base_branch_list_cache,
            _default_branch_name_cache,
            _default_branch_cache,
            _gh_pr_cache,
        ):
            for k in [k for k in cache if k and k[0] == repo_key]:
                cache.pop(k, None)


def clear_git_caches() -> None:
    """Clear all in-memory git/gh caches (primarily for tests)."""
    with _git_cache_lock:
        _default_branch_name_cache.clear()
        _default_branch_cache.clear()
        _gh_auth_cache.clear()
        _gh_pr_cache.clear()
        _repo_status_cache.clear()
        _review_list_cache.clear()
        _base_branch_list_cache.clear()


def _git(cwd: str, args: list[str], *, timeout: int = _GIT_TIMEOUT) -> tuple[int, str, str]:
    """Run ``git`` in ``cwd``. Returns (returncode, stdout, stderr); never raises
    on a non-zero exit (callers decide what an error means).

    Runs non-interactively (stdin nulled, ``GIT_TERMINAL_PROMPT=0``): these
    calls serve authenticated REST requests from the dashboard/desktop, so a
    credential prompt from ``fetch``/``push``/``pull`` could never be answered
    — it would just hang the request until the timeout. Failing fast surfaces
    the real auth error in the toast instead."""
    try:
        proc = subprocess.run(
            ["git", *args],
            cwd=cwd,
            capture_output=True,
            text=True, encoding='utf-8', errors='replace',
            timeout=timeout,
            stdin=subprocess.DEVNULL,
            env=noninteractive_git_env(),
        )
    except (OSError, subprocess.SubprocessError):
        return 1, "", "git invocation failed"
    return proc.returncode, proc.stdout, proc.stderr


def _git_out(cwd: str, args: list[str]) -> str:
    """stdout of a git command, or "" on any failure."""
    code, out, _ = _git(cwd, args)
    return out if code == 0 else ""


def _git_ok(cwd: str, args: list[str]) -> None:
    """Run a git mutation, raising RuntimeError with stderr on failure."""
    code, _, err = _git(cwd, args)
    if code != 0:
        raise RuntimeError(err.strip() or f"git {' '.join(args)} failed")


def _is_dir(cwd: str) -> bool:
    try:
        return Path(cwd).is_dir()
    except OSError:
        return False


# ── shared helpers ───────────────────────────────────────────────────────────


def resolve_rename_path(raw: str) -> str:
    """``old => new`` (and ``dir/{old => new}/f``) → the NEW path, so a row
    addresses the real file for diff/stage."""
    path = str(raw or "").strip()
    if " => " not in path:
        return path
    head, _, tail = path.partition("{")
    if tail and "}" in tail:
        inner, _, suffix = tail.partition("}")
        _, _, to = inner.partition(" => ")
        return f"{head}{to}{suffix}".replace("//", "/")
    return path.split(" => ")[-1].strip()


def _numstat(cwd: str, args: list[str]) -> dict[str, tuple[int, int]]:
    """``git diff --numstat`` → {path: (added, removed)}; binary files (``-``) → 0."""
    out = _git_out(cwd, ["-c", "core.quotepath=false", "diff", "--numstat", *args])
    counts: dict[str, tuple[int, int]] = {}
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        added = 0 if parts[0] == "-" else int(parts[0] or 0)
        removed = 0 if parts[1] == "-" else int(parts[1] or 0)
        counts[resolve_rename_path(parts[2])] = (added, removed)
    return counts


def _untracked_insertions(cwd: str, rel: str) -> int:
    """Line count of an untracked file (newlines + a final unterminated line),
    so the review tree can show +N for new files. Binary / oversized → 0."""
    try:
        target = Path(cwd) / rel
        st = target.stat()
        if not os.path.isfile(target) or st.st_size > _UNTRACKED_LINE_MAX_BYTES:
            return 0
        data = target.read_bytes()
        if b"\0" in data:
            return 0
        lines = data.count(b"\n")
        return lines + 1 if data and not data.endswith(b"\n") else lines
    except OSError:
        return 0


def _fill_untracked_counts(cwd: str, files: list[dict]) -> None:
    for file in files:
        if file["status"] == "?" and file["added"] == 0 and file["removed"] == 0:
            file["added"] = _untracked_insertions(cwd, file["path"])


def _branch_base(cwd: str) -> str | None:
    """Merge-base with the remote default branch for "all branch changes"."""
    candidates: list[str] = []
    head = _git_out(cwd, ["rev-parse", "--abbrev-ref", "origin/HEAD"]).strip()
    if head:
        candidates.append(head)
    candidates += ["origin/main", "origin/master", "main", "master"]
    for ref in candidates:
        base = _git_out(cwd, ["merge-base", "HEAD", ref]).strip()
        if base:
            return base
    return None


def _default_branch_name(cwd: str) -> str | None:
    """The repo's trunk name ("main"/"master"/…), preferring origin/HEAD."""
    repo_key = _repo_cache_key(cwd)
    cache_key = (repo_key, _git, _git_out)
    now = time.monotonic()
    with _git_cache_lock:
        cached = _default_branch_name_cache.get(cache_key)
        if cached is not None and now - cached[0] < _DEFAULT_BRANCH_TTL_SECONDS:
            return cached[1]

    result: str | None = None
    head = _git_out(cwd, ["rev-parse", "--abbrev-ref", "origin/HEAD"]).strip()
    if head and head != "origin/HEAD":
        result = head.split("/", 1)[-1]
    else:
        for ref in (
            "refs/heads/main",
            "refs/heads/master",
            "refs/remotes/origin/main",
            "refs/remotes/origin/master",
        ):
            code, _, _ = _git(cwd, ["rev-parse", "--verify", "--quiet", ref])
            if code == 0:
                result = ref.split("/")[-1]
                break

    if result is not None or _find_git_dirs(cwd)[0] is not None:
        with _git_cache_lock:
            _cache_set(
                _default_branch_name_cache,
                cache_key,
                (time.monotonic(), result),
                ttl=_DEFAULT_BRANCH_TTL_SECONDS,
            )
    return result


# ── porcelain v2 status parsing ──────────────────────────────────────────────


def _walk_entries(raw: str):
    """Yield (tag, xy, path) per changed file from ``git status --porcelain=v2 -z``,
    skipping branch headers and the rename/copy origin-path records. One walker
    feeds the rail, the review list, and the commit flow."""
    records = raw.split("\0")
    i = 0
    while i < len(records):
        rec = records[i]
        tag = rec[0] if rec else ""
        if tag == "?":
            yield "?", "??", rec[2:]
        elif tag == "u":
            yield "u", rec.split(" ")[1], rec.split(" ", 10)[-1]
        elif tag in ("1", "2"):
            xy = rec.split(" ")[1]
            path = rec.split(" ", 8)[-1] if tag == "1" else rec.split(" ", 9)[-1]
            if tag == "2":
                i += 1  # rename/copy: the origin path is the next NUL record
            yield tag, xy, resolve_rename_path(path)
        i += 1


def _entry_staged(tag: str, xy: str) -> bool:
    """A tracked entry whose index (staged) code is set."""
    return tag in ("1", "2") and xy[0] not in (".", "?")


def _classify(tag: str, xy: str, path: str) -> dict:
    y = xy[1] if len(xy) > 1 else "."
    return {
        "path": path,
        "staged": _entry_staged(tag, xy),
        "unstaged": tag == "?" or (tag in ("1", "2") and y not in (".", "?")),
        "untracked": tag == "?",
        "conflicted": tag == "u",
    }


def _status_letter(tag: str, xy: str) -> str:
    if tag in ("?", "u"):
        return tag.upper() if tag == "u" else "?"
    code = xy[0] if xy[0] != "." else (xy[1] if len(xy) > 1 else ".")
    return (code if code != "." else "M").upper()


# ── coding rail ──────────────────────────────────────────────────────────────


def repo_status(cwd: str, *, fresh: bool = False) -> dict | None:
    """Compact working-tree status for the coding rail. None on a non-repo."""
    if not _is_dir(cwd):
        return None

    git_root = _resolve_git_cwd(cwd)
    repo_key = _repo_cache_key(git_root)
    fs_sig = _head_and_index_sig(git_root)
    cache_key = (
        (repo_key, fs_sig[0], fs_sig[1], _git, _git_out)
        if fs_sig is not None
        else None
    )
    if cache_key is not None and not fresh:
        now = time.monotonic()
        with _git_cache_lock:
            cached = _repo_status_cache.get(cache_key)
            if cached is not None and now - cached[0] < _REPO_STATUS_TTL_SECONDS:
                return copy.deepcopy(cached[1])

    code, raw, _ = _git(git_root, ["status", "--porcelain=v2", "--branch", "-z"])
    if code != 0:
        return None

    branch: str | None = None
    detached = False
    ahead = behind = 0
    for rec in raw.split("\0"):
        if rec.startswith("# branch.head "):
            head = rec[len("# branch.head ") :]
            detached = head == "(detached)"
            branch = None if detached else head
        elif rec.startswith("# branch.ab "):
            for tok in rec.split()[2:]:
                if tok.startswith("+"):
                    ahead = int(tok[1:] or 0)
                elif tok.startswith("-"):
                    behind = int(tok[1:] or 0)

    files = [_classify(tag, xy, path) for tag, xy, path in _walk_entries(raw)]
    has_tracked_changes = any(not f["untracked"] for f in files)

    # Check if default branch is already cached; when both numstat and default
    # branch need subprocess calls, run them concurrently. Skip diff --numstat
    # completely when there are no tracked changes.
    db_key = (repo_key, _git, _git_out)
    now = time.monotonic()
    with _git_cache_lock:
        db_cached = _default_branch_name_cache.get(db_key)
        default_branch_warm = (
            db_cached is not None
            and now - db_cached[0] < _DEFAULT_BRANCH_TTL_SECONDS
        )
        cached_default_branch = db_cached[1] if default_branch_warm else None

    added = removed = 0
    if has_tracked_changes and not default_branch_warm:
        with ThreadPoolExecutor(max_workers=2) as pool:
            numstat_fut = pool.submit(_numstat, git_root, ["HEAD"])
            default_fut = pool.submit(_default_branch_name, git_root)
            numstat_map = numstat_fut.result()
            default_branch = default_fut.result()
        for a, r in numstat_map.values():
            added += a
            removed += r
    else:
        if has_tracked_changes:
            for a, r in _numstat(git_root, ["HEAD"]).values():
                added += a
                removed += r
        default_branch = (
            cached_default_branch if default_branch_warm else _default_branch_name(git_root)
        )

    # Fold in untracked insertions — `git diff HEAD` ignores them, so a
    # new-file-only turn would otherwise read +0 (bounded scan).
    added += sum(
        _untracked_insertions(git_root, f["path"])
        for f in files[:_UNTRACKED_SCAN_CAP]
        if f["untracked"]
    )

    result = {
        "branch": branch,
        "defaultBranch": default_branch,
        "detached": detached,
        "ahead": ahead,
        "behind": behind,
        "staged": sum(f["staged"] for f in files),
        "unstaged": sum(f["unstaged"] for f in files),
        "untracked": sum(f["untracked"] for f in files),
        "conflicted": sum(f["conflicted"] for f in files),
        "changed": len(files),
        "added": added,
        "removed": removed,
        "files": files[:200],
        "repoRoot": git_root,
    }
    post_sig = _head_and_index_sig(git_root)
    store_key = (
        (repo_key, post_sig[0], post_sig[1], _git, _git_out)
        if post_sig is not None
        else cache_key
    )
    if store_key is not None:
        with _git_cache_lock:
            _cache_set(
                _repo_status_cache,
                store_key,
                (time.monotonic(), copy.deepcopy(result)),
                ttl=_REPO_STATUS_TTL_SECONDS,
            )
    return result


# ── review pane ──────────────────────────────────────────────────────────────


def review_list(cwd: str, scope: str, base_ref: str | None, *, fresh: bool = False) -> dict:
    """Changed files for a scope. Mirrors the Electron reviewList shapes."""
    if not _is_dir(cwd):
        return {"files": [], "base": None}

    git_root = _resolve_git_cwd(cwd)
    repo_key = _repo_cache_key(git_root)
    fs_sig = _head_and_index_sig(git_root)
    cache_key = (
        (repo_key, scope, base_ref, fs_sig[0], fs_sig[1], _git, _git_out)
        if fs_sig is not None
        else None
    )
    if cache_key is not None and not fresh:
        now = time.monotonic()
        with _git_cache_lock:
            cached = _review_list_cache.get(cache_key)
            if cached is not None and now - cached[0] < _REVIEW_LIST_TTL_SECONDS:
                return copy.deepcopy(cached[1])

    if scope in ("branch", "lastTurn"):
        base = _branch_base(git_root) if scope == "branch" else base_ref
        if not base:
            return {"files": [], "base": None, "repoRoot": git_root}
        rng = f"{base}...HEAD" if scope == "branch" else base
        if scope == "lastTurn":
            with ThreadPoolExecutor(max_workers=2) as pool:
                numstat_fut = pool.submit(_numstat, git_root, [rng])
                status_fut = pool.submit(_git, git_root, ["status", "--porcelain=v2", "-z"])
                numstat_map = numstat_fut.result()
                _, raw, _ = status_fut.result()
            files = [
                {"path": path, "added": a, "removed": r, "status": "M", "staged": False}
                for path, (a, r) in numstat_map.items()
            ]
            seen = {f["path"] for f in files}
            files += [
                {"path": path, "added": 0, "removed": 0, "status": "?", "staged": False}
                for tag, _xy, path in _walk_entries(raw)
                if tag == "?" and path not in seen
            ]
        else:
            files = [
                {"path": path, "added": a, "removed": r, "status": "M", "staged": False}
                for path, (a, r) in _numstat(git_root, [rng]).items()
            ]
        files.sort(key=lambda f: f["path"])
        _fill_untracked_counts(git_root, files)
        result = {"files": files, "base": base, "repoRoot": git_root}
        if cache_key is not None:
            with _git_cache_lock:
                _cache_set(
                    _review_list_cache,
                    cache_key,
                    (time.monotonic(), copy.deepcopy(result)),
                    ttl=_REVIEW_LIST_TTL_SECONDS,
                )
        return result

    code, raw, _ = _git(git_root, ["status", "--porcelain=v2", "-z"])
    if code != 0:
        return {"files": [], "base": None}
    entries = list(_walk_entries(raw))
    has_staged = any(_entry_staged(tag, xy) for tag, xy, _ in entries)
    has_unstaged_tracked = any(
        tag in ("1", "2", "u") and len(xy) > 1 and xy[1] not in (".", "?")
        for tag, xy, _ in entries
    )

    if has_staged and has_unstaged_tracked:
        with ThreadPoolExecutor(max_workers=2) as pool:
            staged_fut = pool.submit(_numstat, git_root, ["--cached"])
            unstaged_fut = pool.submit(_numstat, git_root, [])
            staged = staged_fut.result()
            unstaged = unstaged_fut.result()
    else:
        staged = _numstat(git_root, ["--cached"]) if has_staged else {}
        unstaged = _numstat(git_root, []) if has_unstaged_tracked else {}

    files = []
    for tag, xy, path in entries:
        sa, sr = staged.get(path, (0, 0))
        ua, ur = unstaged.get(path, (0, 0))
        files.append(
            {
                "path": path,
                "added": sa + ua,
                "removed": sr + ur,
                "status": _status_letter(tag, xy),
                "staged": _entry_staged(tag, xy),
            }
        )
    files.sort(key=lambda f: f["path"])
    _fill_untracked_counts(git_root, files)
    result = {"files": files, "base": None, "repoRoot": git_root}
    post_sig = _head_and_index_sig(git_root)
    store_key = (
        (repo_key, scope, base_ref, post_sig[0], post_sig[1], _git, _git_out)
        if post_sig is not None
        else cache_key
    )
    if store_key is not None:
        with _git_cache_lock:
            _cache_set(
                _review_list_cache,
                store_key,
                (time.monotonic(), copy.deepcopy(result)),
                ttl=_REVIEW_LIST_TTL_SECONDS,
            )
    return result


def review_diff(cwd: str, file_path: str, scope: str, base_ref: str | None, staged: bool) -> str:
    if not _is_dir(cwd):
        return ""
    git_root = _resolve_git_cwd(cwd)
    if scope == "branch":
        base = _branch_base(git_root)
        return _cap_diff(
            _git_out(git_root, ["-c", "core.quotepath=false", "diff", f"{base}...HEAD", "--", file_path])
            if base
            else ""
        )
    if scope == "lastTurn":
        return _cap_diff(
            _git_out(git_root, ["-c", "core.quotepath=false", "diff", base_ref, "--", file_path])
            if base_ref
            else ""
        )
    if staged:
        return _cap_diff(
            _git_out(git_root, ["-c", "core.quotepath=false", "diff", "--cached", "--", file_path])
        )
    worktree = _git_out(git_root, ["-c", "core.quotepath=false", "diff", "--", file_path])
    if worktree.strip():
        return _cap_diff(worktree)
    # Untracked: synthesize an all-add diff (exits non-zero by design).
    _, out, _ = _git(
        git_root, ["-c", "core.quotepath=false", "diff", "--no-index", "--", os.devnull, file_path]
    )
    return _cap_diff(out)


def file_diff_vs_head(cwd: str, file_path: str) -> str:
    """Working-tree-vs-HEAD diff for one file (the preview's diff view). Unlike
    review_diff, never all-adds a clean tracked file; only a genuinely untracked one."""
    if not _is_dir(cwd):
        return ""
    git_root = _resolve_git_cwd(cwd)
    head = _git_out(git_root, ["-c", "core.quotepath=false", "diff", "HEAD", "--", file_path])
    if head.strip():
        return _cap_diff(head)
    status = _git_out(git_root, ["-c", "core.quotepath=false", "status", "--porcelain", "--", file_path])
    if not status.strip().startswith("??"):
        return ""
    _, out, _ = _git(
        git_root, ["-c", "core.quotepath=false", "diff", "--no-index", "--", os.devnull, file_path]
    )
    return _cap_diff(out)


def review_stage(cwd: str, file_path: str | None) -> dict:
    git_root = _resolve_git_cwd(cwd)
    _git_ok(git_root, ["add", "--", file_path] if file_path else ["add", "-A"])
    _invalidate_repo_caches(git_root)
    return {"ok": True}


def review_unstage(cwd: str, file_path: str | None) -> dict:
    git_root = _resolve_git_cwd(cwd)
    head_ok = _git(git_root, ["rev-parse", "--verify", "--quiet", "HEAD"])[0] == 0
    if head_ok:
        _git_ok(
            git_root,
            ["reset", "-q", "HEAD", "--", file_path] if file_path else ["reset", "-q", "HEAD"],
        )
    else:
        _git_ok(
            git_root,
            ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", file_path]
            if file_path
            else ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "."],
        )
    _invalidate_repo_caches(git_root)
    return {"ok": True}


def review_revert(cwd: str, file_path: str | None) -> dict:
    """Discard changes back to the committed state (restore tracked, remove untracked/staged new)."""
    git_root = _resolve_git_cwd(cwd)
    try:
        head_ok = _git(git_root, ["rev-parse", "--verify", "--quiet", "HEAD"])[0] == 0
        if file_path:
            in_head = (
                head_ok
                and _git(git_root, ["cat-file", "-e", f"HEAD:{file_path}"])[0] == 0
            )
            if in_head:
                _git_ok(git_root, ["checkout", "HEAD", "--", file_path])
            else:
                # Staged new file (index == 'A') or untracked file / unborn HEAD:
                # remove from index first so `git clean -fd` can remove it from disk.
                _git_ok(
                    git_root,
                    ["rm", "-f", "--cached", "--ignore-unmatch", "--", file_path],
                )
                _git_ok(git_root, ["clean", "-fd", "--", file_path])
        else:
            if head_ok:
                _git_ok(git_root, ["reset", "--hard", "HEAD"])
                _git_ok(git_root, ["clean", "-fd"])
            else:
                _git_ok(git_root, ["rm", "-rf", "--cached", "--ignore-unmatch", "."])
                _git_ok(git_root, ["clean", "-fd"])
    finally:
        _invalidate_repo_caches(git_root)
    return {"ok": True}


def review_rev_parse(cwd: str, ref: str | None) -> str | None:
    out = _git_out(cwd, ["rev-parse", ref or "HEAD"]).strip()
    return out or None


def review_commit(cwd: str, message: str, push: bool) -> dict:
    """Commit the working tree; stage everything first when nothing is staged."""
    git_root = _resolve_git_cwd(cwd)
    try:
        _, raw, _ = _git(git_root, ["status", "--porcelain=v2", "-z"])
        if not any(_entry_staged(tag, xy) for tag, xy, _ in _walk_entries(raw)):
            _git_ok(git_root, ["add", "-A"])
        _git_ok(git_root, ["commit", "-m", message])
        if push:
            _review_push(git_root)
    finally:
        _invalidate_repo_caches(git_root)
    return {"ok": True}


def _review_push(cwd: str) -> None:
    git_root = _resolve_git_cwd(cwd)
    upstream = _git_out(git_root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).strip()
    if upstream:
        _git_ok(git_root, ["push"])
        return
    branch = _git_out(git_root, ["rev-parse", "--abbrev-ref", "HEAD"]).strip()
    if not branch or branch == "HEAD":
        raise RuntimeError("Cannot push from detached HEAD; checkout a branch first.")
    _git_ok(git_root, ["push", "-u", "origin", branch])


def review_push(cwd: str) -> dict:
    git_root = _resolve_git_cwd(cwd)
    try:
        _review_push(git_root)
    finally:
        _invalidate_repo_caches(git_root)
    return {"ok": True}


def review_commit_context(cwd: str) -> dict:
    """Diff of what WILL commit + recent subjects, for drafting a commit message."""
    if not _is_dir(cwd):
        return {"diff": "", "recent": ""}
    git_root = _resolve_git_cwd(cwd)
    code, raw, _ = _git(git_root, ["status", "--porcelain=v2", "-z"])
    if code != 0:
        return {"diff": "", "recent": ""}
    entries = list(_walk_entries(raw))

    has_staged = any(_entry_staged(tag, xy) for tag, xy, _ in entries)
    diff = (
        _git_out(git_root, ["-c", "core.quotepath=false", "diff", "--cached"])
        if has_staged
        else _git_out(git_root, ["-c", "core.quotepath=false", "diff", "HEAD"])
    )
    if len(diff) > _COMMIT_CONTEXT_DIFF_MAX_CHARS:
        omitted = len(diff) - _COMMIT_CONTEXT_DIFF_MAX_CHARS
        diff = f"{diff[:_COMMIT_CONTEXT_DIFF_MAX_CHARS]}\n# diff truncated: {omitted} chars omitted\n"

    untracked = [path for tag, _xy, path in entries if tag == "?"]
    if untracked:
        visible = untracked[:_COMMIT_CONTEXT_UNTRACKED_MAX]
        note = "\n# New (untracked) files:\n" + "".join(f"#   {p}\n" for p in visible)
        if len(untracked) > len(visible):
            note += f"#   ... {len(untracked) - len(visible)} more omitted\n"
        diff = f"{diff}{note}" if diff else note

    return {"diff": diff or "", "recent": _git_out(git_root, ["log", "-n", "10", "--pretty=format:%s"]).strip()}


# ── ship flow (gh) ───────────────────────────────────────────────────────────


def _gh(cwd: str, args: list[str]) -> tuple[bool, str]:
    if not shutil.which("gh"):
        return False, ""
    # Same non-interactive contract as _git: these serve REST requests, so gh
    # must fail fast instead of prompting (GH_PROMPT_DISABLED is gh's own
    # documented kill-switch for interactive prompts).
    env = noninteractive_git_env()
    env["GH_PROMPT_DISABLED"] = "1"
    try:
        proc = subprocess.run(
            ["gh", *args], cwd=cwd, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=_GH_TIMEOUT,
            stdin=subprocess.DEVNULL, env=env,
        )
    except (OSError, subprocess.SubprocessError):
        return False, ""
    return proc.returncode == 0, proc.stdout or ""


def review_ship_info(cwd: str) -> dict:
    """gh availability/auth + this branch's PR. ghReady false when gh missing/unauthed."""
    if not _is_dir(cwd):
        return {"ghReady": False, "pr": None}

    repo_key = _repo_cache_key(cwd)
    fs_sig = _head_and_index_sig(cwd)
    head_sig = fs_sig[0] if fs_sig is not None else ""
    branch = fs_sig[2] if fs_sig is not None else ""

    auth_key = (shutil.which("gh"), _gh, subprocess.run)
    pr_key = (repo_key, branch, head_sig, _gh, subprocess.run)
    now = time.monotonic()

    with _git_cache_lock:
        auth_entry = _gh_auth_cache.get(auth_key)
        auth_cached = (
            auth_entry[1]
            if auth_entry is not None and now - auth_entry[0] < _GH_AUTH_TTL_SECONDS
            else None
        )
        pr_entry = _gh_pr_cache.get(pr_key)
        pr_warm = (
            pr_entry is not None and now - pr_entry[0] < _GH_PR_TTL_SECONDS
        )
        pr_cached = copy.deepcopy(pr_entry[1]) if pr_warm else None

    if auth_cached is False:
        return {"ghReady": False, "pr": None}
    if auth_cached is True and pr_warm:
        return {"ghReady": True, "pr": pr_cached}

    if auth_cached is None and not pr_warm:
        with ThreadPoolExecutor(max_workers=2) as pool:
            auth_fut = pool.submit(_gh, cwd, ["auth", "status"])
            pr_fut = pool.submit(_gh, cwd, ["pr", "view", "--json", "url,state,number"])
            auth_ok, _ = auth_fut.result()
            view_ok, out = pr_fut.result()
        with _git_cache_lock:
            _cache_set(
                _gh_auth_cache, auth_key, (time.monotonic(), auth_ok), ttl=_GH_AUTH_TTL_SECONDS
            )
        if not auth_ok:
            return {"ghReady": False, "pr": None}
    elif auth_cached is None:
        auth_ok, _ = _gh(cwd, ["auth", "status"])
        with _git_cache_lock:
            _cache_set(
                _gh_auth_cache, auth_key, (time.monotonic(), auth_ok), ttl=_GH_AUTH_TTL_SECONDS
            )
        if not auth_ok:
            return {"ghReady": False, "pr": None}
        return {"ghReady": True, "pr": pr_cached}
    else:
        view_ok, out = _gh(cwd, ["pr", "view", "--json", "url,state,number"])

    pr_result: dict | None = None
    if view_ok:
        try:
            pr = json.loads(out)
            if pr and pr.get("url"):
                pr_result = {
                    "url": pr["url"],
                    "state": pr.get("state"),
                    "number": pr.get("number"),
                }
        except json.JSONDecodeError:
            pr_result = None

    with _git_cache_lock:
        _cache_set(
            _gh_pr_cache,
            pr_key,
            (time.monotonic(), copy.deepcopy(pr_result)),
            ttl=_GH_PR_TTL_SECONDS,
        )
    return {"ghReady": True, "pr": pr_result}


def review_create_pr(cwd: str) -> dict:
    """Create a PR for the current branch (push first), letting gh fill title/body."""
    try:
        _review_push(cwd)
    except RuntimeError:
        pass
    created, out = _gh(cwd, ["pr", "create", "--fill"])
    if not created:
        raise RuntimeError("gh pr create failed (is gh installed and authenticated?)")
    url = next((line for line in reversed(out.strip().splitlines()) if line.strip()), "")
    _invalidate_repo_caches(cwd)
    return {"url": url}


# ── worktrees & branches ─────────────────────────────────────────────────────


def _parse_worktrees(out: str) -> list[dict]:
    trees: list[dict] = []
    cur: dict | None = None
    for line in out.split("\n"):
        if line.startswith("worktree "):
            if cur:
                trees.append(cur)
            cur = {"path": line[9:].strip(), "branch": None, "detached": False, "bare": False, "locked": False}
        elif cur is None:
            continue
        elif line.startswith("branch "):
            cur["branch"] = line[7:].strip().replace("refs/heads/", "", 1)
        elif line == "detached":
            cur["detached"] = True
        elif line == "bare":
            cur["bare"] = True
        elif line.startswith("locked"):
            cur["locked"] = True
    if cur:
        trees.append(cur)
    return trees


def worktree_list(cwd: str) -> list[dict]:
    out = _git_out(cwd, ["worktree", "list", "--porcelain"])
    if not out:
        return []
    return [
        {
            "path": tree["path"],
            "branch": tree["branch"],
            "isMain": index == 0,
            "detached": tree["detached"],
            "locked": tree["locked"],
        }
        for index, tree in enumerate(_parse_worktrees(out))
    ]


def _main_root(cwd: str) -> str:
    for tree in worktree_list(cwd):
        if tree["isMain"]:
            return tree["path"]
    return cwd


def _sanitize_branch(name: str) -> str:
    value = str(name or "")
    value = re.sub(r"\s+", "-", value)
    value = re.sub(r"[^\w./-]", "", value)
    value = re.sub(r"-{2,}", "-", value)
    value = re.sub(r"/{2,}", "/", value)
    value = re.sub(r"\.{2,}", ".", value)
    return re.sub(r"^[-./]+|[-./]+$", "", value)


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", str(name or "").strip().lower())
    slug = re.sub(r"^-+|-+$", "", slug)[:40].rstrip("-")
    return slug or "work"


def _default_branch(cwd: str) -> str:
    repo_key = _repo_cache_key(cwd)
    cache_key = (repo_key, _git_out)
    now = time.monotonic()
    with _git_cache_lock:
        cached = _default_branch_cache.get(cache_key)
        if cached is not None and now - cached[0] < _DEFAULT_BRANCH_TTL_SECONDS:
            return cached[1]

    result = ""
    remote = _git_out(
        cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]
    ).strip().replace("origin/", "", 1)
    if remote:
        result = remote
    else:
        configured = _git_out(cwd, ["config", "--get", "init.defaultBranch"]).strip()
        if configured:
            result = configured
        else:
            for branch in _TRUNK_BRANCHES:
                if _git_out(cwd, ["show-ref", "--verify", f"refs/heads/{branch}"]).strip():
                    result = branch
                    break

    if result or _find_git_dirs(cwd)[0] is not None:
        with _git_cache_lock:
            _cache_set(
                _default_branch_cache,
                cache_key,
                (time.monotonic(), result),
                ttl=_DEFAULT_BRANCH_TTL_SECONDS,
            )
    return result


def _ensure_repo(cwd: str) -> None:
    """A new project folder may not be a repo (or has no commit to branch from);
    init it with a root commit so worktrees just work. No-op for a committed repo."""
    inside = _git_out(cwd, ["rev-parse", "--is-inside-work-tree"]).strip()
    needs_root = False
    if inside != "true":
        _git_ok(cwd, ["init"])
        needs_root = True
    else:
        code, _, _ = _git(cwd, ["rev-parse", "--verify", "HEAD"])
        needs_root = code != 0
    if needs_root:
        _git_ok(
            cwd,
            [
                "-c",
                "user.email=hermes@localhost",
                "-c",
                "user.name=Hermes",
                "commit",
                "--allow-empty",
                "-m",
                "Initial commit",
            ],
        )
        _invalidate_repo_caches(cwd)


def _unique_dir(base: str) -> str:
    candidate = base
    n = 1
    while os.path.exists(candidate):
        n += 1
        candidate = f"{base}-{n}"
    return candidate


def worktree_add(cwd: str, options: dict) -> dict:
    _ensure_repo(cwd)
    root = _main_root(cwd)
    options = options or {}

    existing = _sanitize_branch(options.get("existingBranch") or "")
    if options.get("existingBranch"):
        if not existing:
            raise RuntimeError("Branch name is required.")
        if existing == _default_branch(root):
            _git_ok(root, ["switch", existing])
            _invalidate_repo_caches(root)
            return {"path": root, "branch": existing, "repoRoot": root}
        target = _unique_dir(os.path.join(root, ".worktrees", _slugify(existing)))
        _git_ok(root, ["worktree", "add", target, existing])
        _invalidate_repo_caches(root)
        return {"path": target, "branch": existing, "repoRoot": root}

    slug = _slugify(options.get("name") or f"work-{os.urandom(4).hex()}")
    branch = _sanitize_branch(options.get("branch") or "") or f"hermes/{slug}"
    target = _unique_dir(os.path.join(root, ".worktrees", slug))
    args = ["worktree", "add", "-b", branch, target]
    if options.get("base"):
        base = str(options["base"])
        # Remote-tracking branches may be stale or missing; fetch just that
        # branch so the local ref is up to date before branching. Ignore fetch
        # failures (offline / no remote) — git will use whatever local ref
        # exists, or raise a clear error below if the ref is entirely missing.
        if base.startswith("origin/"):
            remote_branch = base[len("origin/"):]
            _git(root, ["fetch", "origin", remote_branch])
        args.append(base)
    code, _, err = _git(root, args)
    if code != 0:
        if "already exists" in (err or "").lower():
            _git_ok(root, ["worktree", "add", target, branch])
        else:
            raise RuntimeError(err.strip() or "git worktree add failed")
    _invalidate_repo_caches(root)
    return {"path": target, "branch": branch, "repoRoot": root}


def worktree_remove(cwd: str, worktree_path: str, force: bool) -> dict:
    root = _main_root(cwd)
    args = ["worktree", "remove"]
    if force:
        args.append("--force")
    args.append(worktree_path)
    _git_ok(root, args)
    _invalidate_repo_caches(root)
    return {"removed": worktree_path}


def branch_list(cwd: str) -> list[dict]:
    out = _git_out(
        cwd, ["for-each-ref", "--format=%(refname:short)", "--sort=-committerdate", "refs/heads"]
    )
    if not out:
        return []
    trees = worktree_list(cwd)
    path_by_branch = {t["branch"]: t["path"] for t in trees if t["branch"]}
    trunk = _default_branch(cwd)
    return [
        {
            "name": name,
            "checkedOut": name in path_by_branch,
            "isDefault": bool(trunk and name == trunk),
            "worktreePath": path_by_branch.get(name),
        }
        for name in (line.strip() for line in out.split("\n"))
        if name
    ]


def branch_switch(cwd: str, branch: str) -> dict:
    target = _sanitize_branch(branch)
    if not target:
        raise RuntimeError("Branch name is required.")
    _git_ok(cwd, ["switch", target])
    _invalidate_repo_caches(cwd)
    return {"branch": target}


def base_branch_list(cwd: str) -> list[dict]:
    """Local heads + remote-tracking refs for the base-branch picker.

    The remote default (origin/HEAD) is flagged so the UI can preselect it.
    """
    repo_key = _repo_cache_key(cwd)
    refs_sig = _refs_mtime_sig(cwd)
    cache_key = (
        (repo_key, refs_sig, _git_out) if refs_sig is not None else None
    )
    if cache_key is not None:
        now = time.monotonic()
        with _git_cache_lock:
            cached = _base_branch_list_cache.get(cache_key)
            if (
                cached is not None
                and now - cached[0] < _BASE_BRANCH_LIST_TTL_SECONDS
            ):
                return copy.deepcopy(cached[1])

    with ThreadPoolExecutor(max_workers=2) as pool:
        refs_fut = pool.submit(
            _git_out,
            cwd,
            [
                "for-each-ref",
                "--format=%(refname:short)\t%(committerdate:iso)",
                "--sort=-committerdate",
                "refs/heads",
                "refs/remotes",
            ],
        )
        remote_fut = pool.submit(
            _git_out,
            cwd,
            ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        )
        out = refs_fut.result()
        remote_default = remote_fut.result().strip()

    if not out:
        return []
    local_default = _default_branch(cwd) if not remote_default else ""
    result: list[dict] = []
    for line in out.split("\n"):
        line = line.strip()
        if not line:
            continue
        name = line.split("\t")[0]
        result.append(
            {
                "name": name,
                "isRemote": name.startswith("origin/"),
                # origin/HEAD when a remote exists; otherwise the local
                # default (main/master/init.defaultBranch) so a no-remote
                # repo still flags its trunk.
                "isDefault": bool(
                    (remote_default and name == remote_default)
                    or (not remote_default and local_default and name == local_default)
                ),
            }
        )
    if cache_key is not None:
        with _git_cache_lock:
            _cache_set(
                _base_branch_list_cache,
                cache_key,
                (time.monotonic(), copy.deepcopy(result)),
                ttl=_BASE_BRANCH_LIST_TTL_SECONDS,
            )
    return result
