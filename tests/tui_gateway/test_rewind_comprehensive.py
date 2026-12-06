"""Comprehensive regression tests for TUI Gateway rollback & rewind fixes.

Covers:
  (a) Exact live failure repro: model_switch + user1 + 451 turn_error + user2
      merged -> rewinding to user1 AND rewinding to user2 (and merged user3+user4)
      succeed cleanly via DB-authoritative lookup, with & without _merged_row_ids,
      plus confirm_empty_truncate guard BEFORE DB mutation and structured 4018/4028
      warning diagnostics.
  (b) Reloaded [CONTEXT COMPACTION — REFERENCE ONLY] summaries excluded from
      countable turns, standalone vs merged [System: ...] hidden marker detection,
      and [screenshot] / multimodal expected-text rewind matching.
  (c) Live user_row_id / assistant_row_id emission on message.complete, plus
      _history_to_messages rewindable / session_id / compacted lineage metadata
      and compaction-summary filtering.
  (d) Lazy watch resume and /undo preserving _row_id on session["history"].
  (e) /retry, session.undo, and rollback.restore write-before-memory persistence,
      countable-turn matching, agent state reset, and warning-level DB error logs.
"""

from __future__ import annotations

import logging
import threading
import types
from pathlib import Path
from typing import Any

import pytest

from hermes_state import SessionDB
from tui_gateway import server


def _make_session(
    *,
    sid: str = "rewind-sid",
    session_key: str = "rewind-key",
    history: list[dict] | None = None,
    display_history_prefix: list[dict] | None = None,
    running: bool = False,
    agent: Any = None,
    profile_home: str = "",
) -> dict:
    return {
        "session_id": sid,
        "session_key": session_key,
        "history": list(history or []),
        "display_history_prefix": list(display_history_prefix or []),
        "history_version": 0,
        "history_lock": threading.Lock(),
        "running": running,
        "agent": agent,
        "transport": None,
        "last_active": 0.0,
        "created_at": 1700000000.0,
        "attached_images": [],
        "profile_home": profile_home,
        "cols": 120,
    }


class _ImmediateThread:
    def __init__(self, target=None, daemon=None):
        self._target = target

    def start(self):
        self._target()


class _RecordingAgent:
    def __init__(self, *, session_id: str = "", db: Any = None, reply: str = "fresh ok"):
        self.session_id = session_id
        self._session_db = db
        self.reply = reply
        self.seen_prompt: Any = None
        self.seen_history: list[dict] | None = None
        self.context_compressor = types.SimpleNamespace(
            _previous_summary="STALE SUMMARY",
            _summary_has_user_turn=True,
            compression_count=2,
            _micro_compact_cursor=5,
            _micro_compact_rolling_summary="STALE ROLLING",
            _micro_compact_consecutive_failures=1,
            _micro_compact_last_failure_cursor=4,
            last_prompt_tokens=1000,
            last_completion_tokens=200,
            last_total_tokens=1200,
            last_real_prompt_tokens=1000,
            last_compression_rough_tokens=900,
            last_rough_tokens_when_real_prompt_fit=850,
            awaiting_real_usage_after_compression=True,
            _proactive_prune_rearm_tokens=500,
            _last_compress_aborted=True,
            _ineffective_compression_count=1,
        )
        self._db_flush_scan_prefix = 99
        self._flushed_db_message_ids = {1, 2}
        self._last_flushed_db_idx = 99
        self._session_messages = [{"role": "user", "content": "stale"}]
        self.invalidated = False

    def _invalidate_system_prompt(self):
        self.invalidated = True

    def clear_interrupt(self):
        pass

    def run_conversation(self, prompt, conversation_history=None, **_kwargs):
        self.seen_prompt = prompt
        self.seen_history = list(conversation_history or [])
        new_user: dict[str, Any] = {"role": "user", "content": prompt}
        new_asst: dict[str, Any] = {"role": "assistant", "content": self.reply}
        if self._session_db is not None and self.session_id:
            new_user["_row_id"] = self._session_db.append_message(
                self.session_id, role="user", content=str(prompt)
            )
            new_asst["_row_id"] = self._session_db.append_message(
                self.session_id, role="assistant", content=self.reply
            )
        return {
            "final_response": self.reply,
            "messages": [*(conversation_history or []), new_user, new_asst],
        }


def _patch_turn_runtime(monkeypatch, db=None, emits: list | None = None):
    monkeypatch.setattr(server.threading, "Thread", _ImmediateThread)
    monkeypatch.setattr(server, "_get_db", lambda: db)
    monkeypatch.setattr(server, "_get_usage", lambda _a: {})
    monkeypatch.setattr(server, "render_message", lambda _t, _c: "")
    if emits is not None:
        monkeypatch.setattr(
            server,
            "_emit",
            lambda event, sid, payload=None: emits.append((event, sid, payload)),
        )
    else:
        monkeypatch.setattr(server, "_emit", lambda *a: None)


def _seed_exact_repro_db(db: SessionDB, session_key: str, *, with_prior_turn: bool = True) -> dict[str, int]:
    """Seed the exact model_switch + user1 + 451 turn_error + user2 (+ user3/user4) transcript."""
    db.create_session(session_key, source="desktop", model="step-5")
    ids: dict[str, int] = {}
    if with_prior_turn:
        ids["u0"] = db.append_message(session_key, role="user", content="删除测试文件")
        ids["a0"] = db.append_message(
            session_key,
            role="assistant",
            content="测试用的 200 MB 文件本地已删，远端那份在回收站，要彻底清就说一声。",
        )
    ids["ms"] = db.append_message(
        session_key,
        role="user",
        content=(
            "[System: The active model for this chat has changed to step-5 via provider "
            "stepfun. From this point forward, use this runtime metadata when answering "
            "questions about what model/provider is active.]"
        ),
        display_kind="model_switch",
    )
    ids["u1"] = db.append_message(
        session_key,
        role="user",
        content="看看目前的情况 你测试一下都能挂几分钟",
    )
    ids["err1"] = db.append_message(
        session_key,
        role="assistant",
        content="HTTP 451 censorship_blocked",
        display_kind="turn_error",
    )
    ids["u2"] = db.append_message(
        session_key,
        role="user",
        content="看看目前的情况 你测试一下都能挂几分钟",
    )
    ids["a2"] = db.append_message(
        session_key,
        role="assistant",
        content="正在检查...",
    )
    ids["u3"] = db.append_message(session_key, role="user", content="? 你在干什么")
    ids["err2"] = db.append_message(
        session_key,
        role="assistant",
        content="HTTP 451 censorship_blocked",
        display_kind="turn_error",
    )
    ids["u4"] = db.append_message(session_key, role="user", content="? 你在干什么")
    ids["a4"] = db.append_message(session_key, role="assistant", content="抱歉，重新执行")
    return ids


# ---------------------------------------------------------------------------
# (a) Exact user failure repro: merged model_switch + user1 + 451 + user2
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("target_label", ["u1", "u2", "u4"])
@pytest.mark.parametrize("with_merged_row_ids", [True, False])
def test_exact_repro_rewind_merged_model_switch_and_retry_turns(
    tmp_path: Path,
    monkeypatch,
    target_label: str,
    with_merged_row_ids: bool,
):
    """Exact user repro: model_switch + user1 + 451 + user2 (+ user3 + 451 + user4)
    merged by repair_message_sequence -> rewinding to user1, user2, OR user4
    must succeed cleanly both WITH and WITHOUT _merged_row_ids, running DB rewind
    exactly once and keeping memory + SQLite strictly aligned.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    sid = f"repro-{target_label}-{with_merged_row_ids}"
    key = f"key-{sid}"
    try:
        ids = _seed_exact_repro_db(db, key, with_prior_turn=True)
        model_history, _display_history = db.get_resume_conversations(key)
        if not with_merged_row_ids:
            # Simulate legacy/pre-core history where _merged_row_ids is absent
            # and display_kind="model_switch" poisoned the merged dict.
            for m in model_history:
                m.pop("_merged_row_ids", None)
                m.pop("_has_real_user_turn", None)
                if m.get("_row_id") == ids["ms"]:
                    m["display_kind"] = "model_switch"

        rewind_calls: list[int] = []
        orig_rewind = db.rewind_to_message

        def _counting_rewind(session_id: str, target_message_id: int, *args, **kwargs):
            rewind_calls.append(int(target_message_id))
            return orig_rewind(session_id, target_message_id, *args, **kwargs)

        monkeypatch.setattr(db, "rewind_to_message", _counting_rewind)

        agent = _RecordingAgent(session_id=key, db=db)
        sess = _make_session(sid=sid, session_key=key, history=model_history, agent=agent)
        server._sessions[sid] = sess
        _patch_turn_runtime(monkeypatch, db=db)

        target_id = ids[target_label]
        replay_text = (
            "看看目前的情况 你测试一下都能挂几分钟"
            if target_label in ("u1", "u2")
            else "? 你在干什么"
        )
        resp = server.handle_request(
            {
                "id": "1",
                "method": "prompt.submit",
                "params": {
                    "session_id": sid,
                    "text": replay_text,
                    "truncate_before_row_id": target_id,
                    "truncate_expected_text": replay_text,
                },
            }
        )
        assert "error" not in resp, f"unexpected error for {target_label}: {resp}"
        assert resp["result"]["status"] == "streaming"

        # DB rewind ran ONCE cleanly (no double-persist).
        assert rewind_calls == [target_id]
        # Agent state was reset after rewind.
        assert agent.context_compressor._previous_summary is None
        assert agent.invalidated is True

        # Verify surviving rows in DB and conversation_history passed to the agent.
        assert agent.seen_history is not None
        all_rows = {r["id"]: r for r in db.get_messages(key, include_inactive=True)}
        assert all_rows[ids["u0"]]["active"] == 1
        assert all_rows[ids["a0"]]["active"] == 1
        assert all_rows[ids["ms"]]["active"] == 1
        assert all_rows[target_id]["active"] == 0

        if target_label == "u1":
            # Kept u0, a0, ms; dropped u1..a4.
            assert all_rows[ids["u1"]]["active"] == 0
            assert all_rows[ids["u2"]]["active"] == 0
            assert any(m.get("_row_id") == ids["ms"] for m in agent.seen_history)
            assert not any("看看目前的情况" in str(m.get("content", "")) for m in agent.seen_history)
        elif target_label == "u2":
            # Kept u0, a0, ms, u1; dropped u2..a4.
            assert all_rows[ids["u1"]]["active"] == 1
            assert all_rows[ids["u2"]]["active"] == 0
            assert any("看看目前的情况" in str(m.get("content", "")) for m in agent.seen_history)
            assert not any("正在检查" in str(m.get("content", "")) for m in agent.seen_history)
        elif target_label == "u4":
            # Kept u0..u3; dropped u4..a4.
            assert all_rows[ids["u3"]]["active"] == 1
            assert all_rows[ids["u4"]]["active"] == 0
            assert any("? 你在干什么" in str(m.get("content", "")) for m in agent.seen_history)
            assert not any("抱歉，重新执行" in str(m.get("content", "")) for m in agent.seen_history)
    finally:
        server._sessions.pop(sid, None)
        db.close()


def test_db_authoritative_rewind_checks_confirm_empty_truncate_before_mutating_db(
    tmp_path: Path, monkeypatch, caplog
):
    """When rewinding to a merged first user turn (only model_switch precedes it)
    without confirm_empty_truncate=True, must return 4028 BEFORE mutating SQLite
    and emit a structured warning log; with confirm_empty_truncate=True it succeeds.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    sid = "repro-empty-guard"
    key = "key-empty-guard"
    try:
        ids = _seed_exact_repro_db(db, key, with_prior_turn=False)
        model_history, _ = db.get_resume_conversations(key)
        agent = _RecordingAgent(session_id=key, db=db)
        sess = _make_session(sid=sid, session_key=key, history=model_history, agent=agent)
        server._sessions[sid] = sess
        _patch_turn_runtime(monkeypatch, db=db)

        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="tui_gateway.server"):
            refused = server.handle_request(
                {
                    "id": "1",
                    "method": "prompt.submit",
                    "params": {
                        "session_id": sid,
                        "text": "看看目前的情况 你测试一下都能挂几分钟",
                        "truncate_before_row_id": ids["u1"],
                    },
                }
            )
        assert refused["error"]["code"] == 4028
        assert any(
            "4028" in rec.message and "confirm_empty_truncate_required_db" in rec.message
            for rec in caplog.records
        )
        # SQLite MUST NOT have been mutated!
        rows_after_refuse = {r["id"]: r for r in db.get_messages(key, include_inactive=True)}
        assert rows_after_refuse[ids["u1"]]["active"] == 1
        assert rows_after_refuse[ids["u2"]]["active"] == 1
        assert sess["history"] == model_history

        # Rewinding to u2 WITHOUT confirm_empty_truncate succeeds because u1 stays active!
        ok_u2 = server.handle_request(
            {
                "id": "2",
                "method": "prompt.submit",
                "params": {
                    "session_id": sid,
                    "text": "retry u2",
                    "truncate_before_row_id": ids["u2"],
                },
            }
        )
        assert "error" not in ok_u2

        # Now rewinding to u1 WITH confirm_empty_truncate=True succeeds cleanly!
        ok_u1 = server.handle_request(
            {
                "id": "3",
                "method": "prompt.submit",
                "params": {
                    "session_id": sid,
                    "text": "retry u1",
                    "truncate_before_row_id": ids["u1"],
                    "confirm_empty_truncate": True,
                },
            }
        )
        assert "error" not in ok_u1
        rows_after_ok = {r["id"]: r for r in db.get_messages(key, include_inactive=True)}
        assert rows_after_ok[ids["ms"]]["active"] == 1
        assert rows_after_ok[ids["u1"]]["active"] == 0
    finally:
        server._sessions.pop(sid, None)
        db.close()


def test_merged_row_ids_pure_in_memory_fallback_and_4018_warning_diagnostics(
    monkeypatch, caplog
):
    """Pure in-memory _merged_row_ids matching works even when DB is None, and
    4018 rejections emit structured warning diagnostics with sid/session_key/reason.
    """
    agent = _RecordingAgent()
    history = [
        {"role": "user", "content": "turn 0", "_row_id": 10},
        {"role": "assistant", "content": "reply 0", "_row_id": 11},
        {
            "role": "user",
            "content": "[System: The active model for this chat has changed to step-5.]\n\nturn 1",
            "_row_id": 12,
            "_merged_row_ids": [12, 13],
            "_has_real_user_turn": True,
        },
        {"role": "assistant", "content": "reply 1", "_row_id": 14},
    ]
    sid = "mem-merged-sid"
    sess = _make_session(sid=sid, session_key="mem-key", history=history, agent=agent)
    server._sessions[sid] = sess
    _patch_turn_runtime(monkeypatch, db=None)

    try:
        # Unknown row_id emits 4018 + warning diagnostic.
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="tui_gateway.server"):
            bad = server.handle_request(
                {
                    "id": "1",
                    "method": "prompt.submit",
                    "params": {
                        "session_id": sid,
                        "text": "missing",
                        "truncate_before_row_id": 999,
                    },
                }
            )
        assert bad["error"]["code"] == 4018
        assert any(
            "4018" in rec.message
            and "sid=mem-merged-sid" in rec.message
            and "session_key=mem-key" in rec.message
            and "truncate_row_id=999" in rec.message
            for rec in caplog.records
        )

        # Absorbed row_id=13 matches via _merged_row_ids fallback without SQLite.
        ok = server.handle_request(
            {
                "id": "2",
                "method": "prompt.submit",
                "params": {
                    "session_id": sid,
                    "text": "turn 1",
                    "truncate_before_row_id": 13,
                },
            }
        )
        assert "error" not in ok
        assert [m["content"] for m in (agent.seen_history or [])] == ["turn 0", "reply 0"]
    finally:
        server._sessions.pop(sid, None)


def test_stage2_ordinal_rewind_matches_legacy_merged_model_switch_row(monkeypatch):
    """Even without row_id and even if a legacy merged row kept display_kind='model_switch',
    Stage 2 ordinal + expected_text matching finds and rewinds it cleanly.
    """
    agent = _RecordingAgent()
    history = [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "first reply"},
        {
            "role": "user",
            "display_kind": "model_switch",
            "content": (
                "[System: The active model for this chat has changed to step-5.]\n\n"
                "看看目前的情况 你测试一下都能挂几分钟"
            ),
        },
        {"role": "assistant", "content": "second reply"},
    ]
    sid = "legacy-ms-stage2"
    sess = _make_session(sid=sid, session_key="legacy-ms-key", history=history, agent=agent)
    server._sessions[sid] = sess
    _patch_turn_runtime(monkeypatch, db=None)

    try:
        resp = server.handle_request(
            {
                "id": "1",
                "method": "prompt.submit",
                "params": {
                    "session_id": sid,
                    "text": "看看目前的情况 你测试一下都能挂几分钟",
                    "truncate_before_user_ordinal": 1,
                    "truncate_expected_text": "看看目前的情况 你测试一下都能挂几分钟",
                },
            }
        )
        assert "error" not in resp
        assert [m["content"] for m in (agent.seen_history or [])] == ["first", "first reply"]
    finally:
        server._sessions.pop(sid, None)


# ---------------------------------------------------------------------------
# (b) Compaction summaries, hidden markers, and [screenshot] matching
# ---------------------------------------------------------------------------


def test_hidden_marker_and_countable_user_turn_rules():
    standalone_ms = {
        "role": "user",
        "display_kind": "model_switch",
        "content": "[System: The active model for this chat has changed to step-5.]",
    }
    standalone_personality = {
        "role": "user",
        "content": "[System: The user has changed the assistant's personality. Adopt pirate mode.]",
    }
    stacked_markers = {
        "role": "user",
        "content": (
            "[System: The active model for this chat has changed to m1.]\n\n"
            "[System: The active model for this chat has changed to m2.]"
        ),
    }
    merged_ms_legacy = {
        "role": "user",
        "display_kind": "model_switch",
        "content": (
            "[System: The active model for this chat has changed to step-5.]\n\n"
            "看看目前的情况 你测试一下都能挂几分钟"
        ),
    }
    merged_ms_promoted = {
        "role": "user",
        "_has_real_user_turn": True,
        "content": (
            "[System: The active model for this chat has changed to step-5.]\n\n"
            "check [bracketed] item"
        ),
    }
    reloaded_compaction_summary = {
        "role": "user",
        "content": (
            "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted "
            "into the summary below:\n\n## Completed\n- Did stuff"
        ),
    }
    legacy_compaction_summary = {
        "role": "user",
        "content": "[CONTEXT SUMMARY]: Previous turns discussed config.",
    }
    merged_compaction_summary = {
        "role": "user",
        "content": (
            "[PRIOR CONTEXT — for reference only; not a new message]\nfoo\n\n"
            "[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n"
            "[CONTEXT COMPACTION — REFERENCE ONLY] summary"
        ),
    }

    assert server._is_display_hidden_marker("user", standalone_ms["content"]) is True
    assert server._is_display_hidden_marker("user", standalone_personality["content"]) is True
    assert server._is_display_hidden_marker("user", stacked_markers["content"]) is True
    assert server._is_display_hidden_marker("user", merged_ms_legacy["content"]) is False
    assert server._is_display_hidden_marker("user", merged_ms_promoted["content"]) is False

    assert server._is_countable_user_turn(standalone_ms) is False
    assert server._is_countable_user_turn(standalone_personality) is False
    assert server._is_countable_user_turn(stacked_markers) is False
    assert server._is_countable_user_turn(reloaded_compaction_summary) is False
    assert server._is_countable_user_turn(legacy_compaction_summary) is False
    assert server._is_countable_user_turn(merged_compaction_summary) is False
    assert server._is_countable_user_turn(merged_ms_legacy) is True
    assert server._is_countable_user_turn(merged_ms_promoted) is True


def test_reloaded_compaction_summary_does_not_shift_rewind_ordinal(monkeypatch):
    """A reloaded [CONTEXT COMPACTION — REFERENCE ONLY] row without _compressed_summary
    must NOT be counted as user ordinal 0."""
    agent = _RecordingAgent()
    summary_msg = {
        "role": "user",
        "content": (
            "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted "
            "into the summary below."
        ),
    }
    history = [
        summary_msg,
        {"role": "assistant", "content": "Understood."},
        {"role": "user", "content": "turn zero after compaction"},
        {"role": "assistant", "content": "reply zero"},
        {"role": "user", "content": "turn one after compaction"},
        {"role": "assistant", "content": "reply one"},
    ]
    sid = "compacted-ord-sid"
    sess = _make_session(sid=sid, session_key="compacted-ord-key", history=history, agent=agent)
    server._sessions[sid] = sess
    _patch_turn_runtime(monkeypatch, db=None)

    try:
        resp = server.handle_request(
            {
                "id": "1",
                "method": "prompt.submit",
                "params": {
                    "session_id": sid,
                    "text": "turn one after compaction",
                    "truncate_before_user_ordinal": 1,
                    "truncate_expected_text": "turn one after compaction",
                },
            }
        )
        assert "error" not in resp
        assert len(agent.seen_history or []) == 4
        assert agent.seen_history[0] == summary_msg
        assert agent.seen_history[-1]["content"] == "reply zero"
    finally:
        server._sessions.pop(sid, None)


def test_screenshot_placeholder_lines_do_not_break_rewind_text_match():
    """[screenshot] lines appended by run_agent.py:2238 and multimodal image parts
    must not break _message_matches_expected_rewind_text."""
    persisted_with_caption = {
        "role": "user",
        "content": "@image:/tmp/shot.png\nexplain this error\n[screenshot]",
    }
    persisted_image_only = {
        "role": "user",
        "content": "[screenshot]",
    }
    multimodal_live = {
        "role": "user",
        "content": [
            {"type": "text", "text": "explain this error"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        ],
    }

    assert server._strip_image_directive_lines(persisted_with_caption["content"]) == "explain this error"
    assert server._strip_image_directive_lines(persisted_image_only["content"]) == ""
    assert server._message_matches_expected_rewind_text(persisted_with_caption, "explain this error")
    assert server._message_matches_expected_rewind_text(
        persisted_with_caption, "@image:/tmp/other.png\nexplain this error"
    )
    assert not server._message_matches_expected_rewind_text(persisted_with_caption, "different question")
    assert server._message_matches_expected_rewind_text(persisted_image_only, "@image:/tmp/shot.png")
    assert server._message_matches_expected_rewind_text(multimodal_live, "explain this error")


# ---------------------------------------------------------------------------
# (c) Live user_row_id emission + _history_to_messages lineage metadata
# ---------------------------------------------------------------------------


def test_live_turn_emits_user_row_id_on_message_complete_success_and_error(
    tmp_path: Path, monkeypatch
):
    """message.complete emits persisted user_row_id (and assistant_row_id) for
    live turns, including when a turn errors after persisting the user row and
    even when result['messages'] omits _row_id (DB fallback).
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    sid = "live-rowid-sid"
    key = "live-rowid-key"
    emits: list[tuple[str, str, Any]] = []
    try:
        db.create_session(key, source="desktop", model="test")
        u0 = db.append_message(key, role="user", content="prior turn")
        a0 = db.append_message(key, role="assistant", content="prior reply")
        history = db.get_messages_as_conversation(key, repair_alternation=True, include_row_ids=True)

        # 1) Normal live turn with _row_id on result["messages"].
        agent1 = _RecordingAgent(session_id=key, db=db, reply="live reply 1")
        sess = _make_session(sid=sid, session_key=key, history=history, agent=agent1, running=True)
        server._sessions[sid] = sess
        _patch_turn_runtime(monkeypatch, db=db, emits=emits)

        server._start_inflight_turn(sess, "live prompt 1")
        server._run_prompt_submit("r1", sid, sess, "live prompt 1")

        completes = [p for ev, _s, p in emits if ev == "message.complete"]
        assert len(completes) == 1
        live_u1 = completes[0].get("user_row_id")
        live_a1 = completes[0].get("assistant_row_id")
        assert isinstance(live_u1, int) and live_u1 > a0
        assert isinstance(live_a1, int) and live_a1 > live_u1

        # 2) Error turn (e.g. HTTP 451) where user row WAS persisted to DB but
        #    result["messages"] dropped _row_id (merged / stubbed) -> DB fallback finds it!
        emits.clear()

        class _Err451Agent:
            session_id = key
            _session_db = db

            def clear_interrupt(self):
                pass

            def run_conversation(self, prompt, conversation_history=None, **_kwargs):
                db.append_message(key, role="user", content=str(prompt))
                return {
                    "final_response": "",
                    "error": "HTTP 451 censorship_blocked",
                    "failed": True,
                    "messages": [*(conversation_history or []), {"role": "user", "content": prompt}],
                }

        sess["agent"] = _Err451Agent()
        sess["running"] = True
        server._start_inflight_turn(sess, "blocked prompt")
        server._run_prompt_submit("r2", sid, sess, "blocked prompt")

        err_completes = [p for ev, _s, p in emits if ev == "message.complete"]
        assert len(err_completes) == 1
        assert err_completes[0]["status"] == "error"
        assert isinstance(err_completes[0].get("user_row_id"), int)
        assert err_completes[0]["user_row_id"] > live_a1

        # 3) Error turn that fails BEFORE persisting any user row -> no bogus user_row_id!
        emits.clear()

        class _InstantFailAgent:
            session_id = key
            _session_db = db

            def clear_interrupt(self):
                pass

            def run_conversation(self, prompt, conversation_history=None, **_kwargs):
                return {
                    "final_response": "",
                    "error": "network offline",
                    "failed": True,
                    "messages": list(conversation_history or []),
                }

        sess["agent"] = _InstantFailAgent()
        sess["running"] = True
        server._start_inflight_turn(sess, "unpersisted prompt")
        server._run_prompt_submit("r3", sid, sess, "unpersisted prompt")

        fail_completes = [p for ev, _s, p in emits if ev == "message.complete"]
        assert len(fail_completes) == 1
        assert "user_row_id" not in fail_completes[0]
    finally:
        server._sessions.pop(sid, None)
        db.close()


def test_history_to_messages_emits_rewindable_lineage_and_filters_compaction_summaries(
    tmp_path: Path, monkeypatch
):
    """_history_to_messages + session.resume / session.history emit session_id,
    compacted, and rewindable accurately across ancestor -> tip compression
    lineage, and prevent compaction summaries from posing as rewindable user turns.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("anc-1", source="desktop", model="test")
        db.append_message("anc-1", role="user", content="old ancestor question")
        db.append_message("anc-1", role="assistant", content="old ancestor answer")

        db.create_session("tip-1", source="desktop", model="test", parent_session_id="anc-1")
        db.append_message(
            "tip-1",
            role="user",
            content="[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.",
        )
        db.append_message("tip-1", role="user", content="active tip question")
        db.append_message("tip-1", role="assistant", content="active tip answer")
        db.append_message(
            "tip-1",
            role="assistant",
            content="HTTP 451 error",
            display_kind="turn_error",
        )
        db.append_message(
            "tip-1",
            role="user",
            content="[System: The active model for this chat has changed to step-5.]\n\nmerged real turn",
            display_kind="model_switch",
        )

        _, display_history = db.get_resume_conversations("tip-1")
        prefix = db.get_ancestor_display_prefix("tip-1")
        annotated = server._annotate_history_lineage(
            display_history, db, "tip-1", ancestor_prefix_len=len(prefix)
        )
        projected = server._history_to_messages(annotated, session_key="tip-1")

        # Compaction summary must NOT appear as a user bubble!
        assert not any("CONTEXT COMPACTION" in m.get("text", "") for m in projected)

        by_text = {m["text"]: m for m in projected}
        assert by_text["old ancestor question"]["session_id"] == "anc-1"
        assert by_text["old ancestor question"]["compacted"] is False
        assert by_text["old ancestor question"]["rewindable"] is False

        assert by_text["old ancestor answer"]["session_id"] == "anc-1"
        assert by_text["old ancestor answer"]["rewindable"] is False

        assert by_text["active tip question"]["session_id"] == "tip-1"
        assert by_text["active tip question"]["compacted"] is False
        assert by_text["active tip question"]["rewindable"] is True

        assert by_text["active tip answer"]["session_id"] == "tip-1"
        assert by_text["active tip answer"]["rewindable"] is True

        assert by_text["HTTP 451 error"]["display_kind"] == "turn_error"
        assert by_text["HTTP 451 error"]["rewindable"] is False

        # Legacy merged model_switch + real user row surfaces cleanly as rewindable user bubble!
        assert "merged real turn" in by_text
        assert by_text["merged real turn"]["role"] == "user"
        assert "display_kind" not in by_text["merged real turn"]
        assert by_text["merged real turn"]["rewindable"] is True

        # Explicit compacted=True dict is also marked non-rewindable.
        direct = server._history_to_messages(
            [
                {"role": "user", "content": "compacted turn", "_row_id": 50, "compacted": True},
                {"role": "user", "content": "summary", "_compressed_summary": True, "_row_id": 51},
            ],
            session_key="tip-1",
        )
        assert len(direct) == 1
        assert direct[0]["compacted"] is True
        assert direct[0]["rewindable"] is False
    finally:
        db.close()


# ---------------------------------------------------------------------------
# (d) Lazy watch resume & /undo preserve _row_id
# ---------------------------------------------------------------------------


def test_lazy_watch_resume_and_undo_preserve_row_ids(tmp_path: Path, monkeypatch):
    """session.resume(lazy=True) and command.dispatch('/undo') must both load
    session['history'] with include_row_ids=True so subsequent row_id rewinds work.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    key = "lazy-undo-key"
    sid = None
    try:
        db.create_session(key, source="desktop", model="test")
        u1 = db.append_message(key, role="user", content="first lazy turn")
        db.append_message(key, role="assistant", content="first lazy reply")
        u2 = db.append_message(key, role="user", content="second lazy turn")
        db.append_message(key, role="assistant", content="second lazy reply")

        monkeypatch.setattr(server, "_get_db", lambda: db)
        resp = server.handle_request(
            {
                "id": "1",
                "method": "session.resume",
                "params": {"session_id": key, "lazy": True},
            }
        )
        assert "error" not in resp
        sid = resp["result"]["session_id"]
        sess = server._sessions[sid]
        assert all(m.get("_row_id") is not None for m in sess["history"])
        assert any(m.get("_row_id") == u1 for m in sess["history"])
        assert any(m.get("_row_id") == u2 for m in sess["history"])

        # Now run /undo via command.dispatch: reloaded history must STILL carry _row_id!
        undo_resp = server.handle_request(
            {
                "id": "2",
                "method": "command.dispatch",
                "params": {"session_id": sid, "name": "undo", "arg": ""},
            }
        )
        assert "error" not in undo_resp
        assert undo_resp["result"]["type"] == "prefill"
        assert undo_resp["result"]["message"] == "second lazy turn"
        assert len(sess["history"]) == 2
        assert sess["history"][0].get("_row_id") == u1
        assert all(m.get("_row_id") is not None for m in sess["history"])
    finally:
        if sid:
            server._sessions.pop(sid, None)
        db.close()


# ---------------------------------------------------------------------------
# (e) /retry, session.undo, and rollback.restore write-before-memory & reset
# ---------------------------------------------------------------------------


def test_command_dispatch_retry_persists_db_resets_agent_and_uses_countable_turns(
    tmp_path: Path, monkeypatch, caplog
):
    """/retry must use _is_countable_user_turn, persist truncation to SQLite
    BEFORE mutating memory, reset agent state, and fail closed with 5008 + warning
    on DB failure.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    sid = "retry-sid"
    key = "retry-key"
    try:
        db.create_session(key, source="tui", model="test")
        u1 = db.append_message(key, role="user", content="first question")
        a1 = db.append_message(key, role="assistant", content="first answer")
        u2 = db.append_message(
            key,
            role="user",
            content="[System: The active model for this chat has changed to step-5.]\n\nretried question",
            display_kind="model_switch",
        )
        a2 = db.append_message(key, role="assistant", content="failed answer")
        marker = db.append_message(
            key,
            role="user",
            content="background agent finished",
            display_kind="async_delegation_complete",
        )

        history = [
            {"role": "user", "content": "first question", "_row_id": u1},
            {"role": "assistant", "content": "first answer", "_row_id": a1},
            {
                "role": "user",
                "content": "[System: The active model for this chat has changed to step-5.]\n\nretried question",
                "display_kind": "model_switch",
                "_row_id": u2,
            },
            {"role": "assistant", "content": "failed answer", "_row_id": a2},
            {
                "role": "user",
                "content": "background agent finished",
                "display_kind": "async_delegation_complete",
                "_row_id": marker,
            },
        ]
        agent = _RecordingAgent(session_id=key, db=db)
        sess = _make_session(sid=sid, session_key=key, history=history, agent=agent)
        server._sessions[sid] = sess

        # 1) Failing DB must fail closed (5008), log WARNING, and leave memory untouched.
        class _BrokenDB:
            def rewind_to_message(self, *_a, **_k):
                raise OSError("disk full")

        monkeypatch.setattr(server, "_get_db", lambda: _BrokenDB())
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="tui_gateway.server"):
            failed = server.handle_request(
                {
                    "id": "1",
                    "method": "command.dispatch",
                    "params": {"session_id": sid, "name": "retry", "arg": ""},
                }
            )
        assert failed["error"]["code"] == 5008
        assert len(sess["history"]) == 5
        assert sess["history_version"] == 0
        assert any("command.dispatch(/retry)" in r.message for r in caplog.records)

        # 2) Working DB persists truncation, strips [System:] prefix, and resets agent state.
        monkeypatch.setattr(server, "_get_db", lambda: db)
        resp = server.handle_request(
            {
                "id": "2",
                "method": "command.dispatch",
                "params": {"session_id": sid, "name": "retry", "arg": ""},
            }
        )
        assert "error" not in resp
        assert resp["result"] == {"type": "send", "message": "retried question"}
        assert [m["content"] for m in sess["history"]] == ["first question", "first answer"]
        assert sess["history_version"] == 1
        assert agent.context_compressor._previous_summary is None
        assert agent.invalidated is True

        all_rows = {r["id"]: r for r in db.get_messages(key, include_inactive=True)}
        assert all_rows[u1]["active"] == 1
        assert all_rows[a1]["active"] == 1
        assert all_rows[u2]["active"] == 0
        assert all_rows[a2]["active"] == 0
        assert all_rows[marker]["active"] == 0
    finally:
        server._sessions.pop(sid, None)
        db.close()


def test_session_undo_and_rollback_restore_write_before_memory_and_warn_on_db_error(
    monkeypatch, caplog
):
    """Both session.undo and rollback.restore must persist DB truncation BEFORE
    mutating memory and log failures cleanly at WARNING instead of swallowing them.
    """
    class _FailDB:
        def replace_messages(self, *_a, **_k):
            raise OSError("sqlite readonly")

        def rewind_to_message(self, *_a, **_k):
            raise OSError("sqlite readonly")

    class _Mgr:
        enabled = True

        def list_checkpoints(self, cwd):
            return [{"hash": "abc123"}]

        def restore(self, cwd, target, file_path=None):
            return {"success": True, "message": "restored"}

    history = [
        {"role": "user", "content": "q1", "_row_id": 1},
        {"role": "assistant", "content": "a1", "_row_id": 2},
        {"role": "user", "content": "q2", "_row_id": 3},
        {"role": "assistant", "content": "a2", "_row_id": 4},
    ]
    sid = "wbm-sid"
    sess = _make_session(
        sid=sid,
        session_key="wbm-key",
        history=list(history),
        agent=types.SimpleNamespace(_checkpoint_mgr=_Mgr()),
    )
    server._sessions[sid] = sess
    monkeypatch.setattr(server, "_get_db", lambda: _FailDB())

    try:
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="tui_gateway.server"):
            undo_resp = server.handle_request(
                {"id": "1", "method": "session.undo", "params": {"session_id": sid}}
            )
        assert undo_resp["error"]["code"] == 5008
        assert sess["history"] == history
        assert sess["history_version"] == 0
        assert any("session.undo" in r.message for r in caplog.records)

        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="tui_gateway.server"):
            rb_resp = server.handle_request(
                {
                    "id": "2",
                    "method": "rollback.restore",
                    "params": {"session_id": sid, "hash": "abc123"},
                }
            )
        assert rb_resp["result"]["success"] is True
        assert rb_resp["result"]["history_removed"] == 0
        assert "sqlite readonly" in rb_resp["result"]["history_sync_error"]
        assert sess["history"] == history
        assert sess["history_version"] == 0
        assert any("rollback.restore" in r.message for r in caplog.records)
    finally:
        server._sessions.pop(sid, None)


# ---------------------------------------------------------------------------
# Verifier regression coverage (#232 findings #1, #2, #3a, #3b, #3c, #3d)
# ---------------------------------------------------------------------------


def test_persist_history_truncation_never_wipes_post_compaction_rows_on_stale_rowid(
    tmp_path: Path, monkeypatch
):
    """Finding #1: _persist_history_truncation must NOT catch compacted/inactive
    ValueError from db.rewind_to_message and fall back to replace_messages
    (which would wipe active post-compaction rows). On genuine 'not found'
    fallback, replace_messages must also strip stale _merged_row_ids.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    sid = "stale-compact-sid"
    key = "stale-compact-key"
    try:
        db.create_session(key, source="desktop", model="test")
        old_u1 = db.append_message(key, role="user", content="old u1")
        old_a1 = db.append_message(key, role="assistant", content="old a1")
        old_u2 = db.append_message(key, role="user", content="old u2")
        old_a2 = db.append_message(key, role="assistant", content="old a2")

        stale_history = [
            {"role": "user", "content": "old u1", "_row_id": old_u1},
            {"role": "assistant", "content": "old a1", "_row_id": old_a1},
            {"role": "user", "content": "old u2", "_row_id": old_u2},
            {"role": "assistant", "content": "old a2", "_row_id": old_a2},
        ]

        # Compact the session in SQLite: old_u1..old_a2 become compacted=1, active=0;
        # new active post-compaction rows are inserted.
        new_ids: list[int] = []
        db.archive_and_compact(
            key,
            [
                {"role": "user", "content": "[CONTEXT COMPACTION — REFERENCE ONLY] summary"},
                {"role": "assistant", "content": "Understood."},
                {"role": "user", "content": "fresh post-compaction turn"},
                {"role": "assistant", "content": "fresh post-compaction reply"},
            ],
            row_ids_out=new_ids,
        )
        assert len(new_ids) == 4

        class _Mgr:
            enabled = True

            def list_checkpoints(self, cwd):
                return [{"hash": "abc123"}]

            def restore(self, cwd, target, file_path=None):
                return {"success": True, "message": "restored"}

        agent = _RecordingAgent(session_id=key, db=db)
        agent._checkpoint_mgr = _Mgr()
        sess = _make_session(sid=sid, session_key=key, history=list(stale_history), agent=agent)
        server._sessions[sid] = sess
        _patch_turn_runtime(monkeypatch, db=db)

        # 1) session.undo with stale pre-compaction history -> 5008, DB intact!
        undo_resp = server.handle_request(
            {"id": "1", "method": "session.undo", "params": {"session_id": sid}}
        )
        assert undo_resp["error"]["code"] == 5008
        assert sess["history"] == stale_history
        assert [r["id"] for r in db.get_messages(key)] == new_ids

        # 2) prompt.submit Stage 2 (ordinal=1) with stale pre-compaction history -> 5008, DB intact!
        stage2_resp = server.handle_request(
            {
                "id": "2",
                "method": "prompt.submit",
                "params": {
                    "session_id": sid,
                    "text": "old u2",
                    "truncate_before_user_ordinal": 1,
                    "truncate_expected_text": "old u2",
                },
            }
        )
        assert stage2_resp["error"]["code"] == 5008
        assert sess["history"] == stale_history
        assert [r["id"] for r in db.get_messages(key)] == new_ids

        # 3) command.dispatch(/retry) with stale pre-compaction history -> 5008, DB intact!
        retry_resp = server.handle_request(
            {
                "id": "3",
                "method": "command.dispatch",
                "params": {"session_id": sid, "name": "retry", "arg": ""},
            }
        )
        assert retry_resp["error"]["code"] == 5008
        assert [r["id"] for r in db.get_messages(key)] == new_ids

        # 4) rollback.restore with stale pre-compaction history -> fails closed, DB intact!
        rb_resp = server.handle_request(
            {
                "id": "4",
                "method": "rollback.restore",
                "params": {"session_id": sid, "hash": "abc123"},
            }
        )
        assert rb_resp["result"]["history_removed"] == 0
        assert "compacted" in rb_resp["result"].get("history_sync_error", "").lower()
        assert [r["id"] for r in db.get_messages(key)] == new_ids

        # 5) Genuine "not found" fallback in _persist_history_truncation refreshes
        #    _row_id AND clears stale _merged_row_ids.
        fresh_truncated = [
            {
                "role": "user",
                "content": "unflushed replacement",
                "_row_id": 999999,
                "_merged_row_ids": [999998, 999999],
            }
        ]
        server._persist_history_truncation(sess, fresh_truncated, target_row_id=999999)
        assert isinstance(fresh_truncated[0]["_row_id"], int)
        assert fresh_truncated[0]["_row_id"] != 999999
        assert "_merged_row_ids" not in fresh_truncated[0]
    finally:
        server._sessions.pop(sid, None)
        db.close()


def test_early_exception_before_pre_turn_snapshot_never_emits_prior_user_row_id(
    tmp_path: Path, monkeypatch
):
    """Finding #2: If an exception fires before pre_turn_snapshot_ready is set
    (e.g. inside _sync_agent_model_with_config), message.complete MUST NOT emit
    a prior completed turn's user_row_id onto the new unpersisted failed bubble.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    sid = "early-exc-sid"
    key = "early-exc-key"
    emits: list[tuple[str, str, Any]] = []
    try:
        db.create_session(key, source="desktop", model="test")
        u0 = db.append_message(key, role="user", content="prior turn")
        a0 = db.append_message(key, role="assistant", content="prior reply")
        history = db.get_messages_as_conversation(key, repair_alternation=True, include_row_ids=True)

        agent = _RecordingAgent(session_id=key, db=db)
        sess = _make_session(sid=sid, session_key=key, history=history, agent=agent, running=True)
        server._sessions[sid] = sess
        _patch_turn_runtime(monkeypatch, db=db, emits=emits)
        monkeypatch.setattr(
            server,
            "_sync_agent_model_with_config",
            lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError("config sync exploded")),
        )

        server._start_inflight_turn(sess, "new unpersisted prompt")
        server._run_prompt_submit("r-early", sid, sess, "new unpersisted prompt")

        completes = [p for ev, _s, p in emits if ev == "message.complete"]
        assert len(completes) == 1
        assert completes[0]["status"] == "error"
        assert "user_row_id" not in completes[0], (
            f"early exception leaked prior turn user_row_id={completes[0].get('user_row_id')} "
            f"(u0={u0}, a0={a0})"
        )
    finally:
        server._sessions.pop(sid, None)
        db.close()


def test_stage1_rejects_compaction_summary_and_bookkeeping_row_ids(
    tmp_path: Path, monkeypatch
):
    """Finding #3a: Stage 1 truncate_before_row_id must reject compaction summary
    rows and standalone bookkeeping/background-process rows with 4018, even when
    confirm_empty_truncate=True.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    sid = "reject-synth-sid"
    key = "reject-synth-key"
    try:
        db.create_session(key, source="desktop", model="test")
        sum_id = db.append_message(
            key,
            role="user",
            content="[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.",
        )
        db.append_message(key, role="assistant", content="Understood.")
        ms_id = db.append_message(
            key,
            role="user",
            content="[System: The active model for this chat has changed to step-5.]",
            display_kind="model_switch",
        )
        bg_id = db.append_message(
            key,
            role="user",
            content="[IMPORTANT: Background process p1 completed normally (exit code 0).\nCommand: ls\nOutput: ok]",
        )
        deleg_id = db.append_message(
            key,
            role="user",
            content="delegated task finished",
            display_kind="async_delegation_complete",
        )
        real_u = db.append_message(key, role="user", content="actual user prompt")
        db.append_message(key, role="assistant", content="actual reply")

        model_history, _ = db.get_resume_conversations(key)
        agent = _RecordingAgent(session_id=key, db=db)
        sess = _make_session(sid=sid, session_key=key, history=list(model_history), agent=agent)
        server._sessions[sid] = sess
        _patch_turn_runtime(monkeypatch, db=db)

        for forbidden_id in (sum_id, ms_id, bg_id, deleg_id):
            resp = server.handle_request(
                {
                    "id": f"bad-{forbidden_id}",
                    "method": "prompt.submit",
                    "params": {
                        "session_id": sid,
                        "text": "should be rejected",
                        "truncate_before_row_id": forbidden_id,
                        "confirm_empty_truncate": True,
                    },
                }
            )
            assert resp["error"]["code"] == 4018, (
                f"expected 4018 for synthetic row {forbidden_id}, got {resp}"
            )
        # All rows remain active in SQLite.
        assert all(r["active"] == 1 for r in db.get_messages(key, include_inactive=True))
        assert any(r["id"] == real_u for r in db.get_messages(key))
    finally:
        server._sessions.pop(sid, None)
        db.close()


def test_background_process_notification_excluded_from_countable_turns_and_rewindable():
    """Finding #3b: [IMPORTANT: Background process ...] rows must be excluded from
    _is_countable_user_turn and marked rewindable=False in _history_to_messages.
    """
    bg_exit = {
        "role": "user",
        "_row_id": 101,
        "content": (
            "[IMPORTANT: Background process proc_abc completed normally (exit code 0).\n"
            "Command: pytest\nOutput: 10 passed]"
        ),
    }
    bg_watch = {
        "role": "user",
        "_row_id": 102,
        "content": (
            '[IMPORTANT: Background process proc_xyz matched watch pattern "READY".\n'
            "Command: server\nMatched output:\nREADY]"
        ),
    }
    real_user = {"role": "user", "_row_id": 103, "content": "check the build"}

    assert server._is_countable_user_turn(bg_exit) is False
    assert server._is_countable_user_turn(bg_watch) is False
    assert server._is_countable_user_turn(real_user) is True

    projected = server._history_to_messages(
        [bg_exit, bg_watch, real_user], session_key="tip-bg"
    )
    by_rid = {m["row_id"]: m for m in projected}
    assert by_rid[101]["rewindable"] is False
    assert by_rid[102]["rewindable"] is False
    assert by_rid[103]["rewindable"] is True


def test_annotate_history_lineage_marks_untagged_ancestor_prefix_even_when_tip_queried_db(
    tmp_path: Path,
):
    """Finding #3c: When ancestor prefix dicts lack _row_id while tip dicts have
    _row_id (queried_db=True), ancestor rows at idx < ancestor_prefix_len must
    still be tagged _is_ancestor=True (rewindable=False, never session_id=tip_key).
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("anc-prefix", source="desktop", model="test")
        db.append_message("anc-prefix", role="user", content="anc question")
        db.append_message("anc-prefix", role="assistant", content="anc answer")

        db.create_session("tip-prefix", source="desktop", model="test", parent_session_id="anc-prefix")
        tip_u = db.append_message("tip-prefix", role="user", content="tip question")
        tip_a = db.append_message("tip-prefix", role="assistant", content="tip answer")

        # get_ancestor_display_prefix returns dicts WITHOUT _row_id, while tip
        # history carries _row_id — simulating live_session_payload / resume.
        prefix = db.get_ancestor_display_prefix("tip-prefix")
        assert len(prefix) == 2
        assert all("_row_id" not in m for m in prefix)

        tip_history = db.get_messages_as_conversation(
            "tip-prefix", repair_alternation=False, include_row_ids=True
        )
        combined = prefix + tip_history
        annotated = server._annotate_history_lineage(
            combined, db, "tip-prefix", ancestor_prefix_len=len(prefix)
        )
        projected = server._history_to_messages(annotated, session_key="tip-prefix")
        by_text = {m["text"]: m for m in projected}

        assert by_text["anc question"]["rewindable"] is False
        assert by_text["anc question"].get("session_id") != "tip-prefix"
        assert by_text["anc answer"]["rewindable"] is False
        assert by_text["anc answer"].get("session_id") != "tip-prefix"

        assert by_text["tip question"]["row_id"] == tip_u
        assert by_text["tip question"]["session_id"] == "tip-prefix"
        assert by_text["tip question"]["rewindable"] is True
        assert by_text["tip answer"]["row_id"] == tip_a
        assert by_text["tip answer"]["session_id"] == "tip-prefix"
        assert by_text["tip answer"]["rewindable"] is True
    finally:
        db.close()


def test_db_authoritative_rewind_first_merged_post_compaction_turn_without_confirm_empty(
    tmp_path: Path, monkeypatch
):
    """Finding #3d: Rewinding the first merged post-compaction turn
    [compaction_summary, assistant_ack, model_switch, u1] by truncate_before_row_id=u1
    without confirm_empty_truncate must succeed (matching exact_cut_idx parity)
    because the compaction summary + ack survive.
    """
    db = SessionDB(db_path=tmp_path / "state.db")
    sid = "post-compact-ms-sid"
    key = "post-compact-ms-key"
    try:
        db.create_session(key, source="desktop", model="step-5")
        sum_id = db.append_message(
            key,
            role="user",
            content="[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.",
        )
        ack_id = db.append_message(key, role="assistant", content="Understood.")
        ms_id = db.append_message(
            key,
            role="user",
            content="[System: The active model for this chat has changed to step-5.]",
            display_kind="model_switch",
        )
        u1_id = db.append_message(key, role="user", content="first post-compaction question")
        a1_id = db.append_message(key, role="assistant", content="first post-compaction reply")

        model_history, _ = db.get_resume_conversations(key)
        agent = _RecordingAgent(session_id=key, db=db)
        sess = _make_session(sid=sid, session_key=key, history=model_history, agent=agent)
        server._sessions[sid] = sess
        _patch_turn_runtime(monkeypatch, db=db)

        resp = server.handle_request(
            {
                "id": "1",
                "method": "prompt.submit",
                "params": {
                    "session_id": sid,
                    "text": "first post-compaction question",
                    "truncate_before_row_id": u1_id,
                },
            }
        )
        assert "error" not in resp, f"expected post-compaction rewind to succeed, got {resp}"
        all_rows = {r["id"]: r for r in db.get_messages(key, include_inactive=True)}
        assert all_rows[sum_id]["active"] == 1
        assert all_rows[ack_id]["active"] == 1
        assert all_rows[ms_id]["active"] == 1
        assert all_rows[u1_id]["active"] == 0
        assert all_rows[a1_id]["active"] == 0
    finally:
        server._sessions.pop(sid, None)
        db.close()
