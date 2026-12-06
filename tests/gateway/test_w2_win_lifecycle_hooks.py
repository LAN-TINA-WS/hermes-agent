"""Regression tests for Windows gateway lifecycle, profile matching, and hooks.

Covers:
1. #210 #2 (P1): Exact tokenized profile matching in
   ``gateway.status._command_line_belongs_to_profile`` and
   ``hermes_cli.gateway._scan_gateway_pids`` (preventing prefix collisions such
   as ``work`` vs ``work2`` and handling ``--profile=X`` / ``-p=X`` /
   quoted ``HERMES_HOME=`` paths).
2. #210 #3 (P1 Perf): ``hermes_cli.gateway._scan_gateway_pids`` preferring
   ``psutil.process_iter(["pid", "cmdline"])`` on Windows (gracefully catching
   ``NoSuchProcess``/``AccessDenied``/``ZombieProcess``) with ``wmic`` /
   PowerShell CIM kept solely as ``ImportError`` fallback.
3. #210 #14d (P2): Locale-independent Windows Scheduled Task checks in
   ``hermes_cli.gateway_windows`` (PowerShell ``Get-ScheduledTask``, positional
   CSV fallback, Win32 ``FormatError`` + multilingual error detection).
4. #208 #14 (P2): Dynamic ``get_hermes_home() / "hooks"`` resolution in
   ``gateway.hooks`` (preserving ``HOOKS_DIR`` monkeypatch compatibility) and
   ``asyncio.to_thread`` offloading of synchronous handlers in ``emit()`` and
   ``emit_collect()``.
"""

from __future__ import annotations

import asyncio
import builtins
import json
import sys
import threading
import time
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

import pytest

import gateway.hooks as hooks_mod
import gateway.status as status_mod
import hermes_cli.cron as cron_mod
import hermes_cli.gateway as gateway_mod
import hermes_cli.gateway_windows as gateway_windows
from hermes_constants import reset_hermes_home_override, set_hermes_home_override


# =============================================================================
# 1. Exact tokenized profile matching (#210 #2)
# =============================================================================


class TestTokenizedProfileMatching:
    """Exact tokenized parsing for --profile / -p / = forms / HERMES_HOME=."""

    def test_named_profile_rejects_prefix_collisions(self):
        work_home = Path("/opt/data/profiles/work")
        for cmd in (
            "python -m hermes_cli.main --profile work2 gateway run",
            "python -m hermes_cli.main -p work2 gateway run",
            "python -m hermes_cli.main --profile=work2 gateway run",
            "python -m hermes_cli.main -p=work2 gateway run",
            'python -m hermes_cli.main --profile="work2" gateway run',
            'python -m hermes_cli.main -p "work2" gateway run',
            "HERMES_HOME=/opt/data/profiles/work2 python -m hermes_cli.main gateway run",
            r"HERMES_HOME=C:\Users\Admin\.hermes\profiles\work2 python -m hermes_cli.main gateway run",
            "python -m hermes_cli.main gateway run",
        ):
            assert status_mod._command_line_belongs_to_profile(cmd, work_home) is False, cmd

    def test_named_profile_accepts_all_exact_selector_forms(self):
        work_home = Path("/opt/data/profiles/work")
        for cmd in (
            "python -m hermes_cli.main --profile work gateway run",
            "python -m hermes_cli.main -p work gateway run",
            "python -m hermes_cli.main --profile=work gateway run",
            "python -m hermes_cli.main -p=work gateway run",
            'python -m hermes_cli.main --profile="work" gateway run',
            'python -m hermes_cli.main -p="work" gateway run',
            'python -m hermes_cli.main --profile "work" gateway run',
            "python -m hermes_cli.main -p 'work' gateway run",
            "python -m hermes_cli.main gateway run --profile=work",
            "HERMES_HOME=/opt/data/profiles/work python -m hermes_cli.main gateway run",
            "HERMES_HOME=/opt/data/profiles/work/ python -m hermes_cli.main gateway run",
        ):
            assert status_mod._command_line_belongs_to_profile(cmd, work_home) is True, cmd

    def test_named_profile_quoted_windows_hermes_home_with_spaces(self):
        spaced_home = Path(r"C:\Users\My User\.hermes\profiles\work")
        matching_cmds = (
            r'HERMES_HOME="C:\Users\My User\.hermes\profiles\work" "C:\Program Files\Python311\python.exe" -m hermes_cli.main gateway run',
            r'"HERMES_HOME=C:\Users\My User\.hermes\profiles\work" python.exe -m hermes_cli.main gateway run',
            r'HERMES_HOME="c:/users/my user/.hermes/profiles/work/" python.exe -m hermes_cli.main gateway run',
        )
        for cmd in matching_cmds:
            assert status_mod._command_line_belongs_to_profile(cmd, spaced_home) is True, cmd

        non_matching = r'HERMES_HOME="C:\Users\My User\.hermes\profiles\work2" python.exe -m hermes_cli.main gateway run'
        assert status_mod._command_line_belongs_to_profile(non_matching, spaced_home) is False

    def test_default_profile_rejects_equals_and_leading_profile_flags(self):
        default_home = Path("/opt/data")
        for cmd in (
            "python -m hermes_cli.main --profile coder gateway run",
            "python -m hermes_cli.main -p coder gateway run",
            "python -m hermes_cli.main --profile=coder gateway run",
            "python -m hermes_cli.main -p=coder gateway run",
            'python -m hermes_cli.main --profile="coder" gateway run',
            'python -m hermes_cli.main -p="coder" gateway run',
            "-p coder hermes gateway run",
            "HERMES_HOME=/opt/data/profiles/coder python -m hermes_cli.main gateway run",
            "HERMES_HOME=/opt/data2 python -m hermes_cli.main gateway run",
            "python -m hermes_cli.main --profile=coder gateway run HERMES_HOME=/opt/data",
        ):
            assert status_mod._command_line_belongs_to_profile(cmd, default_home) is False, cmd

    def test_default_profile_accepts_bare_default_and_python_uppercase_P(self):
        default_home = Path("/opt/data")
        for cmd in (
            "python -m hermes_cli.main gateway run",
            r'"C:\Program Files\Python311\python.exe" -m hermes_cli.main gateway run --replace',
            "python -P -m hermes_cli.main gateway run",
            "python -m hermes_cli.main --profile default gateway run",
            "python -m hermes_cli.main --profile=default gateway run",
            "HERMES_HOME=/opt/data python -m hermes_cli.main gateway run",
            "MY_HERMES_HOME=/other/path python -m hermes_cli.main gateway run",
            'python -m hermes_cli.main gateway run UNBALANCED="env-var',
        ):
            assert status_mod._command_line_belongs_to_profile(cmd, default_home) is True, cmd

    def test_explicit_profile_flag_overrides_env_hermes_home(self):
        work_home = Path("/opt/data/profiles/work")
        other_home = Path("/opt/data/profiles/other")
        cmd = "python -m hermes_cli.main --profile=other gateway run HERMES_HOME=/opt/data/profiles/work"
        assert status_mod._command_line_belongs_to_profile(cmd, work_home) is False
        assert status_mod._command_line_belongs_to_profile(cmd, other_home) is True

    def test_scan_gateway_pids_isolates_profiles_with_exact_tokens(self, monkeypatch, tmp_path):
        default_home = tmp_path / ".hermes"
        work_home = default_home / "profiles" / "work"
        work_home.mkdir(parents=True)

        fake_procs = [
            SimpleNamespace(info={"pid": 1001, "cmdline": [r"C:\Program Files\Python\python.exe", "-m", "hermes_cli.main", "gateway", "run"]}),
            SimpleNamespace(info={"pid": 1002, "cmdline": ["python.exe", "-m", "hermes_cli.main", "--profile", "work", "gateway", "run"]}),
            SimpleNamespace(info={"pid": 1003, "cmdline": ["python.exe", "-m", "hermes_cli.main", "--profile", "work2", "gateway", "run"]}),
            SimpleNamespace(info={"pid": 1004, "cmdline": ["python.exe", "-m", "hermes_cli.main", "--profile=coder", "gateway", "run"]}),
            SimpleNamespace(info={"pid": 1005, "cmdline": ["python.exe", "-m", "hermes_cli.main", "-p=work", "gateway", "run"]}),
            SimpleNamespace(info={"pid": 1006, "cmdline": ["python.exe", "-m", "hermes_cli.main", "-p=work2", "gateway", "run"]}),
            SimpleNamespace(info={"pid": 1007, "cmdline": ["python.exe", "-m", "hermes_cli.main", "gateway", "status"]}),
        ]

        fake_psutil = ModuleType("psutil")
        fake_psutil.NoSuchProcess = type("NoSuchProcess", (Exception,), {})
        fake_psutil.AccessDenied = type("AccessDenied", (Exception,), {})
        fake_psutil.ZombieProcess = type("ZombieProcess", (Exception,), {})
        fake_psutil.process_iter = lambda attrs=None: iter(fake_procs)

        monkeypatch.setitem(sys.modules, "psutil", fake_psutil)
        monkeypatch.setattr(gateway_mod, "is_windows", lambda: True)
        monkeypatch.setattr(gateway_mod, "_get_ancestor_pids", lambda: set())
        monkeypatch.setattr(gateway_mod, "_filter_venv_launcher_stubs", lambda pids: pids)

        # Profile "work": matches ONLY 1002 (--profile work) and 1005 (-p=work), NOT work2 or coder or default.
        monkeypatch.setattr(gateway_mod, "get_hermes_home", lambda: work_home)
        monkeypatch.setattr(gateway_mod, "_profile_arg", lambda _home=None: "--profile work")
        assert gateway_mod._scan_gateway_pids(set(), all_profiles=False) == [1002, 1005]

        # Default profile: matches ONLY 1001, NOT --profile=coder / -p=work / --profile work2.
        monkeypatch.setattr(gateway_mod, "get_hermes_home", lambda: default_home)
        monkeypatch.setattr(gateway_mod, "_profile_arg", lambda _home=None: "")
        assert gateway_mod._scan_gateway_pids(set(), all_profiles=False) == [1001]

        # all_profiles=True: matches all gateway run PIDs (excluding gateway status 1007).
        assert gateway_mod._scan_gateway_pids(set(), all_profiles=True) == [1001, 1002, 1003, 1004, 1005, 1006]


# =============================================================================
# 2. Windows psutil-first _scan_gateway_pids (#210 #3)
# =============================================================================


class TestWindowsPsutilScan:
    """Verify psutil.process_iter fast path, exception handling, and ImportError fallback."""

    def test_windows_scan_uses_psutil_without_spawning_subprocesses(self, monkeypatch, tmp_path):
        class FakeNoSuchProcess(Exception):
            pass

        class FakeAccessDenied(Exception):
            pass

        class FakeZombieProcess(Exception):
            pass

        class RaisingProc:
            def __init__(self, exc):
                self._exc = exc

            @property
            def info(self):
                raise self._exc

        seen_attrs = []

        def fake_process_iter(attrs=None):
            seen_attrs.append(list(attrs) if attrs is not None else None)
            return iter([
                RaisingProc(FakeNoSuchProcess("gone")),
                RaisingProc(FakeAccessDenied("denied")),
                RaisingProc(FakeZombieProcess("zombie")),
                SimpleNamespace(info={"pid": 2001, "cmdline": None}),
                SimpleNamespace(info={"pid": 2002, "cmdline": []}),
                SimpleNamespace(info={"pid": 2003, "cmdline": [r"C:\Program Files\Python311\python.exe", "-m", "hermes_cli.main", "gateway", "run"]}),
                SimpleNamespace(info={"pid": 2004, "cmdline": [r"C:\Program Files\Python311\python.exe", "-m", "other_app"]}),
            ])

        fake_psutil = ModuleType("psutil")
        fake_psutil.NoSuchProcess = FakeNoSuchProcess
        fake_psutil.AccessDenied = FakeAccessDenied
        fake_psutil.ZombieProcess = FakeZombieProcess
        fake_psutil.process_iter = fake_process_iter

        subprocess_calls = []
        monkeypatch.setitem(sys.modules, "psutil", fake_psutil)
        monkeypatch.setattr(gateway_mod, "is_windows", lambda: True)
        monkeypatch.setattr(gateway_mod, "_get_ancestor_pids", lambda: set())
        monkeypatch.setattr(gateway_mod, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(gateway_mod, "_profile_arg", lambda _home=None: "")
        monkeypatch.setattr(gateway_mod, "_filter_venv_launcher_stubs", lambda pids: pids)
        monkeypatch.setattr(gateway_mod.subprocess, "run", lambda *a, **kw: subprocess_calls.append((a, kw)))

        pids = gateway_mod._scan_gateway_pids(set(), all_profiles=False)

        assert pids == [2003]
        assert seen_attrs == [["pid", "cmdline"]]
        assert subprocess_calls == [], "psutil path must not spawn wmic or PowerShell"

    def test_windows_scan_falls_back_to_powershell_cim_only_on_psutil_import_error(
        self, monkeypatch, tmp_path
    ):
        real_import = builtins.__import__

        def block_psutil(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "psutil":
                raise ImportError("psutil unavailable")
            return real_import(name, globals, locals, fromlist, level)

        ps_calls = []

        def fake_run(cmd, **kwargs):
            ps_calls.append((cmd, kwargs))
            return SimpleNamespace(
                returncode=0,
                stdout=(
                    'CommandLine="C:\\Python311\\python.exe" -m hermes_cli.main gateway run\n'
                    "ProcessId=3001\n\n"
                    'CommandLine="C:\\Python311\\python.exe" -m hermes_cli.main --profile=coder gateway run\n'
                    "ProcessId=3002\n\n"
                ),
                stderr="",
            )

        monkeypatch.setattr(builtins, "__import__", block_psutil)
        monkeypatch.setattr(gateway_mod, "is_windows", lambda: True)
        monkeypatch.setattr(gateway_mod, "_get_ancestor_pids", lambda: set())
        monkeypatch.setattr(gateway_mod, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(gateway_mod, "_profile_arg", lambda _home=None: "")
        monkeypatch.setattr(
            gateway_mod.shutil,
            "which",
            lambda exe: None if exe == "wmic" else (r"C:\Windows\System32\powershell.exe" if exe == "powershell" else None),
        )
        monkeypatch.setattr(gateway_mod.subprocess, "run", fake_run)

        pids = gateway_mod._scan_gateway_pids(set(), all_profiles=False)

        assert pids == [3001]
        assert len(ps_calls) == 1
        assert "Get-CimInstance Win32_Process" in ps_calls[0][0][-1]
        assert "creationflags" in ps_calls[0][1]

    def test_gateway_windows_and_cron_callers_work_via_find_gateway_pids(
        self, monkeypatch, capsys
    ):
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda *a, **kw: [4321])
        assert gateway_windows._gateway_pids() == [4321]
        assert gateway_windows._wait_for_gateway_ready(timeout_s=0.2, interval_s=0.05) == [4321]

        monkeypatch.setattr(cron_mod, "_active_cron_provider_name", lambda: "builtin")
        cron_mod._warn_if_gateway_not_running()
        assert capsys.readouterr().out == ""


# =============================================================================
# 3. Locale-independent Windows Scheduled Task checks (#210 #14d)
# =============================================================================


class TestLocaleIndependentWindowsScheduledTasks:
    """Verify PowerShell CIM, positional CSV, and Win32 FormatError handling."""

    def test_access_denied_and_fallback_detect_localized_errors_and_win32_codes(self, monkeypatch):
        localized_messages = [
            "ERROR: Access is denied.",
            "错误: 拒绝访问。",
            "錯誤: 存取被拒。",
            "エラー: アクセスが拒否されました。",
            "오류: 액세스가 거부되었습니다.",
            "FEHLER: Zugriff verweigert",
            "ERREUR : Accès refusé.",
            "ОШИБКА: Отказано в доступе.",
            "ERROR: Acceso denegado.",
            "CHYBA: Přístup byl odepřen.",
            "0x80070005",
            "PermissionDenied",
        ]
        for msg in localized_messages:
            assert gateway_windows._is_access_denied(msg) is True, msg
            assert gateway_windows._should_fall_back(1, msg) is True, msg

        # Numeric Win32 ERROR_ACCESS_DENIED (5) and timeout code (124)
        assert gateway_windows._is_access_denied("localized-unrecognized-error", code=5) is True
        assert gateway_windows._should_fall_back(5, "localized-unrecognized-error") is True
        assert gateway_windows._should_fall_back(124, "") is True

        # Dynamic ctypes.FormatError(5) matching even for an arbitrary custom OS locale string
        monkeypatch.setattr(gateway_windows.sys, "platform", "win32")
        monkeypatch.setattr(
            gateway_windows.ctypes,
            "FormatError",
            lambda code: "Xyzzy-Custom-Locale-Denied。" if code == 5 else "",
            raising=False,
        )
        assert gateway_windows._is_access_denied("ERR: Xyzzy-Custom-Locale-Denied") is True

    def test_query_task_status_prefers_powershell_cim_with_hide_flags(self, monkeypatch):
        captured = []

        def fake_run(cmd, **kwargs):
            captured.append((cmd, kwargs))
            payload = {
                "found": True,
                "state_code": 3,
                "state": "Ready",
                "last_run_time": "2026-12-06 12:55:03",
                "last_task_result": 0,
            }
            return SimpleNamespace(returncode=0, stdout=json.dumps(payload) + "\n", stderr="")

        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "get_task_name", lambda: "Hermes_Gateway")
        monkeypatch.setattr(gateway_windows, "windows_hide_flags", lambda: 0x08000000)
        monkeypatch.setattr(gateway_windows.shutil, "which", lambda exe: r"C:\Windows\System32\powershell.exe" if exe == "powershell" else None)
        monkeypatch.setattr(gateway_windows.subprocess, "run", fake_run)
        monkeypatch.setattr(
            gateway_windows,
            "_exec_schtasks",
            lambda args: (_ for _ in ()).throw(AssertionError("schtasks should not run when PS succeeds")),
        )

        info = gateway_windows.query_task_status()

        assert info == {
            "status": "Ready",
            "last run time": "2026-12-06 12:55:03",
            "last run result": "0",
        }
        assert len(captured) == 1
        cmd, kwargs = captured[0]
        assert "Get-ScheduledTask" in cmd[-1]
        assert kwargs["creationflags"] == 0x08000000
        assert kwargs["env"]["HERMES_TASK_NAME"] == "Hermes_Gateway"
        assert kwargs["env"]["HERMES_TASK_PATH"] == "\\"

    def test_query_task_status_falls_back_to_positional_csv_on_zh_cn_locale(self, monkeypatch):
        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "get_task_name", lambda: "Hermes_Gateway")
        monkeypatch.setattr(gateway_windows, "_query_scheduled_task_powershell", lambda _name: None)

        zh_csv = (
            '"CHINAMI-HOST","\\Hermes_Gateway","N/A","就绪","只使用交互方式",'
            '"2026/12/6 12:55:03","0","N/A","wscript.exe //B //Nologo \\"C:\\x\\gateway.vbs\\""\r\n'
        )
        schtasks_calls = []

        def fake_exec(args):
            schtasks_calls.append(tuple(args))
            return (0, zh_csv, "")

        monkeypatch.setattr(gateway_windows, "_exec_schtasks", fake_exec)

        info = gateway_windows.query_task_status()

        assert schtasks_calls == [("/Query", "/TN", "Hermes_Gateway", "/V", "/FO", "CSV", "/NH")]
        assert info == {
            "status": "就绪",
            "last run time": "2026/12/6 12:55:03",
            "last run result": "0",
        }

        # Also verify headered localized CSV parsing skips header row cleanly.
        headered_zh_csv = (
            '"主机名","任务名","下次运行时间","状态","登录模式","上次运行时间","上次结果"\r\n'
            '"CHINAMI-HOST","\\Hermes_Gateway","N/A","正在运行","只使用交互方式","2026/12/6 13:00:00","267009"\r\n'
        )
        assert gateway_windows._parse_schtasks_csv_status(headered_zh_csv) == {
            "status": "正在运行",
            "last run time": "2026/12/6 13:00:00",
            "last run result": "267009",
        }

    def test_install_scheduled_task_handles_zh_cn_not_found_and_access_denied(
        self, monkeypatch, tmp_path
    ):
        script_path = tmp_path / "Hermes_Gateway.cmd"
        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "_resolve_task_user", lambda: None)

        # Case 1: /Delete returns localized zh-CN "not found", PS confirms ObjectNotFound,
        # and /Create fails -> delete detail must NOT pollute the /Create error message.
        def fake_schtasks_not_found(args):
            if args[0] == "/Delete":
                return (1, "", "错误: 系统找不到指定的文件。")
            if args[0] == "/Create":
                return (1, "", "错误: 任务计划程序服务不可用。")
            raise AssertionError(f"unexpected args: {args}")

        monkeypatch.setattr(gateway_windows, "_exec_schtasks", fake_schtasks_not_found)
        monkeypatch.setattr(
            gateway_windows,
            "_query_scheduled_task_powershell",
            lambda _name: {"found": False, "category": "ObjectNotFound", "error_id": "NotFound"},
        )
        ok, detail = gateway_windows._install_scheduled_task("Hermes_Gateway", script_path)
        assert ok is False
        assert "delete detail" not in detail

        # Case 2: /Delete returns localized zh-CN "Access is denied" -> aborts early as access denied.
        calls = []

        def fake_schtasks_denied(args):
            calls.append(args[0])
            return (1, "", "错误: 拒绝访问。")

        monkeypatch.setattr(gateway_windows, "_exec_schtasks", fake_schtasks_denied)
        ok2, detail2 = gateway_windows._install_scheduled_task("Hermes_Gateway", script_path)
        assert ok2 is False
        assert calls == ["/Delete"]
        assert gateway_windows._is_access_denied(detail2) is True

    def test_stop_suppresses_localized_not_running_via_task_state_and_warns_when_running(
        self, monkeypatch, capsys
    ):
        monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
        monkeypatch.setattr(gateway_windows, "get_task_name", lambda: "Hermes_Gateway")
        monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: True)
        monkeypatch.setattr(gateway_windows, "_collect_gateway_stop_pids", lambda primary=None: [])
        monkeypatch.setattr(gateway_windows, "_force_terminate_known_gateway_pids", lambda pids: 0)
        monkeypatch.setattr(status_mod, "get_running_pid", lambda: None)
        monkeypatch.setattr(
            gateway_windows,
            "_exec_schtasks",
            lambda args: (1, "", "错误: 指定的任务当前没有运行。"),
        )

        # State 3 (Ready / not running) -> NO spurious warning even with Chinese stderr!
        monkeypatch.setattr(
            gateway_windows,
            "_query_scheduled_task_powershell",
            lambda _name: {"found": True, "state_code": 3, "state": "Ready"},
        )
        gateway_windows.stop()
        out = capsys.readouterr().out
        assert "schtasks /End returned" not in out

        # State 4 (Running) -> genuine /End failure MUST warn!
        monkeypatch.setattr(
            gateway_windows,
            "_query_scheduled_task_powershell",
            lambda _name: {"found": True, "state_code": 4, "state": "Running"},
        )
        gateway_windows.stop()
        out2 = capsys.readouterr().out
        assert "schtasks /End returned code 1" in out2


# =============================================================================
# 4. Dynamic HOOKS_DIR & sync handler offloading (#208 #14)
# =============================================================================


def _write_test_hook(hooks_root: Path, name: str, events: list[str], handler_src: str) -> None:
    hook_dir = hooks_root / name
    hook_dir.mkdir(parents=True, exist_ok=True)
    events_yaml = "[" + ", ".join(f'"{ev}"' for ev in events) + "]"
    (hook_dir / "HOOK.yaml").write_text(
        f"name: {name}\ndescription: test\nevents: {events_yaml}\n",
        encoding="utf-8",
    )
    (hook_dir / "handler.py").write_text(handler_src, encoding="utf-8")


class TestDynamicHooksDirAndThreadOffloading:
    """Verify dynamic HERMES_HOME resolution, HOOKS_DIR back-compat, and asyncio.to_thread."""

    def test_discover_and_load_resolves_hermes_home_dynamically_across_profiles(
        self, monkeypatch, tmp_path
    ):
        home_a = tmp_path / "profile_a"
        home_b = tmp_path / "profile_b"
        _write_test_hook(home_a / "hooks", "hook-a", ["agent:start"], "def handle(e, c):\n    return 'a'\n")
        _write_test_hook(home_b / "hooks", "hook-b", ["agent:start"], "def handle(e, c):\n    return 'b'\n")

        # Profile A via HERMES_HOME env var
        monkeypatch.setenv("HERMES_HOME", str(home_a))
        assert hooks_mod.get_hooks_dir() == home_a / "hooks"
        reg_a = hooks_mod.HookRegistry()
        reg_a.discover_and_load()
        assert [h["name"] for h in reg_a.loaded_hooks] == ["hook-a"]

        # Profile B via set_hermes_home_override contextvar (simulating multi-profile dispatch)
        token = set_hermes_home_override(str(home_b))
        try:
            assert hooks_mod.get_hooks_dir() == home_b / "hooks"
            reg_b = hooks_mod.HookRegistry()
            reg_b.discover_and_load()
            assert [h["name"] for h in reg_b.loaded_hooks] == ["hook-b"]
        finally:
            reset_hermes_home_override(token)

    def test_hooks_dir_monkeypatch_backwards_compatibility(self, tmp_path):
        custom_dir = tmp_path / "patched_hooks"
        _write_test_hook(custom_dir, "patched-hook", ["gateway:startup"], "def handle(e, c):\n    pass\n")

        reg = hooks_mod.HookRegistry()
        with patch("gateway.hooks.HOOKS_DIR", custom_dir):
            assert hooks_mod.get_hooks_dir() == custom_dir
            reg.discover_and_load()

        assert [h["name"] for h in reg.loaded_hooks] == ["patched-hook"]

    def test_emit_and_emit_collect_offload_sync_handlers_off_event_loop(self):
        async def _run():
            loop_thread = threading.get_ident()
            observed_threads: dict[str, int] = {}
            ticks_during_sync = 0

            def slow_sync_handler(event_type, context):
                observed_threads[f"sync:{event_type}"] = threading.get_ident()
                time.sleep(0.15)
                return {"from": "sync", "event": event_type}

            async def async_handler(event_type, context):
                observed_threads[f"async:{event_type}"] = threading.get_ident()
                await asyncio.sleep(0)
                return {"from": "async", "event": event_type}

            class AsyncCallableHandler:
                async def __call__(self, event_type, context):
                    observed_threads[f"async_obj:{event_type}"] = threading.get_ident()
                    return {"from": "async_obj"}

            def sync_wrapper_returning_coro(event_type, context):
                async def _inner():
                    return {"from": "sync_coro_wrapper"}
                return _inner()

            def failing_sync_handler(event_type, context):
                raise RuntimeError("sync boom")

            reg = hooks_mod.HookRegistry()
            reg._handlers["test:emit"] = [slow_sync_handler, failing_sync_handler, async_handler]
            reg._handlers["test:collect"] = [
                slow_sync_handler,
                failing_sync_handler,
                async_handler,
                AsyncCallableHandler(),
                sync_wrapper_returning_coro,
                lambda _e, _c: None,
            ]

            stop_ticker = asyncio.Event()

            async def _ticker():
                nonlocal ticks_during_sync
                while not stop_ticker.is_set():
                    ticks_during_sync += 1
                    await asyncio.sleep(0.02)

            ticker_task = asyncio.create_task(_ticker())
            try:
                await reg.emit("test:emit", {"k": 1})
                collected = await reg.emit_collect("test:collect", {"k": 2})
            finally:
                stop_ticker.set()
                await ticker_task

            # Event loop MUST keep ticking while blocking sync handlers run off-loop.
            assert ticks_during_sync >= 3, f"event loop stalled (ticks={ticks_during_sync})"
            assert observed_threads["sync:test:emit"] != loop_thread
            assert observed_threads["sync:test:collect"] != loop_thread
            assert observed_threads["async:test:emit"] == loop_thread
            assert observed_threads["async:test:collect"] == loop_thread
            assert observed_threads["async_obj:test:collect"] == loop_thread

            assert collected == [
                {"from": "sync", "event": "test:collect"},
                {"from": "async", "event": "test:collect"},
                {"from": "async_obj"},
                {"from": "sync_coro_wrapper"},
            ]

        asyncio.run(_run())

    def test_sync_handler_in_thread_preserves_hermes_home_contextvar(self, tmp_path):
        async def _run():
            seen_home: list[Path] = []

            def sync_reader(_e, _c):
                seen_home.append(hooks_mod.get_hermes_home())
                return "ok"

            reg = hooks_mod.HookRegistry()
            reg._handlers["ctx:check"] = [sync_reader]

            token = set_hermes_home_override(str(tmp_path))
            try:
                res = await reg.emit_collect("ctx:check", {})
            finally:
                reset_hermes_home_override(token)

            assert res == ["ok"]
            assert seen_home == [tmp_path]

        asyncio.run(_run())
