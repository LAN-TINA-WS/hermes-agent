"""Focused regression tests for Windows CLI hardening, profiles, projects_db, and cold-start perf.

Covers #206 Findings #11, #12, #13 and #212 Findings #1, #4b, #15a.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import tarfile
import threading
import types
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from hermes_cli import _startup_fast
from hermes_cli import profile_describer
from hermes_cli import profiles as profiles_mod
from hermes_cli import projects_db
from hermes_cli import session_export_md
from hermes_cli import sessions_cmd

REPO_ROOT = Path(__file__).resolve().parents[2]


# ---------------------------------------------------------------------------
# #206 Finding #11a — session filename sanitization, containment & db.close()
# ---------------------------------------------------------------------------


def test_safe_session_filename_sanitizes_illegal_chars_traversal_and_reserved():
    # Normal IDs stay deterministic and unchanged
    normal = session_export_md.safe_session_filename(
        {"id": "20260405_143022_abc123", "title": "My Session"}
    )
    assert normal == "20260405_143022_abc123-my-session.md"

    # Windows-illegal characters (e.g., X-Hermes-Session-Id with ':')
    for bad_id in (
        "acp:user:123",
        'a<b>c:d"e/f\\g|h?i*j',
        "../../etc/passwd",
        "..\\..\\windows\\system32",
        "ctrl\x00\x1f\x7fid",
        "...",
        "",
        "CON",
        "nul.txt",
        "COM1",
        "lpt9",
    ):
        fname = session_export_md.safe_session_filename({"id": bad_id, "title": "T"})
        assert "/" not in fname
        assert "\\" not in fname
        assert ".." not in fname
        for ch in '<>:"|?*':
            assert ch not in fname
        stem = fname.split(".", 1)[0].split("-", 1)[0].lower()
        assert stem not in {"con", "prn", "aux", "nul", "com1", "lpt9"}
        assert fname.endswith(".md")


def test_write_session_markdown_stays_contained_in_output_dir(tmp_path):
    out_dir = tmp_path / "exports"
    session = {
        "id": "../../evil:session?*<1>",
        "title": "Escape Test",
        "messages": [{"role": "user", "content": "hi"}],
    }
    written = session_export_md.write_session_markdown(session, out_dir, fmt="md")
    assert written.exists()
    # Must resolve strictly inside out_dir
    written.resolve().relative_to(out_dir.resolve())


def test_sessions_cmd_trace_sanitizes_and_jsonl_closes_db_on_all_paths(tmp_path, monkeypatch):
    out_dir = tmp_path / "traces"

    class FakeDB:
        def __init__(self):
            self.closed = False

        def close(self):
            self.closed = True

        def resolve_session_id(self, sid):
            return None if sid == "missing" else sid

        def list_prune_candidates(self, **_kwargs):
            return [{"id": "acp:../../evil:1", "source": "acp"}, {"id": "CON", "source": "cli"}]

        def get_session(self, sid):
            return {"id": sid, "model": "gpt-5"}

        def get_messages_as_conversation(self, sid):
            return [{"role": "user", "content": f"hello {sid}"}]

        def export_session(self, sid):
            return None if sid == "empty" else {"id": sid, "messages": []}

        def export_all(self, source=None):
            return [{"id": "s1", "messages": []}]

    # 1) Multi-session trace export must sanitize filenames and close DB
    db_trace = FakeDB()
    monkeypatch.setattr("hermes_state.SessionDB", lambda *a, **kw: db_trace)
    args_trace = types.SimpleNamespace(
        sessions_action="export",
        format="trace",
        session_id=None,
        source="acp",
        older_than=None,
        min_messages=None,
        max_messages=None,
        min_cost=None,
        max_cost=None,
        output=str(out_dir),
        dry_run=False,
        no_redact=True,
        redact=False,
        upload=False,
        public=False,
        only=None,
        force=False,
        delete_after_verified=False,
        yes=False,
        lineage="single",
    )
    sessions_cmd.cmd_sessions(args_trace)
    assert db_trace.closed is True
    files = list(out_dir.iterdir())
    assert len(files) == 2
    for f in files:
        f.resolve().relative_to(out_dir.resolve())
        assert f.name.endswith(".trace.jsonl")

    # 2) Every JSONL return path must close DB
    jsonl_cases = [
        {"output": None, "session_id": None, "source": None, "dry_run": False},
        {"output": str(tmp_path / "a.jsonl"), "session_id": "missing", "source": None, "dry_run": False},
        {"output": str(tmp_path / "b.jsonl"), "session_id": "empty", "source": None, "dry_run": False},
        {"output": str(tmp_path / "c.jsonl"), "session_id": "s1", "source": None, "dry_run": False},
        {"output": str(tmp_path / "d.jsonl"), "session_id": None, "source": "acp", "dry_run": True},
        {"output": str(tmp_path / "e.jsonl"), "session_id": None, "source": None, "dry_run": True},
        {"output": str(tmp_path / "f.jsonl"), "session_id": None, "source": None, "dry_run": False},
    ]
    for case in jsonl_cases:
        db_jsonl = FakeDB()
        monkeypatch.setattr("hermes_state.SessionDB", lambda *a, **kw: db_jsonl)
        args = types.SimpleNamespace(
            sessions_action="export",
            format="jsonl",
            session_id=case["session_id"],
            source=case["source"],
            older_than=None,
            min_messages=None,
            max_messages=None,
            min_cost=None,
            max_cost=None,
            output=case["output"],
            dry_run=case["dry_run"],
            redact=False,
            only=None,
            force=False,
            delete_after_verified=False,
            yes=False,
            lineage="single",
        )
        sessions_cmd.cmd_sessions(args)
        assert db_jsonl.closed is True, f"DB leaked on JSONL case: {case}"


# ---------------------------------------------------------------------------
# #206 Finding #11b — delete_profile Windows wrappers & Scheduled Task cleanup
# ---------------------------------------------------------------------------


def test_delete_profile_removes_bat_cmd_and_custom_alias_wrappers(tmp_path, monkeypatch):
    default_home = tmp_path / ".hermes"
    default_home.mkdir()
    wrapper_dir = tmp_path / ".local" / "bin"
    wrapper_dir.mkdir(parents=True)

    monkeypatch.setenv("HERMES_HOME", str(default_home))
    monkeypatch.setattr(profiles_mod, "_get_default_hermes_home", lambda: default_home)
    monkeypatch.setattr(profiles_mod, "_get_wrapper_dir", lambda: wrapper_dir)
    monkeypatch.setattr(profiles_mod, "_cleanup_gateway_service", lambda *a, **kw: None)
    monkeypatch.setattr(profiles_mod, "_maybe_unregister_gateway_service", lambda *a, **kw: None)
    monkeypatch.setattr(profiles_mod, "_stop_profile_backends", lambda *a, **kw: None)
    monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda *a, **kw: False)

    profile_dir = default_home / "profiles" / "work"
    profile_dir.mkdir(parents=True)
    (profile_dir / "config.yaml").write_text("model: gpt-5\n", encoding="utf-8")

    bat_w = wrapper_dir / "work.bat"
    cmd_w = wrapper_dir / "work.cmd"
    custom_bat = wrapper_dir / "mywork.bat"
    custom_posix = wrapper_dir / "mywork2"
    other_bat = wrapper_dir / "other.bat"

    bat_w.write_text("@echo off\r\nhermes -p work %*\r\n", encoding="utf-8")
    cmd_w.write_text("@echo off\r\nhermes -p work %*\r\n", encoding="utf-8")
    custom_bat.write_text("@echo off\r\nhermes -p work %*\r\n", encoding="utf-8")
    custom_posix.write_text('#!/bin/sh\nexec hermes -p work "$@"\n', encoding="utf-8")
    other_bat.write_text("@echo off\r\nhermes -p other %*\r\n", encoding="utf-8")

    profiles_mod.delete_profile("work", yes=True)

    assert not profile_dir.exists()
    assert not bat_w.exists()
    assert not cmd_w.exists()
    assert not custom_bat.exists()
    assert not custom_posix.exists()
    assert other_bat.exists()


def test_cleanup_gateway_service_invokes_windows_uninstall(tmp_path, monkeypatch):
    from hermes_constants import get_hermes_home

    profile_dir = tmp_path / "profiles" / "work"
    profile_dir.mkdir(parents=True)

    observed: dict = {}

    fake_gw_win = types.ModuleType("hermes_cli.gateway_windows")
    fake_gw_win.is_installed = lambda: True

    def _fake_uninstall():
        observed["home"] = str(get_hermes_home())
        observed["uninstalled"] = True

    fake_gw_win.uninstall = _fake_uninstall

    monkeypatch.setattr("platform.system", lambda: "Windows")
    monkeypatch.setitem(sys.modules, "hermes_cli.gateway_windows", fake_gw_win)

    profiles_mod._cleanup_gateway_service("work", profile_dir)

    assert observed.get("uninstalled") is True
    assert Path(observed["home"]) == profile_dir


# ---------------------------------------------------------------------------
# #206 Finding #11c — Windows _startup_fast & main._config_default_interface_early
# ---------------------------------------------------------------------------


def test_startup_fast_and_main_early_interface_use_localappdata_on_windows(tmp_path, monkeypatch):
    from hermes_cli import main as hermes_main

    local_appdata = tmp_path / "LocalAppData"
    win_home = local_appdata / "hermes"
    win_home.mkdir(parents=True)
    (win_home / ".install_method").write_text("git\n", encoding="utf-8")
    (win_home / "active_profile").write_text("coder\n", encoding="utf-8")
    (win_home / "config.yaml").write_text("display:\n  interface: tui\n", encoding="utf-8")

    monkeypatch.delenv("HERMES_HOME", raising=False)
    monkeypatch.delenv("HERMES_DEV", raising=False)
    monkeypatch.setenv("LOCALAPPDATA", str(local_appdata))
    monkeypatch.setattr(_startup_fast.sys, "platform", "win32")

    assert _startup_fast._resolved_home() == str(win_home)
    assert _startup_fast.read_install_method() == "git"
    assert _startup_fast.container_mode_may_be_active() is True

    monkeypatch.setattr(hermes_main, "_EARLY_INTERFACE_CACHE", None)
    assert hermes_main._config_default_interface_early() == "tui"


# ---------------------------------------------------------------------------
# #206 Finding #11d — update_cmd uses terminate_pid + catches OSError
# ---------------------------------------------------------------------------


def test_update_cmd_manual_gateway_termination_uses_terminate_pid():
    src = (REPO_ROOT / "hermes_cli" / "update_cmd.py").read_text(encoding="utf-8")
    # Ensure no raw os.kill(..., _signal.SIGTERM) remains in update_cmd.py
    assert "os.kill(pid, _signal.SIGTERM)" not in src
    assert "_terminate_pid(pid)" in src
    assert "gateway_windows.restart()" in src


# ---------------------------------------------------------------------------
# #212 Finding #1 — profile traversal blocked across profiles.py & profile_describer.py
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_name",
    [
        "..",
        "../..",
        "..\\..",
        "C:/Users/Administrator",
        "C:\\Users\\Administrator",
        "/etc/passwd",
        "foo/bar",
        "foo\\bar",
    ],
)
def test_profile_traversal_rejected_everywhere(tmp_path, monkeypatch, bad_name):
    default_home = tmp_path / ".hermes"
    (default_home / "profiles").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(default_home))
    monkeypatch.setattr(profiles_mod, "_get_default_hermes_home", lambda: default_home)

    assert profiles_mod.profile_exists(bad_name) is False
    with pytest.raises(ValueError):
        profiles_mod.get_profile_dir(bad_name)
    with pytest.raises(ValueError):
        profile_describer.describe_profile(bad_name)


# ---------------------------------------------------------------------------
# #212 Finding #4b — named profile export strips all sensitive files & dirs
# ---------------------------------------------------------------------------


def test_export_profile_named_excludes_full_sensitive_set(tmp_path, monkeypatch):
    default_home = tmp_path / ".hermes"
    profile_dir = default_home / "profiles" / "work"
    profile_dir.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(default_home))
    monkeypatch.setattr(profiles_mod, "_get_default_hermes_home", lambda: default_home)

    # Safe files that MUST be exported
    (profile_dir / "config.yaml").write_text("model: gpt-5\n", encoding="utf-8")
    (profile_dir / "SOUL.md").write_text("Helpful persona\n", encoding="utf-8")

    # Sensitive files & dirs that MUST NOT be exported
    sensitive_files = [
        ".env",
        ".env.local",
        ".envrc",
        "auth.json",
        "auth.lock",
        "credentials",
        ".anthropic_oauth.json",
        "google_token.json",
        "google_oauth_pending.json",
        "google_oauth.json",
        "webhook_subscriptions.json",
        "bws_cache.json",
        "bws_cache.enc.json",
        ".git-credentials",
    ]
    for name in sensitive_files:
        (profile_dir / name).write_text("TOP_SECRET", encoding="utf-8")

    for sdir in ("mcp-tokens", "pairing"):
        d = profile_dir / sdir
        d.mkdir()
        (d / "secret.json").write_text("TOP_SECRET", encoding="utf-8")

    archive_out = tmp_path / "work-export.tar.gz"
    result_path = profiles_mod.export_profile("work", str(archive_out))
    assert result_path.exists()

    with tarfile.open(result_path, "r:gz") as tf:
        members = set(tf.getnames())

    assert "work/config.yaml" in members
    assert "work/SOUL.md" in members
    for name in sensitive_files:
        assert f"work/{name}" not in members, f"Sensitive file leaked: {name}"
    assert not any("mcp-tokens" in m for m in members)
    assert not any("pairing" in m for m in members)


# ---------------------------------------------------------------------------
# #212 Finding #15a — projects_db init lock, busy_timeout, normcase matching
# ---------------------------------------------------------------------------


def test_projects_db_busy_timeout_init_lock_and_normcase_matching(tmp_path):
    db_path = tmp_path / "projects.db"
    # Verify concurrent connect() threads race safely under _INIT_LOCK
    errors: list[Exception] = []
    timeouts: list[int] = []
    barrier = threading.Barrier(6, timeout=5.0)

    def _open():
        try:
            barrier.wait()
            with projects_db.connect_closing(db_path) as c:
                timeouts.append(c.execute("PRAGMA busy_timeout").fetchone()[0])
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=_open) for _ in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10)
    assert not errors
    assert timeouts == [30000] * 6

    with projects_db.connect_closing(db_path) as conn:
        repo_dir = tmp_path / "MyRepo"
        sub_dir = repo_dir / "SubDir"
        sibling_dir = tmp_path / "MyRepo2"
        sub_dir.mkdir(parents=True)
        sibling_dir.mkdir(parents=True)

        pid = projects_db.create_project(conn, name="MyRepo", folders=[str(repo_dir)])

        # Exact + nested match with different casing on Windows
        query_path = str(sub_dir).lower() if sys.platform == "win32" else str(sub_dir)
        matched = projects_db.project_for_path(conn, query_path)
        assert matched is not None
        assert matched.id == pid

        # Sibling prefix must NOT falsely match
        assert projects_db.project_for_path(conn, str(sibling_dir)) is None


# ---------------------------------------------------------------------------
# #206 Findings #12 & #13 — Cold-start & top-level import isolation
# ---------------------------------------------------------------------------


def _subprocess_loaded_modules(code: str) -> set[str]:
    proc = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    return set(json.loads(proc.stdout))


def test_hermes_logging_and_main_do_not_import_redis_portalocker_or_heavy_subcommands():
    loaded = _subprocess_loaded_modules(
        "import json, sys, hermes_cli.main\n"
        "print(json.dumps(sorted(sys.modules.keys())))\n"
    )
    for forbidden in (
        "redis",
        "redis.asyncio",
        "portalocker",
        "portalocker.redis",
        "concurrent_log_handler",
        "hermes_cli.sessions_cmd",
        "hermes_cli.model_setup_flows",
        "hermes_cli.update_cmd",
        "hermes_cli.subcommands.status",
    ):
        assert forbidden not in loaded, f"Unexpected eager import: {forbidden}"


def test_hermes_cli_main_lazy_exports_remain_accessible():
    from hermes_cli import main as hermes_main

    assert callable(hermes_main.cmd_sessions)
    assert callable(hermes_main._model_flow_custom)
    assert callable(hermes_main.build_status_parser)
    assert callable(hermes_main._cmd_update_impl)


def test_model_switch_defers_requests_import():
    loaded = _subprocess_loaded_modules(
        "import json, sys, hermes_cli.model_switch\n"
        "print(json.dumps(sorted(sys.modules.keys())))\n"
    )
    assert "requests" not in loaded
    assert "urllib3" not in loaded


def test_cli_import_defers_turn_context():
    loaded = _subprocess_loaded_modules(
        "import json, sys, cli\n"
        "print(json.dumps(sorted(sys.modules.keys())))\n"
    )
    assert "agent.turn_context" not in loaded


@pytest.mark.skipif(sys.platform != "win32", reason="Windows-only msvcrt rotating handler")
def test_windows_rotating_file_handler_rollover_and_concurrency(tmp_path):
    import hermes_logging

    log_path = tmp_path / "concurrent.log"
    handler = hermes_logging._ManagedRotatingFileHandler(
        str(log_path),
        maxBytes=120,
        backupCount=2,
        encoding="utf-8",
    )
    handler.setFormatter(logging.Formatter("%(message)s"))
    try:
        for i in range(15):
            rec = logging.LogRecord(
                name="test.winlog",
                level=logging.INFO,
                pathname=__file__,
                lineno=1,
                msg=f"entry-{i:02d}-" + ("x" * 30),
                args=(),
                exc_info=None,
            )
            rec.session_tag = ""
            handler.emit(rec)
        assert log_path.exists()
        assert (tmp_path / "concurrent.log.1").exists()
        assert (tmp_path / "concurrent.log.2").exists()
        assert not (tmp_path / "concurrent.log.3").exists()
    finally:
        handler.close()
