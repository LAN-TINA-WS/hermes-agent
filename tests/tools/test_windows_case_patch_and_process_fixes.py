"""Regression tests for M6 Windows case-folding, V4A patch overlay & process fixes (TMA-01, TMA-02, TMA-05, TMA-06).

Covers:
  - TMA-01: Case-insensitive Windows path keys in FileStateRegistry,
    file_tools dedup/staleness tracker, and patch_parser overlay while keeping
    container POSIX paths case-sensitive and slash-preserved on win32 hosts.
  - TMA-02: V4A patch Phase 1 validation overlay for ADD->UPDATE,
    DELETE->ADD->UPDATE, redundant search==replace hunks, and context_hint
    disambiguation across >600-char separated duplicates.
  - TMA-05: execute_code _rpc_server_loop concurrent stdio redirection does not
    close global sys.stdout/sys.stderr; _get_or_create_env forwards
    docker_mount_cwd_to_workspace, docker_forward_env, and filters unusable
    Windows host cwd for container backends.
  - TMA-06: ProcessRegistry.write_stdin / submit_stdin avoid Windows CRLF
    injection via raw .buffer writes (while remaining compatible with mock
    stdin objects lacking .buffer), and spawn_local aligns environment/shell
    setup with LocalEnvironment.
"""

from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from tools import file_state as file_state_mod
from tools import file_tools
from tools.file_state import FileStateRegistry
from tools.patch_parser import apply_v4a_operations, parse_v4a_patch


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


class _DirFileOps:
    """Minimal real-directory FileOps adapter matching tools.patch_parser contract."""

    def __init__(self, root: Path, *, container_paths: bool = False):
        self.root = root
        self.cwd = str(root)
        self.container_paths = container_paths

    def _resolve(self, path: str) -> Path:
        p = Path(path)
        return p if p.is_absolute() else (self.root / p)

    def read_file_raw(self, path: str):
        p = self._resolve(path)
        # On case-sensitive host FS (e.g. if run on Linux), emulate case-insensitive
        # lookup only if exact match missing? No: on Windows real FS is case-insensitive;
        # fallback lookup lets tests verify overlay behavior on any OS too.
        if not p.exists() and p.parent.exists():
            lower = p.name.lower()
            for cand in p.parent.iterdir():
                if cand.name.lower() == lower:
                    p = cand
                    break
        if not p.exists():
            return SimpleNamespace(content=None, error="file not found")
        return SimpleNamespace(content=p.read_text(encoding="utf-8"), error=None)

    def write_file(self, path: str, content: str, pre_content=None):
        p = self._resolve(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        return SimpleNamespace(error=None)

    def delete_file(self, path: str):
        p = self._resolve(path)
        if not p.exists() and p.parent.exists():
            lower = p.name.lower()
            for cand in p.parent.iterdir():
                if cand.name.lower() == lower:
                    p = cand
                    break
        if not p.exists():
            return SimpleNamespace(error="file not found")
        p.unlink()
        return SimpleNamespace(error=None)


# ---------------------------------------------------------------------------
# TMA-01: Windows case folding & container path preservation
# ---------------------------------------------------------------------------


class TestTMA01WindowsCaseFoldingAndContainerIsolation:
    def test_file_state_registry_case_folding_and_container_sensitivity(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(file_state_mod.sys, "platform", "win32")
        reg = FileStateRegistry()

        upper = tmp_path / "TargetFile.py"
        lower = tmp_path / "targetfile.py"
        upper.write_text("v1\n", encoding="utf-8")

        # Same lock object on Windows host paths
        lock_u = reg._lock_for(str(upper))
        lock_l = reg._lock_for(str(lower))
        assert lock_u is lock_l

        # Cross-agent stale check across case aliases
        reg.record_read("agent-a", str(upper), mtime=100.0)
        os.utime(upper, (200.0, 200.0))
        reg.note_write("agent-b", str(lower), mtime=200.0)
        assert reg.check_stale("agent-a", str(upper)) is not None

        # Container mode on a Windows host must stay case-sensitive and POSIX-slashed
        c_upper = "/workspace/Foo.py"
        c_lower = "/workspace/foo.py"
        c_lock_u = reg._lock_for(c_upper, container_paths=True)
        c_lock_l = reg._lock_for(c_lower, container_paths=True)
        assert c_lock_u is not c_lock_l
        key_c = file_state_mod._norm_path_key(c_upper, container_paths=True)
        assert key_c == "/workspace/Foo.py"
        assert "\\" not in key_c

    def test_file_tools_dedup_and_staleness_fold_case_on_win32(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(file_tools.sys, "platform", "win32")
        monkeypatch.setattr(file_tools, "_uses_container_paths", lambda _tid="default": False)

        task_id = "tma01-case-task"
        upper = tmp_path / "SampleDoc.py"
        lower = tmp_path / "sampledoc.py"
        upper.write_text("alpha = 1\n", encoding="utf-8")
        os.utime(upper, (200.0, 200.0))

        monkeypatch.setattr(
            file_tools, "_authoritative_workspace_root", lambda _tid="default": str(tmp_path)
        )
        try:
            res_u = str(file_tools._resolve_path_for_task(str(upper), task_id))
            key_u = file_tools._norm_path_key(res_u, container_paths=False)
            with file_tools._read_tracker_lock:
                task_data = file_tools._read_tracker.setdefault(task_id, {})
                task_data.setdefault("dedup", {})[(key_u, 1, 100)] = (
                    "cached content",
                    time.time(),
                )
                task_data.setdefault("read_timestamps", {})[key_u] = 100.0

            # Invalidating via lowercase must evict uppercase dedup entry
            file_tools._invalidate_dedup_for_path(str(lower), task_id)
            with file_tools._read_tracker_lock:
                assert file_tools._read_tracker[task_id]["dedup"] == {}

            # Staleness check via lowercase must hit uppercase read_timestamps
            warning = file_tools._check_file_staleness(str(lower), task_id)
            assert warning is not None and "modified" in warning.lower()
        finally:
            with file_tools._read_tracker_lock:
                file_tools._read_tracker.pop(task_id, None)

    def test_patch_parser_mixed_case_add_then_update_on_win32(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(file_state_mod.sys, "platform", "win32")
        monkeypatch.setattr(sys, "platform", "win32")
        patch_text = """\
*** Begin Patch
*** Add File: MixedCase.py
+x = 1
+y = 2
*** Update File: mixedcase.py
@@
 x = 1
-y = 2
+y = 99
*** End Patch"""
        ops, err = parse_v4a_patch(patch_text)
        assert err is None
        ops_adapter = _DirFileOps(tmp_path)
        res = apply_v4a_operations(ops, ops_adapter)
        assert res.success is True, res.error
        assert (tmp_path / "MixedCase.py").read_text(encoding="utf-8") == "x = 1\ny = 99"

    def test_patch_parser_mixed_relative_and_abs_case_alias_on_win32(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(file_state_mod.sys, "platform", "win32")
        monkeypatch.setattr(sys, "platform", "win32")
        abs_lower = tmp_path / "targetfile.py"
        patch_text = (
            "*** Begin Patch\n"
            "*** Add File: TargetFile.py\n"
            "+x = 1\n"
            "+y = 2\n"
            f"*** Update File: {abs_lower}\n"
            "@@\n"
            " x = 1\n"
            "-y = 2\n"
            "+y = 42\n"
            "*** End Patch"
        )
        ops, err = parse_v4a_patch(patch_text)
        assert err is None
        res = apply_v4a_operations(ops, _DirFileOps(tmp_path))
        assert res.success is True, res.error
        assert (tmp_path / "TargetFile.py").read_text(encoding="utf-8") == "x = 1\ny = 42"

    def test_norm_path_key_relative_does_not_prepend_cwd_on_win32(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.chdir(tmp_path)
        monkeypatch.setattr(file_state_mod.sys, "platform", "win32")

        key = file_state_mod._norm_path_key("SubDir/Foo.py")
        assert not os.path.isabs(key)
        assert str(tmp_path).lower() not in key.lower()
        assert key == os.path.normcase(os.path.normpath("SubDir/Foo.py"))

    @pytest.mark.skipif(os.name != "nt", reason="Windows 8.3 path resolution requires nt")
    def test_patch_parser_and_registry_fold_windows_83_short_path_aliases(
        self, tmp_path, monkeypatch
    ):
        import ctypes

        monkeypatch.setattr(file_state_mod.sys, "platform", "win32")
        monkeypatch.setattr(sys, "platform", "win32")

        workspace = tmp_path / "LongDirectoryName"
        workspace.mkdir()

        # 1) Probe real Windows 8.3 short path when volume has 8.3 enabled (e.g. ADMINI~1)
        buf = ctypes.create_unicode_buffer(1024)
        n = ctypes.windll.kernel32.GetShortPathNameW(str(workspace), buf, len(buf))
        real_short_dir = buf.value if n else str(workspace)
        if real_short_dir.lower() != str(workspace).lower():
            long_file = workspace / "AppMain.py"
            short_file = os.path.join(real_short_dir, "appmain.py")
            reg = FileStateRegistry()
            assert reg._lock_for(str(long_file)) is reg._lock_for(short_file)

            patch_text = (
                "*** Begin Patch\n"
                "*** Add File: AppMain.py\n"
                "+a = 1\n"
                "+b = 2\n"
                f"*** Update File: {short_file}\n"
                "@@\n"
                " a = 1\n"
                "-b = 2\n"
                "+b = 200\n"
                "*** End Patch"
            )
            ops, err = parse_v4a_patch(patch_text)
            assert err is None
            res = apply_v4a_operations(ops, _DirFileOps(workspace))
            assert res.success is True, res.error
            assert long_file.read_text(encoding="utf-8") == "a = 1\nb = 200"

        # 2) Deterministic ADMINI~1 vs Administrator folding regardless of volume 8.3 settings
        long_root = workspace / "Users" / "Administrator" / "ProjectRoot"
        long_root.mkdir(parents=True)
        short_root_str = str(workspace / "Users" / "ADMINI~1" / "ProjectRoot")
        long_root_str = str(long_root)

        class _AliasPath:
            def __init__(self, raw: str):
                self._raw = str(raw)

            def resolve(self, strict: bool = False):
                resolved = self._raw
                if "admini~1" in resolved.lower():
                    idx = resolved.lower().index("admini~1")
                    resolved = (
                        resolved[:idx]
                        + "Administrator"
                        + resolved[idx + len("ADMINI~1") :]
                    )
                return Path(resolved).resolve(strict=strict)

        monkeypatch.setattr(file_state_mod, "Path", _AliasPath)

        class _AliasDirFileOps(_DirFileOps):
            def _resolve(self, path: str) -> Path:
                raw = str(path)
                if "admini~1" in raw.lower():
                    idx = raw.lower().index("admini~1")
                    raw = raw[:idx] + "Administrator" + raw[idx + len("ADMINI~1") :]
                p = Path(raw)
                return p if p.is_absolute() else (self.root / p)

        short_target = os.path.join(short_root_str, "config.py")
        long_target = os.path.join(long_root_str, "Config.py")

        reg = FileStateRegistry()
        assert file_state_mod._norm_path_key(short_target) == file_state_mod._norm_path_key(
            long_target
        )
        assert reg._lock_for(short_target) is reg._lock_for(long_target)

        patch_text = (
            "*** Begin Patch\n"
            "*** Add File: Config.py\n"
            "+mode = 'init'\n"
            "+count = 1\n"
            f"*** Update File: {short_target}\n"
            "@@\n"
            " mode = 'init'\n"
            "-count = 1\n"
            "+count = 2\n"
            "*** End Patch"
        )
        ops, err = parse_v4a_patch(patch_text)
        assert err is None
        res = apply_v4a_operations(ops, _AliasDirFileOps(long_root))
        assert res.success is True, res.error
        assert (long_root / "Config.py").read_text(encoding="utf-8") == (
            "mode = 'init'\ncount = 2"
        )


# ---------------------------------------------------------------------------
# TMA-02: V4A overlay (ADD->UPDATE, DELETE->ADD->UPDATE, noop hunk, context_hint)
# ---------------------------------------------------------------------------


class TestTMA02V4AOverlayAndContextHint:
    def test_add_then_update_and_delete_add_update_and_noop_hunk(self, tmp_path):
        (tmp_path / "recreated.py").write_text("old_dead = 1\n", encoding="utf-8")

        patch_text = """\
*** Begin Patch
*** Add File: brand_new.py
+def greet():
+    return "old"
*** Update File: brand_new.py
@@ def greet(): @@
 def greet():
-    return "old"
+    return "new"
@@ noop_anchor @@
 def greet():
     return "new"
*** Delete File: recreated.py
*** Add File: recreated.py
+fresh = 1
*** Update File: recreated.py
@@
-fresh = 1
+fresh = 2
*** End Patch"""
        ops, err = parse_v4a_patch(patch_text)
        assert err is None
        res = apply_v4a_operations(ops, _DirFileOps(tmp_path))
        assert res.success is True, res.error
        assert (tmp_path / "brand_new.py").read_text(encoding="utf-8") == (
            'def greet():\n    return "new"'
        )
        assert (tmp_path / "recreated.py").read_text(encoding="utf-8") == "fresh = 2"

    def test_context_hint_disambiguates_distant_duplicate_blocks(self, tmp_path):
        filler = "\n".join(f"# pad line {i} " + ("x" * 20) for i in range(30))
        content = (
            "def first_fn():\n"
            "    value = 1\n"
            "    return value\n\n"
            f"{filler}\n\n"
            "def second_fn():\n"
            "    value = 1\n"
            "    return value\n"
        )
        target = tmp_path / "dups.py"
        target.write_text(content, encoding="utf-8")

        patch_text = """\
*** Begin Patch
*** Update File: dups.py
@@ def second_fn(): @@
-    value = 1
+    value = 42
     return value
*** End Patch"""
        ops, err = parse_v4a_patch(patch_text)
        assert err is None
        res = apply_v4a_operations(ops, _DirFileOps(tmp_path))
        assert res.success is True, res.error
        updated = target.read_text(encoding="utf-8")
        assert "def first_fn():\n    value = 1" in updated
        assert "def second_fn():\n    value = 42" in updated


# ---------------------------------------------------------------------------
# TMA-05: execute_code _rpc_server_loop stdio refcount & _get_or_create_env
# ---------------------------------------------------------------------------


class TestTMA05ExecuteCodeStdioAndEnv:
    def test_concurrent_rpc_server_loop_preserves_global_stdout_stderr(self, monkeypatch):
        import model_tools
        from tools import code_execution_tool as cet

        orig_out, orig_err = sys.stdout, sys.stderr
        entered = threading.Barrier(2)

        def slow_handle(tool_name, tool_args, task_id="default"):
            entered.wait(timeout=5.0)
            time.sleep(0.05)
            return json.dumps({"ok": True, "tool": tool_name})

        monkeypatch.setattr(model_tools, "handle_function_call", slow_handle)

        def run_rpc_once(idx: int):
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.bind(("127.0.0.1", 0))
            srv.listen(1)
            port = srv.getsockname()[1]
            stop_evt = threading.Event()
            log: list = []
            counter = [0]

            t = threading.Thread(
                target=cet._rpc_server_loop,
                args=(srv, f"task-{idx}", log, counter, 5, frozenset({"terminal"}), stop_evt, "tok"),
            )
            t.start()
            with socket.create_connection(("127.0.0.1", port), timeout=5.0) as cli:
                req = json.dumps({"token": "tok", "tool": "terminal", "args": {"i": idx}})
                cli.sendall((req + "\n").encode("utf-8"))
                data = cli.recv(4096).decode("utf-8")
                assert '"ok": true' in data.lower()
            stop_evt.set()
            t.join(timeout=5.0)
            srv.close()

        t1 = threading.Thread(target=run_rpc_once, args=(1,))
        t2 = threading.Thread(target=run_rpc_once, args=(2,))
        t1.start()
        t2.start()
        t1.join(timeout=10.0)
        t2.join(timeout=10.0)

        assert sys.stdout is orig_out
        assert sys.stderr is orig_err
        assert not sys.stdout.closed
        assert not sys.stderr.closed
        sys.stdout.write("")
        sys.stderr.write("")

    def test_get_or_create_env_forwards_docker_flags_and_filters_windows_cwd(
        self, monkeypatch
    ):
        from tools import code_execution_tool as cet
        from tools import terminal_tool as tt

        captured: dict = {}
        fake_env = object()

        monkeypatch.setattr(tt, "_active_environments", {})
        monkeypatch.setattr(tt, "_last_activity", {})

        monkeypatch.setattr(
            tt,
            "_get_env_config",
            lambda: {
                "env_type": "docker",
                "docker_image": "python:3.11",
                "singularity_image": "",
                "modal_image": "",
                "daytona_image": "",
                "cwd": "/workspace",
                "timeout": 30,
                "container_cpu": 1,
                "container_memory": 5120,
                "container_disk": 51200,
                "container_persistent": True,
                "vercel_runtime": "",
                "docker_volumes": [],
                "docker_run_as_host_user": False,
                "docker_network": True,
                "docker_mount_cwd_to_workspace": True,
                "docker_forward_env": ["MY_ENV_VAR"],
                "host_cwd": r"C:\Users\Alice\proj",
            },
        )
        monkeypatch.setattr(
            tt, "resolve_task_overrides", lambda _tid: {"cwd": r"C:\Users\Alice\proj"}
        )

        def fake_create_env(**kwargs):
            captured.update(kwargs)
            return fake_env

        monkeypatch.setattr(tt, "_create_environment", fake_create_env)

        tid = "tma05-docker-task"
        try:
            env, env_type = cet._get_or_create_env(tid)
            assert env is fake_env
            assert env_type == "docker"
            cc = captured["container_config"]
            assert cc["docker_mount_cwd_to_workspace"] is True
            assert cc["docker_forward_env"] == ["MY_ENV_VAR"]
            # Windows host drive cwd override must be ignored in favor of container cwd
            assert captured["cwd"] == "/workspace"
        finally:
            with tt._env_lock:
                tt._active_environments.pop(tt._resolve_container_task_id(tid), None)
                tt._last_activity.pop(tt._resolve_container_task_id(tid), None)

    def test_concurrent_rpc_poll_loop_preserves_global_stdout_stderr(self, monkeypatch):
        import model_tools
        from tools import code_execution_tool as cet

        orig_out, orig_err = sys.stdout, sys.stderr
        entered = threading.Barrier(2)

        def slow_handle(tool_name, tool_args, task_id="default"):
            entered.wait(timeout=5.0)
            time.sleep(0.05)
            return json.dumps({"ok": True, "tool": tool_name})

        monkeypatch.setattr(model_tools, "handle_function_call", slow_handle)

        def run_poll_once(idx: int):
            stop_evt = threading.Event()
            log: list = []
            counter = [0]
            served = False

            class FakeEnv:
                def execute(self, command, cwd="/", timeout=10):
                    nonlocal served
                    if command.startswith("ls -1 "):
                        if not served:
                            return {"output": f"/rpc_{idx}/req_001.json\n"}
                        stop_evt.set()
                        return {"output": ""}
                    if command.startswith("cat "):
                        served = True
                        return {
                            "output": json.dumps(
                                {"token": "tok", "tool": "terminal", "args": {"i": idx}}
                            )
                        }
                    return {"output": ""}

            cet._rpc_poll_loop(
                FakeEnv(),
                f"/rpc_{idx}",
                f"poll-task-{idx}",
                log,
                counter,
                5,
                frozenset({"terminal"}),
                stop_evt,
                "tok",
            )
            assert counter[0] == 1

        t1 = threading.Thread(target=run_poll_once, args=(1,))
        t2 = threading.Thread(target=run_poll_once, args=(2,))
        t1.start()
        t2.start()
        t1.join(timeout=10.0)
        t2.join(timeout=10.0)

        assert sys.stdout is orig_out
        assert sys.stderr is orig_err
        assert not sys.stdout.closed
        assert not sys.stderr.closed
        sys.stdout.write("")
        sys.stderr.write("")


# ---------------------------------------------------------------------------
# TMA-06: ProcessRegistry raw LF stdin write & fallback for mock stdin
# ---------------------------------------------------------------------------


class TestTMA06ProcessRegistryStdinAndShell:
    def test_write_and_submit_stdin_avoid_crlf_and_support_mock_without_buffer(
        self, tmp_path
    ):
        from tools.process_registry import ProcessRegistry, ProcessSession

        reg = ProcessRegistry()

        # 1. Real TextIOWrapper-like pipe backed by BytesIO (simulating Windows text mode)
        import io

        raw_buf = io.BytesIO()
        text_pipe = io.TextIOWrapper(raw_buf, encoding="utf-8", newline="\r\n")
        fake_proc = SimpleNamespace(stdin=text_pipe, poll=lambda: None)
        sess = ProcessSession(
            id="s-buf",
            command="cat",
            cwd=str(tmp_path),
            process=fake_proc,
        )
        reg._running[sess.id] = sess

        r1 = reg.write_stdin("s-buf", "hello\nworld\n")
        assert r1["status"] == "ok"
        r2 = reg.submit_stdin("s-buf", "done")
        assert r2["status"] == "ok"
        assert raw_buf.getvalue() == b"hello\nworld\ndone\n"

        # 2. Mock stdin without .buffer attribute
        mock_stdin = StringIO()
        sess2 = ProcessSession(
            id="s-nobuf",
            command="cat",
            cwd=str(tmp_path),
            process=SimpleNamespace(stdin=mock_stdin, poll=lambda: None),
        )
        reg._running[sess2.id] = sess2
        r3 = reg.write_stdin("s-nobuf", "line1\n")
        assert r3["status"] == "ok"
        assert mock_stdin.getvalue() == "line1\n"

    @pytest.mark.skipif(sys.platform != "win32", reason="Windows binary stdin subprocess check")
    def test_spawn_local_preserves_lf_on_windows_pipe(self, tmp_path):
        from tools.process_registry import ProcessRegistry, _find_shell

        shell = _find_shell()
        if not shell or not os.path.exists(shell):
            pytest.skip("Git Bash / shell unavailable for live spawn_local check")

        reg = ProcessRegistry()
        cmd = f'"{sys.executable}" -c "import sys; print(repr(sys.stdin.buffer.read()))"'
        sess = reg.spawn_local(cmd, cwd=str(tmp_path), pipe_stdin=True, use_pty=False)
        try:
            reg.write_stdin(sess.id, "hello\nworld\n")
            if sess.process and sess.process.stdin:
                sess.process.stdin.close()
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline and sess.id in reg._running:
                time.sleep(0.05)
            out = sess.output_buffer
            assert "b'hello\\nworld\\n'" in out, f"unexpected CRLF or output: {out!r}"
        finally:
            reg.kill_process(sess.id)

    def test_login_shell_usable_falls_back_on_win32_and_build_spawn_env_injects_vars(
        self, tmp_path, monkeypatch
    ):
        import subprocess
        from tools import process_registry as pr_mod

        monkeypatch.setattr(pr_mod, "_IS_WINDOWS", True)
        pr_mod._WIN_LOGIN_SHELL_CACHE.clear()

        # Login probe (-l -c true) fails while non-login probe (-c true) succeeds -> False
        fake_shell_path = tmp_path / "bash.exe"
        fake_shell_path.write_text("", encoding="utf-8")
        fake_shell = str(fake_shell_path)
        monkeypatch.setattr(
            pr_mod.subprocess,
            "run",
            MagicMock(
                side_effect=[
                    SimpleNamespace(returncode=1),
                    SimpleNamespace(returncode=0),
                ]
            ),
        )
        assert pr_mod._login_shell_usable(fake_shell) is False

        # _build_spawn_env injects env_vars via _make_run_env and sets PYTHONUNBUFFERED
        monkeypatch.setattr(
            pr_mod,
            "_make_run_env",
            lambda extra: {"BASE_ENV": "1", **(extra or {})},
        )
        built = pr_mod._build_spawn_env({"CUSTOM_VAR": "val42"})
        assert built["BASE_ENV"] == "1"
        assert built["CUSTOM_VAR"] == "val42"
        assert built["PYTHONUNBUFFERED"] == "1"

        # spawn_local chooses "-c" rather than "-lic" when _login_shell_usable is False
        seen_cmds: list[list[str]] = []

        class FakeProc:
            pid = 424242
            returncode = 0
            stdin = None
            stdout = iter([])
            stderr = None

            def poll(self):
                return 0

            def wait(self, timeout=None):
                return 0

        def fake_popen(cmd, **_kwargs):
            seen_cmds.append(list(cmd))
            return FakeProc()

        monkeypatch.setattr(pr_mod, "_find_shell", lambda: fake_shell)
        monkeypatch.setattr(pr_mod, "_login_shell_usable", lambda *_a, **_kw: False)
        monkeypatch.setattr(pr_mod.subprocess, "Popen", fake_popen)
        monkeypatch.setattr(pr_mod, "_win_create_and_assign_job", lambda _pid: None)

        reg = pr_mod.ProcessRegistry()
        reg.spawn_local("echo ok", cwd=str(tmp_path), use_pty=False)
        assert seen_cmds and seen_cmds[0][:2] == [fake_shell, "-c"]
