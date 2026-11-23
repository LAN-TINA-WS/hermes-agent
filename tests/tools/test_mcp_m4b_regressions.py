"""Regression tests for Milestone M4-B MCP fixes (T7-P0-2, T7-P0-4, T7-P1-1, T7-P1-2, T8-P0-2)."""

import asyncio
import json
import logging
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import tools.mcp_tool as mcp_tool
from tools.mcp_tool import (
    MCPServerTask,
    _make_get_prompt_handler,
    _make_list_prompts_handler,
    _make_list_resources_handler,
    _make_read_resource_handler,
    _make_tool_handler,
    _normalize_mcp_input_schema,
)


# ---------------------------------------------------------------------------
# T7-P0-2: _repair_object_shape preserves map containers & literal keywords
# ---------------------------------------------------------------------------


def test_repair_object_shape_preserves_map_containers_and_literal_keywords():
    schema = {
        "type": "object",
        "properties": {
            "properties": {
                "type": "object",
                "properties": {"nested": {"required": ["a"], "properties": {"a": {"type": "string"}}}},
            },
            "required": {"type": "array", "items": {"type": "string"}},
        },
        "patternProperties": {
            "^required$": {"properties": {"x": {"type": "integer"}}},
        },
        "definitions": {
            "properties": {"properties": {"flag": {"type": "boolean"}}},
            "required": {"type": "string"},
        },
        "dependentSchemas": {
            "required": {"properties": {"extra": {"type": "string"}}},
        },
        "examples": [{"required": ["x"], "properties": {"x": 1}}],
        "default": {"required": ["x"]},
        "const": {"properties": {"a": 1}},
        "enum": [{"required": ["a"]}],
        "dependentRequired": {"required": ["properties"]},
        "required": ["properties", "required"],
    }

    norm = _normalize_mcp_input_schema(schema)

    # Map containers must NOT receive synthetic "type": "object" or "properties": {}
    assert "type" not in norm["properties"]
    assert set(norm["properties"].keys()) == {"properties", "required"}
    assert "type" not in norm["patternProperties"]
    assert norm["patternProperties"]["^required$"]["type"] == "object"

    # definitions promoted to $defs, and $defs container NOT polluted
    assert "$defs" in norm
    assert "type" not in norm["$defs"]
    assert norm["$defs"]["properties"]["type"] == "object"
    assert norm["$defs"]["required"] == {"type": "string"}

    # dependentSchemas container NOT polluted, inner subschema repaired
    assert "type" not in norm["dependentSchemas"]
    assert norm["dependentSchemas"]["required"]["type"] == "object"

    # Nested property named "properties" had its inner subschema repaired
    nested_schema = norm["properties"]["properties"]["properties"]["nested"]
    assert nested_schema["type"] == "object"
    assert nested_schema["required"] == ["a"]

    # Literal keywords untouched (no synthetic type/properties injected inside)
    assert norm["examples"] == [{"required": ["x"], "properties": {"x": 1}}]
    assert norm["default"] == {"required": ["x"]}
    assert norm["const"] == {"properties": {"a": 1}}
    assert norm["enum"] == [{"required": ["a"]}]
    assert norm["dependentRequired"] == {"required": ["properties"]}
    assert norm["required"] == ["properties", "required"]


# ---------------------------------------------------------------------------
# T7-P0-4: Windows Job Object & orphan reap error tolerance
# ---------------------------------------------------------------------------


@pytest.mark.live_system_guard_bypass
@pytest.mark.skipif(sys.platform != "win32", reason="Windows-only Job Object test")
def test_windows_job_object_kills_child_and_grandchild_on_close(tmp_path):
    """Assigning a parent process to a Win32 Job Object kills child + grandchild on close."""
    from gateway.status import _pid_exists

    py_exe = getattr(sys, "_base_executable", sys.executable)
    go_flag = tmp_path / "assigned.flag"
    grandchild_pid_file = tmp_path / "grandchild.pid"
    child_script = tmp_path / "spawn_grandchild.py"
    child_script.write_text(
        (
            "import pathlib, subprocess, sys, time\n"
            f"go_flag = pathlib.Path(r'{str(go_flag)}')\n"
            f"pid_file = pathlib.Path(r'{str(grandchild_pid_file)}')\n"
            "while not go_flag.exists():\n"
            "    time.sleep(0.02)\n"
            f"gc = subprocess.Popen([r'{py_exe}', '-c', 'import time; time.sleep(60)'])\n"
            "pid_file.write_text(str(gc.pid), encoding='utf-8')\n"
            "time.sleep(60)\n"
        ),
        encoding="utf-8",
    )

    child = subprocess.Popen([py_exe, str(child_script)])
    job_handle = None
    grandchild_pid = None
    try:
        # Assign child to Job Object BEFORE child spawns grandchild so
        # grandchild inherits the Job Object at CreateProcess time.
        job_handle = mcp_tool._assign_pid_to_job_object(child.pid)
        assert job_handle is not None
        go_flag.write_text("1", encoding="utf-8")

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and not grandchild_pid_file.exists():
            time.sleep(0.05)
        assert grandchild_pid_file.exists(), "grandchild pid file not written"
        grandchild_pid = int(grandchild_pid_file.read_text(encoding="utf-8").strip())

        mcp_tool._terminate_and_close_job_handle(job_handle)
        job_handle = None

        child.wait(timeout=5)
        end_wait = time.monotonic() + 5.0
        while time.monotonic() < end_wait and _pid_exists(grandchild_pid):
            time.sleep(0.05)
        assert not _pid_exists(child.pid)
        assert not _pid_exists(grandchild_pid)
    finally:
        if job_handle is not None:
            mcp_tool._terminate_and_close_job_handle(job_handle)
        if child.poll() is None:
            child.kill()
            child.wait(timeout=2)
        if grandchild_pid and _pid_exists(grandchild_pid):
            subprocess.run(
                ["taskkill", "/PID", str(grandchild_pid), "/T", "/F"],
                capture_output=True,
                timeout=5,
            )


@pytest.mark.skipif(sys.platform != "win32", reason="Windows-only Job Object test")
def test_windows_job_object_assign_failure_is_non_fatal():
    """Assigning a non-existent PID or failed AssignProcessToJobObject returns None safely."""
    assert mcp_tool._assign_pid_to_job_object(999_999_999) is None


def test_windows_orphan_reap_handles_terminate_pid_errors(monkeypatch):
    """terminate_pid failures on Windows must not raise or trigger 2s sleep."""
    with mcp_tool._lock:
        mcp_tool._orphan_stdio_pids.clear()
        mcp_tool._orphan_stdio_pid_servers.clear()
        mcp_tool._stdio_job_handles.clear()
        mcp_tool._orphan_stdio_pids.add(616161)
        mcp_tool._orphan_stdio_pid_servers[616161] = "broken"

    monkeypatch.setattr(mcp_tool.os, "name", "nt")
    with patch("gateway.status._pid_exists", return_value=True), \
         patch("gateway.status.terminate_pid", side_effect=OSError("already dead")), \
         patch("tools.mcp_tool.time.sleep") as mock_sleep:
        mcp_tool._kill_orphaned_mcp_children()

    mock_sleep.assert_not_called()
    with mcp_tool._lock:
        assert 616161 not in mcp_tool._orphan_stdio_pids


# ---------------------------------------------------------------------------
# T7-P1-1: Concurrent _ensure_mcp_loop startup synchronization
# ---------------------------------------------------------------------------


def test_ensure_mcp_loop_concurrent_callers_single_running_loop():
    """Concurrent callers of _ensure_mcp_loop share one running loop thread without races."""
    with mcp_tool._lock:
        mcp_tool._servers.clear()
        mcp_tool._server_connecting.clear()
    mcp_tool._stop_mcp_loop()

    before_thread_ids = {
        t.ident for t in threading.enumerate() if t.name == "mcp-event-loop"
    }
    errors = []
    seen_loops = []
    barrier = threading.Barrier(8)

    async def _ping():
        return asyncio.get_running_loop()

    def _worker():
        try:
            barrier.wait(timeout=5)
            mcp_tool._ensure_mcp_loop()
            with mcp_tool._lock:
                loop = mcp_tool._mcp_loop
            assert loop is not None and loop.is_running()
            seen_loops.append(id(loop))
            res_loop = mcp_tool._run_on_mcp_loop(_ping, timeout=5)
            assert res_loop is loop
        except Exception as exc:
            errors.append(exc)

    try:
        threads = [threading.Thread(target=_worker) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)

        assert not errors, f"concurrent _ensure_mcp_loop errors: {errors}"
        assert len(set(seen_loops)) == 1
        new_mcp_threads = [
            t
            for t in threading.enumerate()
            if t.name == "mcp-event-loop" and t.ident not in before_thread_ids
        ]
        assert len(new_mcp_threads) == 1
        with mcp_tool._lock:
            assert mcp_tool._mcp_thread is new_mcp_threads[0]
    finally:
        mcp_tool._stop_mcp_loop()


# ---------------------------------------------------------------------------
# T7-P1-2: Shutdown bounds, state clearing, loop stop fallback, session TOCTOU, discover timeout
# ---------------------------------------------------------------------------


def test_server_shutdown_detaches_uncancellable_task_within_bound(monkeypatch):
    """MCPServerTask.shutdown bounds post-cancel wait with asyncio.shield and detaches."""
    srv = MCPServerTask("stuck")
    srv._registered_tool_names = ["stuck__tool"]

    real_wait_for = asyncio.wait_for
    call_idx = {"n": 0}

    async def _fast_first_timeout(aw, timeout=None, *a, **kw):
        call_idx["n"] += 1
        if call_idx["n"] == 1:
            return await real_wait_for(aw, timeout=0.05, *a, **kw)
        # Second call is the post-cancel bound (3.0s) — test with 0.2s for speed
        return await real_wait_for(aw, timeout=0.2, *a, **kw)

    monkeypatch.setattr(mcp_tool.asyncio, "wait_for", _fast_first_timeout)

    async def _scenario():
        gate = asyncio.Event()

        async def _stubborn_task():
            while True:
                try:
                    await gate.wait()
                except asyncio.CancelledError:
                    # Swallow cancel briefly to exercise post-cancel shield timeout
                    await asyncio.sleep(2.0)
                    return

        srv._task = asyncio.ensure_future(_stubborn_task())
        await asyncio.sleep(0)
        t0 = time.monotonic()
        with patch.object(MCPServerTask, "_deregister_tools") as mock_dereg:
            await srv.shutdown()
        elapsed = time.monotonic() - t0
        mock_dereg.assert_called_once()
        assert elapsed < 1.5
        gate.set()
        if not srv._task.done():
            srv._task.cancel()
            try:
                await srv._task
            except (asyncio.CancelledError, Exception):
                pass

    asyncio.run(_scenario())


def test_shutdown_mcp_servers_clears_all_state_and_lazy_tools(monkeypatch):
    """shutdown_mcp_servers clears _servers and _lazy_server_* on fast & failed-shutdown paths."""
    from tools.registry import registry

    dummy_tool = "mcp__lazy_srv__ping"
    registry.register(
        name=dummy_tool,
        toolset="mcp-lazy_srv",
        schema={"name": dummy_tool, "description": "x", "parameters": {"type": "object", "properties": {}}},
        handler=lambda args, **kw: "{}",
    )
    try:
        # 1. Fast path (no _servers, but lazy maps + connecting populated)
        with mcp_tool._lock:
            mcp_tool._servers.clear()
            mcp_tool._server_connecting.add("lazy_srv")
            mcp_tool._server_connect_errors["lazy_srv"] = "boom"
            mcp_tool._lazy_server_configs["lazy_srv"] = {"command": "x"}
            mcp_tool._lazy_server_fingerprints["lazy_srv"] = "fp"
            mcp_tool._lazy_server_tool_names["lazy_srv"] = [dummy_tool]

        mcp_tool.shutdown_mcp_servers()

        with mcp_tool._lock:
            assert not mcp_tool._servers
            assert not mcp_tool._server_connecting
            assert not mcp_tool._server_connect_errors
            assert not mcp_tool._lazy_server_configs
            assert not mcp_tool._lazy_server_fingerprints
            assert not mcp_tool._lazy_server_tool_names
        assert registry.get_toolset_for_tool(dummy_tool) is None

        # 2. Slow path when _mcp_loop is not running: _servers & tools still cleared
        fake_srv = MCPServerTask("dead_loop_srv")
        fake_srv._registered_tool_names = [dummy_tool]
        registry.register(
            name=dummy_tool,
            toolset="mcp-dead_loop_srv",
            schema={"name": dummy_tool, "description": "x", "parameters": {"type": "object", "properties": {}}},
            handler=lambda args, **kw: "{}",
        )
        with mcp_tool._lock:
            mcp_tool._servers["dead_loop_srv"] = fake_srv
            mcp_tool._lazy_server_configs["other"] = {"command": "y"}

        mcp_tool.shutdown_mcp_servers()

        with mcp_tool._lock:
            assert not mcp_tool._servers
            assert not mcp_tool._lazy_server_configs
        assert registry.get_toolset_for_tool(dummy_tool) is None
    finally:
        registry.deregister(dummy_tool)


def test_stop_mcp_loop_resets_stop_owned_on_drain_error(monkeypatch):
    """Non-TimeoutError drain failure resets stop_owned_by_loop so loop.stop still runs."""
    with mcp_tool._lock:
        mcp_tool._servers.clear()
        mcp_tool._server_connecting.clear()
    mcp_tool._ensure_mcp_loop()

    class _BoomFuture:
        def result(self, timeout=None):
            raise RuntimeError("drain boom")

    monkeypatch.setattr(
        "agent.async_utils.safe_schedule_threadsafe",
        lambda coro, loop, **kw: (coro.close(), _BoomFuture())[1],
    )
    assert mcp_tool._stop_mcp_loop() is True
    with mcp_tool._lock:
        assert mcp_tool._mcp_loop is None


def test_tool_and_utility_handlers_guard_none_session_inside_rpc_lock(monkeypatch):
    """Cleared server.session inside _rpc_lock raises ConnectionError, never AttributeError."""
    srv = MCPServerTask("srv")
    srv.session = SimpleNamespace()  # non-None on worker-thread pre-check
    srv._ready.set()

    class _SessionClearingLock:
        async def __aenter__(self):
            srv.session = None
            return self

        async def __aexit__(self, *args):
            return False

    srv._rpc_lock = _SessionClearingLock()

    monkeypatch.setattr(mcp_tool, "_get_connected_server_for_call", lambda name: srv)
    monkeypatch.setattr(mcp_tool, "_handle_auth_error_and_retry", lambda *a, **kw: None)
    monkeypatch.setattr(
        mcp_tool,
        "_run_on_mcp_loop",
        lambda coro_or_factory, timeout=30: asyncio.run(
            coro_or_factory() if callable(coro_or_factory) else coro_or_factory
        ),
    )

    expired_calls = []

    def _fake_expired(server_name, exc, retry_call, op_desc):
        expired_calls.append((type(exc).__name__, str(exc), op_desc))
        return None

    monkeypatch.setattr(mcp_tool, "_handle_session_expired_and_retry", _fake_expired)

    handlers = [
        (_make_tool_handler("srv", "do_thing", 10.0), {}),
        (_make_list_resources_handler("srv", 10.0), {}),
        (_make_read_resource_handler("srv", 10.0), {"uri": "mem://x"}),
        (_make_list_prompts_handler("srv", 10.0), {}),
        (_make_get_prompt_handler("srv", 10.0), {"name": "p"}),
    ]

    for fn, args in handlers:
        srv.session = SimpleNamespace()
        out = json.loads(fn(args))
        assert "ConnectionError" in out["error"]
        assert "connection closed" in out["error"]
        assert "AttributeError" not in out["error"]

    assert len(expired_calls) == 5
    assert all(cls_name == "ConnectionError" for cls_name, _msg, _op in expired_calls)


def test_discover_tools_honors_connect_timeout():
    """_discover_tools times out within connect_timeout when list_tools hangs."""
    srv = MCPServerTask("slow")
    srv._config = {"url": "https://example.test/mcp", "connect_timeout": 0.05}

    async def _hung_list_tools(cursor=None):
        await asyncio.sleep(10)

    srv.session = SimpleNamespace(list_tools=_hung_list_tools)

    async def _run():
        t0 = time.monotonic()
        with pytest.raises(asyncio.TimeoutError):
            await srv._discover_tools()
        assert time.monotonic() - t0 < 1.0

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# T8-P0-2: Parked exponential backoff, 1-probe wake, warning throttling, stderr rotation
# ---------------------------------------------------------------------------


@pytest.mark.no_isolate
def test_parked_exponential_backoff_one_probe_and_warning_throttle(monkeypatch, tmp_path, caplog):
    """Parked server backs off exponentially, emits 1 WARNING, probes once/wake, resets on explicit wake."""
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(mcp_tool, "_MAX_INITIAL_CONNECT_RETRIES", 2)
    monkeypatch.setattr(mcp_tool, "_PARKED_RETRY_INTERVAL", 0.02)
    monkeypatch.setattr(mcp_tool, "_MAX_PARKED_RETRY_INTERVAL", 0.2)
    monkeypatch.setattr(mcp_tool, "_jittered", lambda s: s)

    _real_sleep = asyncio.sleep

    async def _fast_sleep(_d, *a, **kw):
        await _real_sleep(0)

    monkeypatch.setattr(mcp_tool.asyncio, "sleep", _fast_sleep)

    observed_timeouts = []
    transport_calls = {"n": 0}
    parked_count = {"n": 0}

    async def _scenario():
        class _Task(MCPServerTask):
            def _is_http(self):
                return False

            async def _run_stdio(self, config):
                transport_calls["n"] += 1
                raise ConnectionError("offline")

            async def _wait_for_reconnect_or_shutdown_ex(self, timeout=None):
                observed_timeouts.append(timeout)
                parked_count["n"] += 1
                if parked_count["n"] <= 3:
                    # Simulate self-probe timeout for first 3 park cycles
                    return "timeout"
                if parked_count["n"] == 4:
                    # Explicit reconnect request resets backoff
                    return "reconnect"
                return "timeout" if parked_count["n"] == 5 else "shutdown"

        task = _Task("cocos")
        with caplog.at_level(logging.DEBUG, logger="tools.mcp_tool"):
            await asyncio.wait_for(task.run({"command": "x"}), timeout=10)

    asyncio.run(_scenario())

    # Initial connect burned _MAX_INITIAL_CONNECT_RETRIES + 1 (3 attempts),
    # then each subsequent park wake made ONLY 1 probe attempt!
    # 3 initial + 1 (after park 1) + 1 (after park 2) + 1 (after park 3) + 1 (after explicit) + 1 (after park 5) = 8
    assert transport_calls["n"] == 8

    # Exponential backoff: 0.02 -> 0.04 -> 0.08 -> 0.16 -> reset on reconnect -> 0.02 -> 0.04
    assert observed_timeouts[:4] == pytest.approx([0.02, 0.04, 0.08, 0.16])
    assert observed_timeouts[4:] == pytest.approx([0.02, 0.04])

    # Only ONE WARNING emitted for connecting -> parked; re-parks stay DEBUG
    park_warnings = [
        r for r in caplog.records
        if r.levelno == logging.WARNING and "connecting → parked" in r.getMessage()
    ]
    assert len(park_warnings) == 1


def test_mcp_stderr_log_rotation_and_shutdown_close(monkeypatch, tmp_path):
    """mcp-stderr.log rotates at max_bytes, tolerates sharing errors, and closes on shutdown."""
    mcp_tool._close_mcp_stderr_log()
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(mcp_tool, "_MCP_STDERR_MAX_BYTES", 128)
    monkeypatch.setattr(mcp_tool, "_MCP_STDERR_BACKUP_COUNT", 3)

    logs_dir = tmp_path / "logs"
    logs_dir.mkdir(parents=True)
    log_path = logs_dir / "mcp-stderr.log"
    log_path.write_text("A" * 256, encoding="utf-8")

    try:
        fh = mcp_tool._get_mcp_stderr_log()
        assert fh.fileno() >= 0
        assert (logs_dir / "mcp-stderr.log.1").read_text(encoding="utf-8") == "A" * 256
        assert log_path.stat().st_size == 0

        mcp_tool._close_mcp_stderr_log()
        assert mcp_tool._mcp_stderr_log_fh is None

        # Sharing violation during rotation still yields a valid handle
        log_path.write_text("B" * 256, encoding="utf-8")
        monkeypatch.setattr(
            mcp_tool.os,
            "replace",
            lambda *a, **kw: (_ for _ in ()).throw(PermissionError(13, "locked")),
        )
        fh2 = mcp_tool._get_mcp_stderr_log()
        assert fh2.fileno() >= 0
    finally:
        mcp_tool._close_mcp_stderr_log()
