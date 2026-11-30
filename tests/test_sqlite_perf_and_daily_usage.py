"""Regression and performance tests for Schema v26, daily usage rollups,
SQLite engine pragmas/concurrency, search speedups, InsightsEngine active-window
fixes, and normalize_usage hardening.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

import hermes_state
from agent.insights import InsightsEngine
from agent.usage_pricing import normalize_usage
from hermes_state import (
    SCHEMA_VERSION,
    SessionDB,
    apply_database_pragmas,
    apply_wal_with_fallback,
)


def _enable_wal(monkeypatch) -> None:
    monkeypatch.setattr(
        hermes_state,
        "is_sqlite_wal_reset_vulnerable",
        lambda version_info=None: False,
    )


def _index_names(conn: sqlite3.Connection) -> set[str]:
    return {
        row[0]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'index'"
        ).fetchall()
    }


def _table_names(conn: sqlite3.Connection) -> set[str]:
    return {
        row[0]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        ).fetchall()
    }


# =========================================================================
# 1. Schema v26, v25->v26 migration, indexes, clean-open active guard, stat1
# =========================================================================


class TestSchemaV26AndIndexes:
    EXPECTED_V26_INDEXES = {
        "idx_session_daily_usage_day",
        "idx_session_daily_usage_session",
        "idx_messages_tool_name_by_session",
        "idx_messages_session_user_ts",
        "idx_sessions_pinned",
        "idx_messages_timestamp_role",
    }

    def test_fresh_db_is_v26_with_daily_usage_and_indexes_and_stat1(self, tmp_path):
        assert SCHEMA_VERSION == 26
        db_path = tmp_path / "fresh.db"
        db = SessionDB(db_path=db_path)
        try:
            ver = db._conn.execute("SELECT version FROM schema_version").fetchone()[0]
            assert ver == 26
            assert "session_daily_usage" in _table_names(db._conn)
            assert self.EXPECTED_V26_INDEXES.issubset(_index_names(db._conn))

            # Verify composite PK columns on session_daily_usage
            pk_cols = [
                row[1]
                for row in sorted(
                    (
                        r
                        for r in db._conn.execute(
                            "PRAGMA table_info('session_daily_usage')"
                        ).fetchall()
                        if r[5] > 0
                    ),
                    key=lambda r: r[5],
                )
            ]
            assert pk_cols == [
                "day",
                "session_id",
                "model",
                "billing_provider",
                "billing_base_url",
                "billing_mode",
                "task",
            ]

            # Initial bounded PRAGMA optimize populated sqlite_stat1
            assert "sqlite_stat1" in _table_names(db._conn)
        finally:
            db.close()

    def test_v25_to_v26_migration_creates_table_and_indexes(self, tmp_path):
        db_path = tmp_path / "legacy_v25.db"
        db = SessionDB(db_path=db_path)
        # Seed a session & message, then roll the DB back to v25 shape
        db.create_session("s-legacy", source="cli", model="gpt-4o")
        db.append_message("s-legacy", role="user", content="hello from v25")
        db._conn.execute("DROP TABLE IF EXISTS session_daily_usage")
        for idx in self.EXPECTED_V26_INDEXES:
            db._conn.execute(f"DROP INDEX IF EXISTS {idx}")
        db._conn.execute("UPDATE schema_version SET version = 25")
        db._conn.commit()
        db.close()

        # Reopen — should migrate cleanly from v25 -> v26
        migrated = SessionDB(db_path=db_path)
        try:
            ver = migrated._conn.execute(
                "SELECT version FROM schema_version"
            ).fetchone()[0]
            assert ver == 26
            assert "session_daily_usage" in _table_names(migrated._conn)
            assert self.EXPECTED_V26_INDEXES.issubset(_index_names(migrated._conn))
            # Existing session and message preserved
            assert migrated.get_session("s-legacy") is not None
            assert migrated.message_count("s-legacy") == 1
        finally:
            migrated.close()

    def test_clean_db_skips_unnecessary_active_null_update_on_reopen(self, tmp_path):
        db_path = tmp_path / "clean_active.db"
        db = SessionDB(db_path=db_path)
        db.create_session("s1", source="cli")
        db.append_message("s1", role="user", content="clean row")
        db.close()

        statements: list[str] = []
        orig_connect = sqlite3.connect

        class _TracingConnection(sqlite3.Connection):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.set_trace_callback(statements.append)

        # Open a second time via direct tracing check on _init_schema
        reopened = SessionDB(db_path=db_path)
        try:
            reopened._conn.set_trace_callback(statements.append)
            reopened._init_schema()
            reopened._conn.set_trace_callback(None)
            assert not any(
                "update messages set active = 1 where active is null" in s.lower()
                for s in statements
            )
            assert any(
                "select 1 from messages where active is null limit 1" in s.lower()
                for s in statements
            )
        finally:
            reopened.close()


# =========================================================================
# 2. Atomic daily usage upsert (main + auxiliary + cascade delete)
# =========================================================================


class TestSessionDailyUsageUpsert:
    def test_main_and_aux_usage_upsert_and_cascade_delete(self, tmp_path):
        db = SessionDB(db_path=tmp_path / "daily.db")
        try:
            db.create_session("s-daily", source="cli", model="gpt-4o")
            today = datetime.fromtimestamp(time.time()).strftime("%Y-%m-%d")

            # Two incremental main-loop calls on same route
            db.update_token_counts(
                "s-daily",
                input_tokens=1000,
                output_tokens=200,
                cache_read_tokens=300,
                cache_write_tokens=50,
                reasoning_tokens=40,
                estimated_cost_usd=0.05,
                actual_cost_usd=0.04,
                model="gpt-4o",
                billing_provider="openai",
                billing_base_url="https://api.openai.com/v1",
                billing_mode="official_docs_snapshot",
                api_call_count=1,
            )
            db.update_token_counts(
                "s-daily",
                input_tokens=500,
                output_tokens=100,
                cache_read_tokens=150,
                cache_write_tokens=25,
                reasoning_tokens=20,
                estimated_cost_usd=0.02,
                actual_cost_usd=0.01,
                model="gpt-4o",
                billing_provider="openai",
                billing_base_url="https://api.openai.com/v1",
                billing_mode="official_docs_snapshot",
                api_call_count=1,
            )

            # Auxiliary usage call on a different model/task
            db.record_auxiliary_usage(
                "s-daily",
                "vision",
                model="gemini-2.5-flash",
                billing_provider="google",
                input_tokens=800,
                output_tokens=120,
                cache_read_tokens=100,
                cache_write_tokens=10,
                reasoning_tokens=5,
                estimated_cost_usd=0.003,
            )
            db.record_auxiliary_usage(
                "s-daily",
                "vision",
                model="gemini-2.5-flash",
                billing_provider="google",
                input_tokens=200,
                output_tokens=30,
                estimated_cost_usd=0.001,
            )

            rows = db._conn.execute(
                "SELECT * FROM session_daily_usage WHERE session_id = ? ORDER BY task",
                ("s-daily",),
            ).fetchall()
            assert len(rows) == 2

            main_row = dict(rows[0])
            assert main_row["day"] == today
            assert main_row["task"] == ""
            assert main_row["model"] == "gpt-4o"
            assert main_row["billing_provider"] == "openai"
            assert main_row["api_call_count"] == 2
            assert main_row["input_tokens"] == 1500
            assert main_row["output_tokens"] == 300
            assert main_row["cache_read_tokens"] == 450
            assert main_row["cache_write_tokens"] == 75
            assert main_row["reasoning_tokens"] == 60
            assert main_row["estimated_cost_usd"] == pytest.approx(0.07)
            assert main_row["actual_cost_usd"] == pytest.approx(0.05)

            aux_row = dict(rows[1])
            assert aux_row["day"] == today
            assert aux_row["task"] == "vision"
            assert aux_row["model"] == "gemini-2.5-flash"
            assert aux_row["billing_provider"] == "google"
            assert aux_row["api_call_count"] == 2
            assert aux_row["input_tokens"] == 1000
            assert aux_row["output_tokens"] == 150
            assert aux_row["cache_read_tokens"] == 100
            assert aux_row["cache_write_tokens"] == 10
            assert aux_row["reasoning_tokens"] == 5
            assert aux_row["estimated_cost_usd"] == pytest.approx(0.004)

            # ON DELETE CASCADE removes daily usage rows when session is deleted
            db.delete_session("s-daily")
            remaining = db._conn.execute(
                "SELECT COUNT(*) FROM session_daily_usage WHERE session_id = ?",
                ("s-daily",),
            ).fetchone()[0]
            assert remaining == 0
        finally:
            db.close()


# =========================================================================
# 3. SQLite Engine Pragmas, WAL Synchronous Mode, Lazy Read-Only FTS Probe
# =========================================================================


class TestEnginePragmasWalAndLazyFts:
    def test_database_pragmas_defaults_and_user_overrides(self, tmp_path, monkeypatch):
        conn = sqlite3.connect(str(tmp_path / "p.db"))
        try:
            # Unset in config -> sensible defaults applied
            monkeypatch.setattr("hermes_cli.config.load_config_readonly", lambda: {})
            apply_database_pragmas(conn, db_label="test.db")
            assert conn.execute("PRAGMA cache_size").fetchone()[0] == -65536
            assert conn.execute("PRAGMA mmap_size").fetchone()[0] == 268435456
            assert conn.execute("PRAGMA temp_store").fetchone()[0] == 2

            # Explicit user config overrides honored
            monkeypatch.setattr(
                "hermes_cli.config.load_config_readonly",
                lambda: {
                    "database": {
                        "cache_size": -16000,
                        "mmap_size": 1048576,
                        "temp_store": 1,
                    }
                },
            )
            apply_database_pragmas(conn, db_label="test.db")
            assert conn.execute("PRAGMA cache_size").fetchone()[0] == -16000
            assert conn.execute("PRAGMA mmap_size").fetchone()[0] == 1048576
            assert conn.execute("PRAGMA temp_store").fetchone()[0] == 1
        finally:
            conn.close()

    def test_wal_synchronous_normal_non_darwin_and_full_darwin(
        self, tmp_path, monkeypatch
    ):
        _enable_wal(monkeypatch)
        # Non-macOS (e.g. win32 / linux) -> synchronous=NORMAL (1)
        monkeypatch.setattr(hermes_state.sys, "platform", "win32")
        conn_win = sqlite3.connect(str(tmp_path / "win.db"), isolation_level=None)
        try:
            assert apply_wal_with_fallback(conn_win) == "wal"
            assert conn_win.execute("PRAGMA synchronous").fetchone()[0] == 1
        finally:
            conn_win.close()

        # macOS -> synchronous=FULL (2)
        monkeypatch.setattr(hermes_state.sys, "platform", "darwin")
        conn_mac = sqlite3.connect(str(tmp_path / "mac.db"), isolation_level=None)
        try:
            assert apply_wal_with_fallback(conn_mac) == "wal"
            assert conn_mac.execute("PRAGMA synchronous").fetchone()[0] == 2
        finally:
            conn_mac.close()

    def test_read_only_open_defers_fts_probing_until_search(self, tmp_path):
        db_path = tmp_path / "ro_lazy.db"
        w = SessionDB(db_path=db_path)
        w.create_session("s1", source="cli")
        w.append_message("s1", role="user", content="lazyftsneedle 大别山测试")
        w.close()

        ro = SessionDB(db_path=db_path, read_only=True)
        try:
            # No virtual table probes happened yet during __init__
            assert ro._fts_probe_pending is True
            assert ro._fts_enabled_val is None
            assert ro._trigram_available_val is None

            # Non-search read does NOT trigger FTS probe
            assert ro.get_session("s1") is not None
            assert ro._fts_probe_pending is True

            # First search triggers lazy probe and returns results
            hits = ro.search_messages("lazyftsneedle")
            assert ro._fts_probe_pending is False
            assert ro._fts_enabled is True
            assert ro._trigram_available is True
            assert [m["session_id"] for m in hits] == ["s1"]

            cjk_hits = ro.search_messages("大别山")
            assert [m["session_id"] for m in cjk_hits] == ["s1"]
        finally:
            ro.close()


# =========================================================================
# 4. list_sessions_rich top_page CTE parity & search_sessions_by_id compact
# =========================================================================


class TestListSessionsRichAndSearchPerf:
    def test_list_sessions_rich_top_page_parity_filters_and_pinned(self, tmp_path):
        db = SessionDB(db_path=tmp_path / "rich.db")
        try:
            now = time.time()
            # Create 15 sessions with distinct timestamps and system prompts
            for i in range(15):
                sid = f"sess_{i:02d}"
                db.create_session(
                    sid,
                    source="cron" if i < 10 else "cli",
                    model="gpt-4o",
                    system_prompt=f"system prompt {i}",
                )
                db.append_message(sid, role="user", content=f"user hello {i}")
                db._conn.execute(
                    "UPDATE sessions SET started_at = ? WHERE id = ?",
                    (now - (20 - i) * 60, sid),
                )
                db._conn.execute(
                    "UPDATE messages SET timestamp = ? WHERE session_id = ?",
                    (now - (20 - i) * 60 + 5, sid),
                )
            # Pin the oldest session so it falls outside LIMIT 3
            db.set_session_pinned("sess_00", True)
            # Add a compression chain: sess_01 -> sess_01_tip (most recently active!)
            db.end_session("sess_01", "compression")
            db.create_session(
                "sess_01_tip",
                source="cron",
                model="gpt-4o",
                parent_session_id="sess_01",
            )
            db.append_message("sess_01_tip", role="user", content="continued tip msg")
            db._conn.execute(
                "UPDATE sessions SET started_at = ? WHERE id = 'sess_01_tip'",
                (now + 100,),
            )
            db._conn.execute(
                "UPDATE messages SET timestamp = ? WHERE session_id = 'sess_01_tip'",
                (now + 105,),
            )
            db._conn.commit()

            # order_by_last_active=True: sess_01_tip must surface first (projected from sess_01)
            page_active = db.list_sessions_rich(
                limit=3,
                offset=0,
                order_by_last_active=True,
                include_pinned=True,
            )
            ids_active = [r["id"] for r in page_active]
            assert ids_active[0] == "sess_01_tip"
            assert page_active[0]["_lineage_root_id"] == "sess_01"
            assert page_active[0]["preview"] == "continued tip msg"
            assert "sess_00" in ids_active  # pinned back-fill

            # compact_rows=True omits system_prompt while keeping identical ids/previews
            page_compact = db.list_sessions_rich(
                limit=3,
                offset=0,
                order_by_last_active=True,
                include_pinned=True,
                compact_rows=True,
            )
            assert [r["id"] for r in page_compact] == ids_active
            assert [r["preview"] for r in page_compact] == [
                r["preview"] for r in page_active
            ]
            assert all("system_prompt" not in r for r in page_compact)
            assert all("system_prompt" in r for r in page_active)

            # order_by_last_active=False with offset/limit
            page_started = db.list_sessions_rich(
                source="cli",
                limit=2,
                offset=1,
                order_by_last_active=False,
            )
            assert [r["id"] for r in page_started] == ["sess_13", "sess_12"]
            assert page_started[0]["preview"] == "user hello 13"

            # search_sessions_by_id returns compact rows with exact > prefix > substring ranking
            by_id = db.search_sessions_by_id("sess_01", limit=5)
            assert by_id
            assert by_id[0]["id"] == "sess_01_tip"
            assert by_id[0]["_lineage_root_id"] == "sess_01"
            assert all("system_prompt" not in r for r in by_id)
        finally:
            db.close()

    def test_search_messages_context_row_value_tiebreak_and_no_content_leak(
        self, tmp_path
    ):
        db = SessionDB(db_path=tmp_path / "search_ctx.db")
        try:
            db.create_session("s-ctx", source="cli")
            same_ts = 1_700_000_000.0
            db.append_message("s-ctx", role="user", content="before msg", timestamp=same_ts)
            db.append_message(
                "s-ctx", role="assistant", content="unique_target_token_xyz", timestamp=same_ts
            )
            db.append_message("s-ctx", role="user", content="after msg", timestamp=same_ts)

            hits = db.search_messages("unique_target_token_xyz")
            assert len(hits) == 1
            hit = hits[0]
            assert "content" not in hit
            assert "unique_target_token_xyz" in hit["snippet"]
            assert [c["content"] for c in hit["context"]] == [
                "before msg",
                "unique_target_token_xyz",
                "after msg",
            ]
        finally:
            db.close()


# =========================================================================
# 5. InsightsEngine active-window, single-scan, index plan, top-sessions
# =========================================================================


class TestInsightsActiveWindowAndPerf:
    def test_long_running_session_recent_tool_and_skill_calls_included(self, tmp_path):
        db = SessionDB(db_path=tmp_path / "insights_active.db")
        try:
            now = time.time()
            day = 86400

            # Long-running session started 60 days ago!
            db.create_session("s-long", source="cli", model="gpt-4o")
            db._conn.execute(
                "UPDATE sessions SET started_at = ? WHERE id = 's-long'",
                (now - 60 * day,),
            )
            # Old tool/skill call 45 days ago -> must be EXCLUDED from 7-day window
            db.append_message(
                "s-long",
                role="assistant",
                content="old work",
                tool_calls=[
                    {"function": {"name": "terminal"}},
                    {"function": {"name": "skill_view", "arguments": '{"name":"old-skill"}'}},
                ],
                timestamp=now - 45 * day,
            )
            db.append_message(
                "s-long",
                role="tool",
                content="old out",
                tool_name="terminal",
                timestamp=now - 45 * day + 1,
            )
            # Recent tool/skill call 2 days ago -> MUST be INCLUDED in 7-day window!
            db.append_message(
                "s-long",
                role="assistant",
                content="recent work",
                tool_calls=[
                    {"function": {"name": "read_file"}},
                    {"function": {"name": "skill_view", "arguments": '{"name":"active-skill"}'}},
                    {"function": {"name": "skill_manage", "arguments": '{"name":"active-skill"}'}},
                ],
                timestamp=now - 2 * day,
            )
            db.append_message(
                "s-long",
                role="tool",
                content="recent out",
                tool_name="read_file",
                timestamp=now - 2 * day + 1,
            )
            # Another session on telegram with recent tool call (to test source filter)
            db.create_session("s-tg", source="telegram", model="gpt-4o")
            db._conn.execute(
                "UPDATE sessions SET started_at = ? WHERE id = 's-tg'",
                (now - 50 * day,),
            )
            db.append_message(
                "s-tg",
                role="assistant",
                content="tg work",
                tool_calls=[{"function": {"name": "web_search"}}],
                timestamp=now - 1 * day,
            )
            db._conn.commit()

            engine = InsightsEngine(db)

            # Unfiltered 7-day breakdown includes recent work from 60-day-old sessions
            # and excludes 45-day-old calls.
            breakdown = engine.get_usage_breakdown(days=7)
            tool_map = {t["tool"]: t["count"] for t in breakdown["tools"]}
            assert tool_map.get("read_file") == 1
            assert tool_map.get("web_search") == 1
            assert "terminal" not in tool_map

            skill_names = {s["skill"]: s for s in breakdown["skills"]["top_skills"]}
            assert "active-skill" in skill_names
            assert skill_names["active-skill"]["view_count"] == 1
            assert skill_names["active-skill"]["manage_count"] == 1
            assert "old-skill" not in skill_names

            # Source-filtered 7-day breakdown scopes to cli only
            cli_breakdown = engine.get_usage_breakdown(days=7, source="cli")
            cli_tools = {t["tool"]: t["count"] for t in cli_breakdown["tools"]}
            assert cli_tools.get("read_file") == 1
            assert "web_search" not in cli_tools

            # Verify get_usage_breakdown runs only ONE assistant tool_calls scan
            traced: list[str] = []
            db._conn.set_trace_callback(traced.append)
            try:
                engine.get_usage_breakdown(days=7)
            finally:
                db._conn.set_trace_callback(None)
            assistant_scans = [
                q for q in traced if "m.tool_calls" in q and "select" in q.lower()
            ]
            assert len(assistant_scans) == 1

            # Verify unfiltered assistant query uses idx_messages_timestamp_role
            plan = "\n".join(
                row["detail"]
                for row in db._conn.execute(
                    "EXPLAIN QUERY PLAN " + InsightsEngine._GET_TOOL_CALLS_ALL,
                    (now - 7 * day,),
                ).fetchall()
            )
            assert "idx_messages_timestamp_role" in plan
            assert "INDEXED BY" not in InsightsEngine._GET_TOOL_CALLS_ALL
        finally:
            db.close()

    def test_top_sessions_most_tokens_includes_cache_tokens(self, tmp_path):
        db = SessionDB(db_path=tmp_path / "top_tokens.db")
        try:
            db.create_session("s-plain", source="cli", model="gpt-4o")
            db.update_token_counts("s-plain", input_tokens=50_000, output_tokens=10_000)

            db.create_session("s-cached", source="cli", model="gpt-4o")
            db.update_token_counts(
                "s-cached",
                input_tokens=5_000,
                output_tokens=5_000,
                cache_read_tokens=200_000,
                cache_write_tokens=40_000,
            )

            report = InsightsEngine(db).generate(days=30)
            most_tokens = next(
                t for t in report["top_sessions"] if t["label"] == "Most tokens"
            )
            assert most_tokens["session_id"] == "s-cached"
            assert most_tokens["value"] == "250,000 tokens"
        finally:
            db.close()


# =========================================================================
# 6. normalize_usage() dict + cache_creation handling
# =========================================================================


class TestNormalizeUsageHardening:
    def test_dict_usage_with_nested_details_and_cost(self):
        usage = {
            "prompt_tokens": 1000,
            "completion_tokens": 250,
            "prompt_tokens_details": {
                "cached_tokens": 400,
                "cache_creation_tokens": 150,
            },
            "completion_tokens_details": {
                "reasoning_tokens": 90,
            },
            "cost": 0.0123,
        }
        norm = normalize_usage(usage, provider="openrouter", api_mode="chat_completions")
        assert norm.cache_read_tokens == 400
        assert norm.cache_write_tokens == 150
        assert norm.input_tokens == 450
        assert norm.output_tokens == 250
        assert norm.reasoning_tokens == 90
        assert norm.actual_cost_usd == pytest.approx(0.0123)

    def test_chat_completions_cache_creation_input_tokens_in_prompt_details(self):
        usage = SimpleNamespace(
            prompt_tokens=2000,
            completion_tokens=300,
            prompt_tokens_details=SimpleNamespace(
                cached_tokens=600,
                cache_creation_input_tokens=400,
            ),
        )
        norm = normalize_usage(usage, provider="openai", api_mode="chat_completions")
        assert norm.cache_read_tokens == 600
        assert norm.cache_write_tokens == 400
        assert norm.input_tokens == 1000
        assert norm.output_tokens == 300

    def test_dict_usage_anthropic_and_codex_shapes(self):
        anth = normalize_usage(
            {
                "input_tokens": 120,
                "output_tokens": 80,
                "cache_read_input_tokens": 500,
                "cache_creation_input_tokens": 75,
            },
            provider="anthropic",
            api_mode="anthropic_messages",
        )
        assert anth.input_tokens == 120
        assert anth.output_tokens == 80
        assert anth.cache_read_tokens == 500
        assert anth.cache_write_tokens == 75

        codex = normalize_usage(
            {
                "input_tokens": 900,
                "output_tokens": 100,
                "input_tokens_details": {
                    "cached_tokens": 300,
                    "cache_creation_tokens": 100,
                },
                "output_tokens_details": {
                    "reasoning_tokens": 45,
                },
            },
            provider="openai-codex",
            api_mode="codex_responses",
        )
        assert codex.input_tokens == 500
        assert codex.cache_read_tokens == 300
        assert codex.cache_write_tokens == 100
        assert codex.reasoning_tokens == 45


# =========================================================================
# 7. _read_ctx() concurrency — migrated read-only methods never block on _lock
# =========================================================================


class TestReadCtxConcurrency:
    def test_migrated_read_methods_complete_while_writer_lock_held(
        self, tmp_path, monkeypatch
    ):
        _enable_wal(monkeypatch)
        db = SessionDB(db_path=tmp_path / "concurrent.db")
        try:
            assert db._wal_active is True
            db.create_session("root_abc123", source="cli", model="gpt-4o", cwd="/repo/a")
            db.set_session_title("root_abc123", "Root Session")
            db.append_message("root_abc123", role="user", content="first turn")
            db.append_message("root_abc123", role="assistant", content="first reply")
            db.end_session("root_abc123", "compression")
            db.create_session(
                "tip_def456",
                source="cli",
                model="gpt-4o",
                parent_session_id="root_abc123",
                cwd="/repo/a",
            )
            db.append_message("tip_def456", role="user", content="tip turn")
            db.append_message("tip_def456", role="assistant", content="tip reply")

            db.create_session("cron_job1_0001", source="cron", model="gpt-4o")
            db.append_message("cron_job1_0001", role="user", content="cron run")
            db.set_meta("test_key", "test_val")

            errors: list[BaseException] = []
            results: dict[str, object] = {}

            def reader():
                try:
                    results["resolve"] = db.resolve_session_id("root_abc")
                    results["tip"] = db.get_compression_tip("root_abc123")
                    results["resume"] = db.resolve_resume_session_id("root_abc123")
                    results["batch"] = db._get_session_rich_rows_batch(["root_abc123", "tip_def456"])
                    results["scount"] = db.session_count()
                    results["scount_ge"] = db.session_count_ge(2)
                    results["by_src"] = db.session_count_by_source()
                    results["mcount"] = db.message_count("root_abc123")
                    results["search_s"] = db.search_sessions(limit=10)
                    results["title"] = db.get_session_title("root_abc123")
                    results["lineage"] = db.get_compression_lineage("root_abc123")
                    results["meta"] = db.get_meta("test_key")
                    results["cwds"] = db.distinct_session_cwds()
                    results["cron"] = db.list_cron_job_runs("job1")
                    results["scaffold"] = db.list_skill_scaffolded_sessions()
                    results["first_asst"] = db.get_first_assistant_text("root_abc123")
                    results["recent_user"] = db.list_recent_user_messages("root_abc123")
                except BaseException as exc:
                    errors.append(exc)

            # Hold the writer lock on the main thread while reader runs all reads!
            assert db._lock.acquire(timeout=2.0)
            try:
                t = threading.Thread(target=reader)
                t.start()
                t.join(timeout=5.0)
                assert not t.is_alive(), "migrated read-only methods blocked on self._lock!"
            finally:
                db._lock.release()

            assert not errors, f"Reader thread raised: {errors}"
            assert results["resolve"] == "root_abc123"
            assert results["tip"] == "tip_def456"
            assert results["resume"] == "tip_def456"
            assert set(results["batch"].keys()) == {"root_abc123", "tip_def456"}
            assert results["scount"] == 3
            assert results["scount_ge"] is True
            assert results["by_src"]["cli"] == 2
            assert results["mcount"] == 2
            assert len(results["search_s"]) == 3
            assert results["title"] == "Root Session"
            assert results["lineage"] == ["root_abc123", "tip_def456"]
            assert results["meta"] == "test_val"
            assert results["cwds"][0]["cwd"] == "/repo/a"
            assert len(results["cron"]) == 1
            assert isinstance(results["scaffold"], list)
            assert results["first_asst"] == "first reply"
            assert len(results["recent_user"]) == 1
        finally:
            db.close()
