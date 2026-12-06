"""Regression tests for M3 TUI Gateway & Host lifecycle fixes (TGW-01, TGW-02, TGW-03).

Covers:
  - TGW-01: _persist_branch_seed and session.branch preserve tool_calls,
    tool_call_id, tool_name, finish_reason, reasoning, reasoning_details,
    api_content, display_kind, and display_metadata when persisting to SQLite.
  - TGW-02: ComputeHost._ensure_server_session closes owned SessionDB when
    _make_agent fails, and attaches _owned_session_db on the _init_session
    exception fallback dict so teardown releases the Windows file lock.
  - TGW-03: HostSupervisor._terminate_process terminates the full process tree
    on Windows (parent + grandchild) without leaving orphan children.
"""

from __future__ import annotations

import contextlib
import json
import os
import subprocess
import sys
import threading
import time
import types
from pathlib import Path

import pytest

from hermes_cli.sqlite_safe_read import has_live_connection
from hermes_state import SessionDB
from tui_gateway import methods_session, server
from tui_gateway.compute_host import ComputeHost
from tui_gateway.host_supervisor import HostSupervisor, _pid_alive


def _sample_rich_history() -> list[dict]:
    return [
        {"role": "user", "content": "Check disk", "timestamp": 1000.0},
        {
            "role": "assistant",
            "content": None,
            "timestamp": 1001.0,
            "finish_reason": "tool_calls",
            "reasoning": "Need to run terminal tool",
            "reasoning_details": [{"type": "thinking", "text": "Plan step"}],
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "terminal", "arguments": '{"command":"dir"}'},
                }
            ],
            "display_kind": "assistant_turn",
            "display_metadata": {"turn": 1},
        },
        {
            "role": "tool",
            "content": "ok",
            "tool_call_id": "call_1",
            "tool_name": "terminal",
            "timestamp": 1002.0,
        },
        {
            "role": "assistant",
            "content": "Done checking disk.",
            "timestamp": 1003.0,
            "api_content": "Done checking disk.",
        },
    ]


class TestTGW01BranchSeedPreservesToolFields:
    """TGW-01: branch persistence must not strip tool_calls / tool_call_id / reasoning."""

    def test_persist_branch_seed_preserves_tool_and_reasoning_fields(self, tmp_path, monkeypatch):
        db_path = tmp_path / "branch_seed.db"
        db = SessionDB(db_path=db_path)
        try:
            db.create_session("parent_k", source="tui")
            db.create_session(
                "branch_k",
                source="tui",
                parent_session_id="parent_k",
                model_config={"_branched_from": "parent_k"},
            )

            @contextlib.contextmanager
            def _fake_session_db(_sess):
                yield db

            monkeypatch.setattr(server, "_session_db", _fake_session_db)

            history = _sample_rich_history()
            session = {
                "session_key": "branch_k",
                "parent_session_id": "parent_k",
                "history": history,
                "history_lock": threading.Lock(),
            }
            server._persist_branch_seed(session)
            assert session.get("_branch_seed_persisted") is True

            raw_rows = db.get_messages("branch_k")
            assert len(raw_rows) == 4
            assert raw_rows[1]["tool_calls"] is not None
            assert raw_rows[1]["tool_calls"][0]["id"] == "call_1"
            assert raw_rows[1]["reasoning"] == "Need to run terminal tool"
            assert raw_rows[1]["finish_reason"] == "tool_calls"
            assert raw_rows[1]["display_kind"] == "assistant_turn"
            assert raw_rows[2]["tool_call_id"] == "call_1"
            assert raw_rows[2]["tool_name"] == "terminal"

            restored = db.get_messages_as_conversation("branch_k", repair_alternation=True)
            assert [m["role"] for m in restored] == ["user", "assistant", "tool", "assistant"]
            assert restored[1]["tool_calls"][0]["id"] == "call_1"
            assert restored[2]["tool_call_id"] == "call_1"
        finally:
            db.close()

    def test_session_branch_rpc_preserves_tool_and_reasoning_fields(self, tmp_path, monkeypatch):
        db_path = tmp_path / "branch_rpc.db"
        db = SessionDB(db_path=db_path)
        try:
            db.create_session("parent_rpc", source="tui")
            db.set_session_title("parent_rpc", "Parent")
            history = _sample_rich_history()
            parent_sid = "sid_parent_rpc"
            parent_sess = {
                "session_key": "parent_rpc",
                "history": history,
                "history_lock": threading.Lock(),
                "cols": 80,
                "cwd": str(tmp_path),
                "source": "tui",
                "profile_home": None,
            }

            @contextlib.contextmanager
            def _fake_session_db(_sess):
                yield db

            dummy_agent = types.SimpleNamespace(
                model="test-model",
                provider="openrouter",
                base_url=None,
                api_mode=None,
                reasoning_config=None,
                service_tier=None,
                session_input_tokens=0,
                session_output_tokens=0,
                session_prompt_tokens=0,
                session_completion_tokens=0,
                session_total_tokens=0,
                session_api_calls=0,
                _cached_system_prompt="",
                tools=[],
            )

            def _fake_init_session(sid, key, agent, hist, **_kw):
                server._sessions[sid] = {
                    "session_key": key,
                    "agent": agent,
                    "history": list(hist),
                    "history_lock": threading.Lock(),
                    "cwd": str(tmp_path),
                    "source": "tui",
                }

            monkeypatch.setitem(server._sessions, parent_sid, parent_sess)
            monkeypatch.setattr(server, "_session_db", _fake_session_db)
            monkeypatch.setattr(server, "_resolve_model", lambda: "test-model")
            monkeypatch.setattr(server, "_make_agent", lambda *_a, **_kw: dummy_agent)
            monkeypatch.setattr(server, "_init_session", _fake_init_session)
            monkeypatch.setattr(server, "_session_info", lambda *_a, **_kw: {})
            monkeypatch.setattr(server, "_history_to_messages", lambda h: h)

            try:
                resp = server.handle_request(
                    {"id": "req-branch-1", "method": "session.branch", "params": {"session_id": parent_sid}}
                )
            finally:
                # Clean up branched in-memory entry if created
                for k in list(server._sessions.keys()):
                    if k != parent_sid and server._sessions[k].get("agent") is dummy_agent:
                        server._sessions.pop(k, None)

            assert "result" in resp, f"session.branch failed: {resp}"
            stored_key = resp["result"]["stored_session_id"]

            restored = db.get_messages_as_conversation(stored_key, repair_alternation=True)
            assert [m["role"] for m in restored] == ["user", "assistant", "tool", "assistant"]
            assert restored[1]["tool_calls"][0]["id"] == "call_1"
            assert restored[1]["reasoning"] == "Need to run terminal tool"
            assert restored[2]["tool_call_id"] == "call_1"
            assert restored[2]["tool_name"] == "terminal"
        finally:
            db.close()


class TestTGW02ComputeHostSessionDBLifecycle:
    """TGW-02: ComputeHost._ensure_server_session must not leak SessionDB handles."""

    def test_make_agent_failure_closes_session_db_and_releases_file_lock(self, tmp_path, monkeypatch):
        profile_dir = tmp_path / "profiles" / "work"
        profile_dir.mkdir(parents=True)
        (profile_dir / ".env").write_text("", encoding="utf-8")

        host = ComputeHost(heartbeat_secs=0)
        sid = "tgw02_fail_agent"

        def _boom(*_args, **_kwargs):
            raise RuntimeError("simulated _make_agent failure")

        monkeypatch.setattr(server, "_make_agent", _boom)

        with pytest.raises(RuntimeError, match="simulated _make_agent failure"):
            host._ensure_server_session(
                server,
                {
                    "sid": sid,
                    "session_key": "key_fail_agent",
                    "profile_home": str(profile_dir),
                    "history": [],
                },
            )

        db_file = profile_dir / "state.db"
        assert has_live_connection(db_file) is False
        if db_file.exists():
            db_file.unlink()
            assert not db_file.exists()

    def test_init_session_fallback_tracks_owned_session_db_and_teardown_closes_it(
        self, tmp_path, monkeypatch
    ):
        profile_dir = tmp_path / "profiles" / "fallback"
        profile_dir.mkdir(parents=True)
        (profile_dir / ".env").write_text("", encoding="utf-8")

        host = ComputeHost(heartbeat_secs=0)
        sid = "tgw02_fallback_init"
        dummy_agent = types.SimpleNamespace(
            model="m",
            provider="p",
            tools=[],
            _cached_system_prompt="",
            session_input_tokens=0,
            session_output_tokens=0,
            session_prompt_tokens=0,
            session_completion_tokens=0,
            session_total_tokens=0,
            session_api_calls=0,
        )

        monkeypatch.setattr(server, "_make_agent", lambda *_a, **_kw: dummy_agent)
        monkeypatch.setattr(
            server,
            "_init_session",
            lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("init_session boom")),
        )
        monkeypatch.setattr(server, "_load_show_reasoning", lambda: False)
        monkeypatch.setattr(server, "_load_tool_progress_mode", lambda: "compact")

        try:
            sess = host._ensure_server_session(
                server,
                {
                    "sid": sid,
                    "session_key": "key_fallback_init",
                    "profile_home": str(profile_dir),
                    "history": [],
                },
            )
            assert sess.get("_owned_session_db") is not None
            assert has_live_connection(profile_dir / "state.db") is True

            popped = server._sessions.pop(sid, None)
            if popped is not None:
                server._teardown_popped_session(popped, end_reason="test_cleanup")
        finally:
            popped = server._sessions.pop(sid, None)
            if popped is not None and popped.get("_owned_session_db") is not None:
                popped["_owned_session_db"].close()

        db_file = profile_dir / "state.db"
        assert has_live_connection(db_file) is False
        if db_file.exists():
            db_file.unlink()
            assert not db_file.exists()


class TestTGW03HostSupervisorProcessTreeTermination:
    """TGW-03: Windows _terminate_process kills grandchild processes."""

    @pytest.mark.skipif(sys.platform != "win32", reason="Windows process tree taskkill test")
    def test_terminate_process_kills_grandchild_on_windows(self, tmp_path):
        child_script = (
            "import subprocess, sys, time; "
            "gc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
            "print(gc.pid, flush=True); "
            "time.sleep(60)"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", child_script],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        grandchild_pid: int | None = None
        try:
            assert proc.stdout is not None
            line = proc.stdout.readline().strip()
            grandchild_pid = int(line)
            assert _pid_alive(proc.pid)
            assert _pid_alive(grandchild_pid)

            sup = HostSupervisor(
                registry_path=tmp_path / "reg.json",
                argv=[sys.executable, "-c", ""],
                autostart=False,
            )
            sup._terminate_process(proc)

            assert proc.poll() is not None
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline and _pid_alive(grandchild_pid):
                time.sleep(0.05)
            assert not _pid_alive(grandchild_pid), (
                f"grandchild pid={grandchild_pid} leaked after _terminate_process()"
            )
        finally:
            if proc.poll() is None:
                proc.kill()
            if grandchild_pid is not None and _pid_alive(grandchild_pid):
                subprocess.run(
                    ["taskkill", "/PID", str(grandchild_pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
