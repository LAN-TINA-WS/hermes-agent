"""Focused regression tests for Wave 2A Web Server, REST/WS API & Auth fixes.

Covers:
- #207 A-02: Pure ASGI middleware stack (no BaseHTTPMiddleware) and client
  disconnects not recorded as server errors in DASHBOARD_HEALTH.
- #212 #2a: GET /api/config returns unexpanded config with secret fields
  recursively redacted, and PUT /api/config round-trip preserves stored secrets.
- #212 #4a: ManagedFilesPolicy.locked_root / staging-dir containment (403) on
  /api/ops/backup, /api/ops/import, /api/profiles/{name}/export, /api/profiles/import.
- #212 #6b/#6c: Bounded default/max limit on GET /api/sessions/{id}/messages
  and SQL LIMIT + streaming fetchmany() in _get_artifacts_sync.
- #212 #8a: HTTP DELETE /api/sessions/{id} and POST /api/sessions/bulk-delete
  reject active in-process tui_gateway sessions (including lineage) with 409.
- #212 #10: Cron resume & trigger ValueError -> HTTP 400 (not 500).
- #212 #12: Broken/escaped symlink skipped per-item in GET /api/files; unique
  temp file prevents concurrent collision in POST /api/fs/write-text.
- #212 #13: _bounded_health_probe returns on timeout without blocking;
  GET /api/status hides profiles and rejects ?profile= when auth_required and
  unauthenticated.
- #212 #14: Bounded _terminal_which_cache, _model_caps_cache, and TTL-swept
  _mcp_oauth_transactions.
- #212 #15c: Cookie-auth CSRF Origin / Sec-Fetch-Site validation in
  dashboard_auth/middleware.py + POST /api/dashboard/plugins/rescan.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import threading
import time
import types
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from hermes_cli import web_server
from hermes_cli.dashboard_auth import clear_providers, register_provider
from tests.hermes_cli.conftest_dashboard_auth import StubAuthProvider


@pytest.fixture
def isolated_client(tmp_path, monkeypatch):
    import hermes_state

    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setattr(hermes_state, "DEFAULT_DB_PATH", home / "state.db")

    prev_host = getattr(web_server.app.state, "bound_host", None)
    prev_port = getattr(web_server.app.state, "bound_port", None)
    prev_required = getattr(web_server.app.state, "auth_required", None)
    web_server.app.state.bound_host = None
    web_server.app.state.bound_port = None
    web_server.app.state.auth_required = False

    client = TestClient(web_server.app, raise_server_exceptions=False)
    client.headers[web_server._SESSION_HEADER_NAME] = web_server._SESSION_TOKEN
    try:
        yield home, client
    finally:
        web_server.app.state.bound_host = prev_host
        web_server.app.state.bound_port = prev_port
        web_server.app.state.auth_required = prev_required


@pytest.fixture
def gated_client(tmp_path, monkeypatch):
    import hermes_state

    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setattr(hermes_state, "DEFAULT_DB_PATH", home / "state.db")

    clear_providers()
    register_provider(StubAuthProvider())
    prev_host = getattr(web_server.app.state, "bound_host", None)
    prev_port = getattr(web_server.app.state, "bound_port", None)
    prev_required = getattr(web_server.app.state, "auth_required", None)
    web_server.app.state.bound_host = "fly-app.fly.dev"
    web_server.app.state.bound_port = 443
    web_server.app.state.auth_required = True
    client = TestClient(
        web_server.app,
        base_url="https://fly-app.fly.dev",
        raise_server_exceptions=False,
    )
    try:
        yield home, client
    finally:
        clear_providers()
        web_server.app.state.bound_host = prev_host
        web_server.app.state.bound_port = prev_port
        web_server.app.state.auth_required = prev_required


def _login_stub(client: TestClient) -> None:
    r1 = client.get("/auth/login?provider=stub", follow_redirects=False)
    assert r1.status_code == 302
    state = r1.headers["location"].split("state=")[1]
    r2 = client.get(
        f"/auth/callback?code=stub_code&state={state}",
        follow_redirects=False,
    )
    assert r2.status_code == 302


# ---------------------------------------------------------------------------
# #207 A-02: Pure ASGI middleware stack & disconnect health hygiene
# ---------------------------------------------------------------------------


class TestPureAsgiMiddlewareStack:
    def test_no_base_http_middleware_in_app_stack(self):
        from starlette.middleware.base import BaseHTTPMiddleware

        classes = [m.cls for m in web_server.app.user_middleware]
        assert BaseHTTPMiddleware not in classes
        # Outermost-first in Starlette user_middleware:
        names = [c.__name__ for c in classes]
        assert names == [
            "_DashboardHealthMiddleware",
            "_HostHeaderMiddleware",
            "CORSMiddleware",
            "_TokenAuthSeamMiddleware",
            "_AuthMiddleware",
            "_DashboardAuthGateMiddleware",
            "_PluginApiRuntimeGateMiddleware",
        ]

    def test_health_middleware_skips_client_disconnect_errors(self):
        from starlette.requests import ClientDisconnect

        before = web_server.DASHBOARD_HEALTH.snapshot()["recent_unhandled_errors"]

        async def _disconnect_app(scope, receive, send):
            await receive()
            raise ClientDisconnect()

        mw = web_server._DashboardHealthMiddleware(_disconnect_app)
        scope = {"type": "http", "path": "/api/test-disconnect", "headers": []}

        async def _receive():
            return {"type": "http.disconnect"}

        async def _send(msg):
            pass

        with pytest.raises(ClientDisconnect):
            asyncio.run(mw(scope, _receive, _send))

        after = web_server.DASHBOARD_HEALTH.snapshot()["recent_unhandled_errors"]
        assert after == before

    def test_health_middleware_still_records_real_unhandled_error(self):
        before = web_server.DASHBOARD_HEALTH.snapshot()["recent_unhandled_errors"]

        async def _boom_app(scope, receive, send):
            raise RuntimeError("genuine server bug")

        mw = web_server._DashboardHealthMiddleware(_boom_app)
        scope = {"type": "http", "path": "/api/test-boom", "headers": []}

        async def _receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def _send(msg):
            pass

        with pytest.raises(RuntimeError, match="genuine server bug"):
            asyncio.run(mw(scope, _receive, _send))

        after = web_server.DASHBOARD_HEALTH.snapshot()["recent_unhandled_errors"]
        assert after == before + 1


# ---------------------------------------------------------------------------
# #212 #2a: GET /api/config unexpanded & secret redaction + PUT round-trip
# ---------------------------------------------------------------------------


class TestConfigRedaction:
    def test_get_config_does_not_expand_env_and_redacts_secrets(
        self, isolated_client, monkeypatch
    ):
        from hermes_cli.config import read_raw_config, save_config

        _home, client = isolated_client
        monkeypatch.setenv("WAVE2_SECRET_ENV_KEY", "sk-env-expanded-topsecret-9999")

        save_config({
            "terminal": {"font_family": "Fira Code"},
            "voice": {"record_key": "ctrl+b"},
            "custom_providers": [
                {
                    "name": "my-custom",
                    "base_url": "https://api.example.com/v1",
                    "api_key": "sk-literal-custom-secret-123456",
                },
                {
                    "name": "env-backed",
                    "base_url": "https://env.example.com/${WAVE2_SECRET_ENV_KEY}",
                    "api_key": "${WAVE2_SECRET_ENV_KEY}",
                },
            ],
            "fallback_providers": [
                {
                    "provider": "openrouter",
                    "model": "openai/gpt-4o",
                    "api_key": "sk-fallback-secret-abcdef",
                    "extra_headers": {"X-Api-Secret": "hdr-secret-value-7777"},
                }
            ],
            "mcp_servers": {
                "demo": {
                    "url": "https://mcp.example.com/sse",
                    "auth": "header",
                    "headers": {"Authorization": "Bearer mcp-bearer-token-8888"},
                    "env": {"SERVICE_TOKEN": "mcp-env-secret-5555"},
                }
            },
        })

        resp = client.get("/api/config")
        assert resp.status_code == 200, resp.text
        raw_text = resp.text
        for leaked in (
            "sk-env-expanded-topsecret-9999",
            "sk-literal-custom-secret-123456",
            "sk-fallback-secret-abcdef",
            "hdr-secret-value-7777",
            "mcp-bearer-token-8888",
            "mcp-env-secret-5555",
        ):
            assert leaked not in raw_text, f"Secret leaked in GET /api/config: {leaked}"

        data = resp.json()
        # Non-secret fields & unexpanded template stay intact for Settings UI
        assert data["terminal"]["font_family"] == "Fira Code"
        assert data["voice"]["record_key"] == "ctrl+b"
        assert data["mcp_servers"]["demo"]["auth"] == "header"
        assert data["custom_providers"][1]["base_url"] == "https://env.example.com/${WAVE2_SECRET_ENV_KEY}"

        # Round-trip PUT /api/config must not clobber stored secrets with masked values
        data["terminal"]["font_family"] = "JetBrains Mono"
        put_resp = client.put("/api/config", json={"config": data})
        assert put_resp.status_code == 200, put_resp.text

        on_disk = read_raw_config()
        assert on_disk["terminal"]["font_family"] == "JetBrains Mono"
        assert on_disk["custom_providers"][0]["api_key"] == "sk-literal-custom-secret-123456"
        assert on_disk["mcp_servers"]["demo"]["headers"]["Authorization"] == "Bearer mcp-bearer-token-8888"
        assert on_disk["mcp_servers"]["demo"]["env"]["SERVICE_TOKEN"] == "mcp-env-secret-5555"


# ---------------------------------------------------------------------------
# #212 #4a: locked_root & backup/export staging-dir containment
# ---------------------------------------------------------------------------


class TestArchiveLockedRootContainment:
    def test_backup_import_export_reject_paths_outside_locked_root(
        self, isolated_client, tmp_path, monkeypatch
    ):
        _home, client = isolated_client
        locked = tmp_path / "locked_root"
        locked.mkdir()
        outside = tmp_path / "outside"
        outside.mkdir()
        existing_outside = outside / "existing.zip"
        existing_outside.write_bytes(b"PK\x05\x06" + b"\x00" * 18)
        missing_outside = outside / "missing.zip"

        monkeypatch.setenv("HERMES_DASHBOARD_FILES_ROOT", str(locked))
        monkeypatch.delenv("HERMES_DESKTOP", raising=False)

        r1 = client.post("/api/ops/backup", json={"output": str(outside / "evil.zip")})
        assert r1.status_code == 403

        # Both existing and non-existing paths outside locked_root must return 403
        # (closing the 404 vs 200 file-existence oracle).
        r2 = client.post("/api/ops/import", json={"archive": str(existing_outside)})
        r3 = client.post("/api/ops/import", json={"archive": str(missing_outside)})
        assert r2.status_code == 403
        assert r3.status_code == 403

        r4 = client.post(
            "/api/profiles/default/export",
            json={"output": str(outside / "prof.tar.gz")},
        )
        assert r4.status_code == 403

        r5 = client.post(
            "/api/profiles/import",
            json={"archive": str(outside / "prof.tar.gz")},
        )
        assert r5.status_code == 403


# ---------------------------------------------------------------------------
# #212 #6b / #6c: Bounded /messages & streaming /artifacts
# ---------------------------------------------------------------------------


class TestBoundedMessagesAndArtifacts:
    def test_messages_default_limit_bounds_unbounded_queries(self, isolated_client):
        from hermes_state import SessionDB

        _home, client = isolated_client
        db = SessionDB()
        try:
            db.create_session(session_id="big-session", source="cli")
            for i in range(520):
                db.append_message(
                    session_id="big-session", role="user", content=f"msg-{i}"
                )
        finally:
            db.close()

        r1 = client.get("/api/sessions/big-session/messages")
        assert r1.status_code == 200
        body1 = r1.json()
        assert body1["pagination"]["limit"] == 500
        assert body1["pagination"]["returned"] == 500
        assert body1["pagination"]["has_more"] is True
        assert len(body1["messages"]) == 500

        r2 = client.get("/api/sessions/big-session/messages?offset=500")
        assert r2.status_code == 200
        body2 = r2.json()
        assert body2["pagination"]["returned"] == 20
        assert body2["pagination"]["has_more"] is False

    def test_artifacts_query_uses_sql_limit_and_streaming(
        self, isolated_client, monkeypatch
    ):
        from hermes_state import SessionDB

        _home, _client = isolated_client
        db = SessionDB()
        try:
            db.create_session(session_id="art-sess", source="cli")
            db.append_message(
                session_id="art-sess",
                role="assistant",
                content="Check https://example.com/report.pdf",
            )
        finally:
            db.close()

        seen_sql: list[str] = []
        orig_stream = web_server._db_execute_stream_batches

        def _spy_stream(db_arg, sql, params, batch_size, on_batch):
            seen_sql.append(sql)
            return orig_stream(db_arg, sql, params, batch_size, on_batch)

        monkeypatch.setattr(web_server, "_db_execute_stream_batches", _spy_stream)
        with web_server._artifacts_cache_lock:
            web_server._artifacts_cache.clear()

        payload = web_server._get_artifacts_sync(limit=10)
        assert any("LIMIT ?" in s for s in seen_sql)
        assert any("example.com/report.pdf" in item["value"] for item in payload["items"])


# ---------------------------------------------------------------------------
# #212 #8a: HTTP session delete live-session check
# ---------------------------------------------------------------------------


class TestHttpSessionDeleteLiveGuard:
    def test_delete_and_bulk_delete_reject_live_tui_session_and_lineage(
        self, isolated_client, monkeypatch
    ):
        from hermes_state import SessionDB

        _home, client = isolated_client
        db = SessionDB()
        try:
            db.create_session(session_id="live-parent", source="cli")
            db.create_session(
                session_id="live-child",
                source="cli",
                parent_session_id="live-parent",
            )
            db.create_session(session_id="idle-sess", source="cli")
        finally:
            db.close()

        fake_agent = types.SimpleNamespace(session_id="live-child")
        fake_tg = types.ModuleType("tui_gateway.server")
        fake_tg._session_resume_lock = threading.Lock()
        fake_tg._sessions_lock = threading.RLock()
        fake_tg._sessions = {
            "s1": {
                "session_key": "live-parent",
                "agent": fake_agent,
                "_finalized": False,
            },
            "s2": {
                "session_key": "idle-sess",
                "agent": None,
                "_finalized": True,  # finalized must NOT block delete
            },
        }
        fake_tg._close_session_by_id = lambda sid, **kw: fake_tg._sessions.pop(sid, None)

        # Scope the sys.modules override inside monkeypatch.context() so any
        # pre-imported real tui_gateway.server is restored BEFORE conftest.py's
        # autouse _reset_tui_gateway_server_state teardown runs.
        with monkeypatch.context() as mp:
            mp.setitem(sys.modules, "tui_gateway.server", fake_tg)
            try:
                # Deleting active session or its child returns 409
                assert client.delete("/api/sessions/live-parent").status_code == 409
                assert client.delete("/api/sessions/live-child").status_code == 409

                # Bulk delete containing an active session returns 409 without deleting idle-sess
                r_bulk = client.post(
                    "/api/sessions/bulk-delete",
                    json={"ids": ["idle-sess", "live-child"]},
                )
                assert r_bulk.status_code == 409

                # Finalized / inactive session deletes cleanly
                r_ok = client.delete("/api/sessions/idle-sess")
                assert r_ok.status_code == 200
            finally:
                fake_tg._sessions.clear()


# ---------------------------------------------------------------------------
# #212 #10: Cron resume & trigger ValueError -> 400
# ---------------------------------------------------------------------------


class TestCronValueErrorHandling:
    def test_resume_and_trigger_value_error_return_400(
        self, isolated_client, monkeypatch
    ):
        _home, client = isolated_client
        monkeypatch.setattr(
            web_server, "_find_cron_job_profile", lambda job_id: "default"
        )
        monkeypatch.setattr(
            web_server,
            "_cron_profile_home",
            lambda selected: ("default", Path(".")),
        )

        def _raise_val(profile_name, fn_name, *args, **kwargs):
            raise ValueError(f"cannot {fn_name}: completed one-shot job")

        monkeypatch.setattr(web_server, "_call_cron_for_profile", _raise_val)

        r_resume = client.post("/api/cron/jobs/job-123/resume")
        assert r_resume.status_code == 400
        assert "completed one-shot job" in r_resume.json()["detail"]

        r_trigger = client.post("/api/cron/jobs/job-123/trigger")
        assert r_trigger.status_code == 400
        assert "completed one-shot job" in r_trigger.json()["detail"]


# ---------------------------------------------------------------------------
# #212 #12: Broken symlink listing & unique temp file in fs_write_text
# ---------------------------------------------------------------------------


class TestManagedFilesAndFsWriteSafety:
    def test_list_managed_files_skips_broken_or_escaped_entries(
        self, isolated_client, tmp_path, monkeypatch
    ):
        _home, client = isolated_client
        root = tmp_path / "managed"
        root.mkdir()
        (root / "good.txt").write_text("hello", encoding="utf-8")
        (root / "broken_entry").write_text("placeholder", encoding="utf-8")
        monkeypatch.setenv("HERMES_DASHBOARD_FILES_ROOT", str(root))

        orig_entry = web_server._managed_file_entry

        def _flaky_entry(policy, child):
            if child.name == "broken_entry":
                raise OSError("dangling symlink")
            return orig_entry(policy, child)

        monkeypatch.setattr(web_server, "_managed_file_entry", _flaky_entry)

        resp = client.get("/api/files", params={"path": str(root)})
        assert resp.status_code == 200, resp.text
        names = [e["name"] for e in resp.json()["entries"]]
        assert names == ["good.txt"]

    def test_fs_write_text_uses_unique_temp_files_under_concurrency(
        self, isolated_client, tmp_path, monkeypatch
    ):
        import tempfile

        _home, client = isolated_client
        root = tmp_path / "fsroot"
        root.mkdir()
        target = root / "concurrent.txt"
        target.write_text("init", encoding="utf-8")
        monkeypatch.setenv("HERMES_DASHBOARD_FILES_ROOT", str(root))

        seen_tmp_names: list[str] = []
        seen_lock = threading.Lock()
        orig_ntf = tempfile.NamedTemporaryFile

        def _spy_ntf(*args, **kwargs):
            tf = orig_ntf(*args, **kwargs)
            with seen_lock:
                seen_tmp_names.append(tf.name)
            return tf

        monkeypatch.setattr(web_server.tempfile, "NamedTemporaryFile", _spy_ntf)

        def _write(idx: int) -> int:
            r = client.post(
                "/api/fs/write-text",
                json={"path": str(target), "content": f"payload-{idx}"},
            )
            return r.status_code

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            statuses = list(pool.map(_write, range(12)))

        # Every concurrent call must stage to a distinct temp file path (never
        # colliding on a shared PID-only filename). On Windows, concurrent
        # os.replace onto the exact same target can occasionally raise
        # PermissionError (mapped to 403), so we allow 200/403 while asserting
        # all temp files were unique and cleaned up cleanly.
        assert len(seen_tmp_names) == 12
        assert len(set(seen_tmp_names)) == 12
        assert all(code in (200, 403) for code in statuses), statuses
        assert statuses.count(200) >= 1
        assert target.read_text(encoding="utf-8").startswith("payload-")
        leftovers = [p for p in root.iterdir() if p.name.endswith(".tmp")]
        assert leftovers == []


# ---------------------------------------------------------------------------
# #212 #13: _bounded_health_probe timeout & /api/status auth gating
# ---------------------------------------------------------------------------


class TestStatusProbeTimeoutAndAuthGating:
    def test_bounded_health_probe_does_not_wait_past_route_timeout(
        self, isolated_client, monkeypatch
    ):
        _home, client = isolated_client
        monkeypatch.setattr(web_server, "get_running_pid_cached", lambda: None)
        monkeypatch.setattr(web_server, "read_runtime_status", lambda **kw: None)
        monkeypatch.setattr(
            web_server,
            "_collect_profile_gateway_topology_cached",
            lambda: {"profiles": ["default"], "gateway_mode": "none", "gateways": []},
        )
        # Warm up cold imports / plugin discovery before timing the probe timeout.
        monkeypatch.setattr(web_server, "_GATEWAY_HEALTH_URL", "")
        assert client.get("/api/status").status_code == 200

        monkeypatch.setattr(web_server, "_GATEWAY_HEALTH_URL", "http://127.0.0.1:9")
        monkeypatch.setattr(web_server, "_GATEWAY_HEALTH_ROUTE_TIMEOUT", 0.05)

        def _slow_probe():
            time.sleep(1.5)
            return True, {"gateway_state": "running"}

        monkeypatch.setattr(web_server, "_probe_gateway_health", _slow_probe)

        t0 = time.monotonic()
        r = client.get("/api/status")
        elapsed = time.monotonic() - t0
        assert r.status_code == 200
        assert elapsed < 0.8, f"/api/status blocked for {elapsed:.2f}s waiting on probe"

    def test_status_hides_profiles_and_rejects_profile_query_when_unauthenticated(
        self, gated_client, monkeypatch
    ):
        _home, client = gated_client
        monkeypatch.setattr(
            web_server,
            "_collect_profile_gateway_topology_cached",
            lambda: {
                "profiles": ["default", "secret-profile"],
                "gateway_mode": "single",
                "gateways": [],
            },
        )

        # Unauthenticated GET /api/status succeeds for liveness but omits profiles
        r_anon = client.get("/api/status")
        assert r_anon.status_code == 200
        assert "profiles" not in r_anon.json()

        # Unauthenticated ?profile= returns 401 regardless of whether profile exists
        assert client.get("/api/status?profile=default").status_code == 401
        assert client.get("/api/status?profile=does-not-exist").status_code == 401

        # Authenticated session sees profiles
        _login_stub(client)
        r_authed = client.get("/api/status")
        assert r_authed.status_code == 200
        assert r_authed.json()["profiles"] == ["default", "secret-profile"]


# ---------------------------------------------------------------------------
# #212 #14: Bounded caches & OAuth transaction TTL sweep
# ---------------------------------------------------------------------------


class TestBoundedCachesAndOAuthSweep:
    def test_terminal_which_cache_is_bounded(self, monkeypatch):
        monkeypatch.setattr(web_server.shutil, "which", lambda b: f"/bin/{b}")
        with web_server._terminal_which_cache_lock:
            web_server._terminal_which_cache.clear()
        for i in range(web_server._TERMINAL_WHICH_CACHE_MAX_ENTRIES + 40):
            web_server._cached_terminal_which(f"bin-{i}")
        with web_server._terminal_which_cache_lock:
            assert len(web_server._terminal_which_cache) <= web_server._TERMINAL_WHICH_CACHE_MAX_ENTRIES

    def test_model_caps_cache_is_bounded(self, monkeypatch):
        with web_server._model_caps_cache_lock:
            web_server._model_caps_cache.clear()
        for i in range(web_server._MODEL_CAPS_CACHE_MAX_ENTRIES + 40):
            web_server._get_model_capabilities_cached("prov", f"model-{i}")
        with web_server._model_caps_cache_lock:
            assert len(web_server._model_caps_cache) <= web_server._MODEL_CAPS_CACHE_MAX_ENTRIES

    def test_mcp_oauth_transactions_ttl_sweep_preserves_locked(self):
        with web_server._mcp_oauth_transactions_lock:
            web_server._mcp_oauth_transactions.clear()
            web_server._mcp_oauth_transactions_last_used.clear()
            stale_unlocked = threading.Lock()
            stale_locked = threading.Lock()
            stale_locked.acquire()
            fresh_lock = threading.Lock()
            now = time.time()
            old = now - web_server._MCP_DASHBOARD_OAUTH_TTL - 60
            web_server._mcp_oauth_transactions[("h", "stale-unlocked")] = stale_unlocked
            web_server._mcp_oauth_transactions_last_used[("h", "stale-unlocked")] = old
            web_server._mcp_oauth_transactions[("h", "stale-locked")] = stale_locked
            web_server._mcp_oauth_transactions_last_used[("h", "stale-locked")] = old
            web_server._mcp_oauth_transactions[("h", "fresh")] = fresh_lock
            web_server._mcp_oauth_transactions_last_used[("h", "fresh")] = now
        try:
            web_server._gc_mcp_oauth_transactions(now=now)
            with web_server._mcp_oauth_transactions_lock:
                assert ("h", "stale-unlocked") not in web_server._mcp_oauth_transactions
                assert ("h", "stale-locked") in web_server._mcp_oauth_transactions
                assert ("h", "fresh") in web_server._mcp_oauth_transactions
        finally:
            stale_locked.release()
            with web_server._mcp_oauth_transactions_lock:
                web_server._mcp_oauth_transactions.clear()
                web_server._mcp_oauth_transactions_last_used.clear()


# ---------------------------------------------------------------------------
# #212 #15c: Cookie-auth CSRF Origin/Sec-Fetch-Site + POST plugins/rescan
# ---------------------------------------------------------------------------


class TestCookieAuthCsrfProtection:
    def test_cookie_mutating_requests_enforce_origin_and_sec_fetch_site(
        self, gated_client
    ):
        _home, client = gated_client
        _login_stub(client)

        # Same-origin POST succeeds
        r_ok = client.post(
            "/api/dashboard/plugins/rescan",
            headers={
                "Origin": "https://fly-app.fly.dev",
                "Sec-Fetch-Site": "same-origin",
            },
        )
        assert r_ok.status_code == 200, r_ok.text
        assert r_ok.json()["ok"] is True

        # Sibling-subdomain (same-site) CSRF blocked with 403
        r_same_site = client.post(
            "/api/dashboard/plugins/rescan",
            headers={
                "Origin": "https://sibling.fly.dev",
                "Sec-Fetch-Site": "same-site",
            },
        )
        assert r_same_site.status_code == 403

        # Cross-site Sec-Fetch-Site blocked even without Origin
        r_cross = client.post(
            "/api/dashboard/plugins/rescan",
            headers={"Sec-Fetch-Site": "cross-site"},
        )
        assert r_cross.status_code == 403

        # Origin: null blocked
        r_null = client.post(
            "/api/dashboard/plugins/rescan",
            headers={"Origin": "null"},
        )
        assert r_null.status_code == 403

        # Origin mismatch without Sec-Fetch-Site blocked
        r_mismatch = client.post(
            "/api/dashboard/plugins/rescan",
            headers={"Origin": "https://evil.example.com"},
        )
        assert r_mismatch.status_code == 403

        # Safe GET is not rejected by CSRF middleware
        r_get = client.get(
            "/api/auth/me",
            headers={"Sec-Fetch-Site": "cross-site"},
        )
        assert r_get.status_code == 200
