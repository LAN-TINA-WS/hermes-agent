"""Wave 2B regression tests for State DB performance, RO pooling, indexing,
schema-init caching, PASSIVE checkpointing, and COW cache planning.

Covers:
- #212 #5: SessionDB(read_only=True) WAL detection, thread-local RO connections,
  URI-encoded paths (#/%/spaces), FD cleanup on close(), and lock-free
  InsightsEngine usage breakdown via db._read_ctx().
- #212 #6a: Partial index idx_messages_session_active_id on fresh and migrated
  DBs + EXPLAIN QUERY PLAN verification (no inactive-row scan / temp B-tree).
- #212 #11: Per-process schema-init fast path avoiding redundant :memory:
  reconcile on repeated writable opens (with recreation/DDL/downgrade/NULL-active
  invalidation safety) + non-blocking PASSIVE WAL checkpointing on short-lived
  dashboard closes.
- #211 #12b: plan_cache_sections_for_destination() uses _strip_cache_control_cow
  instead of copy.deepcopy when caching is disabled.
"""

from __future__ import annotations

import copy
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import pytest

import hermes_state
from hermes_cli.sqlite_safe_read import has_live_connection
from hermes_state import SCHEMA_VERSION, SessionDB


# ---------------------------------------------------------------------------
# #212 #5: Read-only WAL detection, thread-local RO connections & URI encoding
# ---------------------------------------------------------------------------


class TestReadOnlyThreadLocalPool:
    def test_ro_wal_thread_local_connections_do_not_block_on_lock(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(
            hermes_state,
            "is_sqlite_wal_reset_vulnerable",
            lambda version_info=None: False,
        )
        db_path = tmp_path / "state.db"
        writer = SessionDB(db_path=db_path)
        try:
            writer.create_session("s-ro-1", source="cli")
            writer.append_message("s-ro-1", role="user", content="hello concurrent")
        finally:
            writer.close()

        ro = SessionDB(db_path=db_path, read_only=True)
        try:
            assert ro._wal_active is True
            main_rconn = ro._get_read_conn()
            assert main_rconn is not None
            assert main_rconn is not ro._conn

            worker_conns: list[int] = []
            worker_msgs: list[int] = []
            started = threading.Event()
            release = threading.Event()

            def _worker(wait_for_barrier: bool) -> None:
                c = ro._get_read_conn()
                assert c is not None
                assert c is not ro._conn
                worker_conns.append(id(c))
                msgs = ro.get_messages("s-ro-1")
                worker_msgs.append(len(msgs))
                if wait_for_barrier:
                    started.set()
                    release.wait(timeout=5.0)

            # Hold ro._lock on the main thread while worker threads query via
            # _read_ctx() — proves reads bypass ro._lock completely in WAL mode.
            with ro._lock:
                t1 = threading.Thread(target=_worker, args=(True,))
                t2 = threading.Thread(target=_worker, args=(False,))
                t1.start()
                assert started.wait(timeout=5.0), "worker blocked on ro._lock!"
                t2.start()
                t2.join(timeout=5.0)
                assert not t2.is_alive(), "second worker blocked on ro._lock!"
                release.set()
                t1.join(timeout=5.0)
                assert not t1.is_alive()

            assert len(worker_conns) == 2
            assert len(set(worker_conns)) == 2
            assert id(main_rconn) not in worker_conns
            assert worker_msgs == [1, 1]
        finally:
            ro.close()

        # Every per-thread RO connection must be drained on close() so
        # sqlite_safe_read has zero leaked handles.
        assert has_live_connection(db_path) is False

    def test_ro_uri_encoding_handles_special_path_characters(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(
            hermes_state,
            "is_sqlite_wal_reset_vulnerable",
            lambda version_info=None: False,
        )
        special_dir = tmp_path / "dir #1 %20 space"
        special_dir.mkdir(parents=True, exist_ok=True)
        db_path = special_dir / "state#test%1.db"

        w = SessionDB(db_path=db_path)
        try:
            w.create_session("s-uri", source="cli")
            w.append_message("s-uri", role="user", content="special path ok")
        finally:
            w.close()

        ro = SessionDB(db_path=db_path, read_only=True)
        try:
            assert ro._wal_active is True
            rconn = ro._get_read_conn()
            assert rconn is not None
            msgs = ro.get_messages("s-uri")
            assert len(msgs) == 1
            assert msgs[0]["content"] == "special path ok"
        finally:
            ro.close()
        assert has_live_connection(db_path) is False

    def test_ro_non_wal_database_falls_back_gracefully(self, tmp_path):
        db_path = tmp_path / "delete_mode.db"
        w = SessionDB(db_path=db_path)
        w.create_session("s-del", source="cli")
        w.close()

        # Switch database to DELETE journal mode.
        raw = sqlite3.connect(str(db_path), isolation_level=None)
        raw.execute("PRAGMA journal_mode=DELETE")
        raw.close()

        ro = SessionDB(db_path=db_path, read_only=True)
        try:
            assert ro._wal_active is False
            assert ro._get_read_conn() is None
            assert ro.get_session("s-del") is not None
        finally:
            ro.close()
        assert has_live_connection(db_path) is False

    def test_usage_analytics_insights_uses_read_ctx_without_db_lock(
        self, tmp_path, monkeypatch
    ):
        from agent.insights import InsightsEngine
        from hermes_cli import web_server

        monkeypatch.setattr(
            hermes_state,
            "is_sqlite_wal_reset_vulnerable",
            lambda version_info=None: False,
        )
        db_path = tmp_path / "state.db"
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        monkeypatch.setattr(hermes_state, "DEFAULT_DB_PATH", db_path)
        w = SessionDB(db_path=db_path)
        try:
            w.create_session("s-ins", source="cli", model="test-model")
            w.append_message(
                "s-ins",
                role="assistant",
                content="",
                tool_calls=[
                    {"id": "tc1", "function": {"name": "terminal", "arguments": "{}"}}
                ],
            )
            w.append_message(
                "s-ins",
                role="tool",
                content="ok",
                tool_name="terminal",
            )
        finally:
            w.close()

        web_server._invalidate_ro_session_db_cache()
        web_server._analytics_cache.clear()
        pooled = web_server._open_ro_session_db_path(db_path, probe_schema=True)
        try:
            observations: dict = {}
            orig_breakdown = InsightsEngine.get_usage_breakdown

            def _spied_breakdown(engine_self, *args, **kwargs):
                observations["lock_held"] = pooled._lock.locked()
                observations["distinct_conn"] = engine_self._conn is not pooled._conn
                # While InsightsEngine is active, another thread must still
                # be able to acquire pooled._lock AND run RO reads concurrently.
                acquired = pooled._lock.acquire(blocking=False)
                observations["lock_acquirable"] = acquired
                if acquired:
                    pooled._lock.release()
                return orig_breakdown(engine_self, *args, **kwargs)

            monkeypatch.setattr(
                InsightsEngine, "get_usage_breakdown", _spied_breakdown
            )

            payload = web_server._get_usage_analytics(days=7, profile=None)
            assert observations["lock_held"] is False
            assert observations["lock_acquirable"] is True
            assert observations["distinct_conn"] is True
            assert any(item["tool"] == "terminal" for item in payload["tools"])
        finally:
            pooled.close()
            web_server._invalidate_ro_session_db_cache()


# ---------------------------------------------------------------------------
# #212 #6a: Partial index idx_messages_session_active_id & EXPLAIN QUERY PLAN
# ---------------------------------------------------------------------------


class TestMessagesActivePartialIndex:
    def test_partial_index_created_and_used_in_explain_query_plan(self, tmp_path):
        db_path = tmp_path / "state.db"
        db = SessionDB(db_path=db_path)
        try:
            db.create_session("s-big", source="cli")
            for i in range(200):
                db.append_message("s-big", role="user", content=f"turn {i}")
            # Mark 97.5% of rows inactive (simulating heavy auto-compaction).
            db._conn.execute("UPDATE messages SET active = 0 WHERE id <= 195")
            db._conn.execute("ANALYZE")
            db._conn.commit()

            idx_row = db._conn.execute(
                "SELECT sql FROM sqlite_master "
                "WHERE type='index' AND name='idx_messages_session_active_id'"
            ).fetchone()
            assert idx_row is not None
            assert "where active = 1" in idx_row[0].lower()

            plan_rows = db._conn.execute(
                "EXPLAIN QUERY PLAN "
                "SELECT * FROM messages WHERE session_id = ? AND active = 1 ORDER BY id",
                ("s-big",),
            ).fetchall()
            plan_text = " | ".join(str(r[-1]) for r in plan_rows)
            assert "idx_messages_session_active_id" in plan_text
            assert "TEMP B-TREE" not in plan_text.upper()

            active_msgs = db.get_messages("s-big")
            assert len(active_msgs) == 5
        finally:
            db.close()

    def test_partial_index_added_on_existing_v26_database_migration(self, tmp_path):
        db_path = tmp_path / "legacy_v26.db"
        db = SessionDB(db_path=db_path)
        db.close()

        # Simulate a pre-patch v26 DB that lacks idx_messages_session_active_id.
        raw = sqlite3.connect(str(db_path), isolation_level=None)
        raw.execute("DROP INDEX idx_messages_session_active_id")
        raw.close()

        # Reopening writable must detect schema change (PRAGMA schema_version)
        # and recreate idx_messages_session_active_id.
        db2 = SessionDB(db_path=db_path)
        try:
            idx_row = db2._conn.execute(
                "SELECT name FROM sqlite_master "
                "WHERE type='index' AND name='idx_messages_session_active_id'"
            ).fetchone()
            assert idx_row is not None
        finally:
            db2.close()


# ---------------------------------------------------------------------------
# #212 #11: Schema-init fast path + PASSIVE WAL checkpoint on short-lived close
# ---------------------------------------------------------------------------


class TestSchemaInitFastPathAndPassiveCheckpoint:
    def test_repeated_writable_opens_skip_redundant_reconcile_columns(
        self, tmp_path, monkeypatch
    ):
        db_path = tmp_path / "fast_init.db"
        hermes_state._invalidate_schema_init_cache(db_path)

        orig_reconcile = SessionDB._reconcile_columns
        reconcile_calls = 0

        def _counting_reconcile(self, cursor):
            nonlocal reconcile_calls
            reconcile_calls += 1
            return orig_reconcile(self, cursor)

        monkeypatch.setattr(SessionDB, "_reconcile_columns", _counting_reconcile)

        # First open performs full schema init.
        db1 = SessionDB(db_path=db_path)
        db1.create_session("s1", source="cli")
        db1.close(checkpoint_mode="PASSIVE")
        assert reconcile_calls == 1

        # Subsequent writable opens on the same unchanged DB skip _reconcile_columns.
        for _ in range(3):
            db_n = SessionDB(db_path=db_path)
            assert db_n.get_session("s1") is not None
            assert db_n._fts_enabled is True
            db_n.close(checkpoint_mode="PASSIVE")
        assert reconcile_calls == 1

        # 1) Recreating the DB file at the exact same path must trigger full init.
        db_path.unlink()
        for sidecar in (Path(f"{db_path}-wal"), Path(f"{db_path}-shm")):
            if sidecar.exists():
                sidecar.unlink()
        db_recreated = SessionDB(db_path=db_path)
        db_recreated.create_session("s2", source="cli")
        db_recreated.append_message("s2", role="user", content="recreated")
        db_recreated.close(checkpoint_mode="PASSIVE")
        assert reconcile_calls == 2

        # 2) External DDL mutation (PRAGMA schema_version bump) invalidates cache.
        raw = sqlite3.connect(str(db_path), isolation_level=None)
        raw.execute("DROP INDEX idx_messages_session_active_id")
        raw.close()
        db_ddl = SessionDB(db_path=db_path)
        try:
            assert (
                db_ddl._conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='index' "
                    "AND name='idx_messages_session_active_id'"
                ).fetchone()
                is not None
            )
        finally:
            db_ddl.close(checkpoint_mode="PASSIVE")
        assert reconcile_calls == 3

        # 3) Downgrading schema_version triggers full init.
        raw = sqlite3.connect(str(db_path), isolation_level=None)
        raw.execute("UPDATE schema_version SET version = ?", (SCHEMA_VERSION - 1,))
        raw.close()
        db_ver = SessionDB(db_path=db_path)
        try:
            ver = db_ver._conn.execute("SELECT version FROM schema_version").fetchone()[0]
            assert ver == SCHEMA_VERSION
        finally:
            db_ver.close(checkpoint_mode="PASSIVE")
        assert reconcile_calls == 4

        # 4) Legacy nullable-active DB: injecting active IS NULL rows triggers
        # full init (bypassing fast-path cache) and heals them back to 1.
        legacy_path = tmp_path / "legacy_nullable_active.db"
        legacy_schema = hermes_state.SCHEMA_SQL.replace(
            "active INTEGER NOT NULL DEFAULT 1",
            "active INTEGER",
        )
        raw = sqlite3.connect(str(legacy_path), isolation_level=None)
        raw.executescript(legacy_schema)
        raw.execute(
            "INSERT INTO sessions (id, source, started_at) VALUES ('s-leg', 'cli', 1.0)"
        )
        raw.execute(
            "INSERT INTO messages (session_id, role, content, timestamp, active) "
            "VALUES ('s-leg', 'user', 'hi', 1.0, 1)"
        )
        raw.close()

        # First open heals/reconciles & warms cache.
        db_leg1 = SessionDB(db_path=legacy_path)
        db_leg1.close(checkpoint_mode="PASSIVE")
        calls_before_null = reconcile_calls

        # Inject active=NULL (without changing PRAGMA schema_version).
        raw = sqlite3.connect(str(legacy_path), isolation_level=None)
        raw.execute("UPDATE messages SET active = NULL WHERE session_id = 's-leg'")
        raw.close()

        db_null = SessionDB(db_path=legacy_path)
        try:
            assert len(db_null.get_messages("s-leg")) == 1
        finally:
            db_null.close(checkpoint_mode="PASSIVE")
        assert reconcile_calls == calls_before_null + 1

    def test_close_checkpoint_modes_and_short_lived_router_helper(self, tmp_path):
        from hermes_cli.web_routers.sessions import _close_short_lived_writable_db

        db_path = tmp_path / "ckpt.db"

        # PASSIVE via close(checkpoint_mode="PASSIVE")
        db1 = SessionDB(db_path=db_path)
        sql1: list[str] = []
        db1._conn.set_trace_callback(sql1.append)
        db1.close(checkpoint_mode="PASSIVE")
        norm1 = [" ".join(s.lower().split()) for s in sql1]
        assert "pragma wal_checkpoint(passive)" in norm1
        assert "pragma wal_checkpoint(truncate)" not in norm1

        # PASSIVE via constructor checkpoint_on_close="PASSIVE"
        db2 = SessionDB(db_path=db_path, checkpoint_on_close="PASSIVE")
        sql2: list[str] = []
        db2._conn.set_trace_callback(sql2.append)
        db2.close()
        norm2 = [" ".join(s.lower().split()) for s in sql2]
        assert "pragma wal_checkpoint(passive)" in norm2
        assert "pragma wal_checkpoint(truncate)" not in norm2

        # NONE skips checkpoint completely
        db3 = SessionDB(db_path=db_path)
        sql3: list[str] = []
        db3._conn.set_trace_callback(sql3.append)
        db3.close(checkpoint_mode="NONE")
        assert not any("wal_checkpoint" in s.lower() for s in sql3)

        # Invalid modes raise ValueError
        with pytest.raises(ValueError):
            SessionDB(db_path=db_path, checkpoint_on_close="BOGUS")

        # Router helper uses PASSIVE on real SessionDB and tolerates legacy mocks
        db4 = SessionDB(db_path=db_path)
        sql4: list[str] = []
        db4._conn.set_trace_callback(sql4.append)
        _close_short_lived_writable_db(db4)
        assert "pragma wal_checkpoint(passive)" in [
            " ".join(s.lower().split()) for s in sql4
        ]

        legacy_closed = []

        class _LegacyFakeDB:
            def close(self):
                legacy_closed.append(True)

        _close_short_lived_writable_db(_LegacyFakeDB())
        assert legacy_closed == [True]


# ---------------------------------------------------------------------------
# #211 #12b: plan_cache_sections_for_destination() COW without copy.deepcopy
# ---------------------------------------------------------------------------


class TestPlanCacheSectionsCowPerf:
    def test_non_caching_route_avoids_deepcopy_and_strips_markers_cow(self):
        from agent.agent_runtime_helpers import plan_cache_sections_for_destination

        big_image_part = {
            "type": "image_url",
            "image_url": {"url": "data:image/png;base64," + ("A" * 100_000)},
        }
        unmarked_msg = {"role": "user", "content": [big_image_part]}
        marked_msg = {
            "role": "assistant",
            "cache_control": {"type": "ephemeral"},
            "content": [
                {"type": "text", "text": "hello", "cache_control": {"type": "ephemeral"}}
            ],
        }
        orig_messages = [
            {"role": "system", "content": "you are helpful"},
            unmarked_msg,
            marked_msg,
        ]
        orig_tools = [
            {
                "type": "function",
                "function": {"name": "read_file", "parameters": {"type": "object"}},
                "cache_control": {"type": "ephemeral"},
            },
            {
                "type": "function",
                "function": {"name": "terminal", "parameters": {"type": "object"}},
            },
        ]

        with patch.object(
            copy,
            "deepcopy",
            side_effect=AssertionError("copy.deepcopy must not run on non-caching route"),
        ):
            out_msgs, out_tools = plan_cache_sections_for_destination(
                orig_messages,
                orig_tools,
                provider="openai",
                base_url="https://api.openai.com/v1",
                api_mode="chat_completions",
                model="gpt-4o",
                cache_disabled=True,
            )

        # Unmarked large payload message stayed shared by reference (COW).
        assert out_msgs[1] is unmarked_msg
        assert out_msgs[1]["content"][0] is big_image_part

        # Marked message was copied and stripped without mutating input.
        assert out_msgs[2] is not marked_msg
        assert "cache_control" not in out_msgs[2]
        assert out_msgs[2]["content"] == "hello"
        assert "cache_control" in marked_msg
        assert "cache_control" in marked_msg["content"][0]

        # Tools stripped top-level COW without mutating input.
        assert "cache_control" not in out_tools[0]
        assert "cache_control" in orig_tools[0]
        assert out_tools[1] is orig_tools[1]
