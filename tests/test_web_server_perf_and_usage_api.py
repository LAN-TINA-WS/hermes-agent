"""Tests for Squad B1 web_server performance fixes and canonical usage analytics."""

from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import Response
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


def _ensure_session_daily_usage_table(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS session_daily_usage (
            day TEXT NOT NULL,
            session_id TEXT NOT NULL,
            model TEXT NOT NULL,
            billing_provider TEXT NOT NULL DEFAULT '',
            billing_base_url TEXT NOT NULL DEFAULT '',
            billing_mode TEXT NOT NULL DEFAULT '',
            task TEXT NOT NULL DEFAULT '',
            api_call_count INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
            actual_cost_usd REAL NOT NULL DEFAULT 0.0,
            PRIMARY KEY (day, session_id, model, billing_provider, billing_base_url, billing_mode, task)
        )
        """
    )


@pytest.fixture
def isolated_db_env(tmp_path, monkeypatch):
    """Point HERMES_HOME and DEFAULT_DB_PATH at an isolated tmp_path."""
    import hermes_state
    from hermes_cli import profiles as profiles_mod

    home = tmp_path / "hermes_home"
    home.mkdir(parents=True, exist_ok=True)
    db_path = home / "state.db"
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setattr(hermes_state, "DEFAULT_DB_PATH", db_path)
    monkeypatch.setattr(profiles_mod, "_get_default_hermes_home", lambda: home)
    monkeypatch.setattr(profiles_mod, "_get_profiles_root", lambda: home / "profiles")

    web_server._invalidate_ro_session_db_cache()
    web_server._invalidate_analytics_cache()
    web_server._invalidate_artifacts_cache()
    try:
        yield home, db_path
    finally:
        web_server._invalidate_ro_session_db_cache()
        web_server._invalidate_analytics_cache()
        web_server._invalidate_artifacts_cache()


# ---------------------------------------------------------------------------
# 1. /api/analytics/usage & /api/analytics/models accounting
# ---------------------------------------------------------------------------


def test_usage_and_models_canonical_tokens_v26_plus_residual_zero_double_count(
    isolated_db_env,
):
    from hermes_state import SessionDB

    _home, db_path = isolated_db_env
    now = datetime.now().replace(hour=12, minute=0, second=0, microsecond=0)
    d_today = now.strftime("%Y-%m-%d")
    d_mid = (now - timedelta(days=1)).strftime("%Y-%m-%d")
    d_old = (now - timedelta(days=2)).strftime("%Y-%m-%d")
    ts_today = now.timestamp()
    ts_mid = (now - timedelta(days=1)).timestamp()
    ts_old = (now - timedelta(days=2)).timestamp()

    db = SessionDB(db_path=db_path)
    try:
        # Case A: session active pre-v26 (d_old) AND post-v26 (d_today)
        # Note: sessions.model is deliberately 'legacy-wrong-model' to verify
        # attribution uses session_daily_usage / session_model_usage, NOT sessions.model.
        db.create_session(
            session_id="s-upgrade",
            source="desktop",
            model="legacy-wrong-model",
        )
        # Case B: multi-day pre-v26 session with compacted duplicate timestamps on d_mid
        db.create_session(
            session_id="s-multi",
            source="cli",
            model="gpt-5",
        )
        # Case D: legacy session with NO session_model_usage row at all
        db.create_session(
            session_id="s-legacy",
            source="cli",
            model="legacy-only-model",
        )

        conn = db._conn
        _ensure_session_daily_usage_table(conn)

        conn.execute(
            "UPDATE sessions SET started_at=?, last_activity_at=?, tool_call_count=11 WHERE id='s-upgrade'",
            (ts_old, ts_today),
        )
        conn.execute(
            "UPDATE sessions SET started_at=?, last_activity_at=?, tool_call_count=4 WHERE id='s-multi'",
            (ts_old, ts_mid),
        )
        conn.execute(
            """
            UPDATE sessions
            SET started_at=?, last_activity_at=?, api_call_count=1,
                input_tokens=100, output_tokens=50, cache_read_tokens=200,
                cache_write_tokens=25, reasoning_tokens=10,
                estimated_cost_usd=0.05, actual_cost_usd=0.04,
                billing_provider='openrouter'
            WHERE id='s-legacy'
            """,
            (ts_today, ts_today),
        )

        # Cumulative session_model_usage for s-upgrade (main + aux)
        conn.execute(
            """
            INSERT INTO session_model_usage (
                session_id, model, billing_provider, billing_base_url, billing_mode, task,
                api_call_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd,
                first_seen, last_seen
            ) VALUES (?, ?, ?, '', '', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "s-upgrade", "claude-opus", "anthropic",
                7, 1400, 350, 5000, 600, 100, 1.40, 1.20,
                ts_old, ts_today,
            ),
        )
        # Aux compression usage on s-upgrade (single day: d_today)
        conn.execute(
            """
            INSERT INTO session_model_usage (
                session_id, model, billing_provider, billing_base_url, billing_mode, task,
                api_call_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd,
                first_seen, last_seen
            ) VALUES (?, ?, ?, '', '', 'compression', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "s-upgrade", "gemini-flash", "google",
                3, 300, 100, 700, 50, 20, 0.15, 0.10,
                ts_today, ts_today,
            ),
        )
        # Exact v26 daily row for s-upgrade on d_today only (main task)
        conn.execute(
            """
            INSERT INTO session_daily_usage (
                day, session_id, model, billing_provider, billing_base_url, billing_mode, task,
                api_call_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd
            ) VALUES (?, ?, ?, ?, '', '', '', ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                d_today, "s-upgrade", "claude-opus", "anthropic",
                2, 400, 150, 2000, 100, 40, 0.40, 0.30,
            ),
        )
        # Assistant messages for s-upgrade on d_old (2) and d_today (1)
        conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-upgrade', 'assistant', 'a', ?), ('s-upgrade', 'assistant', 'b', ?), ('s-upgrade', 'assistant', 'c', ?)",
            (ts_old + 10, ts_old + 20, ts_today + 10),
        )

        # Case B: s-multi has 400 input, 200 output, 4000 cache_read, 4 api_calls
        conn.execute(
            """
            INSERT INTO session_model_usage (
                session_id, model, billing_provider, billing_base_url, billing_mode, task,
                api_call_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd,
                first_seen, last_seen
            ) VALUES (?, ?, ?, '', '', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "s-multi", "gpt-5", "openai",
                4, 400, 200, 4000, 0, 50, 0.80, 0.80,
                ts_old, ts_mid,
            ),
        )
        # 3 distinct timestamps on d_old, and 30 compacted duplicate rows all in the SAME second on d_mid -> weight 3 vs 1 (75% / 25%)
        conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp, active, compacted) VALUES ('s-multi', 'assistant', 'm1', ?, 0, 1), ('s-multi', 'assistant', 'm2', ?, 0, 1), ('s-multi', 'assistant', 'm3', ?, 0, 1)",
            (ts_old + 1, ts_old + 2, ts_old + 3),
        )
        for idx in range(30):
            conn.execute(
                "INSERT INTO messages (session_id, role, content, timestamp, active, compacted) VALUES ('s-multi', 'assistant', ?, ?, 1, 0)",
                (f"compacted-copy-{idx}", ts_mid + 0.001 * idx),
            )
        conn.commit()
    finally:
        db.close()

    client = _authed_client()

    # --- Full 7-day window ---
    resp = client.get("/api/analytics/usage", params={"days": 7})
    assert resp.status_code == 200
    data = resp.json()

    daily_by_day = {row["day"]: row for row in data["daily"]}
    assert set(daily_by_day.keys()) == {d_old, d_mid, d_today}

    # s-upgrade pre-v26 residual (1000 in, 200 out, 3000 cr, 500 cw) -> d_old ONLY (not smeared onto d_today)
    # s-multi 75% (300 in, 150 out, 3000 cr) -> d_old; 25% (100 in, 50 out, 1000 cr) -> d_mid
    assert daily_by_day[d_old]["input_tokens"] == 1000 + 300
    assert daily_by_day[d_old]["output_tokens"] == 200 + 150
    assert daily_by_day[d_old]["cache_read_tokens"] == 3000 + 3000
    assert daily_by_day[d_old]["cache_write_tokens"] == 500
    assert daily_by_day[d_old]["prompt_tokens"] == (1300 + 6000 + 500)
    assert daily_by_day[d_old]["total_tokens"] == (1300 + 6000 + 500) + 350

    assert daily_by_day[d_mid]["input_tokens"] == 100
    assert daily_by_day[d_mid]["output_tokens"] == 50
    assert daily_by_day[d_mid]["cache_read_tokens"] == 1000

    # d_today = s-upgrade exact v26 (400 in, 150 out, 2000 cr, 100 cw)
    #         + s-upgrade aux compression (300 in, 100 out, 700 cr, 50 cw)
    #         + s-legacy (100 in, 50 out, 200 cr, 25 cw)
    assert daily_by_day[d_today]["input_tokens"] == 400 + 300 + 100
    assert daily_by_day[d_today]["output_tokens"] == 150 + 100 + 50
    assert daily_by_day[d_today]["cache_read_tokens"] == 2000 + 700 + 200
    assert daily_by_day[d_today]["cache_write_tokens"] == 100 + 50 + 25
    assert daily_by_day[d_today]["sessions"] == 2  # s-upgrade + s-legacy (deduped!)

    # Totals must equal EXACT sum (zero double-counting, includes aux, reasoning NOT added to total_tokens)
    totals = data["totals"]
    assert totals["total_sessions"] == 3
    assert totals["total_api_calls"] == 7 + 3 + 4 + 1
    assert totals["total_input"] == 1400 + 300 + 400 + 100
    assert totals["total_cache_read"] == 5000 + 700 + 4000 + 200
    assert totals["total_cache_write"] == 600 + 50 + 0 + 25
    assert totals["total_prompt"] == totals["total_input"] + totals["total_cache_read"] + totals["total_cache_write"]
    assert totals["total_output"] == 350 + 100 + 200 + 50
    assert totals["total_tokens"] == totals["total_prompt"] + totals["total_output"]
    assert totals["total_reasoning"] == 100 + 20 + 50 + 10

    # Model attribution uses session_model_usage/session_daily_usage, NOT sessions.model
    model_names = [m["model"] for m in data["by_model"]]
    assert "legacy-wrong-model" not in model_names
    assert model_names == ["claude-opus", "gpt-5", "gemini-flash", "legacy-only-model"]
    assert len(data["by_task"]) == 1
    assert data["by_task"][0]["task"] == "compression"
    assert data["by_task"][0]["total_tokens"] == 300 + 700 + 50 + 100
    assert data["by_task"][0]["models"] == ["gemini-flash"]

    # --- 1-day window: excludes d_old & d_mid completely ---
    resp_1d = client.get("/api/analytics/usage", params={"days": 1})
    assert resp_1d.status_code == 200
    d1 = resp_1d.json()
    assert [row["day"] for row in d1["daily"]] == [d_today]
    assert d1["totals"]["total_input"] == 400 + 300 + 100
    assert d1["totals"]["total_cache_read"] == 2000 + 700 + 200

    # --- /api/analytics/models matches canonical totals & sorts by total_tokens DESC ---
    m_resp = client.get("/api/analytics/models", params={"days": 7})
    assert m_resp.status_code == 200
    m_data = m_resp.json()
    assert [m["model"] for m in m_data["models"]] == [
        "claude-opus",
        "gpt-5",
        "gemini-flash",
        "legacy-only-model",
    ]
    opus = m_data["models"][0]
    assert opus["provider"] == "anthropic"
    assert opus["prompt_tokens"] == 1400 + 5000 + 600
    assert opus["total_tokens"] == 1400 + 5000 + 600 + 350
    assert opus["avg_tokens_per_session"] == pytest.approx(opus["total_tokens"] / 1)
    assert opus["tool_calls"] == 11
    assert m_data["totals"]["total_tokens"] == totals["total_tokens"]
    assert m_data["totals"]["distinct_models"] == 4


def test_usage_analytics_gracefully_handles_pre_v26_db_without_session_daily_usage(
    isolated_db_env,
):
    from hermes_state import SessionDB

    _home, db_path = isolated_db_env
    now_ts = time.time()
    db = SessionDB(db_path=db_path)
    try:
        db.create_session("pre-v26-sess", source="cli", model="claude-sonnet")
        db._conn.execute("DROP TABLE IF EXISTS session_daily_usage")
        db._conn.execute(
            """
            INSERT INTO session_model_usage (
                session_id, model, billing_provider, billing_base_url, billing_mode, task,
                api_call_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd,
                first_seen, last_seen
            ) VALUES ('pre-v26-sess', 'claude-sonnet', 'anthropic', '', '', '', 2, 500, 120, 2000, 100, 30, 0.12, 0.10, ?, ?)
            """,
            (now_ts, now_ts),
        )
        db._conn.commit()
    finally:
        db.close()

    client = _authed_client()
    u = client.get("/api/analytics/usage", params={"days": 7}).json()
    m = client.get("/api/analytics/models", params={"days": 7}).json()
    assert u["totals"]["total_tokens"] == 500 + 2000 + 100 + 120
    assert m["totals"]["total_tokens"] == 500 + 2000 + 100 + 120
    assert m["models"][0]["model"] == "claude-sonnet"


def test_usage_analytics_ttl_cache_and_data_version_invalidation(
    isolated_db_env, monkeypatch
):
    from hermes_state import SessionDB

    _home, db_path = isolated_db_env
    db = SessionDB(db_path=db_path)
    try:
        db.create_session("cache-s1", source="cli", model="m1")
        db.update_token_counts("cache-s1", input_tokens=100, output_tokens=50)
    finally:
        db.close()

    calls = []
    orig_loader = web_server._load_windowed_usage_rows

    def _counting_loader(db_arg, days):
        calls.append(days)
        return orig_loader(db_arg, days)

    monkeypatch.setattr(web_server, "_load_windowed_usage_rows", _counting_loader)

    client = _authed_client()
    r1 = client.get("/api/analytics/usage", params={"days": 7}).json()
    r2 = client.get("/api/analytics/usage", params={"days": 7}).json()
    assert len(calls) == 1  # second call served from 30s TTL cache
    assert r1["totals"]["total_tokens"] == r2["totals"]["total_tokens"] == 150

    # External write bumps PRAGMA data_version -> automatic cache invalidation!
    wdb = SessionDB(db_path=db_path)
    try:
        wdb.create_session("cache-s2", source="cli", model="m1")
        wdb.update_token_counts("cache-s2", input_tokens=200, output_tokens=100)
    finally:
        wdb.close()

    r3 = client.get("/api/analytics/usage", params={"days": 7}).json()
    assert len(calls) == 2
    assert r3["totals"]["total_tokens"] == 450


# ---------------------------------------------------------------------------
# 2. Fast GET /api/artifacts bulk endpoint
# ---------------------------------------------------------------------------


def test_artifacts_endpoint_extracts_artifacts_and_caches(isolated_db_env):
    from hermes_state import SessionDB

    _home, db_path = isolated_db_env
    db = SessionDB(db_path=db_path)
    try:
        db.create_session("art-sess-1", source="desktop", model="claude")
        db.set_session_title("art-sess-1", "Artifact Demo")
        db.append_message(
            "art-sess-1",
            role="user",
            content="Please ignore https://user-only.example.com/ignored.png",
        )
        db.append_message(
            "art-sess-1",
            role="assistant",
            content=(
                "Here is the chart ![chart](/tmp/outputs/chart.png) "
                "and docs [guide](https://docs.example.com/intro) "
                "plus Windows report C:\\Users\\demo\\report.pdf."
            ),
            tool_calls=[
                {
                    "function": {
                        "name": "write_file",
                        "arguments": json.dumps({"path": "/tmp/outputs/data.csv"}),
                    }
                }
            ],
        )
        db.append_message(
            "art-sess-1",
            role="tool",
            tool_name="generate_image",
            content=json.dumps({"image_url": "https://cdn.example.com/render.webp"}),
        )
    finally:
        db.close()

    client = _authed_client()
    r1 = client.get("/api/artifacts", params={"limit": 10})
    assert r1.status_code == 200
    body1 = r1.json()
    assert body1["cached"] is False
    assert body1["total_sessions_scanned"] == 1

    by_val = {item["value"]: item for item in body1["items"]}
    # User messages are excluded (mirrors artifact-utils.ts)
    assert "https://user-only.example.com/ignored.png" not in by_val
    assert by_val["/tmp/outputs/chart.png"]["kind"] == "image"
    assert by_val["https://cdn.example.com/render.webp"]["kind"] == "image"
    assert by_val["https://docs.example.com/intro"]["kind"] == "link"
    assert by_val["C:\\Users\\demo\\report.pdf"]["kind"] == "file"
    assert by_val["/tmp/outputs/data.csv"]["kind"] == "file"
    assert by_val["/tmp/outputs/chart.png"]["sessionTitle"] == "Artifact Demo"

    # Second call hits cache
    r2 = client.get("/api/artifacts", params={"limit": 10})
    assert r2.status_code == 200
    body2 = r2.json()
    assert body2["cached"] is True
    assert len(body2["items"]) == len(body1["items"])

    # Writing new artifact busts cache via PRAGMA data_version
    wdb = SessionDB(db_path=db_path)
    try:
        wdb.append_message(
            "art-sess-1",
            role="assistant",
            content="New file: /tmp/outputs/new.json",
        )
    finally:
        wdb.close()

    r3 = client.get("/api/artifacts", params={"limit": 10})
    body3 = r3.json()
    assert body3["cached"] is False
    assert any(item["value"] == "/tmp/outputs/new.json" for item in body3["items"])


# ---------------------------------------------------------------------------
# 3. Process-wide Read-Only SessionDB Pool
# ---------------------------------------------------------------------------


def test_ro_session_db_pool_reuses_handle_and_invalidates(isolated_db_env):
    from hermes_state import SessionDB

    _home, db_path = isolated_db_env
    seed = SessionDB(db_path=db_path)
    seed.create_session("pool-s1", source="cli")
    seed.close()

    db1 = web_server._open_session_db_for_profile(None, read_only=True)
    raw1 = object.__getattribute__(db1, "_db")
    conn1 = raw1._conn
    db1.close()  # must be a no-op on pooled wrapper
    assert raw1._conn is conn1

    db2 = web_server._open_session_db_for_profile(None, read_only=True)
    raw2 = object.__getattribute__(db2, "_db")
    assert raw2 is raw1
    db2.close()

    web_server._invalidate_ro_session_db_cache(db_path)
    assert raw1._conn is None

    db3 = web_server._open_session_db_for_profile(None, read_only=True)
    raw3 = object.__getattribute__(db3, "_db")
    assert raw3 is not raw1
    db3.close()


# ---------------------------------------------------------------------------
# 4. Messaging hoisting, Model endpoints, System stats, Gateway config/status
# ---------------------------------------------------------------------------


def test_messaging_platforms_hoists_liveness_and_gateway_config_once(
    isolated_db_env, monkeypatch
):
    import gateway.config as gw_cfg

    liveness_calls = 0
    config_calls = 0

    def _fake_liveness(**kwargs):
        nonlocal liveness_calls
        liveness_calls += 1
        return SimpleNamespace(running=False, pid=None, health_body=None)

    orig_load_gw = gw_cfg.load_gateway_config

    def _counting_load_gw():
        nonlocal config_calls
        config_calls += 1
        return orig_load_gw()

    monkeypatch.setattr(web_server, "resolve_gateway_liveness", _fake_liveness)
    monkeypatch.setattr(gw_cfg, "load_gateway_config", _counting_load_gw)

    client = _authed_client()
    resp = client.get("/api/messaging/platforms")
    assert resp.status_code == 200
    assert len(resp.json()["platforms"]) >= 10
    assert liveness_calls == 1
    assert config_calls == 1


def test_recommended_default_short_circuits_empty_and_disables_custom_probes(
    monkeypatch,
):
    import hermes_cli.inventory as inv

    captured_kwargs = []

    def _fake_build(ctx, **kwargs):
        captured_kwargs.append(kwargs)
        return {
            "providers": [
                {"slug": "openrouter", "models": ["openai/gpt-4o-mini"]}
            ]
        }

    monkeypatch.setattr(inv, "build_models_payload", _fake_build)
    monkeypatch.setattr(inv, "load_picker_context", lambda: SimpleNamespace())

    client = _authed_client()
    # Empty provider must short-circuit without calling build_models_payload
    r_empty = client.get("/api/model/recommended-default")
    assert r_empty.status_code == 200
    assert r_empty.json() == {"provider": "", "model": "", "free_tier": None}
    assert captured_kwargs == []

    # Non-Nous provider must disable custom provider probes
    r_or = client.get("/api/model/recommended-default", params={"provider": "openrouter"})
    assert r_or.status_code == 200
    assert r_or.json()["provider"] == "openrouter"
    assert len(captured_kwargs) == 1
    assert captured_kwargs[0]["probe_custom_providers"] is False
    assert captured_kwargs[0]["probe_current_custom_provider"] is False


def test_system_stats_non_blocking_cpu_percent_and_snapshot_cache(
    isolated_db_env, monkeypatch
):
    import psutil

    cpu_intervals = []
    orig_cpu = psutil.cpu_percent

    def _spy_cpu_percent(interval=None, *args, **kwargs):
        cpu_intervals.append(interval)
        return 12.5

    monkeypatch.setattr(psutil, "cpu_percent", _spy_cpu_percent)
    # Reset snapshot cache so our spy is exercised on first call
    with web_server._SYSTEM_STATS_SNAPSHOT_LOCK:
        web_server._SYSTEM_STATS_SNAPSHOT_CACHE["ts"] = 0.0
        web_server._SYSTEM_STATS_SNAPSHOT_CACHE["data"] = None
    monkeypatch.setattr(web_server, "_PSUTIL_CPU_PRIMED", False)

    client = _authed_client()
    r1 = client.get("/api/system/stats")
    assert r1.status_code == 200
    assert r1.json()["cpu_percent"] == 12.5
    assert cpu_intervals and all(iv is None for iv in cpu_intervals)

    count_after_first = len(cpu_intervals)
    t0 = time.perf_counter()
    r2 = client.get("/api/system/stats")
    warm_ms = (time.perf_counter() - t0) * 1000.0
    assert r2.status_code == 200
    assert len(cpu_intervals) == count_after_first  # 2s snapshot cache hit!
    assert warm_ms < 50.0


def test_gateway_config_uses_csafeloader_and_mtime_cache(tmp_path, monkeypatch):
    import yaml
    from gateway import config as gw_cfg

    home = tmp_path / "gw_home"
    home.mkdir()
    (home / "config.yaml").write_text("gateway:\n  multiplex_profiles: false\n", encoding="utf-8")
    monkeypatch.setenv("HERMES_HOME", str(home))
    gw_cfg.invalidate_gateway_config_cache()

    loaders_used = []
    orig_load = yaml.load

    def _spy_load(stream, Loader=None):
        loaders_used.append(Loader)
        return orig_load(stream, Loader=Loader)

    monkeypatch.setattr(yaml, "load", _spy_load)

    c1 = gw_cfg.load_gateway_config()
    count_after_c1 = len(loaders_used)
    c2 = gw_cfg.load_gateway_config()
    assert c1.multiplex_profiles is False
    assert c2.multiplex_profiles is False
    assert count_after_c1 >= 1
    assert len(loaders_used) == count_after_c1  # second call hit mtime cache
    expected_loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    assert loaders_used[0] is expected_loader


def test_gateway_status_pid_exists_skips_process_status_on_windows(monkeypatch):
    import psutil
    from gateway import status as gw_status

    if os.name != "nt":
        pytest.skip("Windows-specific fast path")

    def _boom_process(_pid):
        raise AssertionError("psutil.Process() must not be called on Windows")

    monkeypatch.setattr(psutil, "Process", _boom_process)
    assert gw_status._pid_exists(os.getpid()) is True
    assert gw_status._pid_exists(999_999_999) is False


# ---------------------------------------------------------------------------
# 5. Router & web_git fixes
# ---------------------------------------------------------------------------


def test_mcp_catalog_calls_installed_servers_once(monkeypatch):
    from hermes_cli import mcp_catalog
    from hermes_cli.web_routers import mcp as mcp_router

    calls = 0

    def _fake_installed():
        nonlocal calls
        calls += 1
        return {"srv-a": {"enabled": True}, "srv-b": {"enabled": False}}

    def _make_entry(name):
        return SimpleNamespace(
            name=name,
            description=f"desc {name}",
            source="official",
            transport=SimpleNamespace(type="stdio", command="echo", args=[], url=None),
            auth=SimpleNamespace(type="none", env=[]),
            install=None,
            tools=SimpleNamespace(default_enabled=None),
            post_install="",
        )

    monkeypatch.setattr(
        mcp_catalog,
        "list_catalog",
        lambda: [_make_entry("srv-a"), _make_entry("srv-b"), _make_entry("srv-c")],
    )
    monkeypatch.setattr(mcp_catalog, "installed_servers", _fake_installed)
    monkeypatch.setattr(mcp_catalog, "catalog_diagnostics", lambda: [])

    res = asyncio.run(mcp_router.list_mcp_catalog())
    assert calls == 1
    by_name = {e["name"]: e for e in res["entries"]}
    assert by_name["srv-a"]["installed"] is True and by_name["srv-a"]["enabled"] is True
    assert by_name["srv-b"]["installed"] is True and by_name["srv-b"]["enabled"] is False
    assert by_name["srv-c"]["installed"] is False and by_name["srv-c"]["enabled"] is False


def test_session_search_batch_compact_and_large_messages_offload(monkeypatch):
    from hermes_cli.web_routers import sessions as sessions_router

    batch_calls = []

    class _FakeDB:
        def search_sessions_by_id(self, *a, **kw):
            return [
                {"id": "s1", "preview": "p1", "source": "cli", "model": "m", "started_at": 100},
                {"id": "s2", "preview": "p2", "source": "cli", "model": "m", "started_at": 200},
            ]

        def search_messages(self, *a, **kw):
            return []

        def get_session(self, sid):
            return {"id": sid, "parent_session_id": None}

        def get_compression_tip(self, sid):
            return sid

        def _get_session_rich_rows_batch(self, sids, compact_rows=False):
            batch_calls.append((list(sids), compact_rows))
            return {
                sid: {"id": sid, "title": f"Title {sid}", "started_at": 100, "last_active": 100}
                for sid in sids
            }

        def get_session_rich_row(self, *a, **kw):
            raise AssertionError("N+1 get_session_rich_row should not be called")

        def resolve_session_id(self, sid):
            return sid

        def resolve_resume_session_id(self, sid):
            return sid

        def get_messages(self, sid, **kw):
            return [{"role": "assistant", "content": "x" * 2000} for _ in range(25)]

        def close(self):
            pass

    monkeypatch.setattr(
        web_server, "_open_session_db_for_profile", lambda p, read_only=True: _FakeDB()
    )

    search_res = asyncio.run(sessions_router.search_sessions(q="s", limit=10))
    assert len(batch_calls) == 1
    assert batch_calls[0] == (["s1", "s2"], True)
    assert [r["title"] for r in search_res["results"]] == ["Title s1", "Title s2"]

    msg_res = asyncio.run(
        sessions_router.get_session_messages("s1", limit=None, offset=0)
    )
    assert isinstance(msg_res, Response)
    assert msg_res.media_type == "application/json"
    decoded = json.loads(msg_res.body.decode("utf-8"))
    assert decoded["session_id"] == "s1"
    assert len(decoded["messages"]) == 25


def test_profiles_sessions_and_cron_use_profiles_to_serve(isolated_db_env, monkeypatch):
    from hermes_cli import profiles as profiles_mod

    home, _ = isolated_db_env
    served_calls = []

    def _fake_profiles_to_serve(multiplex: bool):
        served_calls.append(multiplex)
        return [("default", home)]

    def _boom_list_profiles():
        raise AssertionError("list_profiles() must not be called on hot paths")

    monkeypatch.setattr(profiles_mod, "profiles_to_serve", _fake_profiles_to_serve)
    monkeypatch.setattr(profiles_mod, "list_profiles", _boom_list_profiles)

    client = _authed_client()
    assert client.get("/api/profiles/sessions").status_code == 200
    assert client.get("/api/profiles/sessions/sidebar").status_code == 200
    cron_dicts = web_server._cron_profile_dicts()
    assert cron_dicts == [{"name": "default", "path": str(home)}]
    assert served_calls == [True, True, True]


def test_web_git_caches_and_skips_numstat_on_clean_repo(tmp_path, monkeypatch):
    from hermes_cli import web_git

    repo = tmp_path / "clean_repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    (repo / "a.txt").write_text("hello\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-qm", "init"], cwd=repo, check=True)

    web_git.clear_git_caches()
    git_calls = []
    orig_git = web_git._git

    def _spy_git(cwd, args, **kwargs):
        git_calls.append(list(args))
        return orig_git(cwd, args, **kwargs)

    monkeypatch.setattr(web_git, "_git", _spy_git)

    s1 = web_git.repo_status(str(repo))
    assert s1 is not None and s1["changed"] == 0
    # Clean repo must NEVER invoke git diff --numstat
    assert not any(args[:2] == ["diff", "--numstat"] for args in git_calls)

    calls_after_first = len(git_calls)
    s2 = web_git.repo_status(str(repo))
    assert s2 == s1
    assert len(git_calls) == calls_after_first  # 3s status cache hit!

    # review_ship_info caches gh auth & pr view
    gh_calls = []

    def _fake_gh(cwd, args):
        gh_calls.append(list(args))
        if args[:2] == ["auth", "status"]:
            return True, "logged in"
        return True, json.dumps({"url": "https://github.com/o/r/pull/1", "state": "OPEN", "number": 1})

    monkeypatch.setattr(web_git, "_gh", _fake_gh)
    ship1 = web_git.review_ship_info(str(repo))
    ship2 = web_git.review_ship_info(str(repo))
    assert ship1 == ship2
    assert ship1["ghReady"] is True and ship1["pr"]["number"] == 1
    assert len(gh_calls) == 2  # both ran once (in parallel); second call was 100% cached
