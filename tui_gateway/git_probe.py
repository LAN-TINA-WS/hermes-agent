"""Git working-tree probing for the gateway: run git, resolve repo roots, fold
linked worktrees under their common root.

Probing runs where the gateway runs, so it resolves repos for both local and
remote backends (unlike the desktop's electron probe, which only sees the local
fs). Resolved roots are cached with a thread-safe, single-flight cache: the
gateway's long handlers run on worker threads, so concurrent identical probes
(e.g. two overlapping project-tree builds) share one `git` invocation instead of
racing an unguarded dict.

Positive results are cached for the process lifetime; negative results (a cwd
that isn't a git repo, or a deleted/nonexistent dir) are cached only for a short
TTL (`_NEG_TTL`). Caching negatives matters a lot for the desktop Projects tree:
``project_tree.build_tree`` resolves a cwd once *per session* (not per distinct
cwd), so a power user with hundreds of sessions in non-git/deleted dirs would
otherwise re-spawn ``git`` hundreds of times on *every* sidebar open — the cause
of the multi-second "Projects" load. The TTL keeps a not-yet-repo cwd
re-probable (we `git init` a new project's folder on its first worktree, and a
frozen "" would mislabel its main lane by the dir basename) — it just stops the
same "not a repo" answer from being re-derived dozens of times within one build
and across rapid re-opens. `invalidate()` drops everything after a known
mutation.
"""

from __future__ import annotations

import os
import threading
import time
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor

from hermes_cli._subprocess_compat import bounded_git_probe

_GIT_TIMEOUT = 1.5
_WARM_WORKERS = 8

# How long a "not a git repo" answer stays cached before it's re-probed. Short
# enough that a freshly `git init`-ed / newly-created folder shows correctly
# within a few seconds; long enough to collapse the hundreds of redundant probes
# a single project-tree build (and rapid re-opens) would otherwise fire.
_NEG_TTL = 30.0


def run_git(cwd: str, *args: str) -> str:
    """``git -C <cwd> <args>`` → stripped stdout, or ``""`` on any failure.

    Uses the shared :func:`bounded_git_probe` so the post-kill cleanup is bounded
    on Windows — a plain ``subprocess.run(timeout=...)`` here deadlocked Desktop
    session readiness when a killed git left a suspended descendant holding the
    pipe handles (issue #68609).
    """
    if not cwd:
        return ""
    return bounded_git_probe(["git", "-C", cwd, *args], timeout=_GIT_TIMEOUT)


_DEFAULT_RUN_GIT = run_git


def _find_dot_git_ancestor(cwd: str) -> tuple[str, str] | None:
    """Walk parent directories of *cwd* looking for a ``.git`` entry.

    Returns ``(realpath(root_dir), dot_git_path)`` for the nearest ancestor
    containing ``.git``, or ``None`` if *cwd* does not exist or has no ``.git``
    ancestor. Pure Python (zero subprocesses).
    """
    try:
        start = os.path.abspath(cwd)
    except (OSError, ValueError):
        return None
    if not os.path.exists(start):
        return None
    cur = os.path.dirname(start) if os.path.isfile(start) else start
    while cur:
        dot_git = os.path.join(cur, ".git")
        if os.path.exists(dot_git):
            try:
                return os.path.realpath(cur), dot_git
            except OSError:
                return cur, dot_git
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return None


def _parse_dot_git_file(root_dir: str, dot_git_file: str) -> tuple[str, str] | None:
    """Parse a linked-worktree / submodule ``.git`` file (`gitdir: ...`).

    Returns ``(worktree_root, common_root)`` when resolved purely from disk, or
    ``(worktree_root, "")`` when the common dir needs a git fallback, or
    ``None`` when the file is unreadable/unrecognized.
    """
    try:
        with open(dot_git_file, "r", encoding="utf-8", errors="replace") as f:
            first_line = f.readline().strip()
    except OSError:
        return None
    if not first_line.lower().startswith("gitdir:"):
        return None
    raw_gitdir = first_line[len("gitdir:"):].strip()
    if not raw_gitdir:
        return None
    gitdir = (
        raw_gitdir
        if os.path.isabs(raw_gitdir)
        else os.path.normpath(os.path.join(root_dir, raw_gitdir))
    )
    if not os.path.isdir(gitdir):
        return None

    commondir_file = os.path.join(gitdir, "commondir")
    if os.path.isfile(commondir_file):
        try:
            with open(commondir_file, "r", encoding="utf-8", errors="replace") as f:
                raw_common = f.readline().strip()
            if raw_common:
                common_gitdir = (
                    raw_common
                    if os.path.isabs(raw_common)
                    else os.path.normpath(os.path.join(gitdir, raw_common))
                )
                common_gitdir = os.path.realpath(common_gitdir)
                if os.path.basename(common_gitdir) == ".git":
                    return root_dir, os.path.dirname(common_gitdir)
        except OSError:
            pass
    # Submodule or non-worktree gitdir without commondir: check if gitdir itself
    # ends in /.git, otherwise let caller fall back if needed.
    real_gitdir = os.path.realpath(gitdir)
    if os.path.basename(real_gitdir) == ".git":
        return root_dir, os.path.dirname(real_gitdir)
    return root_dir, ""


def _fast_resolve_roots(cwd: str) -> tuple[str, str]:
    """Resolve ``(worktree_root, common_root)`` via pure-Python ``.git`` walk.

    - Non-git directory -> ``("", "")`` with ZERO ``git`` spawns.
    - Standard repo (``.git`` directory) -> ``(root, root)`` with ZERO ``git`` spawns.
    - Linked worktree (``.git`` file with ``gitdir:`` + ``commondir``) ->
      ``(worktree_root, common_root)`` with ZERO ``git`` spawns; falls back to
      ``run_git`` only when the ``.git`` file cannot be parsed directly.
    """
    found = _find_dot_git_ancestor(cwd)
    if found is None:
        return "", ""
    root_dir, dot_git = found
    if os.path.isdir(dot_git):
        return root_dir, root_dir
    if os.path.isfile(dot_git):
        parsed = _parse_dot_git_file(root_dir, dot_git)
        if parsed is not None:
            wt_root, common_root = parsed
            if common_root:
                return wt_root, common_root
            gitdir = run_git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
            if gitdir:
                gitdir = os.path.realpath(gitdir)
                if os.path.basename(gitdir) == ".git":
                    return wt_root, os.path.dirname(gitdir)
            return wt_root, wt_root
    wt_root = run_git(cwd, "rev-parse", "--show-toplevel")
    if not wt_root:
        return "", ""
    gitdir = run_git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if gitdir:
        gitdir = os.path.realpath(gitdir)
        if os.path.basename(gitdir) == ".git":
            return wt_root, os.path.dirname(gitdir)
    return wt_root, wt_root


def branch(cwd: str) -> str:
    return run_git(cwd, "branch", "--show-current") or run_git(cwd, "rev-parse", "--short", "HEAD")


class _RootCache:
    """Thread-safe, single-flight cache of git-root probes. Positive results are
    cached for the process lifetime; negative ("not a repo") results are cached
    only for ``_NEG_TTL`` seconds so a not-yet-repo cwd stays re-probable.
    Followers wait on the leader's probe instead of duplicating it."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._roots: dict[str, str] = {}
        self._neg: dict[str, float] = {}  # key -> monotonic expiry
        self._inflight: dict[str, threading.Event] = {}

    def invalidate(self) -> None:
        with self._lock:
            self._roots.clear()
            self._neg.clear()
            self._inflight.clear()

    def resolve(self, key: str, probe) -> str:
        while True:
            with self._lock:
                hit = self._roots.get(key)
                if hit:
                    return hit
                expiry = self._neg.get(key)
                if expiry is not None:
                    if expiry > time.monotonic():
                        # Recently probed as "not a repo" — trust it briefly
                        # instead of re-spawning git for the same dead/non-repo
                        # cwd on every session in the tree build.
                        return ""
                    # TTL elapsed: drop it and re-probe (it may be a repo now).
                    del self._neg[key]
                gate = self._inflight.get(key)
                if gate is None:
                    gate = threading.Event()
                    self._inflight[key] = gate
                    leader = True
                else:
                    leader = False

            if not leader:
                # Another thread is probing this key — wait, then re-read.
                gate.wait(timeout=_GIT_TIMEOUT + 0.5)
                continue

            value = ""
            try:
                value = probe()
            finally:
                with self._lock:
                    if value:
                        self._roots[key] = value
                    else:
                        self._neg[key] = time.monotonic() + _NEG_TTL
                    self._inflight.pop(key, None)
                gate.set()
            return value


_cache = _RootCache()


def invalidate() -> None:
    """Drop cached roots after a known mutation (e.g. a worktree was added)."""
    _cache.invalidate()


def repo_root(cwd: str) -> str:
    """Top-level git repo root for ``cwd`` (``""`` when not a repo)."""
    if not cwd:
        return ""

    def _probe() -> str:
        # When run_git has been monkeypatched in tests, delegate directly so
        # synthetic paths work identically to prior behavior.
        if run_git is not _DEFAULT_RUN_GIT:
            return run_git(cwd, "rev-parse", "--show-toplevel")
        wt_root, _common = _fast_resolve_roots(cwd)
        return wt_root

    return _cache.resolve(cwd, _probe)


def common_repo_root(cwd: str) -> str:
    """The MAIN (common) repo root for ``cwd``, folding linked worktrees.

    ``--show-toplevel`` returns a linked worktree's OWN root, so grouping by it
    splits every worktree into a separate "repo". The common ``.git`` dir
    (``--git-common-dir``) is shared by a repo and all its worktrees, so its
    parent is the one true repo root; fall back to the toplevel root otherwise.
    """
    if not cwd:
        return ""

    def _probe() -> str:
        if run_git is _DEFAULT_RUN_GIT:
            _wt_root, common = _fast_resolve_roots(cwd)
            return common
        gitdir = run_git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
        if gitdir:
            gitdir = os.path.realpath(gitdir)
            if os.path.basename(gitdir) == ".git":
                return os.path.dirname(gitdir)
        return repo_root(cwd)

    return _cache.resolve(f"common:{cwd}", _probe)


def resolve(cwd: str) -> dict | None:
    """Inject-able resolver for ``project_tree.build_tree``.

    Returns ``{"repo_root": <common root>, "worktree_root": <this checkout>}``
    or ``None`` when ``cwd`` is not in a git repo. ``build_tree`` treats
    ``worktree_root == repo_root`` as the main checkout.
    """
    if not cwd:
        return None
    if run_git is _DEFAULT_RUN_GIT:
        # Fast path: single pure-Python .git walk populates both root & common
        # keys in the cache without spawning git for non-git dirs or normal repos.
        resolved_pair: list[tuple[str, str]] = []

        def _get_pair() -> tuple[str, str]:
            if not resolved_pair:
                resolved_pair.append(_fast_resolve_roots(cwd))
            return resolved_pair[0]

        worktree_root = _cache.resolve(cwd, lambda: _get_pair()[0])
        if not worktree_root:
            return None
        common = _cache.resolve(f"common:{cwd}", lambda: _get_pair()[1])
        return {"repo_root": common or worktree_root, "worktree_root": worktree_root}
    worktree_root = repo_root(cwd)
    if not worktree_root:
        return None
    return {"repo_root": common_repo_root(cwd) or worktree_root, "worktree_root": worktree_root}


def warm_roots(cwds: Iterable[str], max_workers: int = _WARM_WORKERS) -> None:
    """Pre-resolve many cwds' roots in parallel (bounded) so a cold first paint
    doesn't serialize one git subprocess per session cwd. Single-flight dedupes
    overlap; results land in the shared cache for the sequential consumers."""
    pending = sorted({(cwd or "").strip() for cwd in cwds} - {""})
    if not pending:
        return
    if len(pending) == 1:
        resolve(pending[0])
        return
    with ThreadPoolExecutor(max_workers=min(max_workers, len(pending))) as pool:
        list(pool.map(resolve, pending))
