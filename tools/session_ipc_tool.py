#!/usr/bin/env python3
"""Inter-session IPC: send a message from this session to another live session.

Works for Desktop, TUI, CLI, and messaging-platform (WeChat, QQ, etc.)
sessions — anything managed by the GatewayRunner.

How it works
------------
The GatewayRunner stores a module-level weak reference to itself
(``gateway.run._gateway_runner_ref``).  Its ``session_store`` holds
``SessionEntry`` records for every session that has ever existed; entries
whose ``session_key`` appears in ``_running_agents`` (or whose
``_session_state().turn.agent is not None``) have an active turn.

To inject a message we construct a ``MessageEvent`` with the target
session's source (platform + chat_id from its ``SessionEntry.origin``)
and an ``internal=True`` flag so it bypasses user-auth checks, then
schedule it on the gateway's event loop via
``_queue_or_replace_pending_event`` (busy target → FIFO queue) or
``handle_message`` (idle target → starts immediately).

Limitations
-----------
* Only reaches sessions in the same Hermes process.
* Fire-and-forget: the reply stays in the target session's window.
  Use ``session_search`` to read it later.
* Does not work when ``GatewayRunner`` has not started (pure CLI without
  gateway).
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any, Dict, List, Optional

from tools.registry import registry, tool_error

logger = logging.getLogger(__name__)


# ── Runner access ─────────────────────────────────────────────────────────

def _get_runner() -> Optional[Any]:
    """Return the live GatewayRunner, or None.

    In Desktop/TUI mode the GatewayRunner is NOT started — the gateway loop
    lives inside ``tui_gateway.server``.  When the runner is None fall
    back to the TUI session store (see _get_tui_sessions).
    """
    try:
        from gateway.run import _gateway_runner_ref
        runner = _gateway_runner_ref()
        return runner if runner is not None else None
    except Exception:
        return None


# ── TUI/Desktop session store (primary path in Desktop mode) ──────────────

def _get_tui_sessions() -> Optional[dict]:
    """Return tui_gateway.server._sessions if loaded, else None."""
    try:
        import sys
        srv = sys.modules.get("tui_gateway.server")
        if srv is None:
            from tui_gateway import server as srv  # type: ignore
        return getattr(srv, "_sessions", None)
    except Exception:
        return None


def _get_tui_sessions_lock() -> Optional[Any]:
    try:
        import sys
        srv = sys.modules.get("tui_gateway.server")
        if srv is None:
            from tui_gateway import server as srv  # type: ignore
        return getattr(srv, "_sessions_lock", None)
    except Exception:
        return None


def _get_gateway_loop() -> Optional[asyncio.AbstractEventLoop]:
    runner = _get_runner()
    if runner is None:
        return None
    return getattr(runner, "_gateway_loop", None)


# ── Session enumeration (supports both Desktop/TUI and GatewayRunner) ──────

def _tui_session_summaries() -> List[Dict[str, Any]]:
    """List sessions from tui_gateway.server._sessions (Desktop/TUI path)."""
    sessions = _get_tui_sessions()
    if not isinstance(sessions, dict):
        return []
    lock = _get_tui_sessions_lock()
    result = []
    items = list(sessions.items()) if lock is None else []
    if lock is not None:
        try:
            with lock:
                items = list(sessions.items())
        except Exception:
            items = list(sessions.items())
    for sid, session in items:
        if not isinstance(session, dict):
            continue
        result.append({
            "_source": "tui",
            "_sid": sid,
            "_session": session,
            "session_key": session.get("session_key", sid),
            "session_id": sid,
            "platform": "desktop",
            "chat_id": sid,
            "running": bool(session.get("running")),
        })
    return result


# ── Session enumeration ───────────────────────────────────────────────────

def _all_session_entries() -> List[Any]:
    """Return all SessionEntry objects from the session store."""
    runner = _get_runner()
    if runner is None:
        return []
    store = getattr(runner, "session_store", None)
    if store is None:
        return []
    lock = getattr(store, "_lock", None)
    entries_dict = getattr(store, "_entries", {})
    if not isinstance(entries_dict, dict):
        return []
    if lock is not None:
        try:
            with lock:
                return list(entries_dict.values())
        except Exception:
            pass
    return list(entries_dict.values())


def _is_session_running(session_key: str) -> bool:
    runner = _get_runner()
    if runner is None:
        return False
    try:
        state = runner._peek_session_state(session_key)
        if state is None:
            return False
        return state.turn.agent is not None
    except Exception:
        # Fallback: check legacy _running_agents dict
        try:
            ra = getattr(runner, "_running_agents", {})
            return isinstance(ra, dict) and session_key in ra
        except Exception:
            return False


def _list_live_sessions() -> List[Dict[str, Any]]:
    """Return summary of all sessions — TUI/Desktop first, then gateway."""
    result = _tui_session_summaries()
    # Also add gateway sessions (WeChat, QQ, etc.) if runner is live
    for entry in _all_session_entries():
        sk = getattr(entry, "session_key", "")
        # Avoid duplicates with TUI sessions
        if any(s["session_key"] == sk for s in result):
            continue
        sid = getattr(entry, "session_id", "")
        origin = getattr(entry, "origin", None)
        platform = ""
        chat_id = ""
        if origin is not None:
            try:
                platform = origin.platform.value if origin.platform else ""
            except Exception:
                platform = str(getattr(origin, "platform", ""))
            chat_id = str(getattr(origin, "chat_id", "") or "")
        result.append({
            "_source": "gateway",
            "session_key": sk,
            "session_id": sid,
            "platform": platform,
            "chat_id": chat_id,
            "running": _is_session_running(sk),
        })
    return result


def _find_entry(target: str) -> Optional[Any]:
    """Find a session by session_key, session_id, or prefix.

    Checks both TUI/Desktop sessions and gateway sessions.
    Returns a summary dict (from _list_live_sessions), an entry object
    (from gateway session store), or a 'AMBIGUOUS:N' string.
    """
    all_sessions = _list_live_sessions()
    if not all_sessions:
        return None

    # 1. Exact session_key
    for s in all_sessions:
        if s.get("session_key") == target:
            return s
    # 2. Exact session_id
    for s in all_sessions:
        if s.get("session_id") == target:
            return s
    # 3. session_key ends with ":target"
    for s in all_sessions:
        sk = s.get("session_key", "")
        if sk.endswith(f":{target}") or sk.endswith(target):
            return s
    # 4. Prefix on session_id
    matches = [s for s in all_sessions if s.get("session_id", "").startswith(target)]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        return f"AMBIGUOUS:{len(matches)}"
    # 5. Substring in session_key
    matches = [s for s in all_sessions if target in s.get("session_key", "")]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        return f"AMBIGUOUS:{len(matches)}"

    return None


# ── Message injection ─────────────────────────────────────────────────────

def _inject_tui(summary: Dict[str, Any], message: str) -> bool:
    """Inject a message into a TUI/Desktop session via _enqueue_prompt."""
    session = summary.get("_session")
    sid = summary.get("_sid", "")
    if not isinstance(session, dict) or not sid:
        return False
    lock = session.get("history_lock")
    if lock is None:
        return False
    try:
        import sys

        srv = sys.modules.get("tui_gateway.server")
        if srv is None:
            from tui_gateway import server as srv

        enqueue = getattr(srv, "_enqueue_prompt", None)
        drain = getattr(srv, "_drain_queued_prompt", None)

        if not callable(enqueue):
            logger.warning("IPC: _enqueue_prompt not found")
            return False

        with lock:
            was_running = bool(session.get("running"))
            enqueue(session, message, session.get("transport"))
            session["last_active"] = time.time()

        logger.debug("IPC: queued message to %s (was_running=%s)", sid, was_running)

        # Only trigger drain when session is idle — if busy, it drains on its own
        # NOTE: do NOT bump _queued_prompt_generation before drain.
        # drain reads it at 7490, then checks again at 7500. If we bump between
        # those two reads, drain sees a mismatch and aborts with running=False.
        # Release history_lock BEFORE calling drain() because _drain_queued_prompt
        # acquires the same non-reentrant threading.Lock.
        if not was_running and callable(drain):
            try:
                drain(None, sid, session)
                logger.debug("IPC: drain triggered for %s", sid)
            except Exception as e:
                logger.warning("IPC: drain failed for %s: %s", sid, e)
                return False

        return True
    except Exception as exc:
        logger.warning("IPC TUI inject failed: %s", exc)
        return False


def _inject_via_gateway(summary: Dict[str, Any], message: str) -> bool:
    """Inject a message into a gateway-managed session (WeChat, QQ, etc.)."""
    runner = _get_runner()
    if runner is None:
        return False
    loop = _get_gateway_loop()
    if loop is None or loop.is_closed():
        return False

    # Need the original SessionEntry for origin info
    session_key = summary.get("session_key", "")
    store = getattr(runner, "session_store", None)
    if store is None:
        return False
    lock = getattr(store, "_lock", None)
    entry = None
    entries_dict = getattr(store, "_entries", {})
    if lock is not None:
        with lock:
            entry = entries_dict.get(session_key)
    else:
        entry = entries_dict.get(session_key)
    if entry is None:
        return False

    origin = getattr(entry, "origin", None)
    if origin is None:
        return False

    adapter = None
    adapter_resolver = getattr(runner, "_adapter_for_source", None)
    if callable(adapter_resolver):
        adapter = adapter_resolver(origin)
    if adapter is None:
        adapters = getattr(runner, "adapters", None) or {}
        platform = getattr(origin, "platform", None)
        if platform is not None and isinstance(adapters, dict):
            adapter = adapters.get(platform)
    if adapter is None or not callable(getattr(adapter, "handle_message", None)):
        logger.warning("IPC: no live adapter for session %s", session_key)
        return False
    if not getattr(adapter, "supports_async_delivery", True):
        logger.warning("IPC: adapter for %s does not support async push delivery", session_key)
        return False

    try:
        from gateway.platforms.base import MessageEvent, MessageType
    except ImportError:
        return False

    try:
        event = MessageEvent(
            text=message,
            message_type=MessageType.TEXT,
            source=origin,
            internal=True,
            metadata={"ipc_inject": True},
        )
    except Exception as exc:
        logger.warning("IPC gateway inject: failed to build event: %s", exc)
        return False

    try:
        future = asyncio.run_coroutine_threadsafe(adapter.handle_message(event), loop)
        future.result(timeout=5.0)
        return True
    except Exception as exc:
        logger.warning("IPC: gateway scheduling failed for %s: %s", session_key, exc)
        return False


# ── Tool implementations ──────────────────────────────────────────────────

def session_send_tool(target: str, message: str) -> str:
    target = (target or "").strip()
    message = (message or "").strip()
    if not target:
        return tool_error("target is required.")
    if not message:
        return tool_error("message is required.")

    # At least one session source must be available
    has_tui = _get_tui_sessions() is not None
    has_runner = _get_runner() is not None
    if not has_tui and not has_runner:
        return tool_error(
            "No live session store found. "
            "This tool requires the Hermes Desktop or gateway to be running."
        )

    result = _find_entry(target)
    if result is None:
        return tool_error(
            f"No session found for '{target}'. "
            "Use session_list_live to see available sessions."
        )
    if isinstance(result, str) and result.startswith("AMBIGUOUS:"):
        n = result.split(":")[1]
        return tool_error(
            f"Ambiguous target '{target}' matches {n} sessions. "
            "Use a longer / more specific identifier."
        )

    entry = result
    session_key = entry.get("session_key", "")
    running = entry.get("running", False)
    source = entry.get("_source", "gateway")

    if source == "tui":
        ok = _inject_tui(entry, message)
    else:
        ok = _inject_via_gateway(entry, message)

    if not ok:
        return tool_error(
            f"Failed to inject message into session '{session_key}'. "
            "The session may be closing or the gateway loop unavailable."
        )

    return json.dumps({
        "status": "sent",
        "target_session_key": session_key,
        "target_session_id": entry.get("session_id", ""),
        "target_platform": entry.get("platform", ""),
        "target_was_busy": running,
        "message_preview": message[:100],
        "note": "Fire-and-forget: the reply will appear in the target session's window. "
                "Use session_search to read it.",
    }, ensure_ascii=False)


def session_list_tool() -> str:
    has_tui = _get_tui_sessions() is not None
    has_runner = _get_runner() is not None
    if not has_tui and not has_runner:
        return json.dumps({
            "status": "ok",
            "sessions": [],
            "note": "No live session store. Desktop or gateway not running.",
        }, ensure_ascii=False)

    sessions = _list_live_sessions()
    # Remove internal fields before returning
    public = [{k: v for k, v in s.items() if not k.startswith("_")} for s in sessions]
    if not public:
        return json.dumps({
            "status": "ok",
            "sessions": [],
            "note": "Session store is empty.",
        }, ensure_ascii=False)

    return json.dumps({
        "status": "ok",
        "count": len(public),
        "sessions": public,
    }, ensure_ascii=False)


# ── Schemas ───────────────────────────────────────────────────────────────

SESSION_SEND_SCHEMA = {
    "name": "session_send",
    "description": (
        "Send a message to another live session in this Hermes Desktop / "
        "gateway process. The target receives and processes the message with "
        "its own conversation history; the reply appears in that session's "
        "window, not here. Fire-and-forget — use session_search to read "
        "the reply. Works for Desktop, TUI, WeChat, QQ, and all other "
        "gateway-managed sessions."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "target": {
                "type": "string",
                "description": (
                    "Target session identifier: session_key, session_id, "
                    "or a unique prefix / substring. "
                    "Use session_list_live to discover available sessions."
                ),
            },
            "message": {
                "type": "string",
                "description": "The message text to deliver to the target session.",
            },
        },
        "required": ["target", "message"],
    },
}

SESSION_LIST_SCHEMA = {
    "name": "session_list_live",
    "description": (
        "List all sessions in the GatewayRunner's session store: Desktop, "
        "TUI, WeChat, QQ, and other platform sessions. Shows session_key, "
        "session_id, platform, running status, and chat_id."
    ),
    "parameters": {
        "type": "object",
        "properties": {},
    },
}


def check_session_ipc_requirements() -> bool:
    """Available in Desktop/TUI mode (tui_gateway loaded) or gateway mode."""
    return _get_tui_sessions() is not None or _get_runner() is not None


# ── Registration ──────────────────────────────────────────────────────────

registry.register(
    name="session_send",
    toolset="delegation",
    schema=SESSION_SEND_SCHEMA,
    handler=lambda args, **kw: session_send_tool(
        target=args.get("target", ""),
        message=args.get("message", ""),
    ),
    check_fn=check_session_ipc_requirements,
    emoji="📤",
    override=True,
)

registry.register(
    name="session_list_live",
    toolset="delegation",
    schema=SESSION_LIST_SCHEMA,
    handler=lambda args, **kw: session_list_tool(),
    check_fn=check_session_ipc_requirements,
    emoji="📋",
    override=True,
)
