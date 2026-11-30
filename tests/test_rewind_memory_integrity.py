"""Regression tests for checkpoint restore / rewind session memory integrity."""

from __future__ import annotations

import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from hermes_state import SessionDB
from tui_gateway import server


def _make_session(
    *,
    sid: str = "rewind-sid",
    session_key: str = "rewind-key",
    history: list[dict] | None = None,
    running: bool = False,
    agent=None,
    profile_home: str = "",
) -> dict:
    return {
        "session_id": sid,
        "session_key": session_key,
        "history": list(history or []),
        "history_version": 0,
        "history_lock": threading.Lock(),
        "running": running,
        "agent": agent,
        "transport": None,
        "last_active": 0.0,
        "attached_images": [],
        "profile_home": profile_home,
    }


def test_truncating_prompt_submit_returns_4009_when_session_running(monkeypatch):
    """P0-2: Mid-stream rewind must NEVER route into _handle_busy_submit."""
    history = [
        {"role": "user", "content": "turn 0"},
        {"role": "assistant", "content": "reply 0"},
        {"role": "user", "content": "turn 1"},
        {"role": "assistant", "content": "reply 1"},
    ]
    sess = _make_session(history=history, running=True)
    server._sessions["busy-rewind"] = sess

    monkeypatch.setattr(
        server,
        "_handle_busy_submit",
        lambda *a, **k: pytest.fail("truncating submit must not call _handle_busy_submit"),
    )

    try:
        resp = server.handle_request(
            {
                "id": "1",
                "method": "prompt.submit",
                "params": {
                    "session_id": "busy-rewind",
                    "text": "turn 1",
                    "truncate_before_user_ordinal": 1,
                },
            }
        )
        assert resp["error"]["code"] == 4009
        assert sess["history"] == history
    finally:
        server._sessions.pop("busy-rewind", None)


def test_rewind_refuses_compacted_or_ancestor_row_id_instead_of_slicing_tip(
    tmp_path: Path, monkeypatch
):
    """P0-3: Restoring a pre-compaction/ancestor row_id must fail closed (4018)."""
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("anc-key", source="desktop", model="test")
        anc_u0 = db.append_message("anc-key", role="user", content="ancient prompt")
        db.append_message("anc-key", role="assistant", content="ancient reply")

        db.create_session("tip-key", source="desktop", model="test", parent_session_id="anc-key")
        tip_u0 = db.append_message("tip-key", role="user", content="recent prompt")
        tip_a0 = db.append_message("tip-key", role="assistant", content="recent reply")

        history = [
            {"role": "user", "content": "recent prompt", "_row_id": tip_u0},
            {"role": "assistant", "content": "recent reply", "_row_id": tip_a0},
        ]
        sess = _make_session(sid="tip-sid", session_key="tip-key", history=history)
        server._sessions["tip-sid"] = sess
        monkeypatch.setattr(server, "_get_db", lambda: db)
        monkeypatch.setattr(
            server, "_start_inflight_turn", lambda *a, **k: pytest.fail("must not start")
        )

        resp = server.handle_request(
            {
                "id": "1",
                "method": "prompt.submit",
                "params": {
                    "session_id": "tip-sid",
                    "text": "ancient prompt",
                    "truncate_before_user_ordinal": 0,
                    "confirm_empty_truncate": True,
                    "truncate_before_row_id": anc_u0,
                    "truncate_expected_text": "ancient prompt",
                },
            }
        )
        assert resp["error"]["code"] == 4018
        assert sess["history"] == history
    finally:
        server._sessions.pop("tip-sid", None)
        db.close()


def test_countable_user_turns_skip_synthetic_markers_and_expected_text_guards_drift(
    monkeypatch,
):
    """P0-3: Personality markers, compressed summaries, todo snapshots do not shift ordinals."""
    seen = {}

    class _Agent:
        def run_conversation(self, prompt, conversation_history=None, **_kwargs):
            seen["prompt"] = prompt
            seen["history"] = list(conversation_history or [])
            return {
                "final_response": "ok",
                "messages": [
                    *(conversation_history or []),
                    {"role": "user", "content": prompt},
                    {"role": "assistant", "content": "ok"},
                ],
            }

    class _ImmediateThread:
        def __init__(self, target=None, daemon=None):
            self._target = target

        def start(self):
            self._target()

    history = [
        {"role": "user", "content": "summary", "_compressed_summary": True},
        {"role": "user", "content": "turn A"},
        {"role": "assistant", "content": "reply A"},
        {"role": "user", "content": "[System: The user has changed the assistant's personality.]"},
        {"role": "user", "content": "todo snap", "_todo_snapshot_synthetic": True},
        {"role": "user", "content": "turn B"},
        {"role": "assistant", "content": "reply B"},
    ]
    sess = _make_session(sid="canon-sid", history=history, agent=_Agent())
    server._sessions["canon-sid"] = sess

    monkeypatch.setattr(server.threading, "Thread", _ImmediateThread)
    monkeypatch.setattr(server, "_get_db", lambda: None)
    monkeypatch.setattr(server, "_get_usage", lambda _a: {})
    monkeypatch.setattr(server, "render_message", lambda _t, _c: "")
    monkeypatch.setattr(server, "_emit", lambda *a: None)

    try:
        # Wrong expected_text that doesn't exist anywhere must fail closed 4018.
        bad = server.handle_request(
            {
                "id": "1",
                "method": "prompt.submit",
                "params": {
                    "session_id": "canon-sid",
                    "text": "ghost",
                    "truncate_before_user_ordinal": 1,
                    "truncate_expected_text": "nonexistent prompt",
                },
            }
        )
        assert bad["error"]["code"] == 4018
        assert len(sess["history"]) == len(history)

        # Ordinal 1 should hit "turn B" cleanly despite 3 synthetic user rows before it.
        ok = server.handle_request(
            {
                "id": "2",
                "method": "prompt.submit",
                "params": {
                    "session_id": "canon-sid",
                    "text": "turn B",
                    "truncate_before_user_ordinal": 1,
                    "truncate_expected_text": "turn B",
                },
            }
        )
        assert ok.get("result")
        assert len(seen["history"]) == 5
        assert seen["history"][-1]["content"] == "todo snap"
    finally:
        server._sessions.pop("canon-sid", None)


def test_rewind_resets_compressor_memory_todo_and_uses_profile_db_safely(
    tmp_path: Path, monkeypatch
):
    """P0-4 + P1-1 + P1-2: Reset live compressor/memory/todo & soft-rewind profile DB preserving archived rows."""
    profile_dir = tmp_path / "profile_alt"
    profile_dir.mkdir()
    profile_db = SessionDB(db_path=profile_dir / "state.db")
    default_db = SessionDB(db_path=tmp_path / "default.db")

    mm_calls = []
    todo_writes = []
    invalidated = []

    compressor = SimpleNamespace(
        _previous_summary="STALE SUMMARY FROM DELETED TURNS",
        _summary_has_user_turn=True,
        compression_count=3,
        _micro_compact_cursor=14,
        _micro_compact_rolling_summary="STALE ROLLING SUMMARY",
        _micro_compact_consecutive_failures=2,
        _micro_compact_last_failure_cursor=12,
        last_prompt_tokens=140_000,
        last_completion_tokens=4000,
        last_total_tokens=144_000,
        last_real_prompt_tokens=140_000,
        last_compression_rough_tokens=90_000,
        last_rough_tokens_when_real_prompt_fit=85_000,
        awaiting_real_usage_after_compression=True,
        _proactive_prune_rearm_tokens=50_000,
        _last_compress_aborted=True,
        _ineffective_compression_count=2,
    )

    class _Agent:
        def __init__(self):
            self.context_compressor = compressor
            self._db_flush_scan_prefix = 99
            self._flushed_db_message_ids = {1, 2, 3}
            self._last_flushed_db_idx = 99
            self._session_messages = [{"role": "user", "content": "stale"}]
            self._todo_store = SimpleNamespace(
                write=lambda items, merge=False: todo_writes.append((items, merge))
            )
            self._memory_manager = SimpleNamespace(
                on_session_switch=lambda *a, **k: mm_calls.append((a, k))
            )

        def _invalidate_system_prompt(self):
            invalidated.append(True)

        def run_conversation(self, prompt, conversation_history=None, **_kwargs):
            return {
                "final_response": "fresh",
                "messages": [
                    *(conversation_history or []),
                    {"role": "user", "content": prompt},
                    {"role": "assistant", "content": "fresh"},
                ],
            }

    class _ImmediateThread:
        def __init__(self, target=None, daemon=None):
            self._target = target

        def start(self):
            self._target()

    try:
        profile_db.create_session("prof-key", source="desktop", model="test")
        # Insert an archived compacted row + 2 live turns into profile_db
        arch_id = profile_db.append_message("prof-key", role="user", content="archived old turn")
        with profile_db._lock:
            profile_db._conn.execute(
                "UPDATE messages SET active = 0, compacted = 1 WHERE id = ?", (arch_id,)
            )
            profile_db._conn.commit()
        u0_id = profile_db.append_message("prof-key", role="user", content="kept prompt")
        a0_id = profile_db.append_message("prof-key", role="assistant", content="kept reply")
        u1_id = profile_db.append_message("prof-key", role="user", content="rewound prompt")
        a1_id = profile_db.append_message("prof-key", role="assistant", content="rewound reply")

        history = [
            {"role": "user", "content": "kept prompt", "_row_id": u0_id},
            {"role": "assistant", "content": "kept reply", "_row_id": a0_id},
            {"role": "user", "content": "rewound prompt", "_row_id": u1_id},
            {"role": "assistant", "content": "rewound reply", "_row_id": a1_id},
        ]
        agent = _Agent()
        sess = _make_session(
            sid="prof-sid",
            session_key="prof-key",
            history=history,
            agent=agent,
            profile_home=str(profile_dir),
        )
        server._sessions["prof-sid"] = sess

        monkeypatch.setattr(server.threading, "Thread", _ImmediateThread)
        monkeypatch.setattr(server, "_get_db", lambda: default_db)
        monkeypatch.setattr(server, "_get_usage", lambda _a: {})
        monkeypatch.setattr(server, "render_message", lambda _t, _c: "")
        monkeypatch.setattr(server, "_emit", lambda *a: None)

        resp = server.handle_request(
            {
                "id": "1",
                "method": "prompt.submit",
                "params": {
                    "session_id": "prof-sid",
                    "text": "rewound prompt",
                    "truncate_before_user_ordinal": 1,
                    "truncate_before_row_id": u1_id,
                    "truncate_expected_text": "rewound prompt",
                },
            }
        )
        assert resp.get("result")

        # 1) Compressor / memory / todo / flush state wiped cleanly!
        assert compressor._previous_summary is None
        assert compressor.compression_count == 0
        assert compressor._micro_compact_cursor == 0
        assert compressor._micro_compact_rolling_summary == ""
        assert compressor.last_prompt_tokens == 0
        assert compressor.awaiting_real_usage_after_compression is False
        assert agent._db_flush_scan_prefix is None
        assert agent._last_flushed_db_idx == 2
        assert todo_writes == [([], False)]
        assert len(mm_calls) == 1 and mm_calls[0][1].get("rewound") is True
        assert invalidated == [True]

        # 2) Profile DB soft-rewound: kept row IDs preserved, archived compacted row preserved!
        all_rows = profile_db.get_messages("prof-key", include_inactive=True)
        by_id = {r["id"]: r for r in all_rows}
        assert by_id[arch_id]["compacted"] == 1 and by_id[arch_id]["active"] == 0
        assert by_id[u0_id]["active"] == 1
        assert by_id[a0_id]["active"] == 1
        assert by_id[u1_id]["active"] == 0
        assert by_id[a1_id]["active"] == 0
    finally:
        server._sessions.pop("prof-sid", None)
        profile_db.close()
        default_db.close()
