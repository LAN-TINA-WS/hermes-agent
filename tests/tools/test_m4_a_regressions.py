"""Regression tests for Milestone M4-A (Shell/File/Exec/Browser/TTS & Isolation).

Covers:
- T7-P0-1: _escape_shell_arg vs _escape_shell_path in tools/file_operations.py
- T7-P0-6: _atomic_write() bash EXIT trap quoting in tools/file_operations.py
- T7-P0-7: tools/browser_tool.py UTF-8 errors="replace", UUID temp paths, fd/file cleanup, terminate_pid
- T7-P1-3: tools/code_execution_tool.py _kill_process_group AccessDenied/taskkill/wait & pipe close
- T7-P1-7: tools/tts_tool.py windows_hide_flags() and proc.wait(timeout=2)
- T7-P2-2: tools/file_tools.py ~\\ tilde, Windows/POSIX device blocking, _path_resolution_warning
- T8-P1-10: tests/conftest.py hermetic HERMES_HOME + _REAL_KANBAN_ROOT + _CRASH_LOG pinning
"""

from __future__ import annotations

import io
import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import psutil
import pytest


# ---------------------------------------------------------------------------
# T7-P0-1 & T7-P0-6: tools/file_operations.py
# ---------------------------------------------------------------------------

class TestFileOperationsEscapingAndTrap:
    def test_search_commands_preserve_regex_and_translate_path_on_windows(self, monkeypatch):
        import tools.environments.local as local_mod
        from tools.file_operations import ShellFileOperations

        monkeypatch.setattr(local_mod, "_IS_WINDOWS", True)
        seen_cmds: list[str] = []

        env = MagicMock()
        env.cwd = "C:\\repo"
        env.execute.side_effect = lambda cmd, **kw: (
            seen_cmds.append(cmd) or {"output": "", "returncode": 1}
        )

        ops = ShellFileOperations(env)
        ops._has_command = lambda name: name in {"rg", "grep", "find"}

        ops._search_with_rg(r"def setup\(\):\n\s+\d+", r"C:\repo\src", r"*.py", 10, 0, "content", 0)
        assert len(seen_cmds) == 1
        assert r"'def setup\(\):\n\s+\d+'" in seen_cmds[0]
        assert "'/c/repo/src'" in seen_cmds[0]

        seen_cmds.clear()
        ops._search_with_grep(r"\bfoo\s+\bar\b", r"C:\repo\src", r"*.py", 10, 0, "content", 0)
        assert len(seen_cmds) == 1
        assert r"'\bfoo\s+\bar\b'" in seen_cmds[0]
        assert "'/c/repo/src'" in seen_cmds[0]

        seen_cmds.clear()
        ops._search_files(r"*.py", r"C:\repo\src", 10, 0)
        assert all("'/c/repo/src'" in c for c in seen_cmds)
        assert all("'*.py'" in c for c in seen_cmds)

        seen_cmds.clear()
        ops._search_files_rg(r"*.py", r"C:\repo\src", 10, 0)
        assert all("'/c/repo/src'" in c for c in seen_cmds)
        assert all("'*.py'" in c for c in seen_cmds)

        seen_cmds.clear()
        ops._zero_match_probe(r"\d+\s+items", r"C:\repo\src", r"*.py")
        assert len(seen_cmds) >= 1
        assert r"'\d+\s+items'" in seen_cmds[0]
        assert "'/c/repo/src'" in seen_cmds[0]

    def test_python_delete_preserves_unc_backslashes_and_quotes(self, monkeypatch):
        import tools.environments.local as local_mod
        from tools.file_operations import ShellFileOperations

        monkeypatch.setattr(local_mod, "_IS_WINDOWS", True)
        seen_cmds: list[str] = []

        env = MagicMock()
        env.cwd = "C:\\repo"
        env.execute.side_effect = lambda cmd, **kw: (
            seen_cmds.append(cmd) or {"output": "", "returncode": 0}
        )

        ops = ShellFileOperations(env)
        res = ops.delete_file(r"\\server\share\o'brien.txt")
        assert res.error is None
        assert len(seen_cmds) == 1
        assert r"\\server\\share\\" in seen_cmds[0]
        assert "o'\"'\"'brien.txt" in seen_cmds[0]

    def test_expand_path_handles_windows_backslash_tilde(self):
        from tools.file_operations import ShellFileOperations

        env = MagicMock()
        env.cwd = "/"
        env.execute.return_value = {"output": "/c/Users/alice\n", "returncode": 0}
        ops = ShellFileOperations(env)
        assert ops._expand_path(r"~\docs\a.txt") == r"/c/Users/alice/docs\a.txt"

    def test_atomic_write_cleans_up_tmp_file_on_failure_with_spaces_and_quotes(self, tmp_path):
        from tools.environments.local import LocalEnvironment
        from tools.file_operations import ShellFileOperations

        env = LocalEnvironment(cwd=str(tmp_path), timeout=15)
        orig_execute = env.execute

        def execute_with_failing_mv(cmd, **kw):
            # Shadow `mv` inside the real Git Bash invocation so mktemp + trap + cat
            # genuinely execute on disk and then `mv -f "$tmp" "$t"` fails, triggering EXIT trap.
            return orig_execute("mv() { echo 'forced mv failure' >&2; return 1; }; " + cmd, **kw)

        env.execute = execute_with_failing_mv
        ops = ShellFileOperations(env)

        parent = tmp_path / "dir with space"
        parent.mkdir(parents=True)
        target_file = parent / "tar'get.txt"

        result = ops._atomic_write(str(target_file), "hello world")
        assert result.exit_code != 0
        assert not target_file.exists()
        leftovers = [p.name for p in parent.iterdir() if p.name.startswith(".hermes-tmp")]
        assert leftovers == [], f"leaked temp files: {leftovers}"


# ---------------------------------------------------------------------------
# T7-P2-2: tools/file_tools.py
# ---------------------------------------------------------------------------

class TestFileToolsWindowsGuards:
    def test_expand_tilde_handles_backslash_with_subprocess_home(self, monkeypatch, tmp_path):
        import hermes_constants
        from tools import file_tools

        monkeypatch.setattr(hermes_constants, "get_subprocess_home", lambda: str(tmp_path))
        expanded = file_tools._expand_tilde(r"~\.hermes\x.txt")
        assert expanded == os.path.join(str(tmp_path), r".hermes\x.txt")

    @pytest.mark.parametrize("dev_path", [
        "CON",
        "con.txt",
        r"dir\CON.txt",
        "CON.tar.gz",
        "PRN",
        "AUX",
        "CONIN$",
        "CONOUT$",
        "COM1",
        "com9.log",
        "LPT1",
        "lpt9",
        "CON:stream",
        "CON. ",
        r"\\.\CON",
        r"\\.\PhysicalDrive0",
        r"\\.\NUL",
        "//./pipe/test",
        "/dev/zero",
        "/dev/../dev/zero",
        "/proc/self/environ",
        "/proc/123/fd/0",
    ])
    def test_is_blocked_device_blocks_windows_and_posix_devices(self, monkeypatch, dev_path):
        from tools import file_tools

        monkeypatch.setattr(file_tools.sys, "platform", "win32")
        assert file_tools._is_blocked_device_path(dev_path) is True
        assert file_tools._is_blocked_device(dev_path) is True

    @pytest.mark.parametrize("safe_path", [
        "NUL",
        "/dev/null",
        "console.txt",
        "auxiliary.py",
        "COM10.txt",
        "LPT0.log",
    ])
    def test_is_blocked_device_allows_safe_names_and_nul(self, monkeypatch, safe_path):
        from tools import file_tools

        monkeypatch.setattr(file_tools.sys, "platform", "win32")
        assert file_tools._is_blocked_device_path(safe_path) is False

    def test_read_file_tool_rejects_con_and_dev_zero_immediately(self):
        import json
        from tools import file_tools

        res_dev = json.loads(file_tools.read_file_tool("/dev/zero"))
        assert "error" in res_dev
        assert "device file" in res_dev["error"].lower()

        if sys.platform == "win32":
            res_con = json.loads(file_tools.read_file_tool("CON"))
            assert "error" in res_con
            assert "device file" in res_con["error"].lower()

    def test_path_resolution_warning_handles_windows_case_and_outside_warning(self, monkeypatch, tmp_path):
        from tools import file_tools

        ws = tmp_path / "Repo"
        ws.mkdir()
        target = ws / "sub" / "a.py"
        outside = tmp_path / "OtherRepo" / "b.py"

        monkeypatch.setattr(file_tools, "_uses_container_paths", lambda task_id: False)

        ws_str = str(ws)
        ws_flipped = (ws_str[0].swapcase() + ws_str[1:]) if len(ws_str) > 1 and ws_str[1] == ":" else ws_str
        monkeypatch.setattr(file_tools, "_authoritative_workspace_root", lambda task_id: ws_flipped)
        assert file_tools._path_resolution_warning("sub/a.py", target) is None

        monkeypatch.setattr(file_tools, "_authoritative_workspace_root", lambda task_id: str(ws))
        warn = file_tools._path_resolution_warning("../OtherRepo/b.py", outside)
        assert warn is not None
        assert "OUTSIDE the active workspace" in warn
        assert "OtherRepo" in warn


# ---------------------------------------------------------------------------
# T7-P0-7: tools/browser_tool.py
# ---------------------------------------------------------------------------

class TestBrowserToolHardening:
    def test_read_command_output_files_replaces_invalid_utf8(self, tmp_path):
        from tools import browser_tool as bt

        out = tmp_path / "out"
        err = tmp_path / "err"
        out.write_bytes(b"ok-\xff\xfe-\xb4\xed")
        err.write_bytes(b"err-\x80\x81")
        stdout, stderr = bt._read_command_output_files(str(out), str(err))
        assert "\ufffd" in stdout
        assert "\ufffd" in stderr

    def test_kill_browser_proc_tree_calls_terminate_pid_and_falls_back(self, monkeypatch):
        from tools import browser_tool as bt
        import gateway.status as gs

        calls = []
        monkeypatch.setattr(gs, "terminate_pid", lambda pid, force=False: calls.append((pid, force)))

        proc = MagicMock()
        proc.pid = 4321
        bt._kill_browser_proc_tree(proc)
        assert calls == [(4321, True)]
        proc.wait.assert_called_once_with(timeout=2)

        def boom(pid, force=False):
            raise OSError("gone")

        monkeypatch.setattr(gs, "terminate_pid", boom)
        proc2 = MagicMock()
        proc2.pid = 9999
        bt._kill_browser_proc_tree(proc2)
        proc2.kill.assert_called_once()
        proc2.wait.assert_called_once_with(timeout=2)

    def test_run_browser_command_uses_uuid_temp_paths_and_cleans_on_timeout(self, monkeypatch, tmp_path):
        from tools import browser_tool as bt
        import gateway.status as gs

        monkeypatch.setattr(bt, "_socket_safe_tmpdir", lambda: str(tmp_path))
        monkeypatch.setattr(bt, "_is_local_mode", lambda: False)
        monkeypatch.setattr(bt, "_find_agent_browser", lambda: "agent-browser")
        monkeypatch.setattr(bt, "_build_browser_env", lambda *a, **kw: {"PATH": ""})
        monkeypatch.setattr(bt, "_merge_browser_path", lambda p: p)
        monkeypatch.setattr(bt, "_needs_chromium_sandbox_bypass", lambda: False)
        monkeypatch.setattr(bt, "_get_session_info", lambda *a, **kw: {"session_name": "s1", "engine": "chrome", "features": {}})
        monkeypatch.setattr(bt, "_get_browser_engine", lambda *a, **kw: "chrome")
        monkeypatch.setattr(bt, "_write_owner_pid", lambda *a, **kw: None)
        monkeypatch.setattr(bt, "_lightpanda_fallback_reason", lambda *a, **kw: None)

        terminated = []
        monkeypatch.setattr(gs, "terminate_pid", lambda pid, force=False: terminated.append((pid, force)))

        seen_temp_paths = []
        fake_proc = MagicMock()
        fake_proc.pid = 7777
        fake_proc.wait.side_effect = [subprocess.TimeoutExpired("cmd", 5), 0]

        sock_dir = tmp_path / "agent-browser-s1"

        def fake_popen(cmd_parts, stdout=None, stderr=None, **kwargs):
            seen_temp_paths.extend(p.name for p in sock_dir.iterdir() if p.name.startswith(("_stdout_", "_stderr_")))
            return fake_proc

        with patch.object(bt.subprocess, "Popen", side_effect=fake_popen):
            res = bt._run_browser_command("t1", "snapshot", [], timeout=5)

        assert res["success"] is False
        assert terminated == [(7777, True)]
        assert len(seen_temp_paths) == 2
        assert any(name.startswith("_stdout_snapshot_") and len(name) > len("_stdout_snapshot_") for name in seen_temp_paths)
        leftovers = [p.name for p in sock_dir.iterdir() if p.name.startswith(("_stdout_", "_stderr_"))]
        assert leftovers == []

    def test_run_browser_command_handles_invalid_utf8_and_cleans_temp_files(self, monkeypatch, tmp_path):
        from tools import browser_tool as bt

        monkeypatch.setattr(bt, "_socket_safe_tmpdir", lambda: str(tmp_path))
        monkeypatch.setattr(bt, "_is_local_mode", lambda: False)
        monkeypatch.setattr(bt, "_find_agent_browser", lambda: "agent-browser")
        monkeypatch.setattr(bt, "_build_browser_env", lambda *a, **kw: {"PATH": ""})
        monkeypatch.setattr(bt, "_merge_browser_path", lambda p: p)
        monkeypatch.setattr(bt, "_needs_chromium_sandbox_bypass", lambda: False)
        monkeypatch.setattr(bt, "_get_session_info", lambda *a, **kw: {"session_name": "s2", "engine": "chrome", "features": {}})
        monkeypatch.setattr(bt, "_get_browser_engine", lambda *a, **kw: "chrome")
        monkeypatch.setattr(bt, "_write_owner_pid", lambda *a, **kw: None)
        monkeypatch.setattr(bt, "_lightpanda_fallback_reason", lambda *a, **kw: None)

        def fake_popen(cmd_parts, stdout=None, stderr=None, **kwargs):
            os.write(stdout, b'{"success": true, "data": {"txt": "\xff\xfe"}}\n')
            os.write(stderr, b"bad-\xb4\xed\n")
            p = MagicMock()
            p.pid = 8888
            p.returncode = 0
            return p

        with patch.object(bt.subprocess, "Popen", side_effect=fake_popen):
            res = bt._run_browser_command("t2", "snapshot", [], timeout=5)

        assert res["success"] is True
        assert "\ufffd" in res["data"]["txt"]
        sock_dir = tmp_path / "agent-browser-s2"
        leftovers = [p.name for p in sock_dir.iterdir() if p.name.startswith(("_stdout_", "_stderr_"))]
        assert leftovers == []

    def test_chrome_fallback_run_tmp_cleans_on_timeout_and_calls_terminate_pid(self, monkeypatch, tmp_path):
        from tools import browser_tool as bt
        import gateway.status as gs

        monkeypatch.setattr(bt, "_run_browser_command", lambda *a, **kw: {"success": True, "data": {"result": '"https://example.com"'}})
        monkeypatch.setattr(bt, "_find_agent_browser", lambda: "agent-browser")
        monkeypatch.setattr(bt, "_chromium_installed", lambda: True)
        monkeypatch.setattr(bt, "_socket_safe_tmpdir", lambda: str(tmp_path))
        monkeypatch.setattr(bt, "_build_browser_env", lambda *a, **kw: {"PATH": ""})
        monkeypatch.setattr(bt, "_merge_browser_path", lambda p: p)
        monkeypatch.setattr(bt, "_needs_chromium_sandbox_bypass", lambda: False)

        terminated = []
        monkeypatch.setattr(gs, "terminate_pid", lambda pid, force=False: terminated.append((pid, force)))

        fake_proc = MagicMock()
        fake_proc.pid = 6543
        fake_proc.wait.side_effect = subprocess.TimeoutExpired("cmd", 5)

        with patch.object(bt.subprocess, "Popen", return_value=fake_proc):
            res = bt._run_chrome_fallback_command("t3", "snapshot", [], timeout=5)

        assert res["success"] is False
        assert "timed out" in res["error"]
        assert (6543, True) in terminated
        leftovers = list(tmp_path.rglob("_stdout_*")) + list(tmp_path.rglob("_stderr_*"))
        assert leftovers == []


# ---------------------------------------------------------------------------
# T7-P1-3: tools/code_execution_tool.py
# ---------------------------------------------------------------------------

class TestCodeExecutionProcessTreeAndPipes:
    def test_kill_process_group_handles_access_denied_and_calls_taskkill_and_wait(self, monkeypatch):
        from tools import code_execution_tool as cet

        monkeypatch.setattr(cet, "_IS_WINDOWS", True)

        class FakeProc:
            def __init__(self, pid):
                self.pid = pid

            def children(self, recursive=True):
                raise psutil.AccessDenied(self.pid)

            def terminate(self):
                raise psutil.AccessDenied(self.pid)

            def kill(self):
                raise psutil.AccessDenied(self.pid)

        monkeypatch.setattr(psutil, "Process", FakeProc)

        run_calls = []

        def fake_run(cmd, **kwargs):
            run_calls.append((cmd, kwargs))
            return MagicMock(returncode=0)

        monkeypatch.setattr(cet.subprocess, "run", fake_run)

        proc = MagicMock()
        proc.pid = 12345
        proc.poll.return_value = None
        cet._kill_process_group(proc, escalate=False)

        assert len(run_calls) == 1
        assert run_calls[0][0] == ["taskkill", "/PID", "12345", "/T", "/F"]
        assert "creationflags" in run_calls[0][1]
        proc.kill.assert_called_once()
        proc.wait.assert_called_once_with(timeout=2)

    def test_execute_code_closes_pipes_and_reaps_proc_before_rmtree(self, monkeypatch, tmp_path):
        from tools import code_execution_tool as cet

        events = []

        class TrackedBytesIO(io.BytesIO):
            def __init__(self, label: str, initial: bytes = b""):
                super().__init__(initial)
                self._label = label

            def close(self):
                events.append(f"{self._label}.close")
                super().close()

        class FakeProc:
            def __init__(self, *a, **kw):
                self.pid = 4242
                self.stdout = TrackedBytesIO("stdout")
                self.stderr = TrackedBytesIO("stderr")
                self.returncode = 0

            def poll(self):
                return 0

            def wait(self, timeout=None):
                events.append("proc.wait")
                return 0

        import shutil

        work_dir = tmp_path / "sandbox_tmp"
        work_dir.mkdir()
        monkeypatch.setattr(cet.tempfile, "mkdtemp", lambda prefix="": str(work_dir))
        monkeypatch.setattr(cet.subprocess, "Popen", FakeProc)
        monkeypatch.setattr(shutil, "rmtree", lambda path, ignore_errors=False: events.append("rmtree"))

        res = cet.execute_code("print('ok')", enabled_tools=[])
        assert '"status": "success"' in res
        assert "stdout.close" in events
        assert "stderr.close" in events
        assert "rmtree" in events
        assert events.index("stdout.close") < events.index("rmtree")
        assert events.index("stderr.close") < events.index("rmtree")


# ---------------------------------------------------------------------------
# T7-P1-7: tools/tts_tool.py
# ---------------------------------------------------------------------------

class TestTtsToolWindowsFlagsAndWait:
    def test_run_command_tts_uses_windows_hide_flags_not_process_group(self, monkeypatch):
        from tools import tts_tool
        from hermes_cli._subprocess_compat import windows_hide_flags

        monkeypatch.setattr(tts_tool.os, "name", "nt")
        captured_kwargs = {}

        class FakePopen:
            def __init__(self, cmd, **kwargs):
                captured_kwargs.update(kwargs)
                self.pid = 101
                self.stdout = io.StringIO("")
                self.stderr = io.StringIO("")
                self.returncode = 0

            def poll(self):
                return 0

            def wait(self, timeout=None):
                return 0

        monkeypatch.setattr(tts_tool.subprocess, "Popen", FakePopen)
        tts_tool._run_command_tts("echo hi", timeout=5)
        assert captured_kwargs["creationflags"] == windows_hide_flags()

    def test_terminate_command_tts_process_tree_passes_flags_and_waits(self, monkeypatch):
        from tools import tts_tool
        from hermes_cli._subprocess_compat import windows_hide_flags

        monkeypatch.setattr(tts_tool.os, "name", "nt")
        run_calls = []

        def fake_run(cmd, **kwargs):
            run_calls.append((cmd, kwargs))
            return MagicMock(returncode=0)

        monkeypatch.setattr(tts_tool.subprocess, "run", fake_run)

        proc = MagicMock()
        proc.pid = 54321
        proc.poll.return_value = None
        tts_tool._terminate_command_tts_process_tree(proc)

        assert len(run_calls) == 1
        assert run_calls[0][0] == ["taskkill", "/F", "/T", "/PID", "54321"]
        assert run_calls[0][1]["creationflags"] == windows_hide_flags()
        proc.wait.assert_called_once_with(timeout=2)


# ---------------------------------------------------------------------------
# T8-P1-10: tests/conftest.py
# ---------------------------------------------------------------------------

class TestConftestHermeticIsolation:
    def test_conftest_sandboxed_even_when_hermes_home_preset(self):
        import tests.conftest as conftest_mod

        imported_home = Path(conftest_mod.HERMES_HOME_AT_CONFTEST_IMPORT).resolve()
        assert "hermes-test-home-" in imported_home.name
        if conftest_mod._PRE_SANDBOX_HERMES_HOME:
            assert imported_home != Path(conftest_mod._PRE_SANDBOX_HERMES_HOME).resolve()
            assert conftest_mod._REAL_KANBAN_ROOT != imported_home

    def test_tui_gateway_crash_log_is_pinned_to_hermetic_tmp_dir(self, tmp_path):
        import tui_gateway.server as srv

        crash_path = Path(srv._CRASH_LOG).resolve()
        assert "hermes-test-home-" in str(crash_path) or tmp_path.name in str(crash_path) or "hermes_test" in str(crash_path)
        assert "AppData\\Local\\hermes\\logs" not in str(crash_path)
