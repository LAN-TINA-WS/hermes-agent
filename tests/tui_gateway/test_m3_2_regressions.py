"""Regression tests for Milestone M3.2 (T3-P0-5/6, T3-P1-5/7/8, T3-P2-2/3, T2-P1-5, T2-P2-3)."""

from __future__ import annotations

import asyncio
import json
import threading
import time
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

from tui_gateway import server
from tui_gateway import turn_marker
from tui_gateway.ws import WSTransport


# ---------------------------------------------------------------------------
# T3-P0-5: Pending prompt reconnect replay & teardown unblock
# ---------------------------------------------------------------------------


def test_live_session_payload_snapshots_and_replays_pending_prompts(monkeypatch):
    sid = "replay_sid"
    session_key = "replay_key"
    emitted: list[tuple[str, str, dict]] = []
    monkeypatch.setattr(
        server,
        "_emit",
        lambda event, target_sid, payload=None: emitted.append((event, target_sid, dict(payload or {}))),
    )

    ev = threading.Event()
    rid = "req123"
    session = {
        "session_key": session_key,
        "history": [],
        "display_history_prefix": [],
        "history_lock": threading.Lock(),
        "running": True,
        "created_at": time.time(),
        "transport": server._detached_ws_transport,
    }
    live_transport = object()

    from tools import approval as approval_mod

    approval_entry = approval_mod._ApprovalEntry(
        {"command": "rm -rf /tmp/x", "description": "dangerous", "allow_permanent": False}
    )

    with server._prompt_lock:
        server._pending[rid] = (sid, ev)
        server._pending_prompt_payloads[rid] = (
            "clarify.request",
            {"request_id": rid, "question": "Proceed?"},
        )
    with approval_mod._lock:
        approval_mod._gateway_queues[session_key] = [approval_entry]

    try:
        assert server._session_live_status(sid, session) == "waiting"

        payload = server._live_session_payload(
            sid,
            session,
            transport=live_transport,
            omit_messages=True,
        )
        assert payload["status"] == "waiting"
        assert len(payload["pending_prompts"]) == 2
        events_in_payload = {p["event"] for p in payload["pending_prompts"]}
        assert events_in_payload == {"clarify.request", "approval.request"}

        # Re-emitted onto the newly bound live transport
        assert [e[0] for e in emitted] == ["clarify.request", "approval.request"]
        assert all(e[1] == sid for e in emitted)
    finally:
        with server._prompt_lock:
            server._pending.pop(rid, None)
            server._pending_prompt_payloads.pop(rid, None)
        with approval_mod._lock:
            approval_mod._gateway_queues.pop(session_key, None)


def test_teardown_session_unblocks_pending_prompts_approvals_and_closes_owned_db(monkeypatch):
    sid = "teardown_sid"
    session_key = "teardown_key"
    ev = threading.Event()
    rid = "req_td"

    from tools import approval as approval_mod

    approval_entry = approval_mod._ApprovalEntry({"command": "echo hi", "description": "test"})
    closed_flags = {"agent": False, "db": False, "hard_interrupt": False}

    class _FakeAgent:
        session_id = session_key

        def close(self):
            closed_flags["agent"] = True

    class _FakeDB:
        def get_session(self, _k):
            return {"source": "tui"}

        def end_session(self, _k, _reason):
            pass

        def close(self):
            closed_flags["db"] = True

    monkeypatch.setattr(
        "agent.interrupt_compat.request_hard_interrupt",
        lambda _ag: closed_flags.__setitem__("hard_interrupt", True),
    )

    with server._prompt_lock:
        server._pending[rid] = (sid, ev)
        server._pending_prompt_payloads[rid] = ("clarify.request", {"request_id": rid})
    with approval_mod._lock:
        approval_mod._gateway_queues[session_key] = [approval_entry]

    session = {
        "_sid": sid,
        "session_key": session_key,
        "history": [],
        "history_lock": threading.Lock(),
        "running": True,
        "agent": _FakeAgent(),
        "_owned_session_db": _FakeDB(),
    }

    try:
        server._teardown_session(session, end_reason="tui_close")
        assert ev.is_set()
        assert approval_entry.event.is_set()
        assert approval_entry.result == "deny"
        assert closed_flags["hard_interrupt"] is True
        assert closed_flags["agent"] is True
        assert closed_flags["db"] is True
    finally:
        with server._prompt_lock:
            server._pending.pop(rid, None)
            server._pending_prompt_payloads.pop(rid, None)
            server._answers.pop(rid, None)
        with approval_mod._lock:
            approval_mod._gateway_queues.pop(session_key, None)


def test_compute_host_handle_interrupt_clears_pending_prompts_and_approvals(monkeypatch):
    from tui_gateway.compute_host import ComputeHost
    from tools import approval as approval_mod

    sid = "ch_sid"
    session_key = "ch_key"
    ev = threading.Event()
    rid = "ch_req"
    approval_entry = approval_mod._ApprovalEntry({"command": "ls", "description": "check"})

    with server._prompt_lock:
        server._pending[rid] = (sid, ev)
    with approval_mod._lock:
        approval_mod._gateway_queues[session_key] = [approval_entry]

    host = ComputeHost.__new__(ComputeHost)
    host._sessions = {}
    emitted: list[dict] = []
    host.emit = lambda frame: emitted.append(frame)

    with server._sessions_lock:
        server._sessions[sid] = {
            "session_key": session_key,
            "history_lock": threading.Lock(),
            "running": True,
        }

    try:
        host._handle_interrupt({"type": "interrupt", "sid": sid, "request_id": "ir1"})
        assert ev.is_set()
        assert approval_entry.event.is_set()
        assert approval_entry.result == "deny"
        assert any(f.get("type") == "interrupt.ack" and f.get("applied") for f in emitted)
    finally:
        with server._sessions_lock:
            server._sessions.pop(sid, None)
        with server._prompt_lock:
            server._pending.pop(rid, None)
            server._answers.pop(rid, None)
        with approval_mod._lock:
            approval_mod._gateway_queues.pop(session_key, None)


# ---------------------------------------------------------------------------
# T3-P0-6: session.interrupt does not block on _sess() during cold build
# ---------------------------------------------------------------------------


def test_session_interrupt_cancels_cold_deferred_build_without_blocking(monkeypatch):
    sid = "cold_build_sid"
    ready = threading.Event()  # never set -> _sess() would block 30s
    session = {
        "session_key": "cold_key",
        "agent": None,
        "agent_ready": ready,
        "running": False,
        "queued_prompt": {"text": "queued"},
        "history_lock": threading.Lock(),
    }

    monkeypatch.setattr(
        server,
        "_sess",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("session.interrupt must not call _sess()")),
    )
    with server._sessions_lock:
        server._sessions[sid] = session

    try:
        t0 = time.monotonic()
        resp = server._methods["session.interrupt"]("r1", {"session_id": sid})
        elapsed = time.monotonic() - t0
        assert elapsed < 1.0
        assert resp["result"]["status"] == "interrupted"
        assert session["_turn_cancel_requested"] is True
        assert session["queued_prompt"] is None
    finally:
        with server._sessions_lock:
            server._sessions.pop(sid, None)


# ---------------------------------------------------------------------------
# T3-P1-5: Unclosed profile SessionDB & leaked mid-build AIAgent
# ---------------------------------------------------------------------------


def test_session_resume_closes_profile_db_on_cold_and_4007_paths(monkeypatch, tmp_path):
    counts = {"opened": 0, "closed": 0}
    profile_dir = tmp_path / "profiles" / "alpha"
    profile_dir.mkdir(parents=True)

    class _FakeProfileDB:
        def __init__(self, db_path=None):
            counts["opened"] += 1
            self.db_path = db_path
            self._rows = {"existing": {"id": "existing", "cwd": str(tmp_path)}}

        def get_session(self, key):
            return self._rows.get(key)

        def get_session_by_title(self, _title):
            return None

        def resolve_resume_session_id(self, target):
            return target

        def reopen_session(self, _target):
            pass

        def get_resume_conversations(self, _target):
            return [], []

        def get_ancestor_display_prefix(self, _target):
            return []

        def close(self):
            counts["closed"] += 1

    import hermes_state

    monkeypatch.setattr(hermes_state, "SessionDB", _FakeProfileDB)
    monkeypatch.setattr(server, "_profile_home", lambda p: profile_dir if p == "alpha" else None)
    monkeypatch.setattr(server, "_schedule_agent_build", lambda _sid: None)
    monkeypatch.setattr(server, "_schedule_session_cap_enforcement", lambda: None)
    monkeypatch.setattr(server, "_maybe_schedule_auto_continue", lambda *_a: None)

    # 1. 4007 path closes DB
    r4007 = server._methods["session.resume"]("r1", {"session_id": "missing", "profile": "alpha"})
    assert r4007["error"]["code"] == 4007
    assert counts["opened"] >= 1 and counts["opened"] == counts["closed"]

    # 2. Cold deferred resume closes DB
    rcold = server._methods["session.resume"]("r2", {"session_id": "existing", "profile": "alpha"})
    assert rcold["result"]["session_key"] == "existing"
    assert counts["opened"] >= 2 and counts["opened"] == counts["closed"]
    sid = rcold["result"]["session_id"]

    # 3. Live reuse path closes DB
    rreuse = server._methods["session.resume"]("r3", {"session_id": "existing", "profile": "alpha"})
    assert rreuse["result"]["session_id"] == sid
    assert counts["opened"] >= 3 and counts["opened"] == counts["closed"]

    with server._sessions_lock:
        server._sessions.pop(sid, None)


def test_start_agent_build_closes_leaked_agent_and_db_when_replaced_mid_build(monkeypatch, tmp_path):
    sid = "mid_build_sid"
    profile_dir = tmp_path / "profiles" / "beta"
    profile_dir.mkdir(parents=True)
    closed = {"agent": 0, "db": 0}
    build_entered = threading.Event()
    release_build = threading.Event()

    class _FakeDB:
        def __init__(self, db_path=None):
            pass

        def close(self):
            closed["db"] += 1

    class _FakeAgent:
        session_id = "mid_key"

        def close(self):
            closed["agent"] += 1

    def _blocking_make_agent(*_a, **_kw):
        build_entered.set()
        assert release_build.wait(timeout=5)
        return _FakeAgent()

    import hermes_state

    monkeypatch.setattr(hermes_state, "SessionDB", _FakeDB)
    monkeypatch.setattr(server, "_make_agent", _blocking_make_agent)

    ready = threading.Event()
    session = {
        "session_key": "mid_key",
        "agent": None,
        "agent_ready": ready,
        "profile_home": str(profile_dir),
        "history": [],
        "history_lock": threading.Lock(),
    }
    with server._sessions_lock:
        server._sessions[sid] = session

    try:
        server._start_agent_build(sid, session)
        assert build_entered.wait(timeout=5)
        # Simulate session.close popping the session mid-build
        with server._sessions_lock:
            server._sessions.pop(sid, None)
        release_build.set()
        assert ready.wait(timeout=5)
        assert closed["agent"] == 1
        assert closed["db"] == 1
    finally:
        release_build.set()
        with server._sessions_lock:
            server._sessions.pop(sid, None)


# ---------------------------------------------------------------------------
# T3-P1-7: Mid-turn WS disconnect 20s reaper reschedules until idle
# ---------------------------------------------------------------------------


def test_ws_orphan_reap_reschedules_while_running_then_reaps(monkeypatch):
    sid = "ws_midturn_sid"
    scheduled_callbacks: list = []

    class _FakeTimer:
        def __init__(self, _delay, fn):
            self.fn = fn
            self.daemon = False

        def start(self):
            scheduled_callbacks.append(self.fn)

    session = {
        "_sid": sid,
        "session_key": "ws_midturn_key",
        "running": True,
        "transport": server._detached_ws_transport,
        "history": [],
        "history_lock": threading.Lock(),
    }
    teardowns: list[tuple[dict, str]] = []
    monkeypatch.setattr(server, "_WS_ORPHAN_REAP_GRACE_S", 1.0)
    monkeypatch.setattr(server.threading, "Timer", _FakeTimer)
    monkeypatch.setattr(server, "_session_has_active_delegations", lambda *_a: False)
    monkeypatch.setattr(
        server,
        "_teardown_popped_session",
        lambda sess, end_reason="": teardowns.append((sess, end_reason)) or True,
    )

    with server._sessions_lock:
        server._sessions[sid] = session

    try:
        server._schedule_ws_orphan_reap(sid)
        assert len(scheduled_callbacks) == 1

        # Fire while still running -> must reschedule, NOT tear down
        scheduled_callbacks.pop(0)()
        assert not teardowns
        assert len(scheduled_callbacks) == 1
        assert sid in server._sessions

        # Turn finishes -> next timer fire reaps cleanly
        session["running"] = False
        scheduled_callbacks.pop(0)()
        assert len(teardowns) == 1
        assert teardowns[0][1] == "ws_orphan_reap"
        assert sid not in server._sessions
    finally:
        with server._sessions_lock:
            server._sessions.pop(sid, None)


# ---------------------------------------------------------------------------
# T3-P1-8: Blocking handlers in _LONG_HANDLERS
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "method",
    [
        "pdf.attach",
        "command.dispatch",
        "process.kill",
        "rollback.list",
        "rollback.restore",
        "rollback.diff",
        "insights.get",
        "cron.manage",
    ],
)
def test_blocking_rpcs_are_in_long_handlers(method):
    assert method in server._LONG_HANDLERS


# ---------------------------------------------------------------------------
# T3-P2-2: Change watcher covers active non-default session profiles
# ---------------------------------------------------------------------------


def test_change_watcher_detects_active_non_default_profile_changes(monkeypatch, tmp_path):
    default_home = tmp_path / "default"
    prof_home = tmp_path / "profiles" / "work"
    (default_home / "cron").mkdir(parents=True)
    (prof_home / "cron").mkdir(parents=True)

    monkeypatch.setattr(server, "_hermes_home", str(default_home))
    monkeypatch.setattr(server, "_change_sigs", {})
    monkeypatch.setattr(server, "_change_checked_at", {})
    monkeypatch.setattr(server, "_change_broadcast_at", {})

    events: list[tuple[str, dict]] = []
    monkeypatch.setattr(
        server,
        "_broadcast_global_event",
        lambda ev, payload=None: events.append((ev, dict(payload or {}))),
    )

    sid = "prof_watch_sid"
    with server._sessions_lock:
        server._sessions[sid] = {"profile_home": str(prof_home), "history_lock": threading.Lock()}

    try:
        server._broadcast_watched_changes(now=0.0)
        assert events == []

        (prof_home / "state.db").write_text("changed", encoding="utf-8")
        (prof_home / "cron" / "jobs.json").write_text("[]", encoding="utf-8")
        server._broadcast_watched_changes(now=10.0)

        ev_names = {e[0] for e in events}
        assert "sessions.changed" in ev_names
        assert "cron.changed" in ev_names
    finally:
        with server._sessions_lock:
            server._sessions.pop(sid, None)


# ---------------------------------------------------------------------------
# T3-P2-3: WSTransport.write handles closed loop on streaming frames
# ---------------------------------------------------------------------------


def test_ws_transport_write_streaming_handles_closed_loop():
    loop = asyncio.new_event_loop()
    loop.close()
    ws = SimpleNamespace()
    transport = WSTransport(ws, loop, peer="test-peer")

    ok = transport.write(
        {"jsonrpc": "2.0", "method": "event", "params": {"type": "message.delta", "payload": {"text": "hi"}}}
    )
    assert ok is False
    assert transport._closed is True


# ---------------------------------------------------------------------------
# T2-P1-5 & T2-P2-3: turn_marker atomic/lock/rekey + build-retry & rotation recovery
# ---------------------------------------------------------------------------


def test_turn_marker_rekey_and_atomic_clear(tmp_path, monkeypatch):
    turn_marker.record_turn_start(tmp_path, "old_key", "do work", attempts=1)
    assert turn_marker.rekey_turn_marker(tmp_path, "old_key", "new_key") is True
    assert turn_marker.read_turn_marker(tmp_path, "old_key") is None
    got = turn_marker.read_turn_marker(tmp_path, "new_key")
    assert got is not None and got["prompt"] == "do work" and got["attempts"] == 1

    # Simulated transient WinError/PermissionError on unlink is retried cleanly
    attempts = {"n": 0}
    orig_unlink = Path.unlink

    def _flaky_unlink(self, *args, **kwargs):
        if self.name == "interrupted_turns.json" and attempts["n"] < 2:
            attempts["n"] += 1
            raise PermissionError(13, "sharing violation")
        return orig_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", _flaky_unlink)
    monkeypatch.setattr(turn_marker, "_UNLINK_RETRY_DELAYS", (0.0, 0.0, 0.0))
    assert turn_marker.clear_turn_marker(tmp_path, "new_key") is True
    assert attempts["n"] == 2
    assert turn_marker.read_turn_marker(tmp_path, "new_key") is None


def test_auto_continue_persists_attempt_on_build_failure_and_recovers_rotated_ancestor(
    monkeypatch, tmp_path
):
    class _InlineThread:
        def __init__(self, target=None, daemon=None, args=(), kwargs=None):
            self._target = target
            self._args = args
            self._kwargs = kwargs or {}

        def start(self):
            if self._target is not None:
                self._target(*self._args, **self._kwargs)

    monkeypatch.setattr(server, "_hermes_home", tmp_path)
    monkeypatch.setattr(server.threading, "Thread", _InlineThread)
    monkeypatch.setattr(server, "_start_agent_build", lambda *_a: None)
    monkeypatch.setattr(server, "_wait_agent", lambda *_a, **_kw: {"error": {"message": "boom"}})
    monkeypatch.setattr(
        server,
        "_load_cfg",
        lambda: {"desktop": {"auto_continue": {"enabled": True, "max_attempts": 2}}},
    )

    # 1. Build failure persists incremented attempts -> converges to max_attempts
    turn_marker.record_turn_start(tmp_path, "k1", "retry me", attempts=0)
    s1 = {"session_key": "k1", "history_lock": threading.Lock(), "running": False}
    res1 = server._maybe_schedule_auto_continue("sid1", s1, "k1")
    assert res1 is not None and res1["attempt"] == 1
    assert turn_marker.read_turn_marker(tmp_path, "k1")["attempts"] == 1

    res2 = server._maybe_schedule_auto_continue("sid1", s1, "k1")
    assert res2 is not None and res2["attempt"] == 2
    assert turn_marker.read_turn_marker(tmp_path, "k1")["attempts"] == 2

    # Attempt 3 exceeds max_attempts (2): cleared, not retried infinitely
    res3 = server._maybe_schedule_auto_continue("sid1", s1, "k1")
    assert res3 is None
    assert turn_marker.read_turn_marker(tmp_path, "k1") is None

    # 2. Mid-turn compression rotation: marker stored on parent_id recovered by child_id
    turn_marker.record_turn_start(tmp_path, "parent_k", "resume after compress", attempts=0)

    class _FakeDB:
        def get_session(self, key):
            if key == "child_k":
                return {"id": "child_k", "parent_session_id": "parent_k"}
            return {"id": "parent_k", "parent_session_id": None}

        def close(self):
            pass

    monkeypatch.setattr(server, "_get_db", lambda: _FakeDB())
    s2 = {"session_key": "child_k", "history_lock": threading.Lock(), "running": False}
    res_rot = server._maybe_schedule_auto_continue("sid2", s2, "child_k")
    assert res_rot is not None and res_rot["attempt"] == 1
    # Ancestor marker retired and migrated to child_k
    assert turn_marker.read_turn_marker(tmp_path, "parent_k") is None
    assert turn_marker.read_turn_marker(tmp_path, "child_k")["attempts"] == 1
