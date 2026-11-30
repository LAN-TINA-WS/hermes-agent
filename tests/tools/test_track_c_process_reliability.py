"""Regression tests for Track C terminal_tool and ProcessRegistry reliability fixes (6a-6e)."""

from __future__ import annotations

import json
import queue
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

import tools.process_registry as pr_mod
import tools.terminal_tool as terminal_tool_module
from tools.process_registry import ProcessRegistry, ProcessSession


# ---------------------------------------------------------------------------
# 6a. Fast-exit notify_on_complete / watch_patterns race
# ---------------------------------------------------------------------------


def test_spawn_local_sets_notify_and_watch_before_reader_starts(tmp_path, monkeypatch):
    registry = ProcessRegistry()
    monkeypatch.setattr(registry, "_write_checkpoint", lambda: None)

    observed_at_start = {}

    def spy_reader(session):
        observed_at_start["notify_on_complete"] = session.notify_on_complete
        observed_at_start["watch_patterns"] = list(session.watch_patterns)
        observed_at_start["watcher_platform"] = session.watcher_platform
        observed_at_start["in_running"] = session.id in registry._running
        with session._lock:
            session.exited = True
            session.exit_code = 0
        registry._move_to_finished(session)

    monkeypatch.setattr(registry, "_reader_loop", spy_reader)

    session = registry.spawn_local(
        command="echo fast",
        cwd=str(tmp_path),
        task_id="t-fast",
        session_key="sk-fast",
        notify_on_complete=True,
        watch_patterns=["READY"],
        watcher_platform="telegram",
        watcher_chat_id="chat-1",
        watcher_interval=5,
    )
    if session._reader_thread:
        session._reader_thread.join(timeout=5.0)

    assert observed_at_start == {
        "notify_on_complete": True,
        "watch_patterns": ["READY"],
        "watcher_platform": "telegram",
        "in_running": True,
    }
    notification = registry.completion_queue.get(timeout=2.0)
    assert notification["session_id"] == session.id
    assert notification["type"] == "completion"


def test_terminal_tool_passes_notify_and_watcher_kwargs_into_spawn_local(tmp_path, monkeypatch):
    config = {
        "env_type": "local",
        "docker_image": "",
        "singularity_image": "",
        "modal_image": "",
        "daytona_image": "",
        "cwd": str(tmp_path),
        "timeout": 30,
    }
    dummy_env = SimpleNamespace(env={})
    captured = {}

    def fake_spawn_local(**kwargs):
        captured.update(kwargs)
        return SimpleNamespace(
            id="proc_notify_pre",
            pid=4321,
            notify_on_complete=kwargs.get("notify_on_complete", False),
            watcher_platform=kwargs.get("watcher_platform", ""),
            watcher_chat_id=kwargs.get("watcher_chat_id", ""),
            watcher_user_id=kwargs.get("watcher_user_id", ""),
            watcher_user_name=kwargs.get("watcher_user_name", ""),
            watcher_thread_id=kwargs.get("watcher_thread_id", ""),
            watcher_message_id=kwargs.get("watcher_message_id", ""),
            watcher_interval=kwargs.get("watcher_interval", 0),
            watch_patterns=kwargs.get("watch_patterns", []),
        )

    monkeypatch.setattr(terminal_tool_module, "_get_env_config", lambda: config)
    monkeypatch.setattr(terminal_tool_module, "_start_cleanup_thread", lambda: None)
    monkeypatch.setattr(terminal_tool_module, "_check_all_guards", lambda *_a, **_kw: {"approved": True})
    monkeypatch.setattr(pr_mod.process_registry, "spawn_local", fake_spawn_local)
    monkeypatch.setattr("gateway.session_context.async_delivery_supported", lambda: True)
    monkeypatch.setattr(
        "gateway.session_context.get_session_env",
        lambda k, d="": {"HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_CHAT_ID": "c99"}.get(k, d),
    )
    monkeypatch.setitem(terminal_tool_module._active_environments, "default", dummy_env)
    monkeypatch.setitem(terminal_tool_module._last_activity, "default", 0.0)
    try:
        res = json.loads(
            terminal_tool_module.terminal_tool(
                command="echo done",
                background=True,
                notify_on_complete=True,
            )
        )
    finally:
        terminal_tool_module._active_environments.pop("default", None)
        terminal_tool_module._last_activity.pop("default", None)
        pr_mod.process_registry.pending_watchers.clear()

    assert res["notify_on_complete"] is True
    assert captured["notify_on_complete"] is True
    assert captured["watcher_platform"] == "telegram"
    assert captured["watcher_chat_id"] == "c99"
    assert captured["watcher_interval"] == 5


# ---------------------------------------------------------------------------
# 6b. has_active_for_session & rekey_session
# ---------------------------------------------------------------------------


def test_rekey_session_updates_running_finished_and_checkpoints(monkeypatch):
    registry = ProcessRegistry()
    checkpoints = []
    monkeypatch.setattr(registry, "_write_checkpoint", lambda: checkpoints.append(True))

    running = ProcessSession(id="proc_r1", command="sleep 60", session_key="old_key", started_at=time.time())
    finished = ProcessSession(id="proc_f1", command="echo ok", session_key="old_key", exited=True, started_at=time.time())
    other = ProcessSession(id="proc_o1", command="sleep 60", session_key="other_key", started_at=time.time())

    registry._running[running.id] = running
    registry._running[other.id] = other
    registry._finished[finished.id] = finished
    registry.pending_watchers.append({"session_id": running.id, "session_key": "old_key"})

    assert registry.has_active_for_session("old_key") is True
    assert registry.has_active_for_session("new_key") is False

    count = registry.rekey_session("old_key", "new_key")
    assert count == 2
    assert running.session_key == "new_key"
    assert finished.session_key == "new_key"
    assert other.session_key == "other_key"
    assert registry.pending_watchers[0]["session_key"] == "new_key"
    assert len(checkpoints) == 1
    assert registry.has_active_for_session("old_key") is False
    assert registry.has_active_for_session("new_key") is True


# ---------------------------------------------------------------------------
# 6c. Windows winpty socket / ConPTY handle cleanup
# ---------------------------------------------------------------------------


def test_winpty_handles_closed_before_join_in_kill_and_in_reader_finally(monkeypatch):
    registry = ProcessRegistry()
    monkeypatch.setattr(pr_mod, "_IS_WINDOWS", True)
    monkeypatch.setattr(registry, "_write_checkpoint", lambda: None)
    monkeypatch.setattr(registry, "_terminate_host_pid", lambda *_a, **_kw: None)

    events = []

    class FakeSocket:
        def __init__(self, label):
            self.label = label

        def close(self):
            events.append(f"close:{self.label}")

    class FakeWinPty:
        closed = True  # Even when pty.closed is True, fileobj and _server MUST be closed!
        pid = 9999
        exitstatus = 0

        def __init__(self):
            self.fileobj = FakeSocket("fileobj")
            self._server = FakeSocket("_server")

        def close(self, force=False):
            events.append("close:pty")

        def wait(self):
            return 0

        def isalive(self):
            return False

    class FakeThread:
        def is_alive(self):
            return True

        def join(self, timeout=None):
            events.append("join:reader")

    pty = FakeWinPty()
    session = ProcessSession(
        id="proc_winpty_1",
        command="cmd",
        pid=9999,
        started_at=time.time(),
        _pty=pty,
        _reader_thread=FakeThread(),
    )
    registry._running[session.id] = session

    res = registry.kill_process(session.id)
    assert res["status"] == "killed"
    assert events.index("close:fileobj") < events.index("join:reader")
    assert events.index("close:_server") < events.index("join:reader")

    # Verify _pty_reader_loop finally also closes fileobj and _server on Windows
    events.clear()
    session2 = ProcessSession(id="proc_winpty_2", command="cmd", pid=9998, started_at=time.time(), _pty=FakeWinPty())
    registry._running[session2.id] = session2
    registry._pty_reader_loop(session2)
    assert "close:fileobj" in events
    assert "close:_server" in events


# ---------------------------------------------------------------------------
# 6d. Piped-stdin background tasks
# ---------------------------------------------------------------------------


def test_terminal_tool_passes_pipe_stdin_when_disabling_pty(tmp_path, monkeypatch):
    config = {
        "env_type": "local",
        "docker_image": "",
        "singularity_image": "",
        "modal_image": "",
        "daytona_image": "",
        "cwd": str(tmp_path),
        "timeout": 30,
    }
    dummy_env = SimpleNamespace(env={})
    captured = {}

    def fake_spawn_local(**kwargs):
        captured.update(kwargs)
        return SimpleNamespace(id="proc_pipe_stdin", pid=2222, notify_on_complete=False)

    monkeypatch.setattr(terminal_tool_module, "_get_env_config", lambda: config)
    monkeypatch.setattr(terminal_tool_module, "_start_cleanup_thread", lambda: None)
    monkeypatch.setattr(terminal_tool_module, "_check_all_guards", lambda *_a, **_kw: {"approved": True})
    monkeypatch.setattr(pr_mod.process_registry, "spawn_local", fake_spawn_local)
    monkeypatch.setitem(terminal_tool_module._active_environments, "default", dummy_env)
    monkeypatch.setitem(terminal_tool_module._last_activity, "default", 0.0)
    try:
        res = json.loads(
            terminal_tool_module.terminal_tool(
                command="gh auth login --with-token",
                background=True,
                pty=True,
            )
        )
    finally:
        terminal_tool_module._active_environments.pop("default", None)
        terminal_tool_module._last_activity.pop("default", None)

    assert captured["use_pty"] is False
    assert captured["pipe_stdin"] is True
    assert "pty_note" in res


def test_spawn_local_pipe_stdin_supports_write_submit_close(tmp_path, monkeypatch):
    registry = ProcessRegistry()
    monkeypatch.setattr(registry, "_write_checkpoint", lambda: None)

    py = sys.executable.replace("\\", "/")
    session = registry.spawn_local(
        command=f'"{py}" -c "import sys; print(\'GOT:\' + sys.stdin.read().strip())"',
        cwd=str(tmp_path),
        pipe_stdin=True,
    )
    try:
        w = registry.write_stdin(session.id, "hello")
        assert w["status"] == "ok"
        s = registry.submit_stdin(session.id, " world")
        assert s["status"] == "ok"
        c = registry.close_stdin(session.id)
        assert c["status"] == "ok"
        waited = registry.wait(session.id, timeout=15)
        assert waited["status"] == "exited"
        assert "GOT:hello world" in waited["output"]
    finally:
        if not session.exited:
            registry.kill_process(session.id)


# ---------------------------------------------------------------------------
# 6e. Windows Job Object attachment, termination, and cleanup
# ---------------------------------------------------------------------------


def test_windows_job_object_assigned_terminated_and_closed(tmp_path, monkeypatch):
    if sys.platform != "win32":
        pytest.skip("Windows-only Job Object verification")

    registry = ProcessRegistry()
    monkeypatch.setattr(registry, "_write_checkpoint", lambda: None)

    terminated_handles = []
    closed_handles = []
    orig_term = pr_mod._win_terminate_job
    orig_close = pr_mod._win_close_job

    def spy_term(handle):
        terminated_handles.append(handle)
        return orig_term(handle)

    def spy_close(handle):
        closed_handles.append(handle)
        return orig_close(handle)

    monkeypatch.setattr(pr_mod, "_win_terminate_job", spy_term)
    monkeypatch.setattr(pr_mod, "_win_close_job", spy_close)

    py = sys.executable.replace("\\", "/")
    session = registry.spawn_local(
        command=f'"{py}" -c "import time; time.sleep(30)"',
        cwd=str(tmp_path),
    )
    job_handle = session._win_job_handle
    assert isinstance(job_handle, int) and job_handle > 0

    res = registry.kill_process(session.id)
    assert res["status"] == "killed"
    assert job_handle in terminated_handles
    assert job_handle in closed_handles
    assert session._win_job_handle is None
