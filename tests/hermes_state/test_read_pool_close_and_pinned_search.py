"""Regression tests for M3 State DB & Search fixes (SDB-01, SDB-02, SDB-03).

Covers:
  - SDB-01: SessionDB.close() waits for active _read_ctx() readers instead of
    closing per-thread read connections mid-query, and post-close reads raise
    sqlite3.ProgrammingError instead of yielding None (AttributeError).
  - SDB-02: SessionDB.list_sessions_rich(..., include_pinned=True) applies
    id_query and search_query filters to pinned backfill rows.
  - SDB-03: SessionSearchMixin._search_messages_impl preserves quoted phrases
    and multi-quote tokens in substring/trigram fallback instead of stripping
    outer double quotes.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from pathlib import Path

import pytest

from hermes_cli.sqlite_safe_read import has_live_connection
from hermes_state import SessionDB


def _make_db(tmp_path: Path, name: str = "state.db") -> SessionDB:
    return SessionDB(db_path=tmp_path / name)


class TestSDB01ReadPoolCloseRace:
    """SDB-01: _read_ctx() lease tracking against concurrent SessionDB.close()."""

    def test_concurrent_close_waits_for_inflight_read_ctx(self, tmp_path):
        db_path = tmp_path / "state.db"
        db = SessionDB(db_path=db_path)
        db.create_session("s1", source="cli")
        db.append_message("s1", "user", "hello concurrent reader")

        entered_read = threading.Event()
        allow_finish = threading.Event()
        reader_errors: list[BaseException] = []
        reader_counts: list[int] = []

        def reader():
            try:
                with db._read_ctx() as conn:
                    entered_read.set()
                    assert allow_finish.wait(timeout=5.0)
                    row = conn.execute("SELECT COUNT(*) FROM sessions").fetchone()
                    reader_counts.append(int(row[0]))
            except BaseException as exc:  # pragma: no cover - captured for assertion
                reader_errors.append(exc)

        t_reader = threading.Thread(target=reader)
        t_reader.start()
        assert entered_read.wait(timeout=5.0)

        close_done = threading.Event()
        close_errors: list[BaseException] = []

        def closer():
            try:
                db.close()
            except BaseException as exc:  # pragma: no cover
                close_errors.append(exc)
            finally:
                close_done.set()

        t_closer = threading.Thread(target=closer)
        t_closer.start()
        # Give closer a brief window to reach the wait state while reader holds the lease.
        time.sleep(0.08)
        allow_finish.set()

        t_reader.join(timeout=5.0)
        t_closer.join(timeout=5.0)
        assert close_done.is_set()
        assert close_errors == []
        assert reader_errors == [], f"in-flight reader failed during close(): {reader_errors!r}"
        assert reader_counts == [1]
        assert has_live_connection(db_path) is False

    def test_post_close_read_raises_programming_error_not_attribute_error(self, tmp_path):
        db = _make_db(tmp_path, "closed_read.db")
        db.create_session("s1", source="cli")
        db.append_message("s1", "user", "hi")
        db.close()

        with pytest.raises(sqlite3.ProgrammingError):
            db.get_session("s1")

        with pytest.raises(sqlite3.ProgrammingError):
            with db._read_ctx() as conn:
                conn.execute("SELECT 1")


class TestSDB02PinnedSearchFilter:
    """SDB-02: include_pinned=True must respect id_query and search_query."""

    def test_include_pinned_respects_id_and_search_queries(self, tmp_path):
        db = _make_db(tmp_path, "pinned_filter.db")
        try:
            db.create_session("sess_alpha_pinned", source="cli")
            db.set_session_title("sess_alpha_pinned", "Alpha roadmap")
            db.set_session_pinned("sess_alpha_pinned", True)
            db.append_message("sess_alpha_pinned", "user", "alpha work")

            db.create_session("sess_unrelated_pinned", source="cli")
            db.set_session_title("sess_unrelated_pinned", "Unrelated backlog")
            db.set_session_pinned("sess_unrelated_pinned", True)
            db.append_message("sess_unrelated_pinned", "user", "other work")

            for i in range(4):
                sid = f"sess_recent_{i}"
                db.create_session(sid, source="cli")
                db.set_session_title(sid, f"Recent {i}")
                db.append_message(sid, "user", f"recent {i}")

            # Normalize started_at so pinned sessions sit behind the top page by recency.
            with db._lock:
                db._conn.execute(
                    "UPDATE sessions SET started_at = 100.0 WHERE id = 'sess_alpha_pinned'"
                )
                db._conn.execute(
                    "UPDATE sessions SET started_at = 110.0 WHERE id = 'sess_unrelated_pinned'"
                )
                for i in range(4):
                    db._conn.execute(
                        "UPDATE sessions SET started_at = ? WHERE id = ?",
                        (500.0 + i, f"sess_recent_{i}"),
                    )
                db._conn.commit()

            # Without search filters, include_pinned=True still back-fills both pinned rows.
            unfiltered = db.list_sessions_rich(
                limit=2,
                order_by_last_active=True,
                include_pinned=True,
            )
            unfiltered_ids = {s["id"] for s in unfiltered}
            assert {"sess_alpha_pinned", "sess_unrelated_pinned"} <= unfiltered_ids

            # id_query filter must exclude non-matching pinned sessions.
            by_id = db.list_sessions_rich(
                limit=2,
                order_by_last_active=True,
                include_pinned=True,
                id_query="alpha",
            )
            assert [s["id"] for s in by_id] == ["sess_alpha_pinned"]

            # search_query filter must exclude non-matching pinned sessions.
            by_search = db.list_sessions_rich(
                limit=2,
                order_by_last_active=True,
                include_pinned=True,
                search_query="Alpha",
            )
            assert [s["id"] for s in by_search] == ["sess_alpha_pinned"]

            # Non-matching query returns empty even with include_pinned=True.
            no_match = db.list_sessions_rich(
                limit=2,
                order_by_last_active=True,
                include_pinned=True,
                search_query="GammaNonexistent",
            )
            assert no_match == []
        finally:
            db.close()


class TestSDB03FallbackQuotedPhraseAndMultiQuote:
    """SDB-03: fallback search preserves quoted phrases and multi-quote tokens."""

    def test_trigram_fallback_preserves_phrase_adjacency_and_multi_quotes(self, tmp_path):
        db = _make_db(tmp_path, "fallback_quotes.db")
        try:
            db.create_session("s_rev", source="cli")
            db.append_message("s_rev", "user", "xxbeta mid xxalpha")
            db.create_session("s_nonadj", source="cli")
            db.append_message("s_nonadj", "user", "xxalpha mid betayy")
            db.create_session("s_adj", source="cli")
            db.append_message("s_adj", "user", "prefix xxalpha betayy suffix")
            db.create_session("s_only_one", source="cli")
            db.append_message("s_only_one", "user", "xxalpha without second token")

            # Ensure trigram index is available in this SQLite build.
            if not db._trigram_available:
                pytest.skip("SQLite trigram FTS5 tokenizer unavailable in this build")

            # Quoted phrase '"xxalpha betayy"' must require adjacency (only s_adj matches,
            # not s_nonadj's 'xxalpha mid betayy' or s_rev's 'xxbeta mid xxalpha').
            phrase_hits = db.search_messages('"xxalpha betayy"', limit=10)
            assert {m["session_id"] for m in phrase_hits} == {"s_adj"}

            # Multi-quote query '"lpha" "beta"' misses primary unicode61 FTS5 and falls
            # back to trigram; must NOT strip outer quotes into malformed '"lpha""" """beta"'.
            multi_hits = db.search_messages('"lpha" "beta"', limit=10)
            multi_sids = {m["session_id"] for m in multi_hits}
            assert {"s_nonadj", "s_adj", "s_rev"} == multi_sids
            assert "s_only_one" not in multi_sids
        finally:
            db.close()
