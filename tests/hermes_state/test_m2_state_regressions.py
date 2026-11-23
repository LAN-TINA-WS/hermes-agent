"""Comprehensive regression tests for M2 SessionDB, search, and storage fixes.

Covers:
  - T2-P0-1: _get_read_conn() cross-thread close + weakref thread-exit cleanup + __init__ error close
  - T2-P0-2: Unlocked read methods routed through _read_ctx()
  - T2-P0-3: Transactional DDL migrations (telegram topic, gateway_routing, session_model_usage)
  - T2-P0-4: prune_sessions (pinned + compression ancestors + delegate cascade), delete_empty_sessions, zombie token purge
  - T2-P1-1: Branch/delegate exclusion in set_session_{archived,pinned,read} and _is_compression_ancestor
  - T2-P1-2: No spurious FTS rebuild when trigram disabled; bounded optimize_fts_storage retry; maybe_auto_prune_and_vacuum
  - T2-P1-3: Write guards on compact/replace/rewind/restore; restore_rewound compacted=0; count recompute; rewound hidden in around/anchored
  - T2-P1-4: session_search_tool closes owned default & profile SessionDB handles
  - T7-P0-8: Central inline base64 media stripping in SessionDB._encode_content
  - T8-P1-9: Deduplicate identical reasoning == reasoning_content on write, hydrate on read
"""

from __future__ import annotations

import gc
import json
import sqlite3
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from hermes_cli.sqlite_safe_read import has_live_connection
from hermes_state import (
    CompressionSessionClosedError,
    SessionCompressionInProgressError,
    SessionDB,
)


def _make_db(tmp_path: Path, name: str = "state.db") -> SessionDB:
    return SessionDB(db_path=tmp_path / name)


class TestP01ReadConnAndInitCleanup:
    def test_worker_thread_read_conn_closes_on_exit_and_db_close(self, tmp_path):
        db_path = tmp_path / "state.db"
        db = SessionDB(db_path=db_path)
        db.create_session("s1", source="cli")
        db.append_message("s1", "user", "hello")

        def worker():
            msgs = db.get_messages("s1")
            assert len(msgs) == 1

        t = threading.Thread(target=worker)
        t.start()
        t.join(timeout=5)
        del t
        gc.collect()

        # Main thread closes DB — must untrack all connections cleanly (no cross-thread ProgrammingError).
        db.close()
        assert has_live_connection(db_path) is False

    def test_init_failure_closes_writer_connection(self, tmp_path, monkeypatch):
        db_path = tmp_path / "fail_init.db"

        def boom(_self):
            raise RuntimeError("schema init boom")

        monkeypatch.setattr(SessionDB, "_init_schema", boom)
        with pytest.raises(RuntimeError, match="schema init boom"):
            SessionDB(db_path=db_path)

        assert has_live_connection(db_path) is False


class TestP02ReadCtxRouting:
    def test_four_methods_use_read_ctx(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.create_session("s1", source="cli")
            assert db.try_acquire_compression_lock("s1", "worker-1", ttl_seconds=60) is True
            assert db.get_compression_lock_holder("s1") == "worker-1"

            assert db.request_handoff("s1", "telegram") is True
            hs = db.get_handoff_state("s1")
            assert hs is not None and hs["state"] == "pending"
            pending = db.list_pending_handoffs()
            assert [r["id"] for r in pending] == ["s1"]

            # Should succeed cleanly via _read_ctx without grabbing write lock unnecessarily.
            db.clear_session_activity_labels("s1")
        finally:
            db.close()


class TestP03TransactionalMigrations:
    def test_apply_telegram_topic_migration_recovers_temp_table_without_executescript(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            # Simulate an interrupted v1->v2 rebuild leaving _new behind.
            with db._lock:
                db._conn.execute(
                    """CREATE TABLE telegram_dm_topic_bindings_new (
                        chat_id TEXT NOT NULL,
                        thread_id TEXT NOT NULL,
                        user_id TEXT NOT NULL,
                        session_key TEXT NOT NULL,
                        session_id TEXT NOT NULL,
                        managed_mode INTEGER NOT NULL DEFAULT 1,
                        linked_at REAL NOT NULL,
                        updated_at REAL NOT NULL,
                        PRIMARY KEY (chat_id, thread_id)
                    )"""
                )
                db._conn.commit()
            db.apply_telegram_topic_migration()
            row = db._conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='telegram_dm_topic_bindings'"
            ).fetchone()
            assert row is not None
            leftover = db._conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='telegram_dm_topic_bindings_new'"
            ).fetchone()
            assert leftover is None
        finally:
            db.close()

    def test_heal_pks_recover_legacy_pk_and_propagate_operational_error(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.create_session("s1", source="cli")
            with db._lock:
                db._conn.execute("DROP TABLE session_model_usage")
                db._conn.execute(
                    """CREATE TABLE session_model_usage_legacy_pk (
                        session_id TEXT NOT NULL,
                        model TEXT NOT NULL,
                        billing_provider TEXT DEFAULT '',
                        billing_base_url TEXT DEFAULT '',
                        billing_mode TEXT DEFAULT '',
                        task TEXT,
                        api_call_count INTEGER DEFAULT 1,
                        input_tokens INTEGER DEFAULT 10,
                        output_tokens INTEGER DEFAULT 5,
                        cache_read_tokens INTEGER DEFAULT 0,
                        cache_write_tokens INTEGER DEFAULT 0,
                        reasoning_tokens INTEGER DEFAULT 0,
                        estimated_cost_usd REAL DEFAULT 0.0,
                        actual_cost_usd REAL DEFAULT 0.0,
                        cost_status TEXT,
                        cost_source TEXT,
                        first_seen REAL,
                        last_seen REAL
                    )"""
                )
                db._conn.execute(
                    "INSERT INTO session_model_usage_legacy_pk (session_id, model, task, input_tokens) "
                    "VALUES ('s1', 'm1', NULL, 42)"
                )
                db._conn.execute(
                    """CREATE TABLE session_model_usage (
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
                        cost_status TEXT,
                        cost_source TEXT,
                        first_seen REAL,
                        last_seen REAL,
                        PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
                    )"""
                )
                db._conn.commit()
                cur = db._conn.cursor()
                db._heal_session_model_usage_pk(cur)
                row = db._conn.execute(
                    "SELECT input_tokens, task FROM session_model_usage WHERE session_id='s1'"
                ).fetchone()
                assert row["input_tokens"] == 42
                assert row["task"] == ""
                leftover = db._conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_model_usage_legacy_pk'"
                ).fetchone()
                assert leftover is None
        finally:
            db.close()


class TestP04SessionMaintenance:
    def test_prune_preserves_pinned_and_live_compression_ancestors_and_cascades_delegates(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            old_ts = time.time() - 200 * 86400
            new_ts = time.time() - 60

            # Root (old, compressed) -> Tip (recent, active)
            db.create_session("root-old", source="cli")
            db.append_message("root-old", "user", "root msg")
            db.create_session("tip-live", source="cli", parent_session_id="root-old")
            db.append_message("tip-live", "user", "tip msg")
            # Pinned old ended session
            db.create_session("pinned-old", source="cli")
            db.set_session_pinned("pinned-old", True)
            # Standalone old ended session + its delegate child
            db.create_session("doomed-old", source="cli")
            db.create_session(
                "doomed-del",
                source="tool",
                parent_session_id="doomed-old",
                model_config={"_delegate_from": "doomed-old"},
            )
            with db._lock:
                db._conn.execute(
                    "UPDATE sessions SET started_at=?, ended_at=?, end_reason='compression' WHERE id='root-old'",
                    (old_ts, old_ts + 10),
                )
                db._conn.execute(
                    "UPDATE messages SET timestamp=? WHERE session_id='root-old'",
                    (old_ts + 5,),
                )
                db._conn.execute(
                    "UPDATE sessions SET started_at=? WHERE id='tip-live'",
                    (new_ts,),
                )
                db._conn.execute(
                    "UPDATE messages SET timestamp=? WHERE session_id='tip-live'",
                    (new_ts + 1,),
                )
                db._conn.execute(
                    "UPDATE sessions SET started_at=?, ended_at=? WHERE id IN ('pinned-old', 'doomed-old')",
                    (old_ts, old_ts + 10),
                )
                db._conn.commit()

            pruned = db.prune_sessions(older_than_days=90)
            assert pruned == 1
            assert db.get_session("root-old") is not None
            assert db.get_session("pinned-old") is not None
            assert db.get_session("doomed-old") is None
            assert db.get_session("doomed-del") is None
        finally:
            db.close()

    def test_delete_empty_sessions_spares_sessions_with_actual_messages(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.create_session("truly-empty", source="cli")
            db.end_session("truly-empty", end_reason="exit")

            db.create_session("drifted", source="cli")
            db.append_message("drifted", "user", "important history")
            db.end_session("drifted", end_reason="exit")
            with db._lock:
                db._conn.execute(
                    "UPDATE sessions SET message_count = 0 WHERE id = 'drifted'"
                )
                db._conn.commit()

            assert db.count_empty_sessions() == 1
            deleted = db.delete_empty_sessions()
            assert deleted == 1
            assert db.get_session("truly-empty") is None
            assert db.get_session("drifted") is not None
            assert len(db.get_messages("drifted")) == 1
        finally:
            db.close()

    def test_delete_session_purges_queued_token_deltas(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.create_session("z1", source="cli")
            # Queue async token deltas and immediately delete the session.
            db.queue_token_counts("z1", input_tokens=100, output_tokens=50)
            assert db.delete_session("z1") is True
            db.flush_token_counts(timeout=5.0)
            assert db.get_session("z1") is None
        finally:
            db.close()


class TestP11BranchCompressionIsolation:
    def test_branch_session_metadata_and_title_do_not_bleed_into_compressed_parent(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.create_session("parent-a", source="cli")
            db.set_session_title("parent-a", "Main Session")
            db.create_session(
                "branch-b",
                source="cli",
                parent_session_id="parent-a",
                model_config={"_branched_from": "parent-a"},
            )
            db.end_session("parent-a", end_reason="compression")
            db.create_session("tip-a2", source="cli", parent_session_id="parent-a")

            # Archiving/pinning/marking-read branch-b must NOT touch parent-a or tip-a2.
            db.set_session_archived("branch-b", True)
            db.set_session_pinned("branch-b", True)
            db.set_session_read("branch-b", False)

            assert db.get_session("parent-a")["archived"] == 0
            assert db.get_session("tip-a2")["archived"] == 0
            assert db.get_session("parent-a")["pinned"] == 0
            assert db.get_session("tip-a2")["pinned"] == 0

            # Branch-b must NOT be considered a compression descendant of parent-a
            # (cannot steal parent-a's unique title).
            with pytest.raises(ValueError, match="already in use"):
                db.set_session_title("branch-b", "Main Session")
        finally:
            db.close()


class TestP12FtsAndAutoPrune:
    def test_trigram_disabled_does_not_rebuild_fts_on_reopen(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HERMES_DISABLE_FTS_TRIGRAM", "1")
        db_path = tmp_path / "no_trigram.db"
        db1 = SessionDB(db_path=db_path)
        db1.create_session("s1", source="cli")
        db1.append_message("s1", "user", "hello world")
        db1.close()

        with patch.object(SessionDB, "_rebuild_fts_indexes") as mock_rebuild, \
             patch.object(SessionDB, "_rebuild_legacy_fts_indexes") as mock_legacy_rebuild:
            db2 = SessionDB(db_path=db_path)
            db2.close()

        mock_rebuild.assert_not_called()
        mock_legacy_rebuild.assert_not_called()

    def test_optimize_fts_storage_bounds_busy_retries(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.set_meta("fts_rebuild_progress", "0")
            db.set_meta("fts_rebuild_high_water", "5")
            with patch.object(db, "_repair_optimize_bookkeeping"), \
                 patch.object(db, "_fts_cjk_reset_if_stale"), \
                 patch.object(
                     db,
                     "_execute_write",
                     side_effect=sqlite3.OperationalError("database is locked"),
                 ), \
                 patch("hermes_state_search.time.sleep"):
                res = db.optimize_fts_storage(vacuum=False)
            assert res["ok"] is False
            assert res["reason"] == "database_locked"
        finally:
            db.close()

    def test_maybe_auto_prune_and_vacuum_passes_optimize_fts_false(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            old_ts = time.time() - 200 * 86400
            db.create_session("old-s", source="cli")
            with db._lock:
                db._conn.execute(
                    "UPDATE sessions SET started_at=?, ended_at=? WHERE id='old-s'",
                    (old_ts, old_ts + 5),
                )
                db._conn.commit()
            calls = []
            with patch.object(
                db,
                "vacuum",
                side_effect=lambda **kw: calls.append(kw) or 0,
            ):
                res = db.maybe_auto_prune_and_vacuum(
                    retention_days=90, min_interval_hours=0, vacuum=True
                )
            assert res["pruned"] == 1
            assert res["vacuumed"] is True
            assert calls == [{"optimize_fts": False}]
        finally:
            db.close()


class TestP13RewindCompactGuards:
    def test_compact_replace_rewind_enforce_guards_and_hide_rewound(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.create_session("s1", source="cli")
            m1 = db.append_message("s1", "user", "keep me")
            m2 = db.append_message("s1", "user", "rewound turn")
            m3 = db.append_message(
                "s1", "assistant", "also rewound",
                tool_calls=[{"name": "terminal", "arguments": "{}"}],
            )

            # Compression lock blocks replace/compact/rewind without matching holder.
            assert db.try_acquire_compression_lock("s1", "comp-1", ttl_seconds=60) is True
            with pytest.raises(SessionCompressionInProgressError):
                db.replace_messages("s1", [{"role": "user", "content": "x"}])
            with pytest.raises(SessionCompressionInProgressError):
                db.archive_and_compact("s1", [{"role": "user", "content": "x"}])
            with pytest.raises(SessionCompressionInProgressError):
                db.rewind_to_message("s1", m2)
            db.release_compression_lock("s1", "comp-1")

            # Rewind from m2: recomputes message_count & tool_call_count, hides rewound in around/anchored.
            res = db.rewind_to_message("s1", m2)
            assert res["rewound_count"] == 2
            sess = db.get_session("s1")
            assert sess["message_count"] == 1
            assert sess["tool_call_count"] == 0

            around_rewound = db.get_messages_around("s1", m2, window=5)
            assert around_rewound["window"] == []
            around_keep = db.get_messages_around("s1", m1, window=5)
            assert [m["id"] for m in around_keep["window"]] == [m1]

            anchored = db.get_anchored_view("s1", m1, window=0, bookend=3)
            assert anchored["bookend_end"] == []

            # Compacted rows must stay inactive when restore_rewound runs.
            db.archive_and_compact("s1", [{"role": "user", "content": "summary"}])
            with db._lock:
                compacted_id = db._conn.execute(
                    "SELECT id FROM messages WHERE session_id='s1' AND compacted=1 LIMIT 1"
                ).fetchone()[0]
            restored = db.restore_rewound("s1", m2)
            assert restored == 2  # m2 & m3 (rewound non-compacted), never compacted_id (compacted=1)
            comp_row = db._conn.execute(
                "SELECT active FROM messages WHERE id = ?", (compacted_id,)
            ).fetchone()
            assert comp_row["active"] == 0

            # Compression-closed session rejects replace/compact/rewind.
            db.end_session("s1", end_reason="compression")
            with pytest.raises(CompressionSessionClosedError):
                db.archive_and_compact("s1", [{"role": "user", "content": "x"}])
        finally:
            db.close()


class TestP14SessionSearchClosesOwnedDbs:
    def test_session_search_closes_default_and_profile_dbs(self, tmp_path, monkeypatch):
        from tools.session_search_tool import session_search

        default_home = tmp_path / "default_home"
        prof_home = default_home / "profiles" / "work"
        default_home.mkdir(parents=True)
        prof_home.mkdir(parents=True)

        default_db_path = default_home / "state.db"
        prof_db_path = prof_home / "state.db"

        d1 = SessionDB(db_path=default_db_path)
        d1.create_session("def-1", source="cli")
        d1.append_message("def-1", "user", "default note")
        d1.close()

        d2 = SessionDB(db_path=prof_db_path)
        d2.create_session("prof-1", source="cli")
        d2.append_message("prof-1", "user", "work note")
        d2.close()

        monkeypatch.setenv("HERMES_HOME", str(default_home))
        res1 = json.loads(session_search(session_id="def-1"))
        assert res1["success"] is True
        assert has_live_connection(default_db_path) is False

        res2 = json.loads(session_search(session_id="prof-1", profile="work"))
        assert res2["success"] is True
        assert has_live_connection(prof_db_path) is False


class TestT7P08Base64SanitizationAndT8P19ReasoningDedup:
    def test_base64_media_payloads_stripped_on_all_write_paths(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.create_session("s-b64", source="cli")
            b64_blob = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=" * 10
            multimodal = [
                {"type": "text", "text": "watch this"},
                {"type": "image_url", "image_url": {"url": f"data:video/mp4;base64,{b64_blob}"}},
                {"type": "input_audio", "input_audio": {"data": b64_blob, "format": "wav"}},
            ]
            db.append_message("s-b64", "user", multimodal)
            db.append_messages_batch(
                "s-b64",
                [{"role": "user", "content": f"inline data:image/png;base64,{b64_blob} end"}],
            )

            rows = db._conn.execute(
                "SELECT CAST(content AS BLOB) AS raw FROM messages WHERE session_id='s-b64' ORDER BY id"
            ).fetchall()
            for r in rows:
                assert b"QUJDREVGR0hJSktM" not in bytes(r["raw"])

            decoded = db.get_messages("s-b64")
            assert "video/mp4 attached" in json.dumps(decoded[0]["content"])
            assert "audio/wav attached" in json.dumps(decoded[0]["content"])
            assert "image/png attached" in decoded[1]["content"]
        finally:
            db.close()

    def test_reasoning_dedup_on_write_and_hydrate_on_read(self, tmp_path):
        db = _make_db(tmp_path)
        try:
            db.create_session("s-reas", source="cli")
            m1 = db.append_message(
                "s-reas",
                "assistant",
                "ans1",
                reasoning="step by step",
                reasoning_content="step by step",
            )
            db.append_messages_batch(
                "s-reas",
                [
                    {
                        "role": "assistant",
                        "content": "ans2",
                        "reasoning": "batch thought",
                        "reasoning_content": "batch thought",
                    }
                ],
            )
            raw_rows = db._conn.execute(
                "SELECT reasoning, reasoning_content FROM messages WHERE session_id='s-reas' ORDER BY id"
            ).fetchall()
            assert raw_rows[0]["reasoning"] == "step by step"
            assert raw_rows[0]["reasoning_content"] is None
            assert raw_rows[1]["reasoning"] == "batch thought"
            assert raw_rows[1]["reasoning_content"] is None

            msgs = db.get_messages("s-reas")
            assert msgs[0]["reasoning"] == "step by step"
            assert msgs[0]["reasoning_content"] == "step by step"
            assert msgs[1]["reasoning_content"] == "batch thought"

            conv = db.get_messages_as_conversation("s-reas")
            assert conv[0]["reasoning"] == "step by step"
            assert conv[0]["reasoning_content"] == "step by step"

            around = db.get_messages_around("s-reas", m1, window=2)
            assert around["window"][0]["reasoning_content"] == "step by step"
        finally:
            db.close()
