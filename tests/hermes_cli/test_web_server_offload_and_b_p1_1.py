"""Synchronous regression tests for T3-P1-2 (event-loop offload + windows_hide_flags)
and B-P1-1 (GET /api/sessions/{id}/messages include_ancestors + sanitize_display).
"""

from __future__ import annotations

import asyncio
import sys
import threading
from types import SimpleNamespace

from starlette.requests import Request


def _fake_request(path: str = "/") -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "headers": [],
        "query_string": b"",
    }
    return Request(scope)


def test_t3_p1_2_routes_execute_blocking_work_off_event_loop(tmp_path, monkeypatch):
    from hermes_cli import web_server
    from hermes_cli.web_routers import mcp as mcp_router
    from hermes_cli.web_routers import sessions as sessions_router
    from hermes_cli.web_routers import skills as skills_router
    from hermes_cli.web_routers import tools as tools_router

    seen_tids = {}

    def _record(name):
        seen_tids[name] = threading.get_ident()

    # 1. setup_memory_provider
    monkeypatch.setattr(web_server, "_require_valid_memory_provider_name", lambda n: None)
    monkeypatch.setattr(web_server, "_load_memory_provider", lambda n: object())
    monkeypatch.setattr(web_server, "_write_memory_provider_config_values", lambda n, p, v: None)
    monkeypatch.setattr(web_server, "_invalidate_plugins_hub_cache", lambda: None)
    monkeypatch.setattr(
        web_server,
        "_install_memory_provider_setup",
        lambda n: (_record("setup_memory_provider"), {"ok": True})[1],
    )

    # 2. list_checkpoints
    cp_dir = tmp_path / "checkpoints" / "sess1"
    cp_dir.mkdir(parents=True)
    (cp_dir / "a.txt").write_text("hi", encoding="utf-8")
    monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)

    # 3. delete_managed_file & fs_default_cwd
    managed_root = tmp_path / "managed"
    managed_root.mkdir()
    del_target = managed_root / "doomed.txt"
    del_target.write_text("bye", encoding="utf-8")
    monkeypatch.setenv("HERMES_DASHBOARD_FILES_ROOT", str(managed_root))
    monkeypatch.setattr(
        web_server,
        "_fs_git_branch",
        lambda cwd: (_record("fs_default_cwd"), "main")[1],
    )

    # 4. get_system_stats (psutil or fallback)
    orig_display = web_server._display_system_platform
    monkeypatch.setattr(
        web_server,
        "_display_system_platform",
        lambda **kw: (_record("get_system_stats"), orig_display(**kw))[1],
    )

    # 5. tools router: get_terminal_backends & get_computer_use_status
    monkeypatch.setattr(
        web_server,
        "_probe_terminal_backend",
        lambda name, cfg: (_record("get_terminal_backends"), ("ready", ""))[1],
    )
    import tools.computer_use.permissions as cu_perms

    monkeypatch.setattr(
        cu_perms,
        "computer_use_status",
        lambda: (_record("get_computer_use_status"), {"installed": False})[1],
    )

    # 6. skills router & mcp router
    monkeypatch.setattr(
        "tools.skills_tool._find_all_skills",
        lambda **_kw: (_record("get_skills"), [])[1],
    )
    monkeypatch.setattr(
        "hermes_cli.mcp_config._get_mcp_servers",
        lambda: (_record("list_mcp_servers"), {})[1],
    )

    # 7. sessions router: search_sessions, get_session_stats, get_session_detail, rename_session_endpoint
    class _FakeDB:
        def search_sessions_by_id(self, *a, **kw):
            _record("search_sessions")
            return []

        def search_messages(self, *a, **kw):
            return []

        def session_count(self, *a, **kw):
            _record("get_session_stats")
            return 0

        def message_count(self):
            return 0

        def session_count_by_source(self, *a, **kw):
            return {}

        def resolve_session_id(self, sid):
            return sid

        def get_session(self, sid):
            _record("get_session_detail")
            return {"id": sid}

        def set_session_title(self, sid, title):
            _record("rename_session_endpoint")

        def get_session_title(self, sid):
            return "renamed"

        def close(self):
            pass

    monkeypatch.setattr(
        web_server, "_open_session_db_for_profile", lambda p, read_only=True: _FakeDB()
    )

    async def _run_all():
        loop_tid = threading.get_ident()
        req = _fake_request()
        await web_server.setup_memory_provider("mem0", web_server.MemoryProviderSetupRequest(values={}))
        await web_server.list_checkpoints()
        await web_server.delete_managed_file(
            web_server.ManagedFileDelete(path=str(del_target), recursive=False), req
        )
        await web_server.fs_default_cwd(req)
        await web_server.get_system_stats()
        await tools_router.get_terminal_backends()
        await tools_router.get_computer_use_status()
        await skills_router.get_skills()
        await mcp_router.list_mcp_servers()
        await sessions_router.search_sessions(q="hello")
        await sessions_router.get_session_stats()
        await sessions_router.get_session_detail("s1")
        await sessions_router.rename_session_endpoint(
            "s1", web_server.SessionRename(title="new")
        )
        return loop_tid

    loop_tid = asyncio.run(_run_all())
    assert not del_target.exists()
    expected = {
        "setup_memory_provider",
        "fs_default_cwd",
        "get_system_stats",
        "get_terminal_backends",
        "get_computer_use_status",
        "get_skills",
        "list_mcp_servers",
        "search_sessions",
        "get_session_stats",
        "get_session_detail",
        "rename_session_endpoint",
    }
    assert expected.issubset(seen_tids.keys())
    for name, tid in seen_tids.items():
        assert tid != loop_tid, f"{name} ran on the event loop thread!"


def test_windows_hide_flags_on_subprocess_helpers(monkeypatch):
    from hermes_cli import web_server

    captured = []

    def fake_run(cmd, **kwargs):
        captured.append((cmd, kwargs))
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(web_server.shutil, "which", lambda _name: "docker")
    monkeypatch.setattr(web_server.subprocess, "run", fake_run)
    monkeypatch.setattr(web_server, "windows_hide_flags", lambda: 0x08000000)

    web_server._probe_docker_backend()
    web_server._run_setup_command(["echo", "hi"], display="echo")
    web_server._recent_upstream_commits(5)

    assert len(captured) == 3
    for cmd, kwargs in captured:
        assert kwargs.get("creationflags") == 0x08000000, cmd


def test_b_p1_1_get_session_messages_preserves_ancestors_and_sanitize(monkeypatch):
    from hermes_cli import web_server
    from hermes_cli.web_routers import sessions as sessions_router

    calls = []

    class _FakeDB:
        def resolve_session_id(self, sid):
            return sid

        def resolve_resume_session_id(self, sid):
            return sid

        def get_messages(self, sid, *, limit=None, offset=0, include_ancestors=False, sanitize_display=False):
            calls.append(
                {
                    "tid": threading.get_ident(),
                    "sid": sid,
                    "limit": limit,
                    "offset": offset,
                    "include_ancestors": include_ancestors,
                    "sanitize_display": sanitize_display,
                }
            )
            return [{"role": "user", "content": "hi"}]

        def close(self):
            pass

    monkeypatch.setattr(
        web_server, "_open_session_db_for_profile", lambda p, read_only=True: _FakeDB()
    )

    async def _run():
        loop_tid = threading.get_ident()
        res = await sessions_router.get_session_messages("sess-1", limit=10, offset=0)
        return loop_tid, res

    loop_tid, res = asyncio.run(_run())
    assert res["session_id"] == "sess-1"
    assert len(calls) == 1
    assert calls[0]["tid"] != loop_tid
    assert calls[0]["include_ancestors"] is True
    assert calls[0]["sanitize_display"] is True
