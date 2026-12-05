"""Regression tests for H-04, H-05, and H-06 (session portability & CJK search).

Covers:
  - H-04: Batch export -> import of compressed session chains preserves
    chronological root -> child -> grandchild order in both assigned row IDs
    and all stitched/chained display readers (even for legacy backups imported
    in reversed order or pre-existing DBs with reversed message row IDs).
  - H-05: Export -> import roundtrip preserves ``pinned`` and ``last_read_at``
    (positive timestamp, explicit unread ``0.0``, and ``None``), keeps imported
    pinned sessions exempt from ``archive_stale_sessions``, and defaults safely
    when legacy backups omit those columns.
  - H-06: Single-character / short CJK LIKE-fallback queries faithfully evaluate
    FTS5 boolean operators (``AND``, ``NOT``, ``OR``, implicit ``AND``, compound
    precedence, quoted phrases, mixed CJK+ASCII, NULL ``tool_name``/``tool_calls``,
    and ``role_filter``) across both ``SessionDB.search_messages`` and
    ``session_search``.
"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path

import pytest

from hermes_state import SessionDB
from tools.session_search_tool import session_search


def _make_db(tmp_path: Path, name: str = "state.db") -> SessionDB:
    return SessionDB(db_path=tmp_path / name)


def _seed_compressed_chain(db: SessionDB) -> None:
    """Create a 3-segment compression chain: root -> child -> grandchild."""
    db.create_session("root", source="cli")
    db.set_session_title("root", "Compressed chain")
    db.append_message("root", role="user", content="original Q")
    db.append_message("root", role="assistant", content="original A")
    db.end_session("root", end_reason="compression")
    with db._lock:
        db._conn.execute(
            "UPDATE sessions SET started_at = 1000.0, ended_at = 1010.0 WHERE id = 'root'"
        )
        db._conn.execute(
            "UPDATE messages SET timestamp = 1001.0 WHERE session_id = 'root' AND role = 'user'"
        )
        db._conn.execute(
            "UPDATE messages SET timestamp = 1002.0 WHERE session_id = 'root' AND role = 'assistant'"
        )

    db.create_session("child", source="cli", parent_session_id="root")
    db.append_message("child", role="user", content="continuation Q")
    db.append_message("child", role="assistant", content="continuation A")
    db.end_session("child", end_reason="compression")
    with db._lock:
        db._conn.execute(
            "UPDATE sessions SET started_at = 1020.0, ended_at = 1030.0 WHERE id = 'child'"
        )
        db._conn.execute(
            "UPDATE messages SET timestamp = 1021.0 WHERE session_id = 'child' AND role = 'user'"
        )
        db._conn.execute(
            "UPDATE messages SET timestamp = 1022.0 WHERE session_id = 'child' AND role = 'assistant'"
        )

    db.create_session(
        "grandchild", source="cli", parent_session_id="child"
    )
    db.append_message("grandchild", role="user", content="final Q")
    db.append_message("grandchild", role="assistant", content="final A")
    with db._lock:
        db._conn.execute(
            "UPDATE sessions SET started_at = 1040.0 WHERE id = 'grandchild'"
        )
        db._conn.execute(
            "UPDATE messages SET timestamp = 1041.0 WHERE session_id = 'grandchild' AND role = 'user'"
        )
        db._conn.execute(
            "UPDATE messages SET timestamp = 1042.0 WHERE session_id = 'grandchild' AND role = 'assistant'"
        )
        db._conn.commit()


class TestH04CompressedChainExportImportOrder:
    """H-04: compressed session chain must display root -> child -> grandchild."""

    def test_batch_export_and_import_preserves_compressed_chain_display_order(self, tmp_path):
        src = _make_db(tmp_path, "src.db")
        dst = _make_db(tmp_path, "dst.db")
        try:
            _seed_compressed_chain(src)
            exported = src.export_all()
            assert [s["id"] for s in exported] == ["root", "child", "grandchild"]

            # Simulate JSONL roundtrip on disk
            jsonl = "\n".join(json.dumps(s, ensure_ascii=False) for s in exported)
            payload = [json.loads(line) for line in jsonl.splitlines()]

            result = dst.import_sessions(payload)
            assert result["ok"] is True
            assert result["imported"] == 3
            assert result["detached"] == 0

            expected = [
                "original Q",
                "original A",
                "continuation Q",
                "continuation A",
                "final Q",
                "final A",
            ]

            stitched = dst.get_messages(
                "grandchild", include_ancestors=True, sanitize_display=True
            )
            assert [m["content"] for m in stitched] == expected
            # Newly assigned message row IDs are also monotonically ordered across segments
            assert [m["id"] for m in stitched] == sorted(m["id"] for m in stitched)

            # Pagination across segment boundaries keeps segment order
            paged = dst.get_messages(
                "grandchild", include_ancestors=True, limit=3, offset=1
            )
            assert [m["content"] for m in paged] == [
                "original A",
                "continuation Q",
                "continuation A",
            ]

            conv = dst.get_messages_as_conversation("grandchild", include_ancestors=True)
            assert [m["content"] for m in conv] == expected

            model_history, display_history = dst.get_resume_conversations("grandchild")
            assert [m["content"] for m in model_history] == ["final Q", "final A"]
            assert [m["content"] for m in display_history] == expected

            prefix = dst.get_ancestor_display_prefix("grandchild")
            assert [m["content"] for m in prefix] == [
                "original Q",
                "original A",
                "continuation Q",
                "continuation A",
            ]
        finally:
            src.close()
            dst.close()

    def test_legacy_newest_first_backup_imports_parents_first(self, tmp_path):
        src = _make_db(tmp_path, "src.db")
        dst = _make_db(tmp_path, "dst.db")
        try:
            _seed_compressed_chain(src)
            # Simulate an older backup file exported newest-activity first
            reversed_payload = list(reversed(src.export_all()))
            assert [s["id"] for s in reversed_payload] == ["grandchild", "child", "root"]

            result = dst.import_sessions(reversed_payload)
            assert result["ok"] is True
            assert result["imported"] == 3
            assert result["detached"] == 0

            stitched = dst.get_messages(
                "grandchild", include_ancestors=True, sanitize_display=True
            )
            assert [m["content"] for m in stitched] == [
                "original Q",
                "original A",
                "continuation Q",
                "continuation A",
                "final Q",
                "final A",
            ]
            assert [m["id"] for m in stitched] == sorted(m["id"] for m in stitched)
        finally:
            src.close()
            dst.close()

    def test_stitched_readers_order_by_segment_even_with_reversed_row_ids(self, tmp_path):
        """Even a DB already imported by a pre-fix build (child row IDs < root row IDs)
        must display root -> child -> grandchild across every stitched reader."""
        db = _make_db(tmp_path, "reversed_ids.db")
        try:
            # Insert child messages FIRST (lower autoincrement IDs), root messages LAST
            db.create_session("child", source="cli")
            c_q = db.append_message("child", role="user", content="continuation Q")
            c_a = db.append_message("child", role="assistant", content="continuation A")

            db.create_session("root", source="cli")
            r_q = db.append_message("root", role="user", content="original Q")
            r_a = db.append_message("root", role="assistant", content="original A")
            db.end_session("root", end_reason="compression")

            with db._lock:
                db._conn.execute(
                    "UPDATE sessions SET started_at = 1000.0, ended_at = 1010.0 WHERE id = 'root'"
                )
                db._conn.execute(
                    "UPDATE sessions SET parent_session_id = 'root', started_at = 1020.0 WHERE id = 'child'"
                )
                db._conn.commit()

            # Precondition: child row IDs really are lower than root row IDs
            assert c_q < c_a < r_q < r_a

            expected = ["original Q", "original A", "continuation Q", "continuation A"]
            assert [
                m["content"]
                for m in db.get_messages("child", include_ancestors=True, sanitize_display=True)
            ] == expected
            assert [
                m["content"]
                for m in db.get_messages("child", include_ancestors=True, limit=2, offset=1)
            ] == ["original A", "continuation Q"]
            assert [
                m["content"]
                for m in db.get_messages_as_conversation("child", include_ancestors=True)
            ] == expected

            model_history, display_history = db.get_resume_conversations("child")
            assert [m["content"] for m in model_history] == ["continuation Q", "continuation A"]
            assert [m["content"] for m in display_history] == expected
            assert [m["content"] for m in db.get_ancestor_display_prefix("child")] == [
                "original Q",
                "original A",
            ]
        finally:
            db.close()

    def test_web_messages_endpoint_displays_compressed_chain_in_order(self, tmp_path, monkeypatch):
        from hermes_cli.web_routers import sessions as sessions_router

        db_path = tmp_path / "web_chain.db"
        db = SessionDB(db_path=db_path)
        try:
            db.create_session("child", source="cli")
            db.append_message("child", role="user", content="continuation Q")
            db.append_message("child", role="assistant", content="continuation A")
            db.create_session("root", source="cli")
            db.append_message("root", role="user", content="original Q")
            db.append_message("root", role="assistant", content="original A")
            db.end_session("root", end_reason="compression")
            with db._lock:
                db._conn.execute(
                    "UPDATE sessions SET started_at = 1000.0, ended_at = 1010.0 WHERE id = 'root'"
                )
                db._conn.execute(
                    "UPDATE sessions SET parent_session_id = 'root', started_at = 1020.0 WHERE id = 'child'"
                )
                db._conn.commit()
        finally:
            db.close()

        monkeypatch.setattr(
            sessions_router,
            "_open_session_db_for_profile",
            lambda _profile, read_only=True: SessionDB(db_path=db_path, read_only=read_only),
        )
        # Opening either root or child resolves to the tip and returns root -> child order
        payload = asyncio.run(sessions_router.get_session_messages("root", limit=None, offset=0))
        assert payload["session_id"] == "child"
        assert [m["content"] for m in payload["messages"]] == [
            "original Q",
            "original A",
            "continuation Q",
            "continuation A",
        ]

    def test_import_topological_sort_handles_cycles_safely(self, tmp_path):
        db = _make_db(tmp_path, "cycle.db")
        try:
            payload = [
                {
                    "id": "c_desc",
                    "source": "cli",
                    "parent_session_id": "a_cyc",
                    "started_at": 103.0,
                    "messages": [{"role": "user", "content": "from c"}],
                },
                {
                    "id": "a_cyc",
                    "source": "cli",
                    "parent_session_id": "b_cyc",
                    "started_at": 101.0,
                    "messages": [{"role": "user", "content": "from a"}],
                },
                {
                    "id": "b_cyc",
                    "source": "cli",
                    "parent_session_id": "a_cyc",
                    "started_at": 102.0,
                    "messages": [{"role": "user", "content": "from b"}],
                },
            ]
            result = db.import_sessions(payload)
            assert result["ok"] is True
            assert result["imported"] == 3
            assert result["detached"] == 1
            # Cycle broken cleanly at a_cyc -> b_cyc and c_desc still attach to a_cyc
            assert db.get_session("a_cyc")["parent_session_id"] is None
            assert db.get_session("b_cyc")["parent_session_id"] == "a_cyc"
            assert db.get_session("c_desc")["parent_session_id"] == "a_cyc"
        finally:
            db.close()

    def test_cli_sessions_export_jsonl_emits_parents_before_children(
        self, tmp_path, monkeypatch
    ):
        """CLI batch export (both bare and filtered) emits parents before children."""
        import sys
        import hermes_cli.main as main_mod
        import hermes_state

        db_path = tmp_path / "cli_export.db"
        db = SessionDB(db_path=db_path)
        try:
            _seed_compressed_chain(db)
            assert db.set_session_pinned("grandchild", True) is True
            assert db.set_session_read("grandchild", read=True) is True
        finally:
            db.close()

        monkeypatch.setattr(
            hermes_state, "SessionDB", lambda *a, **kw: SessionDB(db_path=db_path)
        )

        out_all = tmp_path / "all.jsonl"
        monkeypatch.setattr(
            sys, "argv", ["hermes", "sessions", "export", str(out_all)]
        )
        main_mod.main()
        rows_all = [json.loads(line) for line in out_all.read_text(encoding="utf-8").splitlines()]
        assert [r["id"] for r in rows_all] == ["root", "child", "grandchild"]
        assert all(r["pinned"] == 1 for r in rows_all)
        assert all(r["last_read_at"] is not None for r in rows_all)

        # Filtered export uses list_prune_candidates (ended, unpinned sessions)
        db = SessionDB(db_path=db_path)
        try:
            db.end_session("grandchild", end_reason="done")
            assert db.set_session_pinned("grandchild", False) is True
        finally:
            db.close()

        out_filtered = tmp_path / "filtered.jsonl"
        monkeypatch.setattr(
            sys,
            "argv",
            ["hermes", "sessions", "export", str(out_filtered), "--source", "cli"],
        )
        main_mod.main()
        rows_filtered = [
            json.loads(line)
            for line in out_filtered.read_text(encoding="utf-8").splitlines()
        ]
        assert [r["id"] for r in rows_filtered] == ["root", "child", "grandchild"]


class TestH05PinnedAndLastReadRoundtrip:
    """H-05: backup export -> import must preserve pinned and last_read_at."""

    def test_export_import_roundtrip_preserves_pinned_and_last_read_at(self, tmp_path):
        src = _make_db(tmp_path, "src.db")
        dst = _make_db(tmp_path, "dst.db")
        try:
            src.create_session("s_pinned_read", source="cli")
            src.set_session_title("s_pinned_read", "Pinned & read")
            src.append_message("s_pinned_read", role="user", content="important note")
            assert src.set_session_pinned("s_pinned_read", True) is True
            assert src.set_session_read("s_pinned_read", read=True) is True
            orig_read_ts = src.get_session("s_pinned_read")["last_read_at"]
            assert orig_read_ts is not None and orig_read_ts > 0

            src.create_session("s_unread", source="cli")
            src.set_session_title("s_unread", "Explicitly unread")
            src.append_message("s_unread", role="user", content="unread msg")
            assert src.set_session_read("s_unread", read=False) is True
            assert src.get_session("s_unread")["last_read_at"] == 0.0

            src.create_session("s_untracked", source="cli")
            src.set_session_title("s_untracked", "Never tracked")
            src.append_message("s_untracked", role="user", content="plain msg")

            exported = json.loads(json.dumps(src.export_all()))
            result = dst.import_sessions(exported)
            assert result["ok"] is True
            assert result["imported"] == 3

            restored_pinned = dst.get_session("s_pinned_read")
            assert restored_pinned["pinned"] == 1
            assert restored_pinned["last_read_at"] == pytest.approx(orig_read_ts)

            restored_unread = dst.get_session("s_unread")
            assert restored_unread["pinned"] == 0
            assert restored_unread["last_read_at"] == 0.0

            restored_untracked = dst.get_session("s_untracked")
            assert restored_untracked["pinned"] == 0
            assert restored_untracked["last_read_at"] is None

            rich = {row["id"]: row for row in dst.list_sessions_rich(include_archived=True)}
            assert rich["s_pinned_read"]["pinned"] == 1
            assert rich["s_pinned_read"]["unread"] is False
            assert rich["s_unread"]["unread"] is True
            assert rich["s_untracked"]["unread"] is False
        finally:
            src.close()
            dst.close()

    def test_imported_pinned_old_session_exempt_from_stale_archive(self, tmp_path):
        src = _make_db(tmp_path, "src.db")
        dst = _make_db(tmp_path, "dst.db")
        try:
            old_ts = time.time() - 30 * 86400
            src.create_session("old_pinned", source="cli")
            src.append_message("old_pinned", role="user", content="keep forever")
            with src._lock:
                src._conn.execute(
                    "UPDATE sessions SET started_at = ? WHERE id = 'old_pinned'",
                    (old_ts,),
                )
                src._conn.execute(
                    "UPDATE messages SET timestamp = ? WHERE session_id = 'old_pinned'",
                    (old_ts,),
                )
                src._conn.commit()
            assert src.set_session_pinned("old_pinned", True) is True

            exported = src.export_all()
            assert dst.import_sessions(exported)["imported"] == 1
            assert dst.get_session("old_pinned")["pinned"] == 1

            assert dst.archive_stale_sessions(7) == 0
            assert dst.get_session("old_pinned")["archived"] == 0
        finally:
            src.close()
            dst.close()

    def test_import_legacy_payload_without_pinned_or_last_read_at_defaults_safely(self, tmp_path):
        db = _make_db(tmp_path, "legacy.db")
        try:
            result = db.import_sessions(
                [
                    {
                        "id": "legacy_omitted",
                        "source": "cli",
                        "started_at": 1000.0,
                        "messages": [{"role": "user", "content": "hi"}],
                    },
                    {
                        "id": "bool_pinned",
                        "source": "cli",
                        "started_at": 1001.0,
                        "pinned": True,
                        "last_read_at": None,
                        "messages": [{"role": "user", "content": "hi"}],
                    },
                    {
                        "id": "str_zero_pinned",
                        "source": "cli",
                        "started_at": 1002.0,
                        "pinned": "0",
                        "last_read_at": False,
                        "messages": [{"role": "user", "content": "hi"}],
                    },
                ]
            )
            assert result["ok"] is True
            assert result["imported"] == 3

            assert db.get_session("legacy_omitted")["pinned"] == 0
            assert db.get_session("legacy_omitted")["last_read_at"] is None
            assert db.get_session("bool_pinned")["pinned"] == 1
            assert db.get_session("bool_pinned")["last_read_at"] is None
            assert db.get_session("str_zero_pinned")["pinned"] == 0
            assert db.get_session("str_zero_pinned")["last_read_at"] is None
        finally:
            db.close()


class TestH06SingleCharCJKBooleanSearch:
    """H-06: single-char CJK LIKE fallback must honor AND, NOT, and OR."""

    @staticmethod
    def _seed_tea_cat(db: SessionDB) -> None:
        db.create_session("s_both", source="cli")
        db.append_message("s_both", role="user", content="茶 猫 both")

        db.create_session("s_tea", source="cli")
        db.append_message("s_tea", role="user", content="茶 tea")
        # Role-filter guard: assistant reply contains 猫, but user message does not
        db.append_message("s_tea", role="assistant", content="猫 assistant reply")

        db.create_session("s_cat", source="cli")
        db.append_message("s_cat", role="user", content="猫 cat")

    def test_single_char_cjk_and_not_or_with_role_filter(self, tmp_path):
        db = _make_db(tmp_path, "cjk_bool.db")
        try:
            self._seed_tea_cat(db)

            and_hits = {
                r["session_id"] for r in db.search_messages("茶 AND 猫", role_filter=["user"])
            }
            not_hits = {
                r["session_id"] for r in db.search_messages("茶 NOT 猫", role_filter=["user"])
            }
            or_hits = {
                r["session_id"] for r in db.search_messages("茶 OR 猫", role_filter=["user"])
            }
            implicit_and_hits = {
                r["session_id"] for r in db.search_messages("茶 猫", role_filter=["user"])
            }

            assert and_hits == {"s_both"}
            assert not_hits == {"s_tea"}
            assert or_hits == {"s_both", "s_tea", "s_cat"}
            assert implicit_and_hits == {"s_both"}
        finally:
            db.close()

    def test_single_char_cjk_via_session_search_tool(self, tmp_path):
        db = _make_db(tmp_path, "cjk_tool.db")
        try:
            self._seed_tea_cat(db)

            def _sids(query: str) -> set[str]:
                data = json.loads(
                    session_search(query=query, role_filter=["user"], limit=10, db=db)
                )
                assert data["success"] is True
                return {r["session_id"] for r in data["results"]}

            assert _sids("茶 AND 猫") == {"s_both"}
            assert _sids("茶 NOT 猫") == {"s_tea"}
            assert _sids("茶 OR 猫") == {"s_both", "s_tea", "s_cat"}
        finally:
            db.close()

    def test_compound_boolean_precedence_phrases_and_mixed_ascii(self, tmp_path):
        db = _make_db(tmp_path, "cjk_compound.db")
        try:
            db.create_session("s_t", source="cli")
            db.append_message("s_t", role="user", content="茶 solo")

            db.create_session("s_c", source="cli")
            db.append_message("s_c", role="user", content="猫 solo")

            db.create_session("s_cd", source="cli")
            db.append_message("s_cd", role="user", content="猫 狗 pair")

            db.create_session("s_tcd", source="cli")
            db.append_message("s_tcd", role="user", content="茶 猫 狗 triple")

            db.create_session("s_tc", source="cli")
            db.append_message("s_tc", role="user", content="茶 猫 duo")

            def _hits(q: str) -> set[str]:
                return {r["session_id"] for r in db.search_messages(q, role_filter=["user"])}

            # FTS5 precedence: NOT > AND > OR
            # 茶 OR 猫 AND 狗  ==  茶 OR (猫 AND 狗)
            assert _hits("茶 OR 猫 AND 狗") == {"s_t", "s_cd", "s_tcd", "s_tc"}
            # 茶 OR 猫 NOT 狗  ==  茶 OR (猫 AND NOT 狗)
            assert _hits("茶 OR 猫 NOT 狗") == {"s_t", "s_c", "s_tcd", "s_tc"}
            # 茶 NOT 猫 NOT 狗 == (茶 AND NOT 猫) AND NOT 狗
            assert _hits("茶 NOT 猫 NOT 狗") == {"s_t"}
            # Explicit AND NOT
            assert _hits("茶 AND NOT 猫") == {"s_t"}
            # Quoted phrase + NOT
            assert _hits('"茶 猫" NOT 狗') == {"s_tc"}
            # Mixed CJK + ASCII with boolean operators
            assert _hits("茶 AND duo") == {"s_tc"}
            assert _hits("茶 NOT duo") == {"s_t", "s_tcd"}
            # Wildcard suffix stripped cleanly in LIKE fallback
            assert _hits("茶* AND 猫*") == {"s_tcd", "s_tc"}
        finally:
            db.close()

    def test_ascii_and_multi_char_cjk_boolean_sanity(self, tmp_path):
        db = _make_db(tmp_path, "sanity.db")
        try:
            db.create_session("s1", source="cli")
            db.append_message("s1", role="user", content="docker compose 广西 桂林 大别山 项目")

            db.create_session("s2", source="cli")
            db.append_message("s2", role="user", content="docker only 广西 大别山")

            db.create_session("s3", source="cli")
            db.append_message("s3", role="user", content="kubernetes 桂林 项目")

            def _hits(q: str) -> set[str]:
                return {r["session_id"] for r in db.search_messages(q, role_filter=["user"])}

            # Pure ASCII FTS5 sanity
            assert _hits("docker AND compose") == {"s1"}
            assert _hits("docker NOT compose") == {"s2"}
            assert _hits("docker OR kubernetes") == {"s1", "s2", "s3"}

            # 2-char CJK (LIKE fallback on platforms without cjk bigram extension)
            assert _hits("广西 AND 桂林") == {"s1"}
            assert _hits("广西 NOT 桂林") == {"s2"}
            assert _hits("广西 OR 桂林") == {"s1", "s2", "s3"}

            # 3+ char CJK + 2-char CJK mixed
            assert _hits("大别山 AND 项目") == {"s1"}
            assert _hits("大别山 NOT 项目") == {"s2"}
        finally:
            db.close()

    def test_like_boolean_tool_fields_quoted_ops_and_malformed_ops(self, tmp_path):
        db = _make_db(tmp_path, "edge_bool.db")
        try:
            db.create_session("s_tool_cat", source="cli")
            db.append_message(
                "s_tool_cat",
                role="tool",
                content="茶 output",
                tool_name="猫_tool",
            )
            db.create_session("s_tool_tea", source="cli")
            db.append_message(
                "s_tool_tea",
                role="tool",
                content="茶 only output",
                tool_name="plain_tool",
            )
            db.create_session("s_lit_and", source="cli")
            db.append_message(
                "s_lit_and",
                role="user",
                content="literal AND with 茶",
            )

            # Tool-role queries bypass FTS and run LIKE fallback directly;
            # NOT must match across tool_name/tool_calls without NULL collapse.
            assert {
                r["session_id"]
                for r in db.search_messages("茶 AND 猫", role_filter=["tool"])
            } == {"s_tool_cat"}
            assert {
                r["session_id"]
                for r in db.search_messages("茶 NOT 猫", role_filter=["tool"])
            } == {"s_tool_tea"}

            # Quoted boolean keyword is searched as a literal term
            assert {
                r["session_id"]
                for r in db.search_messages('"AND" AND 茶', role_filter=["user"])
            } == {"s_lit_and"}

            # Malformed repeated/dangling operators degrade safely without error
            assert {
                r["session_id"]
                for r in db.search_messages("茶 AND AND 猫", role_filter=["tool"])
            } == {"s_tool_cat"}
            assert {
                r["session_id"]
                for r in db.search_messages("茶 OR OR 猫", role_filter=["tool"])
            } == {"s_tool_cat", "s_tool_tea"}
        finally:
            db.close()


class TestR211CJKImplicitAndPrecedence:
    """R2-11: short-token CJK LIKE fallback must match native SQLite FTS5 precedence.

    Native SQLite FTS5 precedence (highest to lowest):
      implicit adjacency (space) > NOT > explicit AND > OR.
    """

    def test_cjk_not_implicit_and_vs_explicit_and_repro(self, tmp_path):
        """Exact R2-11 repro: '茶 NOT 猫 狗' vs '茶 NOT 猫 AND 狗' vs '茶 NOT 猫'."""
        import sqlite3

        db = _make_db(tmp_path, "r2_11_repro.db")
        try:
            docs = {
                "s_tea": "茶",
                "s_tea_dog": "茶 狗",
                "s_tea_cat": "茶 猫",
                "s_tea_cat_dog": "茶 猫 狗",
                "s_tea_fish": "茶 鱼",
            }
            for sid, text in docs.items():
                db.create_session(sid, source="cli")
                db.append_message(sid, role="user", content=text)

            # Live SQLite FTS5 reference on the exact same 5 documents
            ref = sqlite3.connect(":memory:")
            ref.execute("CREATE VIRTUAL TABLE docs USING fts5(sid UNINDEXED, content)")
            for sid, text in docs.items():
                ref.execute("INSERT INTO docs(sid, content) VALUES (?, ?)", (sid, text))

            def _fts(q: str) -> set[str]:
                return {
                    r[0]
                    for r in ref.execute(
                        "SELECT sid FROM docs WHERE docs MATCH ?", (q,)
                    ).fetchall()
                }

            def _hermes(q: str) -> set[str]:
                return {
                    r["session_id"]
                    for r in db.search_messages(q, role_filter=["user"])
                }

            def _tool(q: str) -> set[str]:
                data = json.loads(
                    session_search(query=q, role_filter=["user"], limit=10, db=db)
                )
                assert data["success"] is True
                return {r["session_id"] for r in data["results"]}

            # Implicit adjacency binds tighter than NOT: 茶 NOT (猫 AND 狗)
            expected_implicit = {"s_tea", "s_tea_dog", "s_tea_cat", "s_tea_fish"}
            assert _fts("茶 NOT 猫 狗") == expected_implicit
            assert _hermes("茶 NOT 猫 狗") == expected_implicit
            assert _tool("茶 NOT 猫 狗") == expected_implicit

            # Explicit AND binds looser than NOT: (茶 NOT 猫) AND 狗
            expected_explicit = {"s_tea_dog"}
            assert _fts("茶 NOT 猫 AND 狗") == expected_explicit
            assert _hermes("茶 NOT 猫 AND 狗") == expected_explicit
            assert _tool("茶 NOT 猫 AND 狗") == expected_explicit

            # Simple binary NOT
            expected_simple = {"s_tea", "s_tea_dog", "s_tea_fish"}
            assert _fts("茶 NOT 猫") == expected_simple
            assert _hermes("茶 NOT 猫") == expected_simple
            assert _tool("茶 NOT 猫") == expected_simple
            ref.close()
        finally:
            db.close()

    def test_exhaustive_fts5_boolean_precedence_parity_matrix(self, tmp_path):
        """All 2-, 3-, and 4-term operator combinations must match live SQLite FTS5."""
        import sqlite3
        from itertools import product

        db = _make_db(tmp_path, "r2_11_matrix.db")
        ref = sqlite3.connect(":memory:")
        try:
            ref.execute("CREATE VIRTUAL TABLE docs USING fts5(sid UNINDEXED, content)")
            cjk_terms = ["茶", "猫", "狗", "鱼"]
            ascii_terms = ["alpha", "beta", "gamma", "delta"]
            for idx, bits in enumerate(product([0, 1], repeat=4), 1):
                sid = f"doc_{idx:02d}"
                cjk_text = " ".join(t for t, v in zip(cjk_terms, bits) if v) or "空"
                ascii_text = " ".join(t for t, v in zip(ascii_terms, bits) if v) or "empty"
                db.create_session(sid, source="cli")
                db.append_message(sid, role="user", content=cjk_text)
                ref.execute("INSERT INTO docs(sid, content) VALUES (?, ?)", (sid, ascii_text))

            ops = ["", "AND", "OR", "NOT"]
            checked = 0
            for arity in (2, 3, 4):
                ct = cjk_terms[:arity]
                at = ascii_terms[:arity]
                for comb in product(ops, repeat=arity - 1):
                    cjk_parts = [ct[0]]
                    ascii_parts = [at[0]]
                    for op, c_tok, a_tok in zip(comb, ct[1:], at[1:]):
                        if op:
                            cjk_parts.append(op)
                            ascii_parts.append(op)
                        cjk_parts.append(c_tok)
                        ascii_parts.append(a_tok)
                    cjk_query = " ".join(cjk_parts)
                    ascii_query = " ".join(ascii_parts)

                    fts_hits = {
                        r[0]
                        for r in ref.execute(
                            "SELECT sid FROM docs WHERE docs MATCH ?", (ascii_query,)
                        ).fetchall()
                    }
                    like_hits = {
                        r["session_id"]
                        for r in db.search_messages(cjk_query, role_filter=["user"], limit=50)
                    }
                    assert like_hits == fts_hits, (
                        f"Precedence mismatch for {cjk_query!r} ({ascii_query!r}): "
                        f"LIKE={sorted(like_hits)} vs FTS5={sorted(fts_hits)}"
                    )
                    checked += 1
            assert checked == 4 + 16 + 64
        finally:
            ref.close()
            db.close()

    def test_and_not_phrases_unary_not_and_snippet_anchor(self, tmp_path):
        """AND NOT, quoted phrases, unary NOT, and snippet anchor stay consistent."""
        db = _make_db(tmp_path, "r2_11_edges.db")
        try:
            docs = {
                "s_tea": "茶 solo",
                "s_tea_dog": "茶 狗 pair",
                "s_tea_cat": "茶 猫 pair",
                "s_tea_cat_dog": "茶 猫 狗 triple",
                "s_tea_fish_cat": "茶 鱼 猫 combo",
                "s_cat_dog": "猫 狗 no_tea",
            }
            for sid, text in docs.items():
                db.create_session(sid, source="cli")
                db.append_message(sid, role="user", content=text)

            def _hits(q: str) -> set[str]:
                return {
                    r["session_id"]
                    for r in db.search_messages(q, role_filter=["user"], limit=20)
                }

            # AND NOT binds the same way as _build_fts_quoted_query (rewrites AND NOT -> NOT)
            assert _hits("茶 AND NOT 猫 狗") == {
                "s_tea", "s_tea_dog", "s_tea_cat", "s_tea_fish_cat"
            }
            assert _hits("茶 AND NOT 猫 AND 狗") == {"s_tea_dog"}
            # Left-associative NOT with implicit-AND right operand
            assert _hits("茶 NOT 猫 狗 NOT 鱼") == {"s_tea", "s_tea_dog", "s_tea_cat"}
            # Quoted phrase + implicit-AND right of NOT
            assert _hits('"茶 猫" NOT 狗 鱼') == {"s_tea_cat", "s_tea_cat_dog"}
            # Snippet anchor ignores negated implicit-AND operands
            built = db._build_like_boolean_clause("茶 NOT 猫 狗")
            assert built is not None
            _, _, anchor = built
            assert anchor == "茶"
            # Direct unary NOT over implicit AND
            unary = db._build_like_boolean_clause("NOT 猫 狗")
            assert unary is not None
            where_sql, params, unary_anchor = unary
            assert unary_anchor == "猫"
            with db._lock:
                rows = db._conn.execute(
                    f"SELECT session_id FROM messages m WHERE {where_sql}", params
                ).fetchall()
            assert {r["session_id"] for r in rows} == {
                "s_tea", "s_tea_dog", "s_tea_cat", "s_tea_fish_cat"
            }
        finally:
            db.close()
