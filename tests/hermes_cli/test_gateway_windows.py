"""Tests for hermes_cli.gateway_windows."""

from pathlib import Path

import pytest

import hermes_cli.gateway as gateway
import hermes_cli.gateway_windows as gateway_windows
import hermes_cli.setup as setup




def test_schtasks_encoding_falls_back_to_utf8(monkeypatch):
    """A broken/empty locale must not leave us without a decoder (issue #38172)."""

    monkeypatch.setattr(gateway_windows.locale, "getpreferredencoding", lambda *a, **k: "")
    assert gateway_windows._schtasks_encoding() == "utf-8"

    def _boom(*args, **kwargs):
        raise RuntimeError("locale exploded")

    monkeypatch.setattr(gateway_windows.locale, "getpreferredencoding", _boom)
    assert gateway_windows._schtasks_encoding() == "utf-8"




def test_build_gateway_argv_keeps_venv_console_python_for_uv_venv(monkeypatch, tmp_path):
    """No pythonw / base-interpreter detour: the venv console python.exe is
    launched hidden (CREATE_NO_WINDOW) so descendants inherit its hidden
    console instead of flashing their own (#54220/#56747)."""

    project = tmp_path / "project"
    scripts = project / "venv" / "Scripts"
    site_packages = project / "venv" / "Lib" / "site-packages"
    hermes_home = tmp_path / "hermes-home"
    base = tmp_path / "uv" / "python" / "cpython-3.11-windows-x86_64-none"
    scripts.mkdir(parents=True)
    site_packages.mkdir(parents=True)
    hermes_home.mkdir()
    base.mkdir(parents=True)

    venv_python = scripts / "python.exe"
    venv_pythonw = scripts / "pythonw.exe"
    base_pythonw = base / "pythonw.exe"
    for exe in (venv_python, venv_pythonw, base_pythonw):
        exe.write_text("", encoding="utf-8")
    (project / "venv" / "pyvenv.cfg").write_text(
        f"home = {base}\nimplementation = CPython\nuv = 0.11.14\nversion_info = 3.11.15\n",
        encoding="utf-8",
    )

    import hermes_cli.gateway as gateway

    monkeypatch.setattr(gateway_windows.sys, "platform", "win32")
    monkeypatch.setattr(gateway, "PROJECT_ROOT", project)
    monkeypatch.setattr(gateway, "get_python_path", lambda: str(venv_python))
    monkeypatch.setattr(gateway, "_profile_arg", lambda hermes_home: "")
    monkeypatch.setattr("hermes_cli.config.get_hermes_home", lambda: str(hermes_home))

    argv, cwd, env_overlay = gateway_windows._build_gateway_argv()

    assert argv[:3] == [str(venv_python), "-m", "hermes_cli.main"]
    assert cwd == str(hermes_home.resolve())
    assert env_overlay["VIRTUAL_ENV"] == str(project / "venv")
    assert str(project) in env_overlay["PYTHONPATH"].split(gateway_windows.os.pathsep)


class TestStableWindowsGatewayWorkingDir:
    def test_stable_gateway_working_dir_uses_hermes_home(self, tmp_path, monkeypatch):
        home = tmp_path / ".hermes"
        home.mkdir()
        monkeypatch.setattr("hermes_cli.config.get_hermes_home", lambda: home)
        assert gateway_windows._stable_gateway_working_dir(tmp_path / "checkout") == str(home.resolve())

    def test_stable_gateway_working_dir_falls_back_to_project_root(self, tmp_path, monkeypatch):
        missing = tmp_path / "missing" / ".hermes"
        project = tmp_path / "checkout"
        monkeypatch.setattr("hermes_cli.config.get_hermes_home", lambda: missing)
        assert gateway_windows._stable_gateway_working_dir(project) == str(project)




def _arrange_startup_fallback(monkeypatch, tmp_path, running_pids):
    script_path = tmp_path / "Hermes_Gateway_alice.cmd"
    startup_entry = tmp_path / "Startup" / "Hermes_Gateway_alice.cmd"
    calls = []

    monkeypatch.setattr(gateway_windows, "_prompt_install_choices", lambda *args, **kwargs: (False, True))
    monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
    monkeypatch.setattr(gateway_windows, "get_task_name", lambda: "Hermes_Gateway_alice")
    monkeypatch.setattr(gateway_windows, "_write_task_script", lambda: script_path)
    monkeypatch.setattr(
        gateway_windows,
        "_install_scheduled_task",
        lambda task_name, script_path: (
            False,
            "schtasks /Create failed (code 1): ERROR: Access is denied.",
        ),
    )
    monkeypatch.setattr(gateway_windows, "_should_fall_back", lambda code, detail: True)
    monkeypatch.setattr(gateway_windows, "_is_running_as_admin", lambda: True)
    monkeypatch.setattr(
        gateway_windows,
        "_launch_elevated_install",
        lambda force=False, start_now=None, start_on_login=None: calls.append(("elevate", force, start_now, start_on_login)) or True,
    )

    def fake_install_startup_entry(path: Path) -> Path:
        calls.append(("install_startup", path))
        return startup_entry

    monkeypatch.setattr(gateway_windows, "_install_startup_entry", fake_install_startup_entry)
    monkeypatch.setattr(gateway_windows, "_spawn_detached", lambda path: calls.append(("spawn", path)) or 12345)
    monkeypatch.setattr(gateway_windows, "_report_gateway_start", lambda via: calls.append(("report_start", via)))
    monkeypatch.setattr(gateway_windows, "_print_next_steps", lambda: calls.append(("next_steps", None)))
    monkeypatch.setattr(gateway, "find_gateway_pids", lambda: running_pids)
    monkeypatch.setattr(gateway, "_profile_arg", lambda: "--profile alice")
    return script_path, calls




def test_elevated_gateway_command_uses_hidden_console_python(monkeypatch):
    """UAC handoff launches console python with SW_HIDE — a single hidden
    console, not console-less pythonw (#54220/#56747), and no visible
    elevated cmd.exe window left open."""
    calls = []

    class FakeShell32:
        def ShellExecuteW(self, hwnd, verb, executable, params, cwd, show):
            calls.append((hwnd, verb, executable, params, cwd, show))
            return 33

    class FakeWindll:
        shell32 = FakeShell32()

    monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
    monkeypatch.setattr(gateway_windows, "_current_profile_cli_args", lambda: ["--profile", "alice"])
    monkeypatch.setattr(gateway_windows.sys, "executable", r"C:\Hermes\venv\Scripts\python.exe")
    monkeypatch.setattr(gateway_windows.ctypes, "windll", FakeWindll(), raising=False)

    assert gateway_windows._launch_elevated_gateway_command("install", ["--start-now", "--elevated-handoff"])

    assert len(calls) == 1
    _hwnd, verb, executable, params, cwd, show = calls[0]
    assert verb == "runas"
    assert executable == r"C:\Hermes\venv\Scripts\python.exe"
    assert "--profile alice gateway install --start-now --elevated-handoff" in params
    assert show == 0
    assert cwd


def test_install_scheduled_task_recreates_instead_of_change(monkeypatch, tmp_path):
    """Install must delete+create so stale minute-repeat task settings are not preserved."""
    calls = []
    script_path = tmp_path / "Hermes_Gateway_alice.cmd"
    xml_seen = {}

    monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
    monkeypatch.setattr(gateway_windows, "_resolve_task_user", lambda: r"DOMAIN\\alice")

    def fake_schtasks(args):
        calls.append(tuple(args))
        if args[0] == "/Delete":
            return (0, "SUCCESS", "")
        if args[0] == "/Create":
            xml_path = Path(args[args.index("/XML") + 1])
            xml_seen["text"] = xml_path.read_text(encoding="utf-16")
            return (0, "SUCCESS", "")
        raise AssertionError(f"unexpected schtasks args: {args}")

    monkeypatch.setattr(gateway_windows, "_exec_schtasks", fake_schtasks)
    ok, detail = gateway_windows._install_scheduled_task("Hermes_Gateway_alice", script_path)

    assert ok is True
    assert "/Change" not in [arg for call in calls for arg in call]
    assert calls[0][:4] == ("/Delete", "/F", "/TN", "Hermes_Gateway_alice")
    assert calls[1][0] == "/Create"
    assert "/XML" in calls[1]
    assert "/SC" not in calls[1]
    assert "<Delay>PT30S</Delay>" in xml_seen["text"]
    assert "<StartWhenAvailable>true</StartWhenAvailable>" in xml_seen["text"]
    assert "<StopOnIdleEnd>false</StopOnIdleEnd>" in xml_seen["text"]
    assert "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>" in xml_seen["text"]
    assert "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>" in xml_seen["text"]
    assert "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>" in xml_seen["text"]
    assert "<RestartOnFailure>" in xml_seen["text"]
    assert "<Count>999</Count>" in xml_seen["text"]
    # Scheduled Task launches the console-less .vbs via wscript.exe, never cmd.exe
    # (issue #45599 fix A: no console -> no logon CTRL_CLOSE_EVENT / 0xC000013A).
    assert "<Command>wscript.exe</Command>" in xml_seen["text"]
    assert "//B //Nologo" in xml_seen["text"]
    assert "Hermes_Gateway_alice.vbs" in xml_seen["text"]
    assert "cmd.exe" not in xml_seen["text"]


def test_gateway_vbs_script_is_console_less(monkeypatch):
    """The .vbs launcher must avoid cmd.exe entirely and Run pythonw hidden
    (issue #45599 fix A: no console -> no logon CTRL_CLOSE_EVENT / 0xC000013A)."""
    monkeypatch.setattr(
        gateway_windows,
        "_resolve_detached_python",
        lambda exe: (r"C:\venv\Scripts\pythonw.exe", Path(r"C:\venv"), []),
    )
    content = gateway_windows._build_gateway_vbs_script(
        r"C:\venv\Scripts\python.exe",
        r"C:\Hermes",
        r"C:\Hermes",
        "--profile work",
    )
    assert "cmd.exe" not in content.lower()
    assert 'CreateObject("WScript.Shell")' in content
    assert "pythonw.exe" in content
    assert "hermes_cli.main" in content
    assert "gateway run" in content
    assert ", 0, False" in content  # hidden window, detached/async
    for var in ("HERMES_HOME", "PYTHONIOENCODING", "HERMES_GATEWAY_DETACHED", "VIRTUAL_ENV", "PYTHONPATH"):
        assert var in content
    assert "--profile" in content and "work" in content
    assert content.endswith("\r\n")














# ---------------------------------------------------------------------------
# stop() drain semantics — issue #33778
#
# Background: on Windows, asyncio.add_signal_handler raises NotImplementedError,
# so the gateway's SIGTERM handler (which drains in-flight agents and writes
# resume_pending=True) never fires when `hermes gateway stop` kills the
# process. The fix: stop() writes the planned_stop_marker first, waits for
# the gateway's marker-watcher thread to drain + exit cleanly, then escalates
# to taskkill if drain times out.
# ---------------------------------------------------------------------------


def test_spawn_detached_rotates_oversized_gateway_stdio_log(monkeypatch, tmp_path):
    """gateway-stdio.log exceeding max_bytes rotates (.1 -> .2 -> .3) before spawn."""
    logs_dir = tmp_path / "logs"
    logs_dir.mkdir(parents=True)
    stray_log = logs_dir / "gateway-stdio.log"
    stray_log.write_bytes(b"X" * 2048)
    (logs_dir / "gateway-stdio.log.1").write_bytes(b"old-1")
    (logs_dir / "gateway-stdio.log.2").write_bytes(b"old-2")

    monkeypatch.setattr(gateway_windows, "_GATEWAY_STDIO_MAX_BYTES", 1024)
    monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
    monkeypatch.setattr(
        gateway_windows,
        "_build_gateway_argv",
        lambda: ([gateway_windows.sys.executable, "-V"], str(tmp_path), {}),
    )
    monkeypatch.setattr("hermes_cli.config.get_hermes_home", lambda: str(tmp_path))

    class FakeProc:
        pid = 98765

    monkeypatch.setattr(gateway_windows.subprocess, "Popen", lambda *a, **kw: FakeProc())

    pid = gateway_windows._spawn_detached()
    assert pid == 98765
    assert (logs_dir / "gateway-stdio.log.1").read_bytes() == b"X" * 2048
    assert (logs_dir / "gateway-stdio.log.2").read_bytes() == b"old-1"
    assert (logs_dir / "gateway-stdio.log.3").read_bytes() == b"old-2"
    assert stray_log.exists()
    assert stray_log.stat().st_size == 0


def test_spawn_detached_continues_when_rotation_locked(monkeypatch, tmp_path):
    """Sharing violation (WinError 32) during log rotation must not abort spawn."""
    logs_dir = tmp_path / "logs"
    logs_dir.mkdir(parents=True)
    stray_log = logs_dir / "gateway-stdio.log"
    stray_log.write_bytes(b"Y" * 2048)

    monkeypatch.setattr(gateway_windows, "_GATEWAY_STDIO_MAX_BYTES", 1024)
    monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
    monkeypatch.setattr(
        gateway_windows,
        "_build_gateway_argv",
        lambda: ([gateway_windows.sys.executable, "-V"], str(tmp_path), {}),
    )
    monkeypatch.setattr("hermes_cli.config.get_hermes_home", lambda: str(tmp_path))
    monkeypatch.setattr(
        gateway_windows.os,
        "replace",
        lambda *a, **kw: (_ for _ in ()).throw(PermissionError(13, "locked")),
    )

    class FakeProc:
        pid = 54321

    monkeypatch.setattr(gateway_windows.subprocess, "Popen", lambda *a, **kw: FakeProc())

    pid = gateway_windows._spawn_detached()
    assert pid == 54321


class TestWindowsNoLoginRestartAndSingleSpawn:
    """Regressions for H-03 (no-start-on-login restart) and H-11 (double spawn on first start)."""

    def test_h03_restart_preserves_detached_no_start_on_login_mode(self, monkeypatch):
        """A gateway started via `install --start-now --no-start-on-login`
        must restart in detached background via `hermes gateway restart`
        without failing out of start() or falling back to foreground."""
        from types import SimpleNamespace

        state = {"running_pids": [], "spawns": [], "stops": 0, "next_pid": 1001}

        def fake_spawn_detached(*, break_parent: bool = False) -> int:
            pid = state["next_pid"]
            state["next_pid"] += 1
            state["spawns"].append(pid)
            state["running_pids"] = [pid]
            return pid

        def fake_stop() -> None:
            state["stops"] += 1
            state["running_pids"] = []

        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: False)
        monkeypatch.setattr(gateway_windows, "is_startup_entry_installed", lambda: False)
        monkeypatch.setattr(gateway_windows, "_gateway_pids", lambda: list(state["running_pids"]))
        monkeypatch.setattr(gateway_windows, "_spawn_detached", fake_spawn_detached)
        monkeypatch.setattr(gateway_windows, "_wait_for_gateway_ready", lambda timeout_s=6.0, interval_s=0.4: list(state["running_pids"]))
        monkeypatch.setattr(gateway_windows, "_wait_for_gateway_absent", lambda timeout_s=30.0, interval_s=0.5: not state["running_pids"])
        monkeypatch.setattr(gateway_windows, "stop", fake_stop)
        monkeypatch.setattr(gateway_windows.time, "sleep", lambda _s: None)

        prompts = []
        monkeypatch.setattr(setup, "prompt_yes_no", lambda msg, default=True: prompts.append(msg) or False)

        # 1. Start initially via --start-now --no-start-on-login
        gateway_windows.install(start_now=True, start_on_login=False)
        assert state["spawns"] == [1001]
        assert state["running_pids"] == [1001]

        # 2. Restart through gateway_command("restart") on Windows
        monkeypatch.setattr(gateway, "supports_systemd_services", lambda: False)
        monkeypatch.setattr(gateway, "is_macos", lambda: False)
        monkeypatch.setattr(gateway, "is_windows", lambda: True)
        monkeypatch.setattr(gateway, "_dispatch_via_service_manager_if_s6", lambda action: False)
        fg_calls = []
        monkeypatch.setattr(gateway, "run_gateway", lambda **kw: fg_calls.append(kw))

        gateway.gateway_command(SimpleNamespace(gateway_command="restart", system=False, all=False))

        assert state["stops"] == 1
        assert state["spawns"] == [1001, 1002]
        assert state["running_pids"] == [1002]
        assert fg_calls == [], "restart must NOT fall back to foreground run_gateway()"
        assert prompts == [], "restart of no-start-on-login gateway should not prompt to install login item"

    def test_h03_restart_all_windows_no_start_on_login_relaunches_detached(self, monkeypatch):
        """`hermes gateway restart --all` on Windows without a login startup
        item must relaunch the detached background gateway."""
        from types import SimpleNamespace

        state = {"running_pids": [2001], "spawns": []}

        def fake_kill_all(*, force=False, exclude_pids=None, all_profiles=False):
            assert all_profiles is True
            killed = len(state["running_pids"])
            state["running_pids"] = []
            return killed

        def fake_spawn_detached(*, break_parent: bool = False) -> int:
            state["spawns"].append(2002)
            state["running_pids"] = [2002]
            return 2002

        monkeypatch.setattr(gateway, "supports_systemd_services", lambda: False)
        monkeypatch.setattr(gateway, "is_macos", lambda: False)
        monkeypatch.setattr(gateway, "is_windows", lambda: True)
        monkeypatch.setattr(gateway, "_dispatch_all_via_service_manager_if_s6", lambda action: False)
        monkeypatch.setattr(gateway, "kill_gateway_processes", fake_kill_all)
        monkeypatch.setattr(gateway, "_wait_for_gateway_exit", lambda timeout=10.0, force_after=5.0: True)
        fg_calls = []
        monkeypatch.setattr(gateway, "run_gateway", lambda **kw: fg_calls.append(kw))

        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: False)
        monkeypatch.setattr(gateway_windows, "is_startup_entry_installed", lambda: False)
        monkeypatch.setattr(gateway_windows, "_gateway_pids", lambda: list(state["running_pids"]))
        monkeypatch.setattr(gateway_windows, "_spawn_detached", fake_spawn_detached)
        monkeypatch.setattr(gateway_windows, "_wait_for_gateway_ready", lambda timeout_s=6.0, interval_s=0.4: list(state["running_pids"]))

        prompts = []
        monkeypatch.setattr(setup, "prompt_yes_no", lambda msg, default=True: prompts.append(msg) or False)

        gateway.gateway_command(SimpleNamespace(gateway_command="restart", system=False, all=True))

        assert state["spawns"] == [2002]
        assert state["running_pids"] == [2002]
        assert fg_calls == []
        assert prompts == []

    def test_h03_start_declining_login_install_still_spawns_detached(self, monkeypatch):
        """Declining the login auto-start install prompt during `gateway start`
        should still start the gateway in detached background."""
        spawns = []
        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: False)
        monkeypatch.setattr(gateway_windows, "is_startup_entry_installed", lambda: False)
        monkeypatch.setattr(gateway_windows, "_gateway_pids", lambda: [])
        monkeypatch.setattr(gateway_windows, "_spawn_detached", lambda *, break_parent=False: spawns.append(3001) or 3001)
        monkeypatch.setattr(gateway_windows, "_wait_for_gateway_ready", lambda timeout_s=6.0, interval_s=0.4: [3001])
        monkeypatch.setattr(setup, "prompt_yes_no", lambda msg, default=True: False)

        gateway_windows.start()
        assert spawns == [3001]

    def test_h11_first_start_accepting_install_and_start_now_spawns_only_once(self, monkeypatch, tmp_path):
        """First `hermes gateway start` when not installed and user accepts
        installing + starting now must request only ONE detached spawn."""
        registered = {"task": False}
        spawns = []
        script_path = tmp_path / "Hermes_Gateway.cmd"

        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: registered["task"])
        monkeypatch.setattr(gateway_windows, "is_startup_entry_installed", lambda: False)
        # Keep _gateway_pids() empty to reproduce the startup race where the
        # freshly spawned process has not yet written gateway.pid.
        monkeypatch.setattr(gateway_windows, "_gateway_pids", lambda: [])
        monkeypatch.setattr(gateway_windows, "get_task_name", lambda: "Hermes_Gateway")
        monkeypatch.setattr(gateway_windows, "_write_task_script", lambda: script_path)
        monkeypatch.setattr(gateway_windows, "_is_running_as_admin", lambda: True)
        monkeypatch.setattr(gateway_windows, "_prompt_install_choices", lambda sn=None, sol=None: (True, True))

        def fake_install_task(task_name, path):
            registered["task"] = True
            return True, f"Registered Scheduled Task {task_name!r}"

        monkeypatch.setattr(gateway_windows, "_install_scheduled_task", fake_install_task)
        monkeypatch.setattr(gateway_windows, "_spawn_detached", lambda *, break_parent=False: spawns.append(4001) or 4001)
        monkeypatch.setattr(gateway_windows, "_report_gateway_start", lambda via: None)
        monkeypatch.setattr(gateway_windows, "_print_next_steps", lambda: None)
        monkeypatch.setattr(setup, "prompt_yes_no", lambda msg, default=True: True)

        gateway_windows.start()

        assert registered["task"] is True
        assert len(spawns) == 1, f"expected exactly 1 detached spawn, got {len(spawns)}"

    def test_h11_first_start_startup_fallback_spawns_only_once(self, monkeypatch, tmp_path):
        """First `hermes gateway start` falling back to Startup folder with
        start_now=True must also spawn only ONE detached process."""
        registered = {"startup": False}
        spawns = []
        script_path = tmp_path / "Hermes_Gateway.cmd"
        startup_entry = tmp_path / "Startup" / "Hermes_Gateway.vbs"

        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: False)
        monkeypatch.setattr(gateway_windows, "is_startup_entry_installed", lambda: registered["startup"])
        monkeypatch.setattr(gateway_windows, "_gateway_pids", lambda: [])
        monkeypatch.setattr(gateway, "find_gateway_pids", lambda: [])
        monkeypatch.setattr(gateway_windows, "get_task_name", lambda: "Hermes_Gateway")
        monkeypatch.setattr(gateway_windows, "_write_task_script", lambda: script_path)
        monkeypatch.setattr(gateway_windows, "_is_running_as_admin", lambda: False)
        monkeypatch.setattr(gateway_windows, "_prompt_install_choices", lambda sn=None, sol=None: (True, True))

        def fake_install_startup(path):
            registered["startup"] = True
            return startup_entry

        monkeypatch.setattr(gateway_windows, "_install_startup_entry", fake_install_startup)
        monkeypatch.setattr(gateway_windows, "_spawn_detached", lambda *, break_parent=False: spawns.append(5001) or 5001)
        monkeypatch.setattr(gateway_windows, "_report_gateway_start", lambda via: None)
        monkeypatch.setattr(gateway_windows, "_print_next_steps", lambda: None)

        # First prompt ("Install it now...") -> True; second prompt ("Open the UAC prompt now?") -> False
        answers = iter([True, False])
        monkeypatch.setattr(setup, "prompt_yes_no", lambda msg, default=True: next(answers))

        gateway_windows.start()

        assert registered["startup"] is True
        assert len(spawns) == 1, f"expected exactly 1 detached spawn, got {len(spawns)}"











