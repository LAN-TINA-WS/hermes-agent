"""Regression tests for Wave 2 backend & web_server fixes.

Covers:
  - _ro_session_db_pool ref-counted leases, deferred close, drain wait, and
    Windows-safe profile rename/delete invalidation.
  - PUT /api/config model dict replacement (no resurrection of cleared
    context_length or stale provider keys) + partial dict merge guard (#65 #2)
    + gateway/model-options cache invalidation.
  - Cross-profile scoping for custom endpoints, maintenance ops, sessions PATCH
    query param fallback, webhooks, logs, memory, and plugins hub.
  - Custom endpoint exact YAML key resolution + active model mirror sync.
  - OAuth device-code poller cancellation & profile isolation (Nous, MiniMax, xAI).
  - /api/audio/speak-stream profile scoping inside _produce, fallback on
    zero-byte synthesis error, and resolved streaming provider cap.
  - Analytics edge cases: _day_to_ts Windows 1970-01-01 safety, negative delta
    clamping (hermes_state + web_server), async flush skew [d1_start, d2_end)
    bounds + active/compacted filtering, InsightsEngine active=1 & start_day
    alignment, and start_day in _analytics_cache key.
  - PUT /api/env HTTPException propagation (404 not 500), POST /api/webhooks/enable
    multiplex 409 check + thread offload, GET /api/artifacts?kind= filtering,
    dashboard cron _notify_provider_jobs_changed, and per-profile _plugins_hub_cache.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from starlette.testclient import TestClient

from hermes_cli import web_server


@pytest.fixture(autouse=True)
def _restore_auth_state():
    previous = getattr(web_server.app.state, "auth_required", None)
    try:
        yield
    finally:
        if previous is None:
            try:
                delattr(web_server.app.state, "auth_required")
            except (AttributeError, KeyError):
                pass
        else:
            web_server.app.state.auth_required = previous


def _authed_client() -> TestClient:
    web_server.app.state.auth_required = False
    client = TestClient(web_server.app)
    client.headers[web_server._SESSION_HEADER_NAME] = web_server._SESSION_TOKEN
    return client


@pytest.fixture
def isolated_env(tmp_path, monkeypatch):
    """Isolate HERMES_HOME, profiles root, and default DB path inside tmp_path."""
    import hermes_state
    from hermes_cli import profiles as profiles_mod

    home = tmp_path / "hermes_home"
    home.mkdir(parents=True, exist_ok=True)
    profiles_root = home / "profiles"
    profiles_root.mkdir(parents=True, exist_ok=True)
    work_dir = profiles_root / "work"
    work_dir.mkdir(parents=True, exist_ok=True)

    db_path = home / "state.db"
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setattr(hermes_state, "DEFAULT_DB_PATH", db_path)
    monkeypatch.setattr(profiles_mod, "_get_default_hermes_home", lambda: home)
    monkeypatch.setattr(profiles_mod, "_get_profiles_root", lambda: profiles_root)

    web_server._invalidate_ro_session_db_cache()
    web_server._invalidate_analytics_cache()
    web_server._invalidate_artifacts_cache()
    web_server._invalidate_plugins_hub_cache()
    web_server._invalidate_topology_cache()
    try:
        yield SimpleNamespace(
            home=home,
            work=work_dir,
            profiles_root=profiles_root,
            db_path=db_path,
        )
    finally:
        web_server._invalidate_ro_session_db_cache()
        web_server._invalidate_analytics_cache()
        web_server._invalidate_artifacts_cache()
        web_server._invalidate_plugins_hub_cache()
        web_server._invalidate_topology_cache()


# ---------------------------------------------------------------------------
# 1. _ro_session_db_pool ref-counted leases + deferred close + profile delete/rename
# ---------------------------------------------------------------------------


def test_ro_pool_defers_close_until_last_lease_and_drains(isolated_env):
    from hermes_state import SessionDB

    seed = SessionDB(db_path=isolated_env.db_path)
    seed.create_session("lease-s1", source="cli")
    seed.close()

    lease1 = web_server._open_ro_session_db_path(isolated_env.db_path)
    lease2 = web_server._open_ro_session_db_path(isolated_env.db_path)
    raw = object.__getattribute__(lease1, "_db")
    assert object.__getattribute__(lease2, "_db") is raw

    # Evict with wait_timeout=0 while 2 leases are active -> must NOT close yet!
    web_server._invalidate_ro_session_db_cache(isolated_env.db_path, wait_timeout=0.0)
    assert raw._conn is not None
    # Active readers keep working without ProgrammingError.
    assert lease1.get_session("lease-s1") is not None
    assert lease2.get_session("lease-s1") is not None

    # Releasing first lease still keeps handle open for second lease.
    lease1.close()
    assert raw._conn is not None
    assert lease2.get_session("lease-s1") is not None

    # Wait on a background thread until final lease closes.
    drain_done = threading.Event()

    def _wait_drain():
        web_server._invalidate_ro_session_db_cache(isolated_env.db_path, wait_timeout=2.0)
        drain_done.set()

    t = threading.Thread(target=_wait_drain)
    t.start()
    time.sleep(0.05)
    assert not drain_done.is_set()

    lease2.close()
    t.join(timeout=2.0)
    assert drain_done.is_set()
    assert raw._conn is None


def test_profile_rename_and_delete_evict_pooled_state_db(isolated_env):
    from hermes_state import SessionDB

    # Seed a state.db in 'work' and warm the read-only pool on it.
    work_db_path = isolated_env.work / "state.db"
    seed = SessionDB(db_path=work_db_path)
    seed.create_session("work-s1", source="cli")
    seed.close()

    ro = web_server._open_ro_session_db_path(work_db_path)
    raw_work = object.__getattribute__(ro, "_db")
    ro.close()
    assert raw_work._conn is not None  # still open in pool

    client = _authed_client()
    # Rename 'work' -> 'work2' must succeed without WinError 32.
    r_ren = client.patch("/api/profiles/work", json={"new_name": "work2"})
    assert r_ren.status_code == 200, r_ren.text
    assert raw_work._conn is None

    # Re-open pooled handle under new name, then delete profile.
    work2_db_path = isolated_env.profiles_root / "work2" / "state.db"
    ro2 = web_server._open_ro_session_db_path(work2_db_path)
    raw_work2 = object.__getattribute__(ro2, "_db")
    ro2.close()
    assert raw_work2._conn is not None

    r_del = client.delete("/api/profiles/work2")
    assert r_del.status_code == 200, r_del.text
    assert raw_work2._conn is None
    assert not (isolated_env.profiles_root / "work2").exists()


# ---------------------------------------------------------------------------
# 2. PUT /api/config model dict replacement & partial dict guard (#65 #2)
# ---------------------------------------------------------------------------


def test_put_config_clears_context_length_and_preserves_partial_dict_saves(
    isolated_env, monkeypatch
):
    cfg_path = isolated_env.home / "config.yaml"
    cfg_path.write_text(
        yaml.safe_dump(
            {
                "model": {
                    "default": "gpt-4o",
                    "provider": "openai",
                    "base_url": "https://api.openai.com/v1",
                    "context_length": 128000,
                    "api_mode": "responses",
                },
                "custom_keep": {"nested": 42},
            }
        ),
        encoding="utf-8",
    )

    gw_invalidated = []
    model_invalidated = []
    monkeypatch.setattr(
        web_server,
        "_invalidate_gateway_config_cache_safe",
        lambda: gw_invalidated.append(1),
    )
    monkeypatch.setattr(
        web_server,
        "_invalidate_model_options_cache_safe",
        lambda: model_invalidated.append(1),
    )

    client = _authed_client()
    # 1. Flat web model string with model_context_length=0 must POP context_length!
    r1 = client.put(
        "/api/config",
        json={"config": {"model": "gpt-4o", "model_context_length": 0}},
    )
    assert r1.status_code == 200, r1.text
    saved1 = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
    assert "context_length" not in saved1["model"]
    assert saved1["model"]["default"] == "gpt-4o"
    assert saved1["model"]["provider"] == "openai"
    assert saved1["custom_keep"] == {"nested": 42}
    assert len(gw_invalidated) == 1
    assert len(model_invalidated) == 1

    # 2. Partial dict save must deep-merge without wiping default/provider/base_url!
    r2 = client.put(
        "/api/config",
        json={"config": {"model": {"context_length": 64000}}},
    )
    assert r2.status_code == 200, r2.text
    saved2 = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
    assert saved2["model"]["default"] == "gpt-4o"
    assert saved2["model"]["provider"] == "openai"
    assert saved2["model"]["base_url"] == "https://api.openai.com/v1"
    assert saved2["model"]["context_length"] == 64000


# ---------------------------------------------------------------------------
# 3. Cross-profile handlers & custom endpoint exact key + active model mirror
# ---------------------------------------------------------------------------


def test_custom_endpoints_profile_scoping_exact_id_and_active_mirror(isolated_env):
    # Pre-seed a mixed-case/dotted custom endpoint directly in 'work' config.yaml
    work_cfg_path = isolated_env.work / "config.yaml"
    work_cfg_path.write_text(
        yaml.safe_dump(
            {
                "providers": {
                    "MyProxy.local": {
                        "name": "MyProxy",
                        "base_url": "http://127.0.0.1:8000/v1",
                        "model": "llama-3",
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    client = _authed_client()

    # Listing on default must NOT see work's endpoint; listing on work DOES.
    r_def = client.get("/api/providers/custom-endpoints")
    assert r_def.status_code == 200
    assert all(e["id"] != "MyProxy.local" for e in r_def.json()["endpoints"])

    r_work = client.get("/api/providers/custom-endpoints", params={"profile": "work"})
    assert r_work.status_code == 200
    assert any(e["id"] == "MyProxy.local" for e in r_work.json()["endpoints"])

    # Activate using exact YAML key (previously normalized to myproxy-local -> 404!)
    r_act = client.post(
        "/api/providers/custom-endpoints/MyProxy.local/activate",
        params={"profile": "work"},
    )
    assert r_act.status_code == 200, r_act.text
    assert r_act.json()["provider"] == "MyProxy.local"

    # Edit active endpoint with make_default=False -> must sync cfg["model"] mirror!
    r_edit = client.post(
        "/api/providers/custom-endpoints",
        params={"profile": "work"},
        json={
            "id": "MyProxy.local",
            "name": "MyProxy",
            "base_url": "http://127.0.0.1:9000/v1",
            "model": "llama-3.1",
            "make_default": False,
        },
    )
    assert r_edit.status_code == 200, r_edit.text
    assert r_edit.json()["id"] == "MyProxy.local"
    work_cfg = yaml.safe_load(work_cfg_path.read_text(encoding="utf-8"))
    assert set(work_cfg["providers"].keys()) == {"MyProxy.local"}  # no duplicate key
    assert work_cfg["model"]["provider"] == "MyProxy.local"
    assert work_cfg["model"]["base_url"] == "http://127.0.0.1:9000/v1"
    assert work_cfg["model"]["default"] == "llama-3.1"

    # Default profile config.yaml must remain untouched!
    assert not (isolated_env.home / "config.yaml").exists()

    # Delete using exact YAML key -> succeeds and detaches model mirror
    r_del = client.delete(
        "/api/providers/custom-endpoints/MyProxy.local",
        params={"profile": "work"},
    )
    assert r_del.status_code == 200, r_del.text
    work_cfg_after = yaml.safe_load(work_cfg_path.read_text(encoding="utf-8"))
    assert "MyProxy.local" not in work_cfg_after.get("providers", {})
    assert "provider" not in work_cfg_after.get("model", {})


def test_maintenance_ops_and_sessions_patch_honor_profile_query(
    isolated_env, monkeypatch
):
    from hermes_state import SessionDB

    spawned = []

    def _fake_spawn(subcommand, name, *, env_overrides=None):
        spawned.append((list(subcommand), name, dict(env_overrides or {})))
        return SimpleNamespace(pid=4321)

    monkeypatch.setattr(web_server, "_spawn_hermes_action", _fake_spawn)

    client = _authed_client()
    assert client.post("/api/ops/doctor", params={"profile": "work"}).status_code == 200
    assert client.post("/api/ops/security-audit", params={"profile": "work"}).status_code == 200
    r_bak = client.post("/api/ops/backup", params={"profile": "work"}, json={})
    assert r_bak.status_code == 200
    assert str(isolated_env.work) in r_bak.json()["archive"]

    assert spawned[0][0] == ["-p", "work", "doctor"]
    assert spawned[0][2].get("HERMES_HOME") == str(isolated_env.work)
    assert spawned[1][0] == ["-p", "work", "security", "audit"]
    assert spawned[2][0][:3] == ["-p", "work", "backup"]

    # Debug share honors profile scope inside worker thread
    seen_homes = []
    import hermes_cli.debug as debug_mod
    from hermes_constants import get_hermes_home

    def _fake_debug_share(log_lines=500, redact=True):
        seen_homes.append(str(get_hermes_home()))
        return SimpleNamespace(urls={"summary": "https://example.invalid"}, failures=[], redacted=redact, auto_delete_seconds=3600)

    monkeypatch.setattr(debug_mod, "build_debug_share", _fake_debug_share)
    r_dbg = client.post("/api/ops/debug-share", params={"profile": "work"}, json={"lines": 50})
    assert r_dbg.status_code == 200
    assert seen_homes == [str(isolated_env.work)]

    # PATCH /api/sessions/{id}?profile=work accepts query param fallback
    work_db = SessionDB(db_path=isolated_env.work / "state.db")
    try:
        work_db.create_session("w-sess-1", source="desktop", model="gpt-4o")
    finally:
        work_db.close()

    r_patch = client.patch(
        "/api/sessions/w-sess-1",
        params={"profile": "work"},
        json={"archived": True, "pinned": True},
    )
    assert r_patch.status_code == 200, r_patch.text
    assert r_patch.json()["archived"] is True
    assert r_patch.json()["pinned"] is True


# ---------------------------------------------------------------------------
# 4. OAuth device-code pollers: cancellation & profile isolation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("provider", ["nous", "minimax", "xai"])
def test_oauth_device_pollers_abort_when_cancelled_and_never_leak_to_primary(
    isolated_env, monkeypatch, provider
):
    import hermes_cli.auth as auth_mod

    persisted_homes = []

    def _record_persist(*args, **kwargs):
        from hermes_constants import get_hermes_home

        persisted_homes.append(str(get_hermes_home()))

    sid = f"test-cancel-{provider}"
    sess = {
        "provider": provider,
        "profile": "work",
        "status": "pending",
        "expires_at": time.time() + 300,
        "portal_base_url": "https://portal.example.invalid",
        "client_id": "cid",
        "device_code": "dcode",
        "user_code": "ucode",
        "code_verifier": "verifier",
        "interval": 1,
        "interval_ms": 1000,
        "expired_in_raw": 300,
    }

    def _cancel_mid_poll(*args, **kwargs):
        with web_server._oauth_sessions_lock:
            sess["cancelled"] = True
            web_server._oauth_sessions.pop(sid, None)
        if provider == "minimax":
            return {"access_token": "tok", "refresh_token": "ref", "expired_in": 3600}
        return {"access_token": "tok", "refresh_token": "ref", "expires_in": 3600}

    with web_server._oauth_sessions_lock:
        web_server._oauth_sessions[sid] = sess

    if provider == "nous":
        monkeypatch.setattr(auth_mod, "_poll_for_token", _cancel_mid_poll)
        monkeypatch.setattr(auth_mod, "refresh_nous_oauth_from_state", lambda st, **kw: st)
        monkeypatch.setattr(auth_mod, "persist_nous_credentials", _record_persist)
        web_server._nous_poller(sid)
    elif provider == "minimax":
        monkeypatch.setattr(auth_mod, "_minimax_poll_token", _cancel_mid_poll)
        monkeypatch.setattr(auth_mod, "_minimax_save_auth_state", _record_persist)
        web_server._minimax_poller(sid)
    else:
        monkeypatch.setattr(auth_mod, "_xai_oauth_discovery", lambda _t: {"token_endpoint": "https://x.invalid/tok"})
        monkeypatch.setattr(auth_mod, "_xai_oauth_poll_device_token", _cancel_mid_poll)
        monkeypatch.setattr(auth_mod, "_save_xai_oauth_tokens", _record_persist)
        monkeypatch.setattr(auth_mod, "mark_provider_active_if_unset", lambda _p: None)
        monkeypatch.setattr(auth_mod, "unsuppress_credential_source", lambda _p, _s: None)
        web_server._xai_device_poller(sid)

    assert persisted_homes == [], f"{provider} poller wrote credentials after cancel!"


# ---------------------------------------------------------------------------
# 5. /api/audio/speak-stream profile scope, fallback on 0-byte error, cap resolution
# ---------------------------------------------------------------------------


def test_speak_stream_scopes_produce_sends_fallback_on_zero_byte_error_and_uses_streamer_cap(
    isolated_env, monkeypatch
):
    import tools.tts_streaming as tts_streaming
    import tools.tts_tool as tts_tool
    from hermes_constants import get_hermes_home

    observed_homes = []
    observed_cap_providers = []

    class _FakeFailingStreamer(tts_streaming.StreamingTTSProvider):
        provider = "openai"
        sample_rate = 24000
        channels = 1

        @staticmethod
        def available() -> bool:
            return True

        def stream(self, text: str):
            observed_homes.append(str(get_hermes_home()))
            raise RuntimeError("boom before first audio byte")

    monkeypatch.setattr(
        tts_tool,
        "_load_tts_config",
        lambda: {"provider": "edge", "streaming": {"provider": "openai"}},
    )
    monkeypatch.setattr(
        tts_streaming,
        "resolve_streaming_provider",
        lambda cfg: _FakeFailingStreamer(cfg, {}),
    )
    orig_resolve_max = tts_tool._resolve_max_text_length

    def _spy_resolve_max(provider, cfg=None):
        observed_cap_providers.append(provider)
        return orig_resolve_max(provider, cfg)

    monkeypatch.setattr(tts_tool, "_resolve_max_text_length", _spy_resolve_max)

    client = _authed_client()
    with client.websocket_connect(
        f"/api/audio/speak-stream?profile=work&token={web_server._SESSION_TOKEN}"
    ) as ws:
        start_msg = ws.receive_json()
        assert start_msg["type"] == "start"
        ws.send_json({"text": "Hello world.", "done": True})
        final_msg = ws.receive_json()
        assert final_msg["type"] == "fallback"

    assert observed_homes == [str(isolated_env.work)]
    assert observed_cap_providers == ["openai"]


# ---------------------------------------------------------------------------
# 6. Analytics, hermes_state clamping, InsightsEngine active=1 & start_day
# ---------------------------------------------------------------------------


def test_day_to_ts_handles_1970_and_daily_upsert_clamps_negatives(isolated_env):
    from hermes_state import SessionDB

    # Must not raise OSError on Windows UTC+ timezones
    assert isinstance(web_server._day_to_ts("1970-01-01"), float)
    assert web_server._day_to_ts("invalid-day") == 0.0

    db = SessionDB(db_path=isolated_env.db_path)
    try:
        db.create_session("neg-s1", source="cli", model="gpt-4o")
        # Negative delta on brand-new day row must clamp to 0
        db.update_token_counts(
            "neg-s1",
            input_tokens=-500,
            output_tokens=-100,
            cache_read_tokens=-200,
            estimated_cost_usd=-0.5,
            model="gpt-4o",
            billing_provider="openai",
            api_call_count=-1,
        )
        row = dict(
            db._conn.execute(
                "SELECT * FROM session_daily_usage WHERE session_id = 'neg-s1'"
            ).fetchone()
        )
        assert row["input_tokens"] == 0
        assert row["output_tokens"] == 0
        assert row["cache_read_tokens"] == 0
        assert row["api_call_count"] == 0
        assert row["estimated_cost_usd"] == 0.0

        # Add positive then subtract more than positive -> still clamped at 0
        db.update_token_counts(
            "neg-s1",
            input_tokens=100,
            output_tokens=50,
            model="gpt-4o",
            billing_provider="openai",
            api_call_count=1,
        )
        db.update_token_counts(
            "neg-s1",
            input_tokens=-300,
            output_tokens=-200,
            model="gpt-4o",
            billing_provider="openai",
            api_call_count=-5,
        )
        row2 = dict(
            db._conn.execute(
                "SELECT * FROM session_daily_usage WHERE session_id = 'neg-s1'"
            ).fetchone()
        )
        assert row2["input_tokens"] == 0
        assert row2["output_tokens"] == 0
        assert row2["api_call_count"] == 0
    finally:
        db.close()


def test_analytics_skew_bounds_rewound_exclusion_negative_row_clamp_and_midnight_cache(
    isolated_env, monkeypatch
):
    from agent.insights import InsightsEngine
    from hermes_state import SessionDB

    now = datetime.now().replace(hour=12, minute=0, second=0, microsecond=0)
    d_today = now.strftime("%Y-%m-%d")
    d_yest = (now - timedelta(days=1)).strftime("%Y-%m-%d")
    ts_today = now.timestamp()
    ts_yest = (now - timedelta(days=1)).timestamp()

    db = SessionDB(db_path=isolated_env.db_path)
    try:
        db.create_session("skew-s1", source="cli", model="gpt-5")
        conn = db._conn
        # Simulate async flush skew: first_seen is 30s AFTER Day 1's assistant message!
        conn.execute(
            """
            INSERT INTO session_model_usage (
                session_id, model, billing_provider, billing_base_url, billing_mode, task,
                api_call_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd,
                first_seen, last_seen
            ) VALUES ('skew-s1', 'gpt-5', 'openai', '', '', '', 2, 1000, 200, 0, 0, 0, 0.2, 0.2, ?, ?)
            """,
            (ts_yest + 30, ts_today + 30),
        )
        # Day 1 active assistant message at ts_yest (BEFORE first_seen!), plus Day 2 active message
        conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp, active, compacted) VALUES "
            "('skew-s1', 'assistant', 'd1', ?, 1, 0), "
            "('skew-s1', 'assistant', 'd2', ?, 1, 0)",
            (ts_yest, ts_today),
        )
        # Rewound (active=0, compacted=0) messages with tool calls on Day 2 must NOT count!
        for i in range(5):
            conn.execute(
                "INSERT INTO messages (session_id, role, content, tool_calls, timestamp, active, compacted) VALUES "
                "('skew-s1', 'assistant', 'rewound', ?, ?, 0, 0)",
                (
                    json.dumps([{"function": {"name": "rewound_tool"}}]),
                    ts_today + 10 + i,
                ),
            )
        conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_name, timestamp, active, compacted) VALUES "
            "('skew-s1', 'tool', 'rewound out', 'rewound_tool', ?, 0, 0)",
            (ts_today + 20,),
        )
        # Live active tool call on today
        conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_calls, timestamp, active, compacted) VALUES "
            "('skew-s1', 'assistant', 'live', ?, ?, 1, 0)",
            (json.dumps([{"function": {"name": "live_tool"}}]), ts_today + 25),
        )

        # Also insert a pre-existing corrupted negative daily row on a second session
        db.create_session("neg-row", source="cli", model="gpt-5")
        conn.execute(
            """
            INSERT INTO session_model_usage (
                session_id, model, billing_provider, billing_base_url, billing_mode, task,
                api_call_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd,
                first_seen, last_seen
            ) VALUES ('neg-row', 'gpt-5', 'openai', '', '', '', 1, 500, 100, 0, 0, 0, 0.1, 0.1, ?, ?)
            """,
            (ts_today, ts_today),
        )
        conn.execute(
            """
            INSERT INTO session_daily_usage (
                day, session_id, model, billing_provider, billing_base_url, billing_mode, task,
                api_call_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd
            ) VALUES (?, 'neg-row', 'gpt-5', 'openai', '', '', '', -1, -500, -100, 0, 0, 0, -0.1, -0.1)
            """,
            (d_today,),
        )
        conn.commit()

        # InsightsEngine must exclude rewound_tool (active=0)
        breakdown = InsightsEngine(db).get_usage_breakdown(days=7)
        tool_names = {t["tool"] for t in breakdown["tools"]}
        assert "live_tool" in tool_names
        assert "rewound_tool" not in tool_names
    finally:
        db.close()

    client = _authed_client()
    data = client.get("/api/analytics/usage", params={"days": 7}).json()
    by_day = {d["day"]: d for d in data["daily"]}
    # Day 1 got 1/3 weight (1 msg on d_yest vs 2 live msgs on d_today; 5 rewound msgs excluded!)
    assert d_yest in by_day
    assert by_day[d_yest]["input_tokens"] > 0
    # Total input must NOT be inflated by neg-row's -500 daily row (1000 + 500 = 1500, not 2000!)
    assert data["totals"]["total_input"] == 1500

    # Midnight rollover: changing start_day busts _analytics_cache even on idle DB
    load_calls = []
    orig_load = web_server._load_windowed_usage_rows

    def _spy_load(db_arg, days):
        load_calls.append(days)
        return orig_load(db_arg, days)

    monkeypatch.setattr(web_server, "_load_windowed_usage_rows", _spy_load)
    web_server._invalidate_analytics_cache()

    monkeypatch.setattr(web_server, "_analytics_window_start_day", lambda d: "2026-11-29")
    client.get("/api/analytics/usage", params={"days": 7})
    client.get("/api/analytics/usage", params={"days": 7})
    assert len(load_calls) == 1

    monkeypatch.setattr(web_server, "_analytics_window_start_day", lambda d: "2026-11-30")
    client.get("/api/analytics/usage", params={"days": 7})
    assert len(load_calls) == 2


# ---------------------------------------------------------------------------
# 7. PUT /api/env 404, webhooks 409 + offload, artifacts ?kind=, cron notify, plugins hub
# ---------------------------------------------------------------------------


def test_put_env_propagates_404_for_unknown_profile(isolated_env):
    client = _authed_client()
    r = client.put(
        "/api/env",
        params={"profile": "does-not-exist"},
        json={"key": "OPENAI_API_KEY", "value": "sk-test"},
    )
    assert r.status_code == 404


def test_webhooks_enable_checks_multiplex_conflict_and_offloads_restart(
    isolated_env, monkeypatch
):
    client = _authed_client()

    # Multiplex conflict -> 409 before any config write
    monkeypatch.setattr(
        web_server,
        "_multiplex_port_binding_conflict",
        lambda platform_id, prof: f"conflict:{platform_id}:{prof}",
    )
    r_conflict = client.post("/api/webhooks/enable", params={"profile": "work"})
    assert r_conflict.status_code == 409
    assert "conflict:webhook:work" in r_conflict.json()["detail"]

    # No conflict -> writes config inside profile scope & runs restart off main thread
    monkeypatch.setattr(
        web_server, "_multiplex_port_binding_conflict", lambda _p, _pr: None
    )
    restart_threads = []
    main_tid = threading.get_ident()

    def _fake_restart(profile=None):
        restart_threads.append((threading.get_ident(), profile))
        return {"restart_started": True, "restart_action": "gateway-restart", "restart_pid": 99}

    monkeypatch.setattr(
        web_server, "_restart_gateway_after_webhook_enable", _fake_restart
    )
    written = []
    monkeypatch.setattr(
        web_server,
        "_write_platform_enabled",
        lambda platform, enabled: written.append((platform, enabled)),
    )

    r_ok = client.post("/api/webhooks/enable", params={"profile": "work"})
    assert r_ok.status_code == 200
    assert written == [("webhook", True)]
    assert len(restart_threads) == 1
    assert restart_threads[0][0] != main_tid  # ran in asyncio.to_thread worker!
    assert restart_threads[0][1] == "work"


def test_artifacts_kind_filter_preserves_full_cache(isolated_env):
    from hermes_state import SessionDB

    db = SessionDB(db_path=isolated_env.db_path)
    try:
        db.create_session("art-k1", source="desktop", model="claude")
        db.append_message(
            "art-k1",
            role="assistant",
            content="![img](/tmp/a.png) and [doc](https://example.com/doc) and /tmp/file.csv",
        )
    finally:
        db.close()

    client = _authed_client()
    r_img = client.get("/api/artifacts", params={"limit": 10, "kind": "image"})
    assert r_img.status_code == 200
    img_items = r_img.json()["items"]
    assert img_items and all(it["kind"] == "image" for it in img_items)

    # Full unfiltered call right after still returns links & files (cache wasn't mutated!)
    r_all = client.get("/api/artifacts", params={"limit": 10})
    assert r_all.status_code == 200
    kinds = {it["kind"] for it in r_all.json()["items"]}
    assert {"image", "link", "file"}.issubset(kinds)


def test_dashboard_cron_mutations_notify_provider_jobs_changed(isolated_env, monkeypatch):
    from hermes_cli.web_models import CronJobCreate, CronJobUpdate

    notified = []
    monkeypatch.setattr(
        web_server,
        "_notify_provider_jobs_changed_safe",
        lambda home=None: notified.append(str(home)),
    )

    created = web_server._create_cron_job_sync(
        CronJobCreate(prompt="ping", schedule="every 1h", name="wave2-test"),
        profile="work",
    )
    job_id = created["id"]
    web_server._update_cron_job_sync(
        job_id, CronJobUpdate(updates={"prompt": "pong"}), profile="work"
    )
    web_server._pause_cron_job_sync(job_id, profile="work")
    web_server._resume_cron_job_sync(job_id, profile="work")
    web_server._trigger_cron_job_sync(job_id, profile="work")
    web_server._delete_cron_job_sync(job_id, profile="work")

    assert len(notified) == 6
    assert all(h == str(isolated_env.work) for h in notified)


def test_plugins_hub_cache_isolated_per_profile(isolated_env, monkeypatch):
    from hermes_constants import get_hermes_home
    from hermes_cli import plugins_cmd

    monkeypatch.setattr(plugins_cmd, "_discover_all_plugins", lambda: [])
    monkeypatch.setattr(plugins_cmd, "_discover_context_engines", lambda: [])
    monkeypatch.setattr(
        plugins_cmd,
        "_get_current_memory_provider",
        lambda: f"mem-{get_hermes_home().name}",
    )
    monkeypatch.setattr(web_server, "_get_dashboard_plugins", lambda **kw: [])
    monkeypatch.setattr(web_server, "_discover_memory_provider_statuses", lambda: [])

    client = _authed_client()
    r_def = client.get("/api/dashboard/plugins/hub")
    r_work = client.get("/api/dashboard/plugins/hub", params={"profile": "work"})
    assert r_def.status_code == 200
    assert r_work.status_code == 200
    assert r_def.json()["providers"]["memory_provider"] == "mem-hermes_home"
    assert r_work.json()["providers"]["memory_provider"] == "mem-work"
