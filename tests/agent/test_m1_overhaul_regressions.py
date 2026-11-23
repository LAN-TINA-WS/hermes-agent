"""Focused regression tests for M1 Agent Core Loop, Compression, Tool Executor & Adapters."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest


# ---------------------------------------------------------------------------
# T1-P0-1 & T1-P1-5: finalize_turn empty_response_exhausted & interrupted
# ---------------------------------------------------------------------------


def _make_minimal_finalizer_agent(tmp_path: Path):
    persisted_snapshots = []
    saved_trajectories = []

    def _drop_scaffolding(msgs):
        while msgs and isinstance(msgs[-1], dict) and msgs[-1].get("_empty_terminal_sentinel"):
            msgs.pop()

    agent = SimpleNamespace(
        max_iterations=10,
        log_prefix="",
        quiet_mode=True,
        session_id="sess-test",
        model="test-model",
        provider="test-provider",
        base_url="https://api.example.com/v1",
        api_mode="chat_completions",
        session_input_tokens=0,
        session_output_tokens=0,
        session_cache_read_tokens=0,
        session_cache_write_tokens=0,
        session_reasoning_tokens=0,
        session_prompt_tokens=0,
        session_completion_tokens=0,
        session_total_tokens=0,
        session_estimated_cost_usd=0.0,
        session_cost_status="unknown",
        session_cost_source="none",
        _tool_guardrail_halt_decision=None,
        _interrupt_message=None,
        _stream_callback=None,
        _skill_nudge_interval=0,
        valid_tool_names=[],
        _iters_since_skill=0,
        _memory_nudge_interval=0,
        _iters_since_memory=0,
        _turn_preflight_display_snapshot=None,
        _turn_received_provider_response=False,
        context_compressor=None,
        _save_trajectory=lambda msgs, user_msg, completed: saved_trajectories.append(
            (list(msgs), user_msg, completed)
        ),
        _cleanup_task_resources=lambda task_id: None,
        _drop_trailing_empty_response_scaffolding=_drop_scaffolding,
        _persist_session=lambda msgs, hist: persisted_snapshots.append([dict(m) for m in msgs]),
        _apply_persist_user_message_override=lambda msgs: None,
        _fire_turn_end_hooks=lambda *a, **kw: None,
        _drain_pending_steer=lambda: None,
        clear_interrupt=lambda: False,
        _sync_external_memory_for_turn=lambda **kw: None,
        _spawn_background_review=lambda **kw: None,
        _session_db=None,
        _session_messages=[],
        _memory_manager=None,
        _memory_store=None,
        _context_engine=None,
        _last_turn_usage=None,
        _db_flush_scan_prefix=None,
        _response_was_previewed=False,
        _file_mutation_results={},
        iteration_budget=SimpleNamespace(used=1, max_total=10, remaining=9),
    )
    return agent, persisted_snapshots, saved_trajectories


def test_t1_p0_1_finalize_turn_does_not_persist_empty_response_exhausted(tmp_path):
    from agent.turn_finalizer import finalize_turn

    agent, persisted, _ = _make_minimal_finalizer_agent(tmp_path)
    messages = [
        {"role": "user", "content": "hello"},
        {
            "role": "assistant",
            "content": "(empty)",
            "_empty_terminal_sentinel": True,
        },
    ]
    delivery_only = (
        "⚠️ The model produced only internal reasoning and no final answer:\n\nsecret cot"
    )
    result = finalize_turn(
        agent,
        final_response=delivery_only,
        api_call_count=1,
        interrupted=False,
        failed=False,
        messages=messages,
        conversation_history=[],
        effective_task_id="task-1",
        turn_id="turn-1",
        user_message="hello",
        original_user_message="hello",
        _should_review_memory=False,
        _turn_exit_reason="empty_response_exhausted",
    )
    # Delivery-only text is still returned to the caller...
    assert result["final_response"] == delivery_only
    # ...but MUST NOT be appended to durable transcript or persisted to SQLite/JSON.
    assert len(messages) == 1
    assert messages[0]["role"] == "user"
    assert persisted and len(persisted[-1]) == 1
    assert persisted[-1][0]["role"] == "user"


def test_t1_p1_5_finalize_turn_marks_interrupted_turn_not_completed(tmp_path):
    from agent.turn_finalizer import finalize_turn

    agent, _, saved_trajectories = _make_minimal_finalizer_agent(tmp_path)
    messages = [{"role": "user", "content": "hello"}]
    result = finalize_turn(
        agent,
        final_response="Operation interrupted: waiting for model response...",
        api_call_count=1,
        interrupted=True,
        failed=False,
        messages=messages,
        conversation_history=[],
        effective_task_id="task-1",
        turn_id="turn-1",
        user_message="hello",
        original_user_message="hello",
        _should_review_memory=False,
        _turn_exit_reason="interrupted_during_api_call",
    )
    assert result["interrupted"] is True
    assert result["completed"] is False
    assert saved_trajectories and saved_trajectories[-1][2] is False


# ---------------------------------------------------------------------------
# T1-P0-2: Segmented multimodal adjacency, budget safety & KeyboardInterrupt
# ---------------------------------------------------------------------------


def test_t1_p0_2_enforce_turn_budget_handles_multimodal_list_content():
    from tools.tool_result_storage import BudgetConfig, enforce_turn_budget

    cfg = BudgetConfig(turn_budget=50, preview_size=20)
    multimodal_parts = [
        {"type": "text", "text": "screenshot caption"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
    ]
    tool_msgs = [
        {"role": "tool", "tool_call_id": "tc_mm", "content": multimodal_parts},
        {"role": "tool", "tool_call_id": "tc_big", "content": "X" * 500},
        {"role": "user", "content": [{"type": "text", "text": "user media"}]},
    ]
    out = enforce_turn_budget(tool_msgs, env=None, config=cfg)
    assert out[0]["content"] == multimodal_parts
    assert isinstance(out[1]["content"], str)
    assert len(out[1]["content"]) < 500
    assert out[2]["role"] == "user"
    assert out[2]["content"] == [{"type": "text", "text": "user media"}]


def test_t1_p0_2_segmented_multimodal_preserves_adjacency_and_keyboard_interrupt(monkeypatch):
    import agent.tool_executor as te
    from agent.agent_runtime_helpers import repair_message_sequence

    def _tc(cid: str, name: str):
        return SimpleNamespace(
            id=cid,
            type="function",
            function=SimpleNamespace(name=name, arguments="{}"),
        )

    tc1 = _tc("tc_1", "screenshot")
    tc2 = _tc("tc_2", "terminal")
    assistant_msg = SimpleNamespace(tool_calls=[tc1, tc2])

    # Stub concurrent & sequential executors to simulate segment 1 returning a
    # lifted media follow-up and segment 2 returning a normal tool result.
    def _fake_concurrent(agent, seg_msg, messages, eff_tid, api_call_count, *, finalize=True, _media_sink=None):
        for tc in seg_msg.tool_calls:
            messages.append({"role": "tool", "tool_call_id": tc.id, "name": tc.function.name, "content": "ok1"})
        followup = {
            "role": "user",
            "content": [
                {"type": "text", "text": '[Framework Attachment: ref_id="r1" from tool "screenshot"]'},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
            ],
        }
        assert finalize is False
        assert _media_sink is not None
        _media_sink.append(followup)
        return _media_sink

    def _fake_sequential(agent, seg_msg, messages, eff_tid, api_call_count, *, finalize=True, _media_sink=None):
        for tc in seg_msg.tool_calls:
            messages.append({"role": "tool", "tool_call_id": tc.id, "name": tc.function.name, "content": "ok2"})
        return _media_sink

    monkeypatch.setattr(te, "execute_tool_calls_concurrent", _fake_concurrent)
    monkeypatch.setattr(te, "execute_tool_calls_sequential", _fake_sequential)
    monkeypatch.setattr(te, "_flush_session_db_after_tool_progress", lambda *a, **kw: True)
    monkeypatch.setattr(te, "get_active_env", lambda _tid: None)

    steer_calls = []
    agent = SimpleNamespace(
        _incremental_persistence_failed=False,
        _apply_pending_steer_to_tool_results=lambda msgs, n: steer_calls.append(n),
        context_compressor=None,
    )
    messages = [
        {"role": "user", "content": "go"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "tc_1", "type": "function", "function": {"name": "screenshot", "arguments": "{}"}},
                {"id": "tc_2", "type": "function", "function": {"name": "terminal", "arguments": "{}"}},
            ],
        },
    ]
    te.execute_tool_calls_segmented(
        agent,
        assistant_msg,
        messages,
        "task-1",
        segments=[("parallel", [tc1]), ("sequential", [tc2])],
    )

    # Order MUST be assistant -> tool(tc_1) -> tool(tc_2) -> user(media)
    assert [m["role"] for m in messages[2:]] == ["tool", "tool", "user"]
    assert [m["tool_call_id"] for m in messages[2:4]] == ["tc_1", "tc_2"]
    assert steer_calls == [2]

    # repair_message_sequence must preserve BOTH tool results (0 dropped!)
    repairs = repair_message_sequence(SimpleNamespace(), messages)
    assert repairs == 0
    assert [m.get("tool_call_id") for m in messages if m.get("role") == "tool"] == ["tc_1", "tc_2"]

    # KeyboardInterrupt in segment 1 must emit cancelled results for unstarted segment 2
    def _interrupt_concurrent(agent, seg_msg, messages, eff_tid, api_call_count, *, finalize=True, _media_sink=None):
        messages.append({"role": "tool", "tool_call_id": "tc_1", "name": "screenshot", "content": "cancelled"})
        raise KeyboardInterrupt()

    monkeypatch.setattr(te, "execute_tool_calls_concurrent", _interrupt_concurrent)
    messages2 = [
        {"role": "user", "content": "go"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "tc_1", "type": "function", "function": {"name": "screenshot", "arguments": "{}"}},
                {"id": "tc_2", "type": "function", "function": {"name": "terminal", "arguments": "{}"}},
            ],
        },
    ]
    with pytest.raises(KeyboardInterrupt):
        te.execute_tool_calls_segmented(
            agent,
            assistant_msg,
            messages2,
            "task-1",
            segments=[("parallel", [tc1]), ("sequential", [tc2])],
        )
    tool_ids = [m.get("tool_call_id") for m in messages2 if m.get("role") == "tool"]
    assert tool_ids == ["tc_1", "tc_2"]


# ---------------------------------------------------------------------------
# T1-P0-3 & T1-P0-7: anthropic_content_blocks invalidation & sanitize dedup
# ---------------------------------------------------------------------------


def test_t1_p0_3_and_p0_7_mutations_clear_anthropic_blocks_and_never_emit_empty_tool_calls():
    from agent.agent_runtime_helpers import repair_message_sequence, sanitize_api_messages
    from agent.context_compressor import ContextCompressor

    # 1. repair_message_sequence Pass 0 (consecutive assistant merge) pops anthropic_content_blocks
    merged_msgs = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "first",
            "anthropic_content_blocks": [{"type": "text", "text": "first"}],
        },
        {"role": "assistant", "content": "second"},
    ]
    assert repair_message_sequence(SimpleNamespace(), merged_msgs) == 1
    assert len(merged_msgs) == 2
    assert "anthropic_content_blocks" not in merged_msgs[1]
    assert "second" in merged_msgs[1]["content"]

    # 2. ContextCompressor._sanitize_tool_pairs pops anthropic_content_blocks when stripping orphans
    cc = ContextCompressor.__new__(ContextCompressor)
    cc.quiet_mode = True
    sanitized = cc._sanitize_tool_pairs(
        [
            {"role": "user", "content": "hi"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"id": "tc_keep", "type": "function", "function": {"name": "a", "arguments": "{}"}},
                    {"id": "tc_orphan", "type": "function", "function": {"name": "b", "arguments": "{}"}},
                ],
                "anthropic_content_blocks": [
                    {"type": "tool_use", "id": "tc_keep", "name": "a", "input": {}},
                    {"type": "tool_use", "id": "tc_orphan", "name": "b", "input": {}},
                ],
            },
            {"role": "tool", "tool_call_id": "tc_keep", "content": "ok"},
        ]
    )
    assert "anthropic_content_blocks" not in sanitized[1]
    assert [tc["id"] for tc in sanitized[1]["tool_calls"]] == ["tc_keep"]

    # 3. sanitize_api_messages step 3: all-duplicate tool_calls drops key (no []) + pops anthropic_content_blocks
    dup_msgs = [
        {"role": "user", "content": "go"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "tc_dup", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "tc_dup", "content": "r1"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "tc_dup", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
            ],
            "anthropic_content_blocks": [
                {"type": "tool_use", "id": "tc_dup", "name": "read_file", "input": {}},
            ],
        },
    ]
    out = sanitize_api_messages(dup_msgs)
    dup_assistant = out[3]
    assert "tool_calls" not in dup_assistant
    assert "anthropic_content_blocks" not in dup_assistant
    assert dup_assistant.get("content")

    # 4. HERMES WIRE-SCAN temp file writer must be removed
    helpers_src = Path("agent/chat_completion_helpers.py").read_text(encoding="utf-8")
    assert "hermes_wire_scan.log" not in helpers_src


# ---------------------------------------------------------------------------
# T1-P0-4: Anthropic partial-stream stub shape & validation
# ---------------------------------------------------------------------------


def test_t1_p0_4_anthropic_partial_stream_stub_validates_and_normalizes():
    from agent.chat_completion_helpers import interruptible_streaming_api_call
    from agent.transports.anthropic import AnthropicTransport

    transport = AnthropicTransport()

    for streamed_text, delta_text in (("Partial Claude answer", "Partial Claude answer"), ("", "   ")):
        class _FailingAnthropicStream:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def __iter__(self):
                yield SimpleNamespace(
                    type="content_block_delta",
                    delta=SimpleNamespace(type="text_delta", text=delta_text),
                )
                raise RuntimeError("mid-stream socket reset")

        fake_client = SimpleNamespace(
            messages=SimpleNamespace(stream=lambda **_kw: _FailingAnthropicStream()),
            close=lambda: None,
        )
        agent = SimpleNamespace(
            api_mode="anthropic_messages",
            provider="anthropic",
            model="claude-sonnet-4-6",
            base_url="https://api.anthropic.com",
            _anthropic_client=fake_client,
            _anthropic_api_key="sk-ant-test",
            _anthropic_base_url="https://api.anthropic.com",
            _is_anthropic_oauth=False,
            _interrupt_requested=False,
            _current_streamed_assistant_text=streamed_text,
            _fire_stream_delta=lambda _t: None,
            _fire_reasoning_delta=lambda _t: None,
            _touch_activity=lambda _m: None,
            _capture_rate_limits=lambda _r: None,
            _capture_credits=lambda _r: None,
            _stream_diag_init=lambda: {},
            _stream_diag_capture_response=lambda *a, **kw: None,
            _is_provider_stream_parse_error=lambda _e: False,
            _create_request_anthropic_client=lambda **_kw: fake_client,
            _close_request_anthropic_client=lambda *a, **kw: None,
            _register_active_request_abort=lambda _fn: None,
            _clear_active_request_abort=lambda _fn=None: None,
            _stale_stream_streak=0,
            stream_delta_callback=lambda _t: None,
            _stream_callback=None,
            reasoning_delta_callback=None,
            log_prefix="",
        )
        stub = interruptible_streaming_api_call(agent, {"model": "claude-sonnet-4-6", "messages": []})
        assert stub.id == "partial-stream-stub"
        assert stub.stop_reason == "max_tokens"
        assert isinstance(stub.content, list)
        assert transport.validate_response(stub) is True
        norm = transport.normalize_response(stub)
        assert norm.finish_reason == "length"
        assert norm.content == (streamed_text or None)


# ---------------------------------------------------------------------------
# T1-P0-5: Reasoning-only drop without finish_reason -> partial stub, not stop
# ---------------------------------------------------------------------------


def test_t1_p0_5_reasoning_only_stream_drop_returns_partial_stub():
    from agent.chat_completion_helpers import interruptible_streaming_api_call

    chunk = SimpleNamespace(
        model="deepseek-reasoner",
        usage=None,
        choices=[
            SimpleNamespace(
                index=0,
                finish_reason=None,
                delta=SimpleNamespace(
                    role="assistant",
                    content=None,
                    tool_calls=None,
                    reasoning_content="step 1 of thinking...",
                    reasoning=None,
                    refusal=None,
                ),
            )
        ],
    )

    class _FakeStream:
        response = None

        def __iter__(self):
            yield chunk

        def close(self):
            pass

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **_kw: _FakeStream())),
        close=lambda: None,
    )
    agent = SimpleNamespace(
        api_mode="chat_completions",
        provider="deepseek",
        model="deepseek-reasoner",
        base_url="https://api.deepseek.com/v1",
        client=fake_client,
        _interrupt_requested=False,
        _current_streamed_assistant_text="",
        _fire_stream_delta=lambda _t: None,
        _fire_reasoning_delta=lambda _t: None,
        _touch_activity=lambda _m: None,
        _capture_rate_limits=lambda _r: None,
        _capture_credits=lambda _r: None,
        _check_openrouter_cache_status=lambda _r: None,
        _stream_diag_init=lambda: {},
        _stream_diag_capture_response=lambda *a, **kw: None,
        _is_provider_stream_parse_error=lambda _e: False,
        _create_request_openai_client=lambda **_kw: fake_client,
        _close_request_openai_client=lambda *a, **kw: None,
        _register_active_request_abort=lambda _fn: None,
        _clear_active_request_abort=lambda _fn=None: None,
        _stale_stream_streak=0,
        stream_delta_callback=None,
        _stream_callback=None,
        reasoning_delta_callback=None,
        log_prefix="",
    )
    stub = interruptible_streaming_api_call(agent, {"model": "deepseek-reasoner", "messages": []})
    assert stub.id == "partial-stream-stub"
    assert stub.choices[0].finish_reason == "length"
    assert stub.choices[0].message.reasoning_content == "step 1 of thinking..."


# ---------------------------------------------------------------------------
# T1-P1-1: build_api_kwargs passes clamp_max_tokens=True for ephemeral cap
# ---------------------------------------------------------------------------


def test_t1_p1_1_build_api_kwargs_clamps_manual_thinking_on_ephemeral_cap():
    from agent.chat_completion_helpers import build_api_kwargs
    from agent.transports.anthropic import AnthropicTransport

    transport = AnthropicTransport()
    agent = SimpleNamespace(
        api_mode="anthropic_messages",
        provider="anthropic",
        model="claude-sonnet-4-20250514",
        tools=[],
        max_tokens=16384,
        _ephemeral_max_output_tokens=9000,
        reasoning_config={"enabled": True, "effort": "high"},
        _is_anthropic_oauth=False,
        _anthropic_preserve_dots=lambda: False,
        _anthropic_base_url="https://api.anthropic.com",
        request_overrides={},
        _oauth_1m_beta_disabled=False,
        context_compressor=SimpleNamespace(context_length=200_000),
        _get_transport=lambda: transport,
        _prepare_anthropic_messages_for_api=lambda msgs: msgs,
    )
    kw = build_api_kwargs(agent, [{"role": "user", "content": "hi"}])
    assert agent._ephemeral_max_output_tokens is None
    assert kw["max_tokens"] == 9000
    assert kw["thinking"] == {"type": "enabled", "budget_tokens": 9000 - 4096}


# ---------------------------------------------------------------------------
# T1-P1-2: api_content sidecar drop on anchor/todo merge & backfill on rotation/idle
# ---------------------------------------------------------------------------


def test_t1_p1_2_anchor_and_todo_merge_drop_stale_api_content():
    from agent.conversation_compression import _merge_anchor_into_user_message

    target = {
        "role": "user",
        "content": "scaffolding",
        "api_content": "stale pre-merge api_content",
        "_empty_recovery_synthetic": True,
    }
    anchor = {"role": "user", "content": "real user request"}
    _merge_anchor_into_user_message(target, anchor)
    assert "api_content" not in target
    assert "real user request" in target["content"]
    assert "_empty_recovery_synthetic" not in target


# ---------------------------------------------------------------------------
# T1-P1-6: ToolCallGuardrailController thread-safe concurrent cap enforcement
# ---------------------------------------------------------------------------


def test_t1_p1_6_tool_guardrails_concurrent_web_search_cap():
    from agent.tool_guardrails import (
        LoopCapConfig,
        ToolCallGuardrailConfig,
        ToolCallGuardrailController,
    )

    ctrl = ToolCallGuardrailController(
        ToolCallGuardrailConfig(loop_caps=LoopCapConfig(max_web_searches=5))
    )
    barrier = threading.Barrier(16)
    allowed = []
    lock = threading.Lock()

    def _worker(idx: int):
        barrier.wait(timeout=5.0)
        dec = ctrl.before_call("web_search", {"query": f"q-{idx}"})
        if dec.allows_execution:
            with lock:
                allowed.append(idx)

    threads = [threading.Thread(target=_worker, args=(i,)) for i in range(16)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5.0)

    assert len(allowed) == 5


# ---------------------------------------------------------------------------
# T1-P1-7: Fallback resets provider-scoped TurnRetryState latches, max_retries & vision
# ---------------------------------------------------------------------------


def test_t1_p1_7_reset_retry_state_for_fallback_clears_latches_and_vision():
    from agent.conversation_loop import _reset_retry_state_for_fallback
    from agent.turn_retry_state import TurnRetryState

    state = TurnRetryState(
        thinking_sig_retry_attempted=True,
        image_shrink_retry_attempted=True,
        multimodal_tool_content_retry_attempted=True,
        oauth_1m_beta_retry_attempted=True,
        anthropic_auth_retry_attempted=True,
        vertex_auth_retry_attempted=True,
        primary_recovery_attempted=True,
        has_retried_429=True,
    )
    agent = SimpleNamespace(max_retries=3, _vision_supported=False)
    restored_max = _reset_retry_state_for_fallback(state, agent)

    assert restored_max == 3
    assert agent._vision_supported is True
    assert state.thinking_sig_retry_attempted is False
    assert state.image_shrink_retry_attempted is False
    assert state.multimodal_tool_content_retry_attempted is False
    assert state.oauth_1m_beta_retry_attempted is False
    assert state.anthropic_auth_retry_attempted is False
    assert state.vertex_auth_retry_attempted is False
    assert state.primary_recovery_attempted is False
    assert state.has_retried_429 is False


# ---------------------------------------------------------------------------
# T1-P2-2: V4A patch(mode="patch") checkpoints all embedded target paths
# ---------------------------------------------------------------------------


def test_t1_p2_2_v4a_patch_checkpoints_all_embedded_targets(monkeypatch, tmp_path):
    import agent.tool_executor as te

    a = tmp_path / "repo1" / "a.py"
    b = tmp_path / "repo2" / "b.py"
    c = tmp_path / "repo3" / "c.py"
    d = tmp_path / "repo4" / "d.py"

    monkeypatch.setattr("tools.file_tools._resolve_path_for_task", lambda p, _tid: Path(p))
    checkpointed = []
    mgr = SimpleNamespace(
        get_working_dir_for_path=lambda p: str(Path(p).parent),
        ensure_checkpoint=lambda wd, label: checkpointed.append((wd, label)),
    )
    agent = SimpleNamespace(_checkpoint_mgr=mgr)
    patch_body = (
        f"*** Begin Patch\n"
        f"*** Update File: {a}\n@@\n-old\n+new\n"
        f"*** Add File: {b}\n+hello\n"
        f"*** Move File: {c} -> {d}\n"
        f"*** End Patch\n"
    )
    te._ensure_file_checkpoint(agent, "patch", {"mode": "patch", "patch": patch_body}, "task-1")
    assert [wd for wd, _ in checkpointed] == [
        str(a.parent),
        str(b.parent),
        str(c.parent),
        str(d.parent),
    ]


# ---------------------------------------------------------------------------
# T1-P0-5 / T1-P1-3 / T1-P1-8: conversation_loop guards verified in source
# ---------------------------------------------------------------------------


def test_t1_p0_5_p1_3_p1_8_conversation_loop_guards_present():
    loop_src = Path("agent/conversation_loop.py").read_text(encoding="utf-8")
    # T1-P0-5: partial stream drops excluded from _thinking_exhausted, and tool tail closed
    assert "_is_partial_stream_drop" in loop_src
    assert "and not _is_partial_stream_drop" in loop_src
    assert "close_interrupted_tool_sequence(messages, _exhaust_response)" in loop_src
    # T1-P1-3: pre-API and post-tool compressions re-anchor current_turn_user_idx
    assert loop_src.count("reanchor_current_turn_user_idx(") >= 3
    # T1-P1-8: empty-response retry backoff preserves pending redirects
    assert "agent.clear_interrupt(preserve_redirect=True)" in loop_src
    # T1-P0-3: thinking_sig recovery pops anthropic_content_blocks too
    assert 'm.pop("anthropic_content_blocks", None)' in loop_src or '_m.pop("anthropic_content_blocks", None)' in loop_src


def test_t1_p1_2_turn_context_backfills_api_content_on_rotation_and_idle():
    tc_src = Path("agent/turn_context.py").read_text(encoding="utf-8")
    assert "if _preflight_compressed:" in tc_src
    assert 'getattr(agent, "_last_compaction_in_place", False)' not in tc_src.split("if _preflight_compressed:", 1)[1][:300]

