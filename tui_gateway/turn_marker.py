"""Durable interrupted-turn markers for the desktop/TUI auto-continue path.

A running turn's progress lives only in process memory (the agent flushes to
SQLite at turn end, not mid-turn), so an app/backend/machine death mid-turn
leaves no durable trace of the interrupted prompt. This sidecar is that
trace: a marker is written when a turn starts running and cleared when the
turn concludes — success, handled error, or interrupt all clear it, so only
a process death leaves one behind. ``session.resume`` reads the marker to
decide whether to auto-continue the interrupted turn (see
``_maybe_schedule_auto_continue`` in ``tui_gateway/server.py``).

Markers are stored per ``HERMES_HOME`` (callers pass the session's home so
profile sessions keep their state in their own profile directory) and the
file is bounded: writes prune entries older than ``_MAX_AGE_SECS`` and cap
the total count, so an unlucky streak of crashes can't grow it unboundedly.

Every function is best-effort by design — marker bookkeeping must never
break a turn — so I/O errors degrade to "no marker" instead of raising.
"""

from __future__ import annotations

from contextlib import contextmanager
import errno
import json
import logging
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from utils import atomic_replace

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]

msvcrt = None
if fcntl is None:
    try:
        import msvcrt  # type: ignore[no-redef]
    except ImportError:
        msvcrt = None

logger = logging.getLogger(__name__)

_MARKER_DIR = "desktop"
_MARKER_FILE = "interrupted_turns.json"
_LOCK_FILE = ".interrupted_turns.lock"
_MAX_AGE_SECS = 24 * 3600
_MAX_ENTRIES = 32
# Enough to re-submit any realistic prompt; guards the sidecar against a
# pathological multi-megabyte paste being journaled on every turn.
_MAX_PROMPT_CHARS = 64_000

_lock = threading.RLock()
_HELD_LOCKS = threading.local()
_FILE_LOCK_TIMEOUT_S = 10.0
_FILE_LOCK_RETRY_INTERVAL_S = 0.005
_UNLINK_RETRY_DELAYS = (0.01, 0.02, 0.05, 0.1, 0.2)


def _is_retryable_win_error(exc: OSError) -> bool:
    if getattr(exc, "winerror", None) in (5, 32, 33):
        return True
    if exc.errno in (
        errno.EACCES,
        errno.EAGAIN,
        errno.EBUSY,
        errno.EDEADLK,
        getattr(errno, "EWOULDBLOCK", errno.EAGAIN),
    ):
        return True
    return isinstance(exc, PermissionError)


@contextmanager
def _marker_file_lock(home: Path | str):
    """Serialize marker read-modify-write cycles across threads and processes."""
    lock_path = Path(home) / _MARKER_DIR / _LOCK_FILE
    held = getattr(_HELD_LOCKS, "paths", None)
    if held is None:
        held = set()
        _HELD_LOCKS.paths = held
    lock_key = os.path.normcase(os.path.abspath(str(lock_path)))

    with _lock:
        if lock_key in held:
            yield
            return
        if fcntl is None and msvcrt is None:
            yield
            return
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_CREAT | os.O_RDWR
        if hasattr(os, "O_BINARY"):
            flags |= os.O_BINARY
        raw_fd = os.open(str(lock_path), flags, 0o600)
        try:
            fd = os.fdopen(raw_fd, "r+b" if msvcrt else "a+b")
        except BaseException:
            os.close(raw_fd)
            raise

        locked = False
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX)
                locked = True
            else:
                lock_mode = getattr(msvcrt, "LK_NBLCK", None)
                if lock_mode is None:
                    fd.seek(0)
                    msvcrt.locking(fd.fileno(), msvcrt.LK_LOCK, 1)
                    locked = True
                else:
                    deadline = time.monotonic() + _FILE_LOCK_TIMEOUT_S
                    while True:
                        try:
                            fd.seek(0)
                            msvcrt.locking(fd.fileno(), lock_mode, 1)
                            locked = True
                            break
                        except OSError as exc:
                            if not _is_retryable_win_error(exc):
                                raise
                            if time.monotonic() >= deadline:
                                raise TimeoutError(
                                    f"Timed out waiting for turn-marker lock: {exc}"
                                ) from exc
                            time.sleep(_FILE_LOCK_RETRY_INTERVAL_S)
                if os.fstat(fd.fileno()).st_size == 0:
                    fd.seek(0)
                    fd.write(b" ")
                    fd.flush()
            held.add(lock_key)
            yield
        finally:
            held.discard(lock_key)
            if locked:
                if fcntl is not None:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_UN)
                    except OSError:
                        pass
                elif msvcrt is not None:
                    try:
                        fd.seek(0)
                        msvcrt.locking(fd.fileno(), msvcrt.LK_UNLCK, 1)
                    except OSError:
                        pass
            try:
                fd.close()
            except OSError:
                pass


def _marker_path(home: Path | str) -> Path:
    return Path(home) / _MARKER_DIR / _MARKER_FILE


def _unlink_with_retry(path: Path) -> None:
    for attempt in range(len(_UNLINK_RETRY_DELAYS) + 1):
        try:
            path.unlink(missing_ok=True)
            return
        except OSError as exc:
            if (
                not _is_retryable_win_error(exc)
                or attempt >= len(_UNLINK_RETRY_DELAYS)
            ):
                raise
            time.sleep(_UNLINK_RETRY_DELAYS[attempt])


def _load(path: Path) -> dict[str, dict]:
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except Exception:
        logger.debug("unreadable turn-marker file %s; starting fresh", path, exc_info=True)
        return {}
    if not isinstance(data, dict):
        return {}
    return {k: v for k, v in data.items() if isinstance(v, dict)}


def _prune(entries: dict[str, dict], now: float) -> dict[str, dict]:
    fresh = {
        key: entry
        for key, entry in entries.items()
        if now - float(entry.get("started_at") or 0) <= _MAX_AGE_SECS
    }
    if len(fresh) <= _MAX_ENTRIES:
        return fresh
    newest = sorted(
        fresh.items(),
        key=lambda item: float(item[1].get("started_at") or 0),
        reverse=True,
    )[:_MAX_ENTRIES]
    return dict(newest)


def _store(path: Path, entries: dict[str, dict]) -> None:
    if not entries:
        _unlink_with_retry(path)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".turn-marker-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(entries, f)
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
        atomic_replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def record_turn_start(
    home: Path | str, session_key: str, prompt: str, *, attempts: int = 0
) -> None:
    """Persist the marker for a turn that is about to run.

    ``attempts`` counts how many auto-continues led to this run: 0 for a
    user-initiated turn, N for the Nth automatic re-run — the crash-loop
    breaker reads it back on the next resume.
    """
    if not session_key or not prompt:
        return
    now = time.time()
    entry = {
        "attempts": max(0, int(attempts)),
        "prompt": prompt[:_MAX_PROMPT_CHARS],
        "started_at": now,
    }
    try:
        with _marker_file_lock(home):
            path = _marker_path(home)
            entries = _prune(_load(path), now)
            entries[session_key] = entry
            _store(path, entries)
    except Exception:
        logger.debug("failed to record turn marker for %s", session_key, exc_info=True)


def clear_turn_marker(home: Path | str, session_key: str) -> bool:
    """Remove the marker once its turn concluded (any outcome the client saw)."""
    if not session_key:
        return True
    try:
        with _marker_file_lock(home):
            path = _marker_path(home)
            entries = _load(path)
            if session_key not in entries:
                return True
            del entries[session_key]
            _store(path, entries)
        return True
    except Exception:
        logger.warning("failed to clear turn marker for %s", session_key, exc_info=True)
        return False


def rekey_turn_marker(home: Path | str, old_key: str, new_key: str) -> bool:
    """Move an active turn marker from ``old_key`` to ``new_key`` on rotation."""
    if not old_key or not new_key or old_key == new_key:
        return False
    try:
        with _marker_file_lock(home):
            path = _marker_path(home)
            entries = _load(path)
            entry = entries.pop(old_key, None)
            if not isinstance(entry, dict):
                return False
            entries[new_key] = entry
            _store(path, entries)
        return True
    except Exception:
        logger.debug(
            "failed to rekey turn marker from %s to %s",
            old_key,
            new_key,
            exc_info=True,
        )
        return False


def read_turn_marker(home: Path | str, session_key: str) -> dict[str, Any] | None:
    """The marker left by a turn that never concluded, or None."""
    if not session_key:
        return None
    try:
        with _marker_file_lock(home):
            entry = _load(_marker_path(home)).get(session_key)
    except Exception:
        return None
    if not isinstance(entry, dict):
        return None
    prompt = str(entry.get("prompt") or "")
    if not prompt.strip():
        return None
    try:
        started_at = float(entry.get("started_at") or 0)
        attempts = max(0, int(entry.get("attempts") or 0))
    except (TypeError, ValueError):
        return None
    return {"attempts": attempts, "prompt": prompt, "started_at": started_at}
