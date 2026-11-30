"""Regression tests for Windows messaging gateway lifecycle fixes (Item 5).

Covers:
5a. _spawn_detached() stripping Desktop/dashboard env vars (HERMES_DESKTOP,
    HERMES_DESKTOP_*, HERMES_DASHBOARD_SESSION_TOKEN, HERMES_WEB_DIST)
5b. Breaking Windows ParentProcessId link on Desktop auto-start:
    - Skipping secondary pool backends (HERMES_DESKTOP_POOL_SECONDARY=1)
    - Preferring Scheduled Task (`schtasks /Run`) when installed for HERMES_HOME
    - Falling back to detached trampoline (`_spawn_detached(break_parent=True)`)
5c. Preventing Windows Scheduled Task 999x 1-minute spin loop when a healthy
    gateway is already running for the same HERMES_HOME
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

import hermes_cli.gateway_windows as gateway_windows
import hermes_cli.web_server as web_server


class TestDesktopEnvStripping:
    def test_strip_desktop_env_removes_all_desktop_and_dashboard_vars(self):
        raw = {
            "PATH": r"C:\Windows\System32",
            "HERMES_HOME": r"C:\Users\me\.hermes",
            "HERMES_DESKTOP": "1",
            "HERMES_DESKTOP_POOL_MAX": "3",
            "HERMES_DESKTOP_POOL_SECONDARY": "1",
            "hermes_desktop_cwd": r"C:\repo",
            "HERMES_DASHBOARD_SESSION_TOKEN": "secret-token",
            "HERMES_WEB_DIST": r"C:\app\dist",
            "CUSTOM_USER_VAR": "keep-me",
        }
        cleaned = gateway_windows._strip_desktop_env(raw)
        assert cleaned["PATH"] == r"C:\Windows\System32"
        assert cleaned["HERMES_HOME"] == r"C:\Users\me\.hermes"
        assert cleaned["CUSTOM_USER_VAR"] == "keep-me"
        for forbidden in (
            "HERMES_DESKTOP",
            "HERMES_DESKTOP_POOL_MAX",
            "HERMES_DESKTOP_POOL_SECONDARY",
            "hermes_desktop_cwd",
            "HERMES_DASHBOARD_SESSION_TOKEN",
            "HERMES_WEB_DIST",
        ):
            assert forbidden not in cleaned

    def test_spawn_detached_strips_desktop_env_from_child(self, monkeypatch, tmp_path):
        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(
            gateway_windows,
            "_build_gateway_argv",
            lambda: (
                [sys.executable, "-V"],
                str(tmp_path),
                {"HERMES_HOME": str(tmp_path), "HERMES_GATEWAY_DETACHED": "1"},
            ),
        )
        monkeypatch.setattr("hermes_cli.config.get_hermes_home", lambda: str(tmp_path))
        monkeypatch.setenv("HERMES_DESKTOP", "1")
        monkeypatch.setenv("HERMES_DESKTOP_CHILD_PID", "1234")
        monkeypatch.setenv("HERMES_DASHBOARD_SESSION_TOKEN", "tok-abc")
        monkeypatch.setenv("HERMES_WEB_DIST", str(tmp_path / "dist"))

        captured_env = {}

        class _FakeProc:
            pid = 4242

        def _fake_popen(*_a, **kw):
            captured_env.update(kw.get("env") or {})
            return _FakeProc()

        monkeypatch.setattr(gateway_windows.subprocess, "Popen", _fake_popen)
        pid = gateway_windows._spawn_detached()
        assert pid == 4242
        assert captured_env["HERMES_GATEWAY_DETACHED"] == "1"
        assert "HERMES_DESKTOP" not in captured_env
        assert "HERMES_DESKTOP_CHILD_PID" not in captured_env
        assert "HERMES_DASHBOARD_SESSION_TOKEN" not in captured_env
        assert "HERMES_WEB_DIST" not in captured_env


class TestDesktopAutostartParentBreak:
    def test_skips_autostart_for_secondary_pool_backend(self, monkeypatch, tmp_path):
        monkeypatch.setenv("HERMES_DESKTOP_POOL_SECONDARY", "1")
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        spawned = []
        monkeypatch.setattr(
            gateway_windows,
            "_spawn_detached",
            lambda *a, **kw: spawned.append(True) or 9999,
        )
        assert web_server._maybe_autostart_desktop_gateway() is False
        assert spawned == []

    def test_prefers_scheduled_task_when_installed_for_home(self, monkeypatch, tmp_path):
        import hermes_cli.gateway as gateway_mod
        import hermes_cli.profiles as profiles_mod

        monkeypatch.delenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", raising=False)
        monkeypatch.delenv("HERMES_DESKTOP_POOL_SECONDARY", raising=False)
        monkeypatch.setattr(web_server.sys, "platform", "win32")
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(web_server, "load_config", lambda: {})
        monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda home: False)
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda: [])
        monkeypatch.setattr(web_server, "_load_configured_gateway_platforms", lambda: {"telegram"})

        # Create the Scheduled Task launcher VBS under this HERMES_HOME
        vbs = tmp_path / "gateway-service" / "Hermes_Gateway.vbs"
        vbs.parent.mkdir(parents=True)
        vbs.write_text("' stub\r\n", encoding="utf-8")

        monkeypatch.setattr(gateway_windows, "get_task_name", lambda: "Hermes_Gateway")
        monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: True)

        schtasks_calls = []
        monkeypatch.setattr(
            gateway_windows,
            "_exec_schtasks",
            lambda args: schtasks_calls.append(tuple(args)) or (0, "SUCCESS", ""),
        )
        spawn_calls = []
        monkeypatch.setattr(
            gateway_windows,
            "_spawn_detached",
            lambda *a, **kw: spawn_calls.append(kw) or 8888,
        )

        assert web_server._maybe_autostart_desktop_gateway() is True
        assert schtasks_calls == [("/Run", "/TN", "Hermes_Gateway")]
        assert spawn_calls == []

    def test_falls_back_to_trampoline_spawn_when_task_not_installed(
        self, monkeypatch, tmp_path
    ):
        import hermes_cli.gateway as gateway_mod
        import hermes_cli.profiles as profiles_mod

        monkeypatch.delenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", raising=False)
        monkeypatch.delenv("HERMES_DESKTOP_POOL_SECONDARY", raising=False)
        monkeypatch.setattr(web_server.sys, "platform", "win32")
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(web_server, "load_config", lambda: {})
        monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda home: False)
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda: [])
        monkeypatch.setattr(web_server, "_load_configured_gateway_platforms", lambda: {"telegram"})

        spawn_calls = []
        monkeypatch.setattr(
            gateway_windows,
            "_spawn_detached",
            lambda *a, **kw: spawn_calls.append(kw) or 7777,
        )

        assert web_server._maybe_autostart_desktop_gateway() is True
        assert spawn_calls == [{"break_parent": True}]

    @pytest.mark.skipif(sys.platform != "win32", reason="Windows trampoline test")
    def test_trampoline_breaks_parent_pid_and_strips_desktop_env(self, monkeypatch, tmp_path):
        marker_file = tmp_path / "grandchild_info.txt"
        child_script = (
            "import json, os, pathlib, time; "
            f"pathlib.Path({str(marker_file)!r}).write_text("
            "json.dumps({'pid': os.getpid(), 'ppid': os.getppid(), "
            "'desktop': os.environ.get('HERMES_DESKTOP'), "
            "'token': os.environ.get('HERMES_DASHBOARD_SESSION_TOKEN')}), encoding='utf-8'); "
            "time.sleep(0.2)"
        )

        monkeypatch.setattr(
            gateway_windows,
            "_build_gateway_argv",
            lambda: (
                [sys.executable, "-c", child_script],
                str(tmp_path),
                {"HERMES_HOME": str(tmp_path), "HERMES_GATEWAY_DETACHED": "1"},
            ),
        )
        monkeypatch.setattr("hermes_cli.config.get_hermes_home", lambda: str(tmp_path))
        monkeypatch.setenv("HERMES_DESKTOP", "1")
        monkeypatch.setenv("HERMES_DASHBOARD_SESSION_TOKEN", "secret-leak-check")

        grandchild_pid = gateway_windows._spawn_detached(break_parent=True)
        assert grandchild_pid > 0

        deadline = time.time() + 10.0
        while not marker_file.exists() and time.time() < deadline:
            time.sleep(0.05)
        assert marker_file.exists(), "grandchild did not write marker"

        import json

        info = json.loads(marker_file.read_text(encoding="utf-8"))
        # Under uv/venv shims on Windows, grandchild_pid is the venv launcher
        # shim whose direct child is info["pid"] (or equal when non-shimmed).
        assert grandchild_pid in (info["pid"], info["ppid"])
        # Grandchild's ParentProcessId MUST NOT be our current process!
        assert info["ppid"] != os.getpid()
        assert info["desktop"] is None
        assert info["token"] is None


class TestScheduledTaskAlreadyRunningGuard:
    def test_vbs_includes_already_running_pre_and_post_guards(self, monkeypatch):
        monkeypatch.setattr(
            gateway_windows,
            "_resolve_detached_python",
            lambda exe: (r"C:\venv\Scripts\python.exe", Path(r"C:\venv"), []),
        )
        content = gateway_windows._build_gateway_vbs_script(
            r"C:\venv\Scripts\python.exe",
            r"C:\Hermes",
            r"C:\Hermes",
            "",
        )
        assert "Function IsGatewayAlreadyRunning()" in content
        assert "If IsGatewayAlreadyRunning() Then" in content
        assert "WScript.Quit 0" in content
        assert "If IsGatewayAlreadyRunning() Then rc = 0" in content
        assert "gateway.status" in content
        assert "get_running_pid" in content

    @pytest.mark.skipif(
        sys.platform != "win32" or shutil.which("wscript.exe") is None,
        reason="Real wscript.exe check requires Windows",
    )
    def test_vbs_exits_0_when_another_healthy_gateway_is_running(self, monkeypatch, tmp_path):
        monkeypatch.setattr(
            gateway_windows,
            "_resolve_detached_python",
            lambda exe: (sys.executable, Path(sys.executable).parent.parent, []),
        )
        vbs = gateway_windows._build_gateway_vbs_script(
            sys.executable,
            str(tmp_path),
            str(tmp_path),
            "",
        )
        # Simulate a live gateway by creating gateway.pid and swapping probe_code
        # to exit 0 (healthy gateway detected), while main cmd would exit 1.
        (tmp_path / "gateway.pid").write_text('{"pid": 99999}', encoding="utf-8")
        vbs_already_running = vbs.replace(
            "get_running_pid(cleanup_stale=False)",
            "True",
        ).replace(
            "-m hermes_cli.main gateway run",
            '-c ""import sys; sys.exit(1)""',
        )
        script_file = tmp_path / "already_running.vbs"
        script_file.write_text(vbs_already_running, encoding="utf-8", newline="")
        proc = subprocess.run(
            ["wscript.exe", "//B", "//Nologo", str(script_file)],
            timeout=15,
            check=False,
        )
        assert proc.returncode == 0
