"""Regression tests for session-switch backend fixes (B-P0-1..3, B-P1-1..2)."""

from __future__ import annotations

import threading
import types

import pytest

from agent.message_sanitization import close_interrupted_tool_sequence
from hermes_state import SessionDB
from tui_gateway import server


class _InlineThread:
    def __init__(self, target=None, daemon=None, args=(), kwargs=None):
        self._target = target
        self._args = args
        self._kwargs = kwargs or {}

    def start(self):
        if self._target is not None:
            self._target(*self._args, **self._kwargs)

    def is_alive(self):
        return False

    def join(self, timeout=None):
        return None


def _session(agent=None, **extra):
    return {
        "agent": agent if agent is not None else types.SimpleNamespace(),
        "session_key": "session-key",
        "history": [],
        "history_lock": threading.Lock(),
        "history_version": 0,
        "running": False,
        "attached_images": [],
        "image_counter": 0,
        "cols": 80,
        "slash_worker": None,
        "show_reasoning": False,
        "tool_progress_mode": "all",
        "inflight_turn": None,
        **extra,
    }


@pytest.fixture()
def emits(monkeypatch):
    captured: list = []
    monkeypatch.setattr(
        server,
        "_emit",
        lambda event, sid, payload=None: captured.append((event, sid, payload)),
    )
    return captured


@pytest.fixture()
def turn_env(monkeypatch, tmp_path):
    monkeypatch.setattr(server.threading, "Thread", _InlineThread)
    monkeypatch.setattr(server, "_wire_callbacks", lambda sid: None)
    monkeypatch.setattr(server, "_sync_agent_model_with_config", lambda sid, session: None)
    monkeypatch.setattr(server, "_session_cwd", lambda session: str(tmp_path))
    monkeypatch.setattr(server, "_register_session_cwd", lambda session: None)
    monkeypatch.setattr(server, "_tts_stream_begin", lambda: None)
    monkeypatch.setattr(server, "_sync_session_key_after_compress", lambda *a, **k: None)
    monkeypatch.setattr(server, "_get_usage", lambda agent: {})


def test_b_p0_1_inflight_assistant_resets_at_interim_and_tool_boundaries(emits, turn_env):
    """Multi-step tool turns must reset inflight['assistant'] on interim/tool boundaries."""
    session = _session(running=True)

    def _run_conv(message, stream_callback=None, **kwargs):
        stream_callback("Step 1 narration before tool.")
        # Interim callback fires before tool execution -> must clear inflight buffer
        agent.interim_assistant_callback("Step 1 narration before tool.", already_streamed=True)
        # Step 2 streams new partial text, then fails
        stream_callback("Step 2 partial before 429")
        return {
            "final_response": "",
            "error": "HTTP 429 exhausted",
            "failed": True,
        }

    agent = types.SimpleNamespace(
        session_id="session-key",
        run_conversation=_run_conv,
        clear_interrupt=lambda: None,
    )
    session["agent"] = agent
    server._start_inflight_turn(session, "继续")
    server._run_prompt_submit("rid", "sid", session, "继续")

    snapshot = server._inflight_snapshot(session)
    assert snapshot is not None
    assert snapshot["assistant"] == "Step 2 partial before 429"
    assert "Step 1 narration" not in snapshot["assistant"]
    assert snapshot["error"] == "HTTP 429 exhausted"


def test_b_p0_1_on_tool_start_resets_inflight_assistant(monkeypatch):
    """Even without interim callback, _on_tool_start clears pre-tool streamed text."""
    session = _session(running=True)
    server._start_inflight_turn(session, "do work")
    server._append_inflight_delta(session, "Pre-tool chatter")
    monkeypatch.setitem(server._sessions, "sid-tool-reset", session)
    monkeypatch.setattr(server, "_emit", lambda *a, **k: None)

    server._on_tool_start("sid-tool-reset", "call-1", "terminal", {"command": "ls"})
    snapshot = server._inflight_snapshot(session)
    assert snapshot is not None
    assert snapshot["assistant"] == ""


def test_b_p0_1_already_persisted_partial_not_duplicated_in_failed_inflight(emits, turn_env):
    """When content_filter partial prose is already persisted in result['messages'],
    retained inflight['assistant'] is cleared so switching sessions won't duplicate it."""
    partial = "这是一段已经被持久化保存的超过二十个字符的半截回复正文。"
    agent = types.SimpleNamespace(
        session_id="session-key",
        run_conversation=lambda *a, **k: {
            "final_response": "",
            "partial_output": partial,
            "refusal_reason": "content_filter cutoff",
            "error": "content_filter cutoff",
            "partial": True,
            "messages": [
                {"role": "user", "content": "继续"},
                {"role": "assistant", "content": partial},
            ],
        },
        clear_interrupt=lambda: None,
    )
    session = _session(agent=agent, running=True)
    server._start_inflight_turn(session, "继续")
    server._append_inflight_delta(session, partial)
    server._run_prompt_submit("rid", "sid", session, "继续")

    snapshot = server._inflight_snapshot(session)
    assert snapshot is not None
    assert snapshot["assistant"] == ""
    assert snapshot["error"] == "content_filter cutoff"


def test_b_p0_2_autonomous_turn_emits_single_message_start_with_user(emits, turn_env):
    """Autonomous background turns emit exactly one message.start carrying user text."""
    agent = types.SimpleNamespace(
        session_id="session-key",
        run_conversation=lambda *a, **k: {"final_response": "checked bg proc"},
        clear_interrupt=lambda: None,
    )
    session = _session(agent=agent, running=True)
    bg_prompt = "[IMPORTANT: Background process proc_abc completed normally]"

    server._run_prompt_submit("rid", "sid", session, bg_prompt, emit_user_bubble=True)

    starts = [payload for evt, _sid, payload in emits if evt == "message.start"]
    assert len(starts) == 1
    assert starts[0] == {"user": bg_prompt}


def test_b_p0_3_append_messages_batch_populates_row_ids_and_reconcile_skips_persisted_and_orphan(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("s1", source="desktop")
        row_ids: list[int] = []
        count = db.append_messages_batch(
            "s1",
            [
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": "world"},
            ],
            row_ids_out=row_ids,
        )
        assert count == 2
        assert len(row_ids) == 2
        assert row_ids[0] < row_ids[1]

        db_display = db.get_messages_as_conversation("s1", include_ancestors=True, include_row_ids=True)
        assert [m["_row_id"] for m in db_display] == row_ids

        # Simulate post-resume in-memory list with flushed rows (_db_persisted=True)
        # AND a synthetic orphan-recovery tool row: must NOT duplicate or leak!
        in_memory = [
            {"role": "user", "content": "hello", "_row_id": row_ids[0]},
            {"role": "assistant", "content": "world", "_db_persisted": True},
            {"role": "tool", "content": "[Orphan recovery: interrupted read-only tool did not complete.]"},
        ]
        reconciled = server._reconcile_display_with_live(db_display, in_memory)
        assert len(reconciled) == 2
        assert [m["content"] for m in reconciled] == ["hello", "world"]
    finally:
        db.close()


def test_b_p1_1_single_session_repeated_continue_preserved_and_cross_compression_deduped(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        # 1. Single session with repeated "继续" across a model_switch -> MUST keep both
        db.create_session("s_single", source="desktop")
        db.append_messages_batch(
            "s_single",
            [
                {"role": "user", "content": "继续"},
                {"role": "user", "content": "[System: model changed]", "display_kind": "model_switch"},
                {"role": "user", "content": "继续"},
                {"role": "assistant", "content": "ok"},
            ],
        )
        rest_rows = db.get_messages("s_single", include_ancestors=True, sanitize_display=True)
        ws_rows = db.get_messages_as_conversation("s_single", include_ancestors=True, include_row_ids=True)
        assert [r["content"] for r in rest_rows if r["content"] == "继续"] == ["继续", "继续"]
        assert [r["content"] for r in ws_rows if r["content"] == "继续"] == ["继续", "继续"]

        # 2. Compression lineage: parent (end_reason='compression') -> child
        db.create_session("s_root", source="desktop")
        db.append_messages_batch(
            "s_root",
            [
                {"role": "user", "content": "early prompt"},
                {"role": "assistant", "content": "early reply"},
                {"role": "user", "content": "retry across compress"},
            ],
        )
        db.end_session("s_root", end_reason="compression")
        db.create_session("s_tip", source="desktop", parent_session_id="s_root")
        db.append_messages_batch(
            "s_tip",
            [
                {"role": "user", "content": "retry across compress"},
                {"role": "assistant", "content": "tip reply"},
            ],
        )
        rest_lineage = db.get_messages("s_tip", include_ancestors=True, sanitize_display=True)
        ws_lineage = db.get_messages_as_conversation("s_tip", include_ancestors=True, include_row_ids=True)
        assert [r["content"] for r in rest_lineage] == [
            "early prompt",
            "early reply",
            "retry across compress",
            "tip reply",
        ]
        assert [r["content"] for r in ws_lineage] == [
            "early prompt",
            "early reply",
            "retry across compress",
            "tip reply",
        ]

        # 3. Branched child must NOT pull parent messages via include_ancestors
        db.create_session(
            "s_branch",
            source="desktop",
            parent_session_id="s_root",
            model_config={"_branched_from": "s_root"},
        )
        db.append_messages_batch("s_branch", [{"role": "user", "content": "branch only"}])
        branch_rows = db.get_messages("s_branch", include_ancestors=True, sanitize_display=True)
        assert [r["content"] for r in branch_rows] == ["branch only"]
    finally:
        db.close()


def test_b_p1_1_history_to_messages_preserves_timestamp_and_tool_reasoning():
    history = [
        {"role": "user", "content": "run tool", "timestamp": 1700000001.0, "_row_id": 10},
        {
            "role": "assistant",
            "content": "",
            "reasoning": "thinking before calling tool",
            "tool_calls": [{"id": "tc1", "function": {"name": "terminal", "arguments": '{"command":"ls"}'}}],
            "timestamp": 1700000002.0,
            "_row_id": 11,
        },
        {"role": "tool", "tool_call_id": "tc1", "content": "ok", "timestamp": 1700000003.0, "_row_id": 12},
    ]
    projected = server._history_to_messages(history)
    assert len(projected) == 3
    assert projected[0]["timestamp"] == 1700000001.0
    assert projected[1]["role"] == "assistant"
    assert projected[1]["reasoning"] == "thinking before calling tool"
    assert projected[1]["timestamp"] == 1700000002.0
    assert projected[2]["role"] == "tool"
    assert projected[2]["tool_call_id"] == "tc1"


def test_b_p1_1_close_interrupted_tool_sequence_hides_waiting_sentinel():
    messages = [
        {"role": "user", "content": "go"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "function": {"name": "x", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "done"},
    ]
    closed = close_interrupted_tool_sequence(
        messages, "Operation interrupted: waiting for model response (17.0s elapsed)."
    )
    assert closed is True
    assert messages[-1]["display_kind"] == "hidden"


def test_consecutive_errors_and_interrupt_persist_and_isolate_from_llm_replay(emits, turn_env, tmp_path):
    """Consecutive 429 errors + retry-wait interrupt persist turn_error / turn_interrupted
    in state.db for REST & WS display replay while model_history/sanitize_replay_history
    and repair_message_sequence completely exclude them."""
    from agent.agent_runtime_helpers import repair_message_sequence
    from agent.replay_cleanup import sanitize_replay_history

    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        sid_key = "s_err_stack"
        db.create_session(sid_key, source="desktop")

        turn_outcomes = [
            ("U1", {"final_response": "API call failed after 4 retries: 429", "error": "429 #1", "failed": True}),
            ("U2", {"final_response": "API call failed after 4 retries: 429", "error": "429 #2", "failed": True}),
            ("U3", {"final_response": "Operation interrupted: retrying API call after error (retry 1/4).", "interrupted": True}),
        ]
        idx_box = {"i": 0}

        def _run_conv(message, **kwargs):
            prompt_text, outcome = turn_outcomes[idx_box["i"]]
            idx_box["i"] += 1
            db.append_message(sid_key, role="user", content=prompt_text)
            res = dict(outcome)
            res["messages"] = [{"role": "user", "content": prompt_text}]
            return res

        agent = types.SimpleNamespace(
            session_id=sid_key,
            _session_db=db,
            run_conversation=_run_conv,
            clear_interrupt=lambda: None,
        )
        session = _session(agent=agent, session_key=sid_key, running=True)

        for prompt_text, _ in turn_outcomes:
            server._start_inflight_turn(session, prompt_text)
            session["running"] = True
            server._run_prompt_submit("rid", "sid-ui", session, prompt_text)

        # In-memory session["history"] must NEVER contain turn_error/turn_interrupted rows.
        assert all(
            m.get("display_kind") not in {"turn_error", "turn_interrupted"}
            for m in session["history"]
        )

        # REST get_messages(sanitize_display=True) replays [U1, E1, U2, E2, U3, Int3] in order.
        rest_rows = db.get_messages(sid_key, include_ancestors=True, sanitize_display=True)
        assert [(r["role"], r.get("display_kind")) for r in rest_rows] == [
            ("user", None),
            ("assistant", "turn_error"),
            ("user", None),
            ("assistant", "turn_error"),
            ("user", None),
            ("assistant", "turn_interrupted"),
        ]
        assert rest_rows[1]["display_metadata"] == {"error": "API call failed after 4 retries: 429"}
        assert rest_rows[3]["display_metadata"] == {"error": "API call failed after 4 retries: 429"}
        assert rest_rows[5]["display_metadata"] == {"interrupted": True}

        # WS get_resume_conversations: model_history excludes them; display_history keeps them.
        model_hist, display_hist = db.get_resume_conversations(sid_key)
        assert all(m.get("display_kind") not in {"turn_error", "turn_interrupted"} for m in model_hist)
        # Consecutive user prompts collapsed in model_history to one merged user message.
        assert len(model_hist) == 1
        assert model_hist[0]["content"] == "U1\n\nU2\n\nU3"

        ws_msgs = server._history_to_messages(display_hist)
        assert [(m["role"], m.get("display_kind")) for m in ws_msgs] == [
            ("user", None),
            ("assistant", "turn_error"),
            ("user", None),
            ("assistant", "turn_error"),
            ("user", None),
            ("assistant", "turn_interrupted"),
        ]

        # Defensive strippers also exclude them even if fed directly.
        assert all(
            m.get("display_kind") not in {"turn_error", "turn_interrupted"}
            for m in sanitize_replay_history(list(display_hist))
        )
        direct = [dict(m) for m in display_hist]
        repair_message_sequence(None, direct)
        assert all(
            m.get("display_kind") not in {"turn_error", "turn_interrupted"}
            for m in direct
        )
        assert len(direct) == 1 and direct[0]["content"] == "U1\n\nU2\n\nU3"
    finally:
        db.close()


def test_session_clear_error_dismisses_matching_turn_error_row_only(monkeypatch, tmp_path):
    """session.clear_error(row_id=...) soft-deletes ONLY the targeted turn_error row."""
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        sid_key = "s_clear_err"
        db.create_session(sid_key, source="desktop")
        rids: list[int] = []
        db.append_messages_batch(
            sid_key,
            [
                {"role": "user", "content": "u1"},
                {"role": "assistant", "content": "err 1", "display_kind": "turn_error", "display_metadata": {"error": "err 1"}},
                {"role": "user", "content": "u2"},
                {"role": "assistant", "content": "err 2", "display_kind": "turn_error", "display_metadata": {"error": "err 2"}},
                {"role": "user", "content": "u3"},
                {"role": "assistant", "content": "Interrupted by user.", "display_kind": "turn_interrupted"},
            ],
            row_ids_out=rids,
        )
        session = _session(session_key=sid_key)
        server._fail_inflight_turn(session, "err 2", error_row_id=rids[3])
        monkeypatch.setitem(server._sessions, "sid-ui-clear", session)
        monkeypatch.setattr(server, "_get_db", lambda: db)

        # Trying to dismiss a non-turn_error row (user or turn_interrupted) must NOT delete it.
        resp_non_err = server.handle_request({"id": "rid-1", "method": "session.clear_error", "params": {"session_id": "sid-ui-clear", "row_id": rids[5]}})
        assert resp_non_err["result"]["cleared"] is False
        # Unrelated inflight_turn (row_id=rids[3]) must stay intact.
        assert session["inflight_turn"] is not None

        # Dismissing the first turn_error (rids[1]) removes ONLY rids[1], keeps rids[3] & inflight_turn.
        resp_first = server.handle_request({"id": "rid-2", "method": "session.clear_error", "params": {"session_id": "sid-ui-clear", "row_id": rids[1]}})
        assert resp_first["result"]["cleared"] is True
        assert session["inflight_turn"] is not None
        active_rows = db.get_messages(sid_key, include_ancestors=True, sanitize_display=True)
        assert [r["id"] for r in active_rows] == [rids[0], rids[2], rids[3], rids[4], rids[5]]

        # Dismissing rids[3] clears both DB row and matching inflight_turn.
        resp_second = server.handle_request({"id": "rid-3", "method": "session.clear_error", "params": {"session_id": "sid-ui-clear", "row_id": rids[3]}})
        assert resp_second["result"]["cleared"] is True
        assert session["inflight_turn"] is None
        active_rows_after = db.get_messages(sid_key, include_ancestors=True, sanitize_display=True)
        assert [r["id"] for r in active_rows_after] == [rids[0], rids[2], rids[4], rids[5]]
    finally:
        db.close()


def test_session_clear_error_falls_back_to_error_text_when_row_id_absent(monkeypatch, tmp_path):
    """session.clear_error(error_text=...) soft-deletes the matching persisted turn_error row without clobbering a newer inflight error."""
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        sid_key = "s_clear_err_text"
        db.create_session(sid_key, source="desktop")
        rids: list[int] = []
        db.append_messages_batch(
            sid_key,
            [
                {"role": "user", "content": "u1"},
                {"role": "assistant", "content": "HTTP 429 rate limit", "display_kind": "turn_error", "display_metadata": {"error": "HTTP 429 rate limit"}},
                {"role": "user", "content": "u2"},
                {"role": "assistant", "content": "safety refusal", "display_kind": "turn_error", "display_metadata": {"error": "safety refusal"}},
            ],
            row_ids_out=rids,
        )
        session = _session(session_key=sid_key)
        server._fail_inflight_turn(session, "safety refusal", error_row_id=rids[3])
        monkeypatch.setitem(server._sessions, "sid-ui-clear-text", session)
        monkeypatch.setattr(server, "_get_db", lambda: db)

        # Dismissing the older 429 by error_text (no row_id) must soft-delete rids[1]
        # while keeping the newer inflight_turn ("safety refusal") intact.
        resp = server.handle_request({
            "id": "rid-text-1",
            "method": "session.clear_error",
            "params": {"session_id": "sid-ui-clear-text", "error_text": "HTTP 429 rate limit"},
        })
        assert resp["result"]["cleared"] is True
        assert session["inflight_turn"] is not None
        assert session["inflight_turn"]["error"] == "safety refusal"
        active_rows = db.get_messages(sid_key, include_ancestors=True, sanitize_display=True)
        assert [r["id"] for r in active_rows] == [rids[0], rids[2], rids[3]]
    finally:
        db.close()


def test_repair_message_sequence_does_not_mutate_caller_dicts():
    """repair_message_sequence_with_cursor must shallow-copy merged user dicts and keep cursor intact."""
    from agent.agent_runtime_helpers import repair_message_sequence_with_cursor

    u1 = {"role": "user", "content": "first", "_row_id": 100, "_db_persisted": True}
    u2 = {"role": "user", "content": "second", "_row_id": 101, "_db_persisted": True}
    caller_history = [u1, u2]
    working = list(caller_history)
    fake_agent = types.SimpleNamespace(_last_flushed_db_idx=2)

    repairs = repair_message_sequence_with_cursor(fake_agent, working)
    assert repairs == 1
    assert len(working) == 1
    assert working[0]["content"] == "first\n\nsecond"
    assert working[0] is not u1
    # Original caller dict must remain untouched.
    assert u1["content"] == "first"
    assert fake_agent._last_flushed_db_idx == 1


def test_maybe_schedule_auto_continue_emits_single_message_start_with_user(emits, turn_env, monkeypatch, tmp_path):
    """_maybe_schedule_auto_continue must emit exactly one message.start with user text."""
    from tui_gateway.turn_marker import record_turn_start

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(server, "_session_home", lambda s: tmp_path)
    monkeypatch.setattr(server, "_start_agent_build", lambda sid, s: None)
    monkeypatch.setattr(server, "_wait_agent", lambda s, rid, timeout=120.0: None)

    session_key = "s-auto-cont"
    record_turn_start(tmp_path, session_key, "original task", attempts=0)
    agent = types.SimpleNamespace(
        session_id=session_key,
        run_conversation=lambda *a, **k: {"final_response": "resumed ok"},
        clear_interrupt=lambda: None,
    )
    session = _session(agent=agent, session_key=session_key, profile_home=str(tmp_path))

    scheduled = server._maybe_schedule_auto_continue("sid-ac", session, session_key)
    assert scheduled is not None

    starts = [payload for evt, _sid, payload in emits if evt == "message.start"]
    assert len(starts) == 1
    assert isinstance(starts[0], dict)
    assert "original task" in starts[0].get("user", "")
    assert starts[0].get("display_kind") == "auto_continue"


def test_session_usage_snapshot_estimates_cold_resume_context_without_violating_50421():
    """Cold-resumed sessions with non-empty history report estimated context occupancy
    before the first live API call, while preserving #50421 (no substitution after API
    calls or post-compression -1 sentinel) and leaving empty new chats unset."""
    comp = types.SimpleNamespace(last_prompt_tokens=0, context_length=100_000, compression_count=0)
    agent = types.SimpleNamespace(
        model="google/gemini-4-argon",
        session_api_calls=0,
        session_total_tokens=1_500_000,
        context_compressor=comp,
    )
    history = [
        {"role": "user", "content": "x" * 4000},
        {"role": "assistant", "content": "y" * 4000},
    ]
    session = _session(agent=agent, history=history)
    usage = server._session_usage_snapshot(session)
    assert usage["context_max"] == 100_000
    assert 1_000 <= usage["context_used"] <= 10_000
    assert usage["context_used"] != 1_500_000
    assert usage["context_percent"] == round(usage["context_used"] / 100_000 * 100)
    assert "_cold_resume_ctx_estimate" in session

    # Empty brand-new session must stay unset.
    empty_session = _session(agent=agent, history=[])
    assert "context_used" not in server._session_usage_snapshot(empty_session)

    # After live API calls with an external engine reporting last_prompt_tokens=0 (#50421), stay unset.
    agent.session_api_calls = 2
    assert "context_used" not in server._session_usage_snapshot(session)

    # Post-compression sentinel (-1) must stay unset even if api_calls == 0.
    agent.session_api_calls = 0
    comp.last_prompt_tokens = -1
    assert "context_used" not in server._session_usage_snapshot(session)


def test_get_usage_surfaces_last_turn_cache_rate_including_zero_and_tps():
    """_get_usage exposes previous-turn cache hit percent (including explicit 0% miss)
    and API-only TPS, and preserves them when the next turn resets _last_turn_usage."""
    from agent.conversation_loop import _update_last_completed_turn_metrics

    agent = types.SimpleNamespace(
        model="gemini-4-argon",
        session_api_calls=0,
        session_prompt_tokens=0,
        session_completion_tokens=0,
        session_total_tokens=0,
        session_cache_read_tokens=0,
        session_cache_write_tokens=0,
        _last_turn_usage=None,
    )

    # Cold resume before any live turn: leave cache_hit_percent / last_tps unset.
    cold_usage = server._get_usage(agent)
    assert "cache_hit_percent" not in cold_usage
    assert "last_tps" not in cold_usage

    # Turn 1 (2 API calls inside one turn, excluding local tool execution time):
    # Call 1: 1500 output in 20s; Call 2: 500 output in 5s, 410k/436k cache hit.
    _update_last_completed_turn_metrics(
        agent,
        prompt_tokens=436_000,
        cache_read_tokens=410_000,
        cache_write_tokens=0,
        turn_output_tokens=2_000,
        turn_api_duration_s=25.0,
        turn_api_calls=2,
    )
    agent.session_api_calls = 2
    agent.session_prompt_tokens = 850_000
    agent.session_cache_read_tokens = 410_000
    # Simulate next turn start resetting _last_turn_usage = None (or failing with 429).
    agent._last_turn_usage = None

    u1 = server._get_usage(agent)
    assert u1["cache_hit_percent"] == 94
    assert u1["last_cache_read"] == 410_000
    assert u1["last_prompt_tokens"] == 436_000
    assert u1["last_tps"] == 80.0
    assert u1["last_output_tokens"] == 2_000
    assert u1["last_latency_s"] == 25.0

    # Turn 2: explicit 0% cache miss must still report cache_hit_percent == 0 (never omitted).
    _update_last_completed_turn_metrics(
        agent,
        prompt_tokens=200_000,
        cache_read_tokens=0,
        cache_write_tokens=0,
        turn_output_tokens=600,
        turn_api_duration_s=12.5,
        turn_api_calls=1,
    )
    u2 = server._get_usage(agent)
    assert u2["cache_hit_percent"] == 0
    assert u2["last_cache_read"] == 0
    assert u2["last_prompt_tokens"] == 200_000
    assert u2["last_tps"] == 48.0
    assert u2["last_output_tokens"] == 600
    assert u2["last_latency_s"] == 12.5


def test_config_vertex_region_get_and_set_updates_live_session_and_config(monkeypatch):
    """config.get / config.set for vertex.region and vertex.auto_region_failover
    persist to config.yaml and update live Vertex sessions in-place."""
    written: list[tuple[str, object]] = []
    emitted: list[tuple[str, str, dict]] = []

    monkeypatch.setattr(server, "_write_config_key", lambda k, v: written.append((k, v)))
    monkeypatch.setattr(server, "_emit", lambda ev, sid, payload: emitted.append((ev, sid, payload)))
    monkeypatch.delenv("VERTEX_REGION", raising=False)
    monkeypatch.delenv("GOOGLE_CLOUD_LOCATION", raising=False)
    monkeypatch.delenv("VERTEX_AUTO_REGION_FAILOVER", raising=False)

    client = types.SimpleNamespace(
        base_url="https://aiplatform.us.rep.googleapis.com/v1beta1/projects/demo-proj/locations/us/publishers/google",
        _auto_region_failover=False,
    )
    agent = types.SimpleNamespace(
        model="gemini-4-argon",
        base_url=client.base_url,
        client=client,
        provider="vertex",
        session_api_calls=0,
        session_prompt_tokens=0,
        session_completion_tokens=0,
        session_total_tokens=0,
    )
    sess = _session(agent=agent, history=[])
    monkeypatch.setitem(server._sessions, "rt-vertex-1", sess)

    res_get = server._methods["config.get"]("r1", {"key": "vertex.region", "session_id": "rt-vertex-1"})
    assert "result" in res_get
    assert res_get["result"]["region"] == "us"
    assert "eu" in res_get["result"]["regions"]
    assert "asia-southeast1" in res_get["result"]["regions"]

    # Reject malformed region names.
    res_bad = server._methods["config.set"]("r2", {"key": "vertex.region", "value": "../bad!"})
    assert "error" in res_bad

    # Switch to eu -> config persisted + live agent/client URL updated + session.info emitted.
    res_set = server._methods["config.set"](
        "r3", {"key": "vertex.region", "value": "eu", "session_id": "rt-vertex-1"}
    )
    assert "result" in res_set
    assert res_set["result"]["region"] == "eu"
    assert ("vertex.region", "eu") in written
    assert "aiplatform.eu.rep.googleapis.com" in agent.base_url
    assert "/locations/eu/publishers/google" in agent.base_url
    assert client.base_url == agent.base_url
    assert any(ev == "session.info" and sid == "rt-vertex-1" for ev, sid, _ in emitted)

    # Toggle auto_region_failover -> config persisted + client flag updated.
    res_fail = server._methods["config.set"](
        "r4", {"key": "vertex.auto_region_failover", "value": True, "session_id": "rt-vertex-1"}
    )
    assert "result" in res_fail
    assert res_fail["result"]["failover"] is True
    assert ("vertex.auto_region_failover", True) in written
    assert client._auto_region_failover is True
