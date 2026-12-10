"""Tests for ``tools.session_ipc_tool`` (GatewayRunner-based IPC).

Uses mocks for the GatewayRunner and session store — no real gateway needed.
"""

import asyncio
import json
import threading
import time
import weakref
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional
from unittest.mock import patch, MagicMock

import pytest

import tools.session_ipc_tool as mod
from tools.session_ipc_tool import (
    session_send_tool,
    session_list_tool,
    _get_runner,
    _find_entry,
    _list_live_sessions,
    _is_session_running,
    SESSION_SEND_SCHEMA,
    SESSION_LIST_SCHEMA,
)


# ── Helpers ──────────────────────────────────────────────────────────────

@dataclass
class FakeSource:
    platform: Any = None
    chat_id: str = ""
    user_id: str = ""


@dataclass
class FakeEntry:
    session_key: str = ""
    session_id: str = ""
    origin: Optional[FakeSource] = None
    platform: Any = None


@dataclass
class FakeTurnState:
    agent: Any = None


@dataclass
class FakeSessionState:
    turn: FakeTurnState = field(default_factory=FakeTurnState)


class FakeSessionStore:
    def __init__(self, entries: dict[str, FakeEntry] | None = None):
        self._entries = entries or {}
        self._lock = threading.Lock()


class FakeAdapter:
    def __init__(self, *, fail_with: Optional[Exception] = None, supports_async_delivery: bool = True):
        self.events: list[Any] = []
        self.fail_with = fail_with
        self.supports_async_delivery = supports_async_delivery

    async def handle_message(self, event):
        if self.fail_with is not None:
            raise self.fail_with
        self.events.append(event)


class FakeRunner:
    """Minimal mock of GatewayRunner."""
    def __init__(self, entries=None, running_keys=None, adapters=None):
        self.session_store = FakeSessionStore(entries or {})
        self._gateway_loop = None
        self._running = True
        self.adapters: dict[Any, Any] = dict(adapters or {})
        self._sessions: dict[str, FakeSessionState] = {}
        for key in (running_keys or []):
            self._sessions[key] = FakeSessionState(turn=FakeTurnState(agent=object()))

    def _adapter_for_source(self, source):
        return self.adapters.get(getattr(source, "platform", None))

    def _peek_session_state(self, session_key):
        return self._sessions.get(session_key)

    async def _handle_message(self, event):
        pass

    def _queue_or_replace_pending_event(self, session_key, event):
        pass


def _start_loop_thread():
    loop = asyncio.new_event_loop()
    ready = threading.Event()

    def _run():
        asyncio.set_event_loop(loop)
        ready.set()
        loop.run_forever()

    thread = threading.Thread(target=_run, daemon=True)
    thread.start()
    ready.wait(timeout=5.0)
    return loop, thread


def _stop_loop_thread(loop, thread):
    loop.call_soon_threadsafe(loop.stop)
    thread.join(timeout=5.0)
    loop.close()


def _patch_runner(entries=None, running_keys=None):
    """Patch _gateway_runner_ref to return a FakeRunner."""
    runner = FakeRunner(entries=entries, running_keys=running_keys)
    return patch("gateway.run._gateway_runner_ref", lambda: runner)


# ── Schema ────────────────────────────────────────────────────────────────

def test_send_schema_shape():
    assert SESSION_SEND_SCHEMA["name"] == "session_send"
    assert set(SESSION_SEND_SCHEMA["parameters"]["required"]) == {"target", "message"}


def test_list_schema_shape():
    assert SESSION_LIST_SCHEMA["name"] == "session_list_live"


# ── Runner access ─────────────────────────────────────────────────────────

def test_get_runner_returns_none_without_gateway():
    with patch("gateway.run._gateway_runner_ref", lambda: None):
        assert _get_runner() is None


def test_get_runner_returns_runner():
    runner = FakeRunner()
    with patch("gateway.run._gateway_runner_ref", lambda: runner):
        assert _get_runner() is runner


# ── Session listing ──────────────────────────────────────────────────────

def test_list_live_sessions_empty():
    entries = {}
    with _patch_runner(entries=entries):
        result = _list_live_sessions()
        assert result == []


def test_list_live_sessions_with_entries():
    e1 = FakeEntry(session_key="cli:aaa", session_id="aaa", origin=FakeSource(chat_id="test"))
    e2 = FakeEntry(session_key="weixin:bbb", session_id="bbb", origin=FakeSource(chat_id="wx_user"))
    entries = {"cli:aaa": e1, "weixin:bbb": e2}
    with _patch_runner(entries=entries):
        result = _list_live_sessions()
        assert len(result) == 2
        keys = [s["session_key"] for s in result]
        assert "cli:aaa" in keys
        assert "weixin:bbb" in keys


# ── Find entry ───────────────────────────────────────────────────────────

def test_find_by_exact_key():
    e = FakeEntry(session_key="cli:abc123", session_id="abc123")
    with _patch_runner(entries={"cli:abc123": e}):
        result = _find_entry("cli:abc123")
        assert result is not None
        assert isinstance(result, dict)
        assert result["session_key"] == "cli:abc123"


def test_find_by_exact_id():
    e = FakeEntry(session_key="cli:abc123", session_id="abc123")
    with _patch_runner(entries={"cli:abc123": e}):
        result = _find_entry("abc123")
        assert result is not None
        assert result["session_id"] == "abc123"


def test_find_by_suffix():
    e = FakeEntry(session_key="cli:20261112_abc", session_id="20261112_abc")
    with _patch_runner(entries={"cli:20261112_abc": e}):
        result = _find_entry("20261112_abc")
        assert result is not None
        assert result["session_key"] == "cli:20261112_abc"


def test_find_by_prefix():
    e = FakeEntry(session_key="cli:20261112_abc", session_id="20261112_abc")
    with _patch_runner(entries={"cli:20261112_abc": e}):
        result = _find_entry("20261112")
        assert result is not None
        assert "20261112" in result["session_id"]


def test_find_ambiguous():
    e1 = FakeEntry(session_key="cli:20261112_aaa", session_id="20261112_aaa")
    e2 = FakeEntry(session_key="cli:20261112_bbb", session_id="20261112_bbb")
    with _patch_runner(entries={"cli:20261112_aaa": e1, "cli:20261112_bbb": e2}):
        result = _find_entry("20261112")
        assert isinstance(result, str)
        assert result.startswith("AMBIGUOUS:")


def test_find_returns_none():
    with _patch_runner(entries={}):
        assert _find_entry("nope") is None


# ── Is session running ──────────────────────────────────────────────────

def test_is_running_true():
    with _patch_runner(running_keys=["cli:abc"]):
        assert _is_session_running("cli:abc") is True


def test_is_running_false():
    with _patch_runner(running_keys=[]):
        assert _is_session_running("cli:abc") is False


# ── session_send_tool ────────────────────────────────────────────────────

def test_send_no_runner():
    with patch("gateway.run._gateway_runner_ref", lambda: None):
        result = json.loads(session_send_tool("abc", "hello"))
        assert "error" in result


def test_send_missing_target():
    runner = FakeRunner()
    with patch("gateway.run._gateway_runner_ref", lambda: runner):
        result = json.loads(session_send_tool("", "hello"))
        assert "error" in result


def test_send_missing_message():
    runner = FakeRunner()
    with patch("gateway.run._gateway_runner_ref", lambda: runner):
        result = json.loads(session_send_tool("abc", ""))
        assert "error" in result


def test_send_target_not_found():
    runner = FakeRunner(entries={})
    with patch("gateway.run._gateway_runner_ref", lambda: runner):
        result = json.loads(session_send_tool("nope", "hello"))
        assert "error" in result
        assert "No session" in result["error"]


def test_send_ambiguous():
    e1 = FakeEntry(session_key="cli:20261112_aaa", session_id="20261112_aaa", origin=FakeSource())
    e2 = FakeEntry(session_key="cli:20261112_bbb", session_id="20261112_bbb", origin=FakeSource())
    runner = FakeRunner(entries={"cli:20261112_aaa": e1, "cli:20261112_bbb": e2})
    with patch("gateway.run._gateway_runner_ref", lambda: runner):
        result = json.loads(session_send_tool("20261112", "hello"))
        assert "error" in result
        assert "Ambiguous" in result["error"]


def test_send_success_idle():
    e = FakeEntry(
        session_key="cli:abc",
        session_id="abc",
        origin=FakeSource(platform="weixin", chat_id="test"),
    )
    adapter = FakeAdapter()
    runner = FakeRunner(entries={"cli:abc": e}, adapters={"weixin": adapter})
    loop, thread = _start_loop_thread()
    runner._gateway_loop = loop
    try:
        with patch("gateway.run._gateway_runner_ref", lambda: runner):
            result = json.loads(session_send_tool("abc", "hello"))
            assert result["status"] == "sent"
            assert result["target_session_key"] == "cli:abc"
            assert result["target_was_busy"] is False
            assert len(adapter.events) == 1
            assert adapter.events[0].text == "hello"
            assert adapter.events[0].internal is True
            assert adapter.events[0].metadata == {"ipc_inject": True}
    finally:
        _stop_loop_thread(loop, thread)


def test_send_no_origin():
    e = FakeEntry(session_key="cli:abc", session_id="abc", origin=None)
    runner = FakeRunner(entries={"cli:abc": e})
    with patch("gateway.run._gateway_runner_ref", lambda: runner):
        result = json.loads(session_send_tool("abc", "hello"))
        assert "error" in result


def test_inject_gateway_propagates_handle_message_error():
    e = FakeEntry(
        session_key="weixin:err",
        session_id="err",
        origin=FakeSource(platform="weixin", chat_id="u1"),
    )
    adapter = FakeAdapter(fail_with=RuntimeError("adapter boom"))
    runner = FakeRunner(entries={"weixin:err": e}, adapters={"weixin": adapter})
    loop, thread = _start_loop_thread()
    runner._gateway_loop = loop
    try:
        with patch("gateway.run._gateway_runner_ref", lambda: runner):
            result = json.loads(session_send_tool("err", "hello"))
            assert "error" in result
    finally:
        _stop_loop_thread(loop, thread)


def test_inject_gateway_missing_or_non_push_adapter_returns_error():
    e = FakeEntry(
        session_key="weixin:noadapter",
        session_id="noadapter",
        origin=FakeSource(platform="weixin", chat_id="u1"),
    )
    loop, thread = _start_loop_thread()
    try:
        runner_missing = FakeRunner(entries={"weixin:noadapter": e}, adapters={})
        runner_missing._gateway_loop = loop
        with patch("gateway.run._gateway_runner_ref", lambda: runner_missing):
            result = json.loads(session_send_tool("noadapter", "hello"))
            assert "error" in result

        non_push = FakeAdapter(supports_async_delivery=False)
        runner_non_push = FakeRunner(entries={"weixin:noadapter": e}, adapters={"weixin": non_push})
        runner_non_push._gateway_loop = loop
        with patch("gateway.run._gateway_runner_ref", lambda: runner_non_push):
            result = json.loads(session_send_tool("noadapter", "hello"))
            assert "error" in result
    finally:
        _stop_loop_thread(loop, thread)


def test_inject_tui_holds_lock_for_enqueue_and_releases_before_drain():
    import types

    history_lock = threading.Lock()
    session = {
        "session_key": "desktop:tui1",
        "running": False,
        "transport": None,
        "history_lock": history_lock,
        "last_active": 0.0,
        "queued_prompts": [],
    }
    observed = {}

    def fake_enqueue(sess, msg, transport):
        # Non-reentrant Lock must ALREADY be held here
        acquired = history_lock.acquire(blocking=False)
        observed["lock_held_during_enqueue"] = not acquired
        if acquired:
            history_lock.release()
        sess["queued_prompts"].append(msg)

    def fake_drain(rid, sid, sess):
        # Lock MUST be released before drain runs, otherwise _drain_queued_prompt deadlocks
        acquired = history_lock.acquire(blocking=False)
        observed["lock_released_before_drain"] = acquired
        if acquired:
            history_lock.release()
        observed["last_active_updated_before_drain"] = sess["last_active"] > 0.0
        return True

    fake_srv = types.ModuleType("tui_gateway.server")
    fake_srv._sessions = {"tui1": session}
    fake_srv._sessions_lock = threading.Lock()
    fake_srv._enqueue_prompt = fake_enqueue
    fake_srv._drain_queued_prompt = fake_drain

    with patch.dict("sys.modules", {"tui_gateway.server": fake_srv}), \
         patch("gateway.run._gateway_runner_ref", lambda: None):
        result = json.loads(session_send_tool("tui1", "ping"))
        assert result["status"] == "sent"
        assert observed["lock_held_during_enqueue"] is True
        assert observed["lock_released_before_drain"] is True
        assert observed["last_active_updated_before_drain"] is True
        assert session["queued_prompts"] == ["ping"]


def test_inject_tui_busy_skips_drain_and_drain_exception_returns_error():
    import types

    busy_session = {
        "session_key": "desktop:busy",
        "running": True,
        "transport": None,
        "history_lock": threading.Lock(),
        "last_active": 0.0,
        "queued_prompts": [],
    }
    drain_calls = []

    def fake_enqueue(sess, msg, transport):
        sess["queued_prompts"].append(msg)

    def fake_drain(rid, sid, sess):
        drain_calls.append(sid)
        raise RuntimeError("drain crashed")

    fake_srv = types.ModuleType("tui_gateway.server")
    fake_srv._sessions = {"busy": busy_session}
    fake_srv._sessions_lock = threading.Lock()
    fake_srv._enqueue_prompt = fake_enqueue
    fake_srv._drain_queued_prompt = fake_drain

    with patch.dict("sys.modules", {"tui_gateway.server": fake_srv}), \
         patch("gateway.run._gateway_runner_ref", lambda: None):
        res_busy = json.loads(session_send_tool("busy", "queued"))
        assert res_busy["status"] == "sent"
        assert res_busy["target_was_busy"] is True
        assert drain_calls == []

        busy_session["running"] = False
        res_err = json.loads(session_send_tool("busy", "boom"))
        assert "error" in res_err
        assert drain_calls == ["busy"]


# ── session_list_tool ────────────────────────────────────────────────────

def test_list_no_runner():
    with patch("gateway.run._gateway_runner_ref", lambda: None):
        result = json.loads(session_list_tool())
        assert result["status"] == "ok"
        assert result["sessions"] == []


def test_list_with_sessions():
    e1 = FakeEntry(session_key="cli:aaa", session_id="aaa", origin=FakeSource(chat_id="test1"))
    e2 = FakeEntry(session_key="weixin:bbb", session_id="bbb", origin=FakeSource(chat_id="wx_user"))
    runner = FakeRunner(entries={"cli:aaa": e1, "weixin:bbb": e2})
    with patch("gateway.run._gateway_runner_ref", lambda: runner):
        result = json.loads(session_list_tool())
        assert result["count"] == 2
