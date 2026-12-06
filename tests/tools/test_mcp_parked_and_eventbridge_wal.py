"""Regression tests for M6 MCP parked cooldown & EventBridge WAL fixes (TMA-03, TMA-04).

Covers:
  - TMA-03: register_mcp_servers() skips _signal_reconnect for cached parked
    servers whose _connect_cooldown_active() is True; MCPServerTask revival
    calls _clear_connect_failure() and refreshes tools when the remote toolset
    changes.
  - TMA-04: EventBridge._poll_once() detects SQLite WAL writes in state.db-wal
    even when state.db st_mtime is unchanged, and wait_for_event() / _enqueue()
    synchronize under self._lock to avoid lost-wakeup races.
"""

from __future__ import annotations

import asyncio
import os
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest


# ---------------------------------------------------------------------------
# TMA-03: Parked MCP cooldown & revival toolset refresh
# ---------------------------------------------------------------------------


class TestTMA03McpParkedCooldownAndRevival:
    @pytest.mark.no_isolate
    def test_register_mcp_servers_respects_active_cooldown_on_parked_server(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        from tools import mcp_tool

        woken: list[str] = []

        class _Event:
            def __init__(self, name):
                self._name = name

            def set(self):
                woken.append(self._name)

        class _Parked:
            session = None

            def __init__(self, name):
                self.name = name
                self._reconnect_event = _Event(name)
                self._registered_tool_names: list[str] = []

        monkeypatch.setattr(mcp_tool, "_MCP_AVAILABLE", True)
        parked = _Parked("exa")
        ready_to_wake = _Parked("ready-srv")
        monkeypatch.setitem(mcp_tool._servers, "exa", parked)
        monkeypatch.setitem(mcp_tool._servers, "ready-srv", ready_to_wake)

        monkeypatch.setattr(
            mcp_tool,
            "_connect_cooldown_active",
            lambda name: name == "exa",
        )

        try:
            mcp_tool.register_mcp_servers(
                {
                    "exa": {"url": "http://127.0.0.1:9/mcp"},
                    "ready-srv": {"url": "http://127.0.0.1:9/mcp"},
                }
            )
            assert "exa" not in woken, "cooldown-active parked server must not be nudged"
            assert "ready-srv" in woken
        finally:
            mcp_tool._servers.pop("exa", None)
            mcp_tool._servers.pop("ready-srv", None)

    def test_revival_clears_connect_failure_and_refreshes_changed_tools(
        self, monkeypatch
    ):
        from tools import mcp_tool
        from tools.mcp_tool import MCPServerTask
        from tools.registry import registry

        srv = MCPServerTask("revive-srv")
        srv._config = {"url": "https://example.test/mcp"}
        srv._ready.set()
        srv._registered_tool_names = [
            "revive-srv__kept_tool",
            "revive-srv__removed_tool",
        ]
        srv._tools = [
            SimpleNamespace(name="kept_tool"),
            SimpleNamespace(name="new_tool"),
        ]
        monkeypatch.setitem(mcp_tool._servers, srv.name, srv)

        cleared: list[str] = []
        deregistered: list[str] = []
        monkeypatch.setattr(
            mcp_tool, "_clear_connect_failure", lambda name: cleared.append(name)
        )
        monkeypatch.setattr(
            registry,
            "get_toolset_for_tool",
            lambda name: "mcp-revive-srv" if name == "revive-srv__removed_tool" else None,
        )
        monkeypatch.setattr(
            registry,
            "deregister",
            lambda name: deregistered.append(name),
        )
        monkeypatch.setattr(
            mcp_tool,
            "_register_server_tools",
            lambda name, _task, _cfg: [f"{name}__kept_tool", f"{name}__new_tool"],
        )

        srv._register_discovered_tools_if_needed()

        assert "revive-srv" in cleared
        assert "revive-srv__removed_tool" in deregistered
        assert srv._registered_tool_names == [
            "revive-srv__kept_tool",
            "revive-srv__new_tool",
        ]


# ---------------------------------------------------------------------------
# TMA-04: EventBridge WAL detection & lost-wakeup prevention
# ---------------------------------------------------------------------------


class TestTMA04EventBridgeWalAndWakeup:
    def test_poll_once_detects_wal_write_without_main_db_mtime_change(
        self, tmp_path, monkeypatch
    ):
        import mcp_serve
        from hermes_state import SessionDB

        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        db_file = tmp_path / "state.db"
        db = SessionDB(db_path=db_file)
        try:
            with db._lock:
                mode = db._conn.execute("PRAGMA journal_mode").fetchone()[0]
                if str(mode).lower() != "wal":
                    pytest.skip("SQLite WAL mode unavailable in this filesystem")
                # Prevent automatic checkpointing so subsequent writes remain in -wal
                db._conn.execute("PRAGMA wal_autocheckpoint = 0")

            db.create_session("s-wal", source="cli")
            db.append_message("s-wal", "user", "initial message")

            monkeypatch.setattr(mcp_serve, "_get_session_db", lambda: db)
            monkeypatch.setattr(
                mcp_serve,
                "_load_sessions_index",
                lambda: {"cli:s-wal": {"session_id": "s-wal"}},
            )

            bridge = mcp_serve.EventBridge()
            bridge._establish_baseline()

            # Pin main state.db mtime before writing so any change lives in state.db-wal
            before_stat = db_file.stat()
            db.append_message("s-wal", "assistant", "fresh wal reply")
            os.utime(db_file, ns=(before_stat.st_atime_ns, before_stat.st_mtime_ns))

            bridge._poll_once(db)

            with bridge._lock:
                events = list(bridge._queue)
            assert any(
                e.type == "message" and "fresh wal reply" in str(e.data)
                for e in events
            ), f"WAL-only write missed by _poll_once: {events!r}"
        finally:
            db.close()

    def test_wait_for_event_and_enqueue_have_no_lost_wakeup(self):
        import mcp_serve

        bridge = mcp_serve.EventBridge()
        errors: list[BaseException] = []
        received: list[int] = []
        total = 40

        def consumer():
            cursor = 0
            try:
                while len(received) < total:
                    ev = bridge.wait_for_event(after_cursor=cursor, timeout_ms=2000)
                    assert ev is not None, f"lost wakeup at cursor={cursor}"
                    cursor = ev["cursor"]
                    received.append(cursor)
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        t = threading.Thread(target=consumer)
        t.start()

        for i in range(total):
            bridge._enqueue(
                mcp_serve.QueueEvent(
                    cursor=0,
                    type="message",
                    session_key="k1",
                    data={"seq": i},
                )
            )
            if i % 5 == 0:
                time.sleep(0.002)

        t.join(timeout=5.0)
        assert errors == []
        assert len(received) == total
