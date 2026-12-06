"""Flush pending messages and agent transcripts to disk before shutdown to prevent data loss.

When FTS5 index corruption prevents ``INSERT INTO messages``, the gateway
accumulates messages in ``_pending_messages`` (memory-only) and the live
``agent._session_messages`` cannot be flushed via ``_flush_messages_to_session_db``.
On shutdown, ``.clear()`` discards the only surviving copy — permanent user data loss.

This module provides three hooks:

1. ``flush_pending_to_file()`` — called BEFORE ``_pending_messages.clear()``
   during shutdown.  Serialises any non-empty pending slots to a JSON file
   under ``<hermes_home>/pending_messages/``.

2. ``recover_pending_to_db()`` — called AFTER ``runner.start()`` on startup.
   Reads flush files, inserts messages into state.db via ``SessionDB.append_message``
   (so FTS indexing, session metadata, and display_kind are handled correctly),
   then deletes the flush file on success.

3. ``flush_agent_history_to_file()`` — called from ``_finalize_shutdown_agents``
   when ``_flush_messages_to_session_db`` raises.  Dumps the live
   ``agent._session_messages`` to the same atomic JSON recovery directory.

See issue #72680 for the full incident report.
"""

from __future__ import annotations

import json
import logging
import os
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)


def _get_flush_dir():
    """Return the pending-messages flush directory under the active HERMES_HOME."""
    from hermes_constants import get_hermes_home

    flush_dir = get_hermes_home() / "pending_messages"
    flush_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name == "posix":
        os.chmod(flush_dir, 0o700)
    return flush_dir


def _fsync_directory(path: Path) -> None:
    """Persist a directory entry on platforms that support directory fsync."""
    if os.name != "posix":
        return
    directory_fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def _write_payload(flush_dir: Path, payload: Dict[str, Any]) -> None:
    """Atomically write one private, uniquely named recovery payload."""
    from utils import atomic_json_write

    file_id = uuid.uuid4().hex
    final_path = flush_dir / f"pending-{file_id}.json"
    atomic_json_write(
        final_path,
        payload,
        mode=0o600,
        default=str,
    )

    try:
        _fsync_directory(flush_dir)
    except OSError as exc:
        # The atomically published file is still the only recovery copy.
        # Keep it even if this filesystem cannot persist directory entries.
        logger.debug("Failed to fsync pending-message directory: %s", exc)


def _is_mock_object(val: Any) -> bool:
    """Return True when ``val`` is a unittest.mock object (avoid serialising phantom mock attrs)."""
    return type(val).__module__ == "unittest.mock"


def _json_safe(val: Any) -> Any:
    """Return ``val`` if JSON-serialisable, otherwise ``str(val)``."""
    try:
        json.dumps(val)
        return val
    except (TypeError, ValueError):
        return str(val)


def _resolve_session_id_from_store(session_key: str, session_store: Any) -> str:
    """Best-effort ``session_key -> session_id`` lookup via a ``SessionStore``."""
    if not session_key or session_store is None:
        return ""
    try:
        peek = getattr(session_store, "peek_session_id", None)
        if callable(peek):
            sid = peek(session_key)
            if isinstance(sid, str) and sid.strip():
                return sid.strip()
    except Exception as exc:
        logger.debug("SessionStore.peek_session_id failed for %s: %s", session_key, exc)
    return ""


def _resolve_session_id(
    session_key: str,
    *,
    session_store: Any = None,
    session_db: Any = None,
) -> str:
    """Resolve ``session_key`` to a persisted ``session_id`` for recovery.

    Consults, in order:
    1. An explicit ``SessionStore`` instance (``peek_session_id``).
    2. ``state.db``'s ``gateway_routing`` table via ``session_db``.
    3. Legacy ``<HERMES_HOME>/sessions/sessions.json`` mirror.
    """
    if not session_key:
        return ""

    sid = _resolve_session_id_from_store(session_key, session_store)
    if sid:
        return sid

    from hermes_constants import get_hermes_home

    sessions_dir = get_hermes_home() / "sessions"
    candidate_scopes = []
    try:
        candidate_scopes.append(str(sessions_dir.resolve()))
    except Exception:
        candidate_scopes.append(str(sessions_dir))
    candidate_scopes.append("")

    if session_db is not None:
        loader = getattr(session_db, "load_gateway_routing_entries", None)
        if callable(loader):
            for scope in candidate_scopes:
                try:
                    entries = loader(scope=scope)
                except Exception as exc:
                    logger.debug(
                        "load_gateway_routing_entries(scope=%r) failed: %s",
                        scope, exc,
                    )
                    continue
                if not isinstance(entries, dict):
                    continue
                raw_entry = entries.get(session_key)
                if not isinstance(raw_entry, str):
                    continue
                try:
                    parsed = json.loads(raw_entry)
                except (TypeError, ValueError):
                    continue
                if isinstance(parsed, dict):
                    candidate = parsed.get("session_id")
                    if isinstance(candidate, str) and candidate.strip():
                        return candidate.strip()

    sessions_file = sessions_dir / "sessions.json"
    if sessions_file.is_file():
        try:
            raw_map = json.loads(sessions_file.read_text(encoding="utf-8"))
            if isinstance(raw_map, dict):
                entry = raw_map.get(session_key)
                if isinstance(entry, dict):
                    candidate = entry.get("session_id")
                    if isinstance(candidate, str) and candidate.strip():
                        return candidate.strip()
        except Exception as exc:
            logger.debug("Legacy sessions.json lookup failed for %s: %s", session_key, exc)

    return ""


def flush_pending_to_file(
    pending: Dict[str, Any],
    *,
    reason: str = "shutdown",
    session_store: Any = None,
) -> int:
    """Serialise non-empty ``_pending_messages`` slots to disk.

    Parameters
    ----------
    pending:
        The adapter or runner ``_pending_messages`` dict.  Values may be
        ``MessageEvent`` objects (adapter) or plain strings (runner).
    reason:
        Logged context (``shutdown``, ``restart``, etc.).
    session_store:
        Optional ``SessionStore`` used to resolve ``session_key -> session_id``
        at flush time so recovery does not depend on routing entries surviving
        across restarts.

    Returns
    -------
    int
        Number of sessions flushed.
    """
    if not pending:
        return 0

    flush_dir = _get_flush_dir()
    ts = int(time.time())
    flushed = 0

    for session_key, value in list(pending.items()):
        if value is None:
            continue
        try:
            serialised = _serialise_value(value)
            if serialised is None:
                continue
            if not (isinstance(serialised.get("session_id"), str) and serialised["session_id"].strip()):
                resolved_sid = _resolve_session_id_from_store(session_key, session_store)
                if resolved_sid:
                    serialised["session_id"] = resolved_sid
            _write_payload(
                flush_dir,
                {
                    "session_key": session_key,
                    "reason": reason,
                    "ts": ts,
                    "data": serialised,
                },
            )
            flushed += 1
        except Exception as exc:
            logger.debug(
                "Failed to flush pending message for %s: %s",
                session_key, exc,
            )

    if flushed:
        logger.info(
            "Flushed %d pending message(s) to %s (reason=%s)",
            flushed, flush_dir, reason,
        )
    return flushed


def _serialise_value(value: Any) -> Optional[dict]:
    """Convert a pending message value to a JSON-serialisable dict."""
    # MessageEvent objects have a .text attribute and other fields
    if hasattr(value, "text"):
        result: Dict[str, Any] = {"text": getattr(value, "text", "")}

        # Actual MessageEvent fields (gateway.platforms.base.MessageEvent)
        source = getattr(value, "source", None)
        if source is not None and not _is_mock_object(source):
            to_dict = getattr(source, "to_dict", None)
            if callable(to_dict):
                try:
                    source_dict = to_dict()
                except Exception:
                    source_dict = None
                if isinstance(source_dict, dict):
                    result["source"] = _json_safe(source_dict)
                    if source_dict.get("platform") is not None:
                        result.setdefault("platform", _json_safe(source_dict["platform"]))
                    if source_dict.get("user_id") is not None:
                        result.setdefault("sender_id", _json_safe(source_dict["user_id"]))
                    if source_dict.get("user_name") is not None:
                        result.setdefault("sender_name", _json_safe(source_dict["user_name"]))

        msg_type = getattr(value, "message_type", None)
        if msg_type is not None and not _is_mock_object(msg_type):
            mt_val = getattr(msg_type, "value", msg_type)
            if isinstance(mt_val, str) and mt_val:
                result["message_type"] = mt_val

        for str_attr in (
            "message_id",
            "reply_to_message_id",
            "reply_to_text",
            "reply_to_author_id",
            "reply_to_author_name",
        ):
            val = getattr(value, str_attr, None)
            if isinstance(val, (str, int)) and not isinstance(val, bool) and val != "":
                result[str_attr] = val

        for list_attr in ("media_urls", "media_types"):
            val = getattr(value, list_attr, None)
            if isinstance(val, (list, tuple)) and val:
                result[list_attr] = [_json_safe(item) for item in val]

        raw_msg = getattr(value, "raw_message", None)
        if raw_msg is not None and not _is_mock_object(raw_msg):
            result["raw_message"] = _json_safe(raw_msg)

        ts_val = getattr(value, "timestamp", None)
        if isinstance(ts_val, datetime):
            result["timestamp"] = ts_val.isoformat()

        # Legacy / mock fields retained for backwards compatibility
        for attr in ("session_id", "platform", "sender_id", "sender_name",
                      "reply_to", "media", "raw_event"):
            val = getattr(value, attr, None)
            if val is not None and not _is_mock_object(val):
                result[attr] = _json_safe(val)
        return result
    # Plain string (runner-level _pending_messages)
    if isinstance(value, str):
        return {"text": value}
    # Dict — try direct serialisation (copy so caller's dict isn't mutated)
    if isinstance(value, dict):
        try:
            json.dumps(value)
            return dict(value)
        except (TypeError, ValueError):
            return {"text": str(value)}
    return {"text": str(value)}


def recover_pending_to_db(
    session_db=None,
    session_store=None,
) -> int:
    """Recover flushed pending messages into state.db via SessionDB.

    Reads all ``*.json`` files from the flush directory, inserts messages
    using ``SessionDB.append_message`` (so FTS indexing, session metadata
    updates, and all required columns are handled correctly), and deletes
    the flush file on success.

    Parameters
    ----------
    session_db:
        An existing ``SessionDB`` instance.  If ``None``, reuses
        ``session_store._db`` when present or opens a new ``SessionDB`` on
        the default ``state.db`` path.
    session_store:
        Optional ``SessionStore`` used to resolve ``session_key -> session_id``
        when the flush file does not carry a ``session_id`` directly.

    Returns
    -------
    int
        Number of messages recovered.
    """
    flush_dir = _get_flush_dir()
    flush_files = sorted(flush_dir.glob("*.json"))
    if not flush_files:
        return 0

    # Use the provided SessionDB, reuse session_store._db, or open a new one.
    own_db = False
    if session_db is None and session_store is not None:
        store_db = getattr(session_store, "_db", None)
        if store_db is not None and not _is_mock_object(store_db):
            session_db = store_db
    if session_db is None:
        from hermes_state import SessionDB
        session_db = SessionDB()
        own_db = True

    recovered = 0
    for path in flush_files:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            # Agent-history snapshots use a different schema (reason +
            # messages list) and are meant for manual operator recovery,
            # not automatic DB insertion. Skip them silently.
            if payload.get("reason") == "shutdown-with-unpersisted-agent-history":
                continue
            session_key = payload.get("session_key", "")
            data = payload.get("data", {})
            if not isinstance(data, dict):
                data = {}
            text = data.get("text", "")
            if not text or not session_key:
                logger.warning(
                    "Cannot recover structurally invalid pending message from %s; "
                    "the flush file has been preserved",
                    path,
                )
                continue

            # The session_key is a gateway routing key (e.g.
            # "agent:main:telegram:supergroup:...").  We need the actual
            # session_id (e.g. "20260728_120000_abc123") to append a
            # message row.  Try the session_id field from the serialised
            # data first; fall back to resolving session_key -> session_id
            # via SessionStore, state.db gateway_routing, or sessions.json.
            session_id = data.get("session_id", "")
            if not isinstance(session_id, str):
                session_id = ""
            session_id = session_id.strip()

            if not session_id:
                session_id = _resolve_session_id(
                    session_key,
                    session_store=session_store,
                    session_db=session_db,
                )

            if not session_id:
                logger.warning(
                    "Cannot recover pending message for %s: no session_id "
                    "in flush file and session_key-to-id resolution found no "
                    "matching session. The message text is preserved in %s",
                    session_key, path,
                )
                continue

            session_db.append_message(
                session_id=session_id,
                role="user",
                content=text,
                timestamp=payload.get("ts", int(time.time())),
            )
            recovered += 1
            path.unlink(missing_ok=True)
        except Exception as exc:
            logger.warning(
                "Failed to recover pending message from %s: %s",
                path, exc,
            )
            # Leave the file for next startup retry.

    if own_db:
        try:
            session_db.close()
        except Exception:
            pass

    if recovered:
        logger.info(
            "Recovered %d pending message(s) from shutdown flush", recovered,
        )
    return recovered


def flush_agent_history_to_file(
    session_id: Optional[str],
    history: list,
) -> None:
    """Best-effort dump of an agent's in-memory transcript before teardown.

    Used when ``_flush_messages_to_session_db`` raises (e.g. FTS/SQLite
    index corruption, #72680): the live ``agent._session_messages`` could
    not be written to disk, and a plain debug log would lose it permanently
    when the process exits. Serialize to an atomic JSON file outside the
    broken DB so an operator can salvage the conversation after repairing
    state.db.

    Failures are swallowed — shutdown must never block on a best-effort
    backup.
    """
    if not history:
        return
    try:
        flush_dir = _get_flush_dir()
        snapshot = []
        for _m in history:
            try:
                snapshot.append(
                    _m if isinstance(_m, (dict, list, str, int, float, bool, type(None)))
                    else str(_m)
                )
            except Exception:
                continue
        _write_payload(
            flush_dir,
            {
                "reason": "shutdown-with-unpersisted-agent-history",
                "issue": "#72680",
                "session_id": session_id,
                "count": len(snapshot),
                "messages": snapshot,
            },
        )
        logger.warning(
            "Preserved %d in-memory message(s) for session %s "
            "(possible FTS corruption — recover after repairing state.db)",
            len(snapshot),
            session_id,
        )
    except Exception as _e:
        logger.warning(
            "Agent-history shutdown preservation failed for session %s: %s",
            session_id, _e,
        )
