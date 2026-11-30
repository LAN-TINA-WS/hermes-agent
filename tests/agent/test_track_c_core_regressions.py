"""Regression tests for Track C core agent loop, streaming, alternation, steer, and redirect fixes."""

from __future__ import annotations

import json
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from agent.agent_runtime_helpers import (
    apply_pending_steer_to_tool_results,
    repair_message_sequence,
    sync_persisted_tool_message_content,
)
from agent.chat_completion_helpers import (
    _accumulate_reasoning_details,
    build_assistant_message,
    interruptible_streaming_api_call,
)
from agent.transports.chat_completions import ChatCompletionsTransport
from agent.turn_finalizer import (
    _drop_verification_continuation_scaffolding,
    finalize_turn,
)
from hermes_state import SessionDB
from run_agent import AIAgent


# ---------------------------------------------------------------------------
# 1. P0 — Streaming delta.reasoning_details accumulation
# ---------------------------------------------------------------------------


def test_accumulate_reasoning_details_merges_text_summary_and_encrypted():
    acc = []
    # Streamed reasoning.text chunks + trailing signature chunk
    _accumulate_reasoning_details(
        acc,
        [{"type": "reasoning.text", "id": "r1", "index": 0, "format": "anthropic-claude-v1", "text": "Step 1. "}],
    )
    _accumulate_reasoning_details(
        acc,
        [{"type": "reasoning.text", "id": "r1", "index": 0, "format": "anthropic-claude-v1", "text": "Step 2."}],
    )
    _accumulate_reasoning_details(
        acc,
        [{"type": "reasoning.text", "id": "r1", "index": 0, "format": "anthropic-claude-v1", "signature": "sig_abc"}],
    )
    # Streamed reasoning.summary chunks
    _accumulate_reasoning_details(
        acc,
        [{"type": "reasoning.summary", "id": "s1", "index": 1, "format": "openai-responses-v1", "summary": "Short "}],
    )
    _accumulate_reasoning_details(
        acc,
        [{"type": "reasoning.summary", "id": "s1", "index": 1, "format": "openai-responses-v1", "summary": "summary."}],
    )
    # Encrypted thought_signature block + duplicate resend + distinct second block
    _accumulate_reasoning_details(
        acc,
        [{"type": "reasoning.encrypted", "id": "call_1", "index": 0, "format": "google-gemini-v1", "data": "BASE64_SIG_1"}],
    )
    _accumulate_reasoning_details(
        acc,
        [{"type": "reasoning.encrypted", "id": "call_1", "index": 0, "format": "google-gemini-v1", "data": "BASE64_SIG_1"}],
    )
    _accumulate_reasoning_details(
        acc,
        [{"type": "reasoning.encrypted", "id": "call_2", "index": 1, "format": "google-gemini-v1", "data": "BASE64_SIG_2"}],
    )

    assert len(acc) == 4
    assert acc[0] == {
        "type": "reasoning.text",
        "id": "r1",
        "index": 0,
        "format": "anthropic-claude-v1",
        "text": "Step 1. Step 2.",
        "signature": "sig_abc",
    }
    assert acc[1] == {
        "type": "reasoning.summary",
        "id": "s1",
        "index": 1,
        "format": "openai-responses-v1",
        "summary": "Short summary.",
    }
    assert acc[2] == {
        "type": "reasoning.encrypted",
        "id": "call_1",
        "index": 0,
        "format": "google-gemini-v1",
        "data": "BASE64_SIG_1",
    }
    assert acc[3] == {
        "type": "reasoning.encrypted",
        "id": "call_2",
        "index": 1,
        "format": "google-gemini-v1",
        "data": "BASE64_SIG_2",
    }


def _make_stream_agent(*, provider="openrouter", base_url="https://openrouter.ai/api/v1"):
    agent = AIAgent.__new__(AIAgent)
    agent.api_mode = "chat_completions"
    agent.provider = provider
    agent.requested_provider = provider
    agent.base_url = base_url
    agent.model = "google/gemini-2.5-pro"
    agent.session_id = "sess-stream-rd"
    agent.stream_delta_callback = lambda _t: None
    agent.reasoning_delta_callback = None
    agent.tool_gen_callback = None
    agent._disable_streaming = False
    agent._interrupt_requested = False
    agent._hard_interrupt_requested = threading.Event()
    agent._stream_stale_timeout = 30.0
    agent._stream_diag = {}
    agent._stream_writer_lock = threading.Lock()
    agent._stream_writer_token = None
    agent._active_request_abort = None
    agent._current_api_request_id = None
    agent._fallback_index = 0
    agent.is_subagent = False
    agent._client_lock = threading.RLock()
    agent._touch_activity = lambda *_a, **_kw: None
    agent._capture_rate_limits = lambda *_a, **_kw: None
    agent._capture_credits = lambda *_a, **_kw: None
    agent._check_openrouter_cache_status = lambda *_a, **_kw: None
    agent._stream_diag_init = lambda: {}
    agent._stream_diag_capture_response = lambda *_a, **_kw: None
    agent._fire_reasoning_delta = lambda *_a, **_kw: None
    agent._fire_stream_delta = lambda *_a, **_kw: None
    agent._fire_tool_gen_started = lambda *_a, **_kw: None
    agent._record_streamed_assistant_text = lambda *_a, **_kw: None
    agent._release_request_openai_client = lambda *_a, **_kw: None
    agent._abort_request_openai_client = lambda *_a, **_kw: None
    agent.verbose_logging = False
    agent.reasoning_callback = None
    agent.save_trajectories = False
    agent._extract_reasoning = lambda msg: (
        getattr(msg, "reasoning_content", None) or getattr(msg, "reasoning", None)
    )
    return agent


def test_call_chat_completions_streaming_preserves_reasoning_details_and_model_extra():
    agent = _make_stream_agent()

    chunk1 = SimpleNamespace(
        model="google/gemini-2.5-pro",
        usage=None,
        choices=[
            SimpleNamespace(
                finish_reason=None,
                delta=SimpleNamespace(
                    content=None,
                    reasoning_content="thinking...",
                    tool_calls=None,
                    reasoning_details=[
                        {"type": "reasoning.text", "index": 0, "format": "google-gemini-v1", "text": "Part A "}
                    ],
                ),
            )
        ],
    )
    # Chunk 2 carries reasoning_details only inside model_extra (Pydantic SDK shape)
    chunk2 = SimpleNamespace(
        model="google/gemini-2.5-pro",
        usage=None,
        choices=[
            SimpleNamespace(
                finish_reason=None,
                delta=SimpleNamespace(
                    content="Answer",
                    tool_calls=None,
                    model_extra={
                        "reasoning_details": [
                            {"type": "reasoning.text", "index": 0, "format": "google-gemini-v1", "text": "Part B"},
                            {
                                "type": "reasoning.encrypted",
                                "id": "call_1",
                                "index": 0,
                                "format": "google-gemini-v1",
                                "data": "GEMINI_THOUGHT_SIG_XYZ",
                            },
                        ]
                    },
                ),
            )
        ],
    )
    chunk3 = SimpleNamespace(
        model="google/gemini-2.5-pro",
        usage=None,
        choices=[
            SimpleNamespace(
                finish_reason="stop",
                delta=SimpleNamespace(
                    content=None,
                    tool_calls=None,
                    reasoning_details=[
                        {
                            "type": "reasoning.encrypted",
                            "id": "call_1",
                            "index": 0,
                            "format": "google-gemini-v1",
                            "data": "GEMINI_THOUGHT_SIG_XYZ",
                        }
                    ],
                ),
            )
        ],
    )

    class FakeStream:
        def __iter__(self):
            return iter([chunk1, chunk2, chunk3])

        def close(self):
            pass

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=lambda **_kw: FakeStream())
        )
    )
    agent._create_request_openai_client = lambda **_kw: fake_client

    resp = interruptible_streaming_api_call(agent, {"model": "google/gemini-2.5-pro", "messages": []})
    msg = resp.choices[0].message
    assert msg.content == "Answer"
    assert hasattr(msg, "reasoning_details")
    assert msg.reasoning_details == [
        {"type": "reasoning.text", "index": 0, "format": "google-gemini-v1", "text": "Part A Part B"},
        {
            "type": "reasoning.encrypted",
            "id": "call_1",
            "index": 0,
            "format": "google-gemini-v1",
            "data": "GEMINI_THOUGHT_SIG_XYZ",
        },
    ]

    built = build_assistant_message(agent, msg, "stop")
    assert built["reasoning_details"] == msg.reasoning_details


def test_call_chat_completions_streaming_omits_reasoning_details_when_absent():
    """Official Google/OpenAI streams without reasoning_details must not gain an empty attribute."""
    agent = _make_stream_agent(provider="gemini", base_url="https://generativelanguage.googleapis.com/v1beta/openai/")
    chunk = SimpleNamespace(
        model="gemini-2.5-pro",
        usage=None,
        choices=[
            SimpleNamespace(
                finish_reason="stop",
                delta=SimpleNamespace(content="Hello", tool_calls=None),
            )
        ],
    )

    class FakeStream:
        def __iter__(self):
            return iter([chunk])

        def close(self):
            pass

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=lambda **_kw: FakeStream())
        )
    )
    agent._create_request_openai_client = lambda **_kw: fake_client

    resp = interruptible_streaming_api_call(agent, {"model": "gemini-2.5-pro", "messages": []})
    msg = resp.choices[0].message
    assert msg.content == "Hello"
    assert getattr(msg, "reasoning_details", None) is None


def test_chat_completions_transport_reads_reasoning_details_from_model_extra():
    transport = ChatCompletionsTransport.__new__(ChatCompletionsTransport)
    fake_msg = SimpleNamespace(
        content="hi",
        tool_calls=None,
        model_extra={
            "reasoning_details": [
                {"type": "reasoning.encrypted", "format": "google-gemini-v1", "data": "SIG"}
            ]
        },
    )
    fake_resp = SimpleNamespace(
        choices=[SimpleNamespace(message=fake_msg, finish_reason="stop")],
        usage=None,
    )
    norm = transport.normalize_response(fake_resp)
    assert norm.provider_data is not None
    assert norm.provider_data["reasoning_details"] == fake_msg.model_extra["reasoning_details"]


# ---------------------------------------------------------------------------
# 2. P1 — verify_on_stop strips nudge without leaving assistant -> assistant
# ---------------------------------------------------------------------------


def test_drop_verification_scaffolding_collapses_superseded_candidate_before_tool_calls():
    messages = [
        {"role": "user", "content": "edit foo.py"},
        {"role": "assistant", "content": "All done!", "finish_reason": "verification_required"},
        {"role": "user", "content": "[System: verify]", "_verification_stop_synthetic": True},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "terminal", "arguments": "{}"}}],
        },
        {"role": "tool", "tool_call_id": "c1", "content": "ok"},
        {"role": "assistant", "content": "Verified and done!", "finish_reason": "stop"},
    ]
    changed = _drop_verification_continuation_scaffolding(messages)
    assert changed is True
    assert [m["role"] for m in messages] == ["user", "assistant", "tool", "assistant"]
    assert messages[1]["tool_calls"][0]["id"] == "c1"
    assert repair_message_sequence(None, list(messages)) == 0


def test_drop_verification_scaffolding_keeps_lone_trailing_candidate():
    messages = [
        {"role": "user", "content": "edit foo.py"},
        {"role": "assistant", "content": "Composed report", "finish_reason": "verification_required"},
        {"role": "user", "content": "[System: verify]", "_verification_stop_synthetic": True},
    ]
    changed = _drop_verification_continuation_scaffolding(messages)
    assert changed is True
    assert [m["role"] for m in messages] == ["user", "assistant"]
    assert messages[1]["content"] == "Composed report"
    assert repair_message_sequence(None, list(messages)) == 0


def test_verify_on_stop_followup_produces_zero_alternation_violations(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / ".hermes"))
    monkeypatch.setenv("HERMES_VERIFY_ON_STOP", "1")
    with (
        patch("run_agent.get_tool_definitions", return_value=[]),
        patch("run_agent.check_toolset_requirements", return_value={}),
        patch("run_agent.OpenAI"),
    ):
        agent = AIAgent(
            session_id="verify-alt-test",
            api_key="test-key",
            base_url="https://example.invalid/v1",
            provider="openai-compat",
            model="test/model",
            max_iterations=3,
            quiet_mode=True,
            skip_context_files=True,
            skip_memory=True,
        )
    agent._cached_system_prompt = "stable"
    agent._session_db = None
    agent._session_json_enabled = False
    agent.save_trajectories = False
    agent.compression_enabled = False
    agent._cleanup_task_resources = lambda *_a, **_kw: None
    agent._save_trajectory = lambda *_a, **_kw: None

    responses = iter([
        SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="premature", tool_calls=None), finish_reason="stop")],
            model="test/model",
            usage=None,
        ),
        SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="verified", tool_calls=None), finish_reason="stop")],
            model="test/model",
            usage=None,
        ),
    ])
    agent._interruptible_api_call = lambda _kw: next(responses)

    with (
        patch("agent.verification_stop.build_verify_on_stop_nudge", side_effect=["verify it", None]),
        patch("hermes_cli.plugins.invoke_hook", return_value=[]),
    ):
        result = agent.run_conversation("fix bug")

    assert result["final_response"] == "verified"
    assert [m["role"] for m in result["messages"]] == ["user", "assistant"]
    assert repair_message_sequence(None, list(result["messages"])) == 0


# ---------------------------------------------------------------------------
# 3. P1 — repair_message_sequence Pass 2 merges multimodal consecutive users
# ---------------------------------------------------------------------------


def test_repair_pass2_merges_multimodal_user_messages_and_preserves_media_verbatim():
    google_media_part = {"inline_data": {"mime_type": "image/png", "data": "iVBORw0KGgo="}}
    image_url_part = {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAA"}}
    messages = [
        {"role": "user", "content": "Look at this:", "api_content": "stale-sidecar"},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "Caption"},
                image_url_part,
            ],
        },
        {
            "role": "user",
            "content": [
                google_media_part,
                {"type": "text", "text": "And compare."},
            ],
        },
        {"role": "user", "content": "Final question"},
    ]

    repairs = repair_message_sequence(None, messages)
    assert repairs == 3
    assert len(messages) == 1
    assert messages[0]["role"] == "user"
    assert "api_content" not in messages[0]
    parts = messages[0]["content"]
    assert isinstance(parts, list)
    assert parts[0] == {"type": "text", "text": "Look at this:\n\nCaption"}
    assert parts[1] is image_url_part
    assert parts[2] is google_media_part
    assert parts[3] == {"type": "text", "text": "And compare.\n\nFinal question"}


# ---------------------------------------------------------------------------
# 4. P1 — /steer and enforce_turn_budget sync persisted tool rows to state.db
# ---------------------------------------------------------------------------


def test_session_db_update_tool_message_content_and_steer_sync(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("s-steer-sync", source="cli", model="test-model")
        db.append_message("s-steer-sync", role="tool", content="original output", tool_call_id="call_42", tool_name="terminal")

        agent = AIAgent.__new__(AIAgent)
        agent._session_db = db
        agent.session_id = "s-steer-sync"
        agent._persist_disabled = False
        agent._pending_steer = "please focus on tests"
        agent._pending_steer_lock = threading.Lock()

        messages = [
            {
                "role": "tool",
                "tool_call_id": "call_42",
                "content": "original output",
                "_db_persisted": True,
            }
        ]
        apply_pending_steer_to_tool_results(agent, messages, 1)

        assert "please focus on tests" in messages[0]["content"]
        loaded = db.get_messages("s-steer-sync")
        assert len(loaded) == 1
        assert loaded[0]["content"] == messages[0]["content"]

        # Multimodal tool content update also round-trips cleanly
        multimodal_content = [{"type": "text", "text": "updated text"}]
        assert db.update_tool_message_content("s-steer-sync", "call_42", multimodal_content) is True
        loaded2 = db.get_messages("s-steer-sync")
        assert loaded2[0]["content"] == multimodal_content
    finally:
        db.close()


def test_enforce_turn_budget_syncs_truncated_persisted_tool_message(tmp_path, monkeypatch):
    from agent.tool_executor import execute_tool_calls_sequential
    from tools.tool_result_storage import BudgetConfig

    monkeypatch.setenv("HERMES_HOME", str(tmp_path / ".hermes"))
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("s-budget-sync", source="cli", model="test-model")
        big_output = "A" * 5000

        with (
            patch("run_agent.get_tool_definitions", return_value=[]),
            patch("run_agent.check_toolset_requirements", return_value={}),
            patch("run_agent.OpenAI"),
        ):
            agent = AIAgent(
                session_id="s-budget-sync",
                api_key="test-key",
                base_url="https://example.invalid/v1",
                provider="openai-compat",
                model="test-model",
                quiet_mode=True,
                skip_context_files=True,
                skip_memory=True,
            )
        agent._session_db = db
        agent._session_db_created = True
        agent._persist_disabled = False
        agent.valid_tool_names = ["read_file"]
        agent.tool_budget = BudgetConfig(turn_budget=500)
        agent._flush_messages_to_session_db = lambda msgs, _hist=None: _flush_tool_rows(db, "s-budget-sync", msgs)

        tc = SimpleNamespace(
            id="call_big_1",
            function=SimpleNamespace(name="read_file", arguments=json.dumps({"path": "x.txt"})),
        )
        assistant_msg = SimpleNamespace(tool_calls=[tc])
        messages = [
            {"role": "user", "content": "read x"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "call_big_1", "type": "function", "function": {"name": "read_file", "arguments": '{"path":"x.txt"}'}}]},
        ]

        with (
            patch("run_agent.handle_function_call", return_value=big_output),
            patch("agent.tool_executor.get_active_env", return_value=None),
            patch("agent.tool_executor._budget_for_agent", return_value=agent.tool_budget),
            patch("hermes_cli.plugins.invoke_hook", return_value=[]),
        ):
            execute_tool_calls_sequential(agent, assistant_msg, messages, "task-1", api_call_count=1)

        tool_msg = messages[-1]
        assert tool_msg["role"] == "tool"
        assert tool_msg["content"] != big_output
        assert len(tool_msg["content"]) < len(big_output)

        rows = db.get_messages("s-budget-sync")
        assert len(rows) == 1
        assert rows[0]["content"] == tool_msg["content"]
    finally:
        db.close()


def _flush_tool_rows(db: SessionDB, session_id: str, messages: list):
    for m in messages:
        if isinstance(m, dict) and m.get("role") == "tool" and not m.get("_db_persisted"):
            db.append_message(
                session_id,
                role="tool",
                content=m.get("content"),
                tool_call_id=m.get("tool_call_id"),
                tool_name=m.get("name"),
            )
            m["_db_persisted"] = True


# ---------------------------------------------------------------------------
# 5. P1 — agent.redirect() accepted during 429/5xx retry backoff sleeps
# ---------------------------------------------------------------------------


def test_redirect_accepted_during_retry_backoff_event():
    agent = AIAgent.__new__(AIAgent)
    agent._executing_tools = False
    agent._model_request_active = threading.Event()
    agent._retry_backoff_active = threading.Event()
    agent._pending_redirect = None
    agent._pending_redirect_lock = threading.Lock()
    agent._interrupt_requested = False
    agent._interrupt_message = None
    agent._execution_thread_id = None
    agent._interrupt_thread_signal_pending = False
    agent._active_request_abort = None
    agent.api_mode = "chat_completions"

    # Neither active -> rejected
    assert agent.redirect("new plan") is False

    # During backoff sleep -> accepted even though model request event is clear
    agent._retry_backoff_active.set()
    assert agent.redirect("new plan") is True
    assert agent._pending_redirect == "new plan"
    assert agent._interrupt_requested is True

    agent._retry_backoff_active.clear()


def test_redirect_wakes_429_retry_backoff_loop_immediately(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / ".hermes"))
    with (
        patch("run_agent.get_tool_definitions", return_value=[]),
        patch("run_agent.check_toolset_requirements", return_value={}),
        patch("run_agent.OpenAI"),
    ):
        agent = AIAgent(
            session_id="redirect-backoff-test",
            api_key="test-key",
            base_url="https://example.invalid/v1",
            provider="openai-compat",
            model="test/model",
            max_iterations=3,
            quiet_mode=True,
            skip_context_files=True,
            skip_memory=True,
        )
    agent._cached_system_prompt = "stable"
    agent._session_db = None
    agent._session_json_enabled = False
    agent.save_trajectories = False
    agent.compression_enabled = False
    agent._cleanup_task_resources = lambda *_a, **_kw: None
    agent._save_trajectory = lambda *_a, **_kw: None

    calls = []
    redirect_result = {}

    def fake_api_call(api_kwargs):
        calls.append(list(api_kwargs.get("messages", [])))
        if len(calls) == 1:
            err = RuntimeError("503 Service Unavailable: temporarily overloaded")
            err.status_code = 503
            raise err
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="redirected ok", tool_calls=None), finish_reason="stop")],
            model="test/model",
            usage=None,
        )

    agent._interruptible_api_call = fake_api_call

    def trigger_redirect_on_backoff():
        assert agent._retry_backoff_active.wait(timeout=5.0), "backoff never became active"
        redirect_result["accepted"] = agent.redirect("actually do B instead")

    t = threading.Thread(target=trigger_redirect_on_backoff, daemon=True)
    t.start()

    start = time.monotonic()
    with (
        patch("agent.conversation_loop.jittered_backoff", return_value=30.0),
        patch("hermes_cli.plugins.invoke_hook", return_value=[]),
    ):
        result = agent.run_conversation("do A")
    elapsed = time.monotonic() - start
    t.join(timeout=2.0)

    assert redirect_result.get("accepted") is True
    assert not agent._retry_backoff_active.is_set()
    assert elapsed < 10.0, f"Backoff should have woken immediately on redirect, took {elapsed:.1f}s"
    assert result["final_response"] == "redirected ok"
    assert len(calls) == 2
    assert any("actually do B instead" in str(m.get("content", "")) for m in calls[1])


# ---------------------------------------------------------------------------
# 7a. P1 — turn_finalizer persists model inside last_turn_metrics
# ---------------------------------------------------------------------------


def test_turn_finalizer_includes_model_in_persisted_last_turn_metrics(tmp_path, monkeypatch):
    monkeypatch.setattr("hermes_cli.plugins.invoke_hook", lambda *_a, **_kw: [])
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("s-metrics-model", source="desktop", model="google/gemini-2.5-pro")
        agent = SimpleNamespace(
            max_iterations=10,
            iteration_budget=SimpleNamespace(remaining=9, used=1, max_total=10),
            quiet_mode=True,
            model="google/gemini-2.5-pro",
            provider="gemini",
            base_url="",
            session_id="s-metrics-model",
            _session_db=db,
            _last_completed_turn_metrics={"prompt_tokens": 1000, "cache_hit_percent": 50, "tps": 42.0},
            context_compressor=SimpleNamespace(last_prompt_tokens=1000),
            session_input_tokens=1000,
            session_output_tokens=100,
            session_cache_read_tokens=500,
            session_cache_write_tokens=0,
            session_reasoning_tokens=0,
            session_prompt_tokens=1000,
            session_completion_tokens=100,
            session_total_tokens=1100,
            session_estimated_cost_usd=0.01,
            session_cost_status="estimated",
            session_cost_source="catalog",
            _tool_guardrail_halt_decision=None,
            _interrupt_message=None,
            _response_was_previewed=True,
            _skill_nudge_interval=0,
            _iters_since_skill=0,
            valid_tool_names=[],
            _handle_max_iterations=lambda *_a, **_kw: "",
            _emit_status=lambda *_a, **_kw: None,
            _safe_print=lambda *_a, **_kw: None,
            _save_trajectory=lambda *_a, **_kw: None,
            _cleanup_task_resources=lambda *_a, **_kw: None,
            _drop_trailing_empty_response_scaffolding=lambda _m: None,
            _persist_session=lambda *_a, **_kw: None,
            _apply_persist_user_message_override=lambda _m: None,
            _file_mutation_verifier_enabled=lambda: False,
            _turn_completion_explainer_enabled=lambda: False,
            _drain_pending_steer=lambda: None,
            clear_interrupt=lambda: None,
            _sync_external_memory_for_turn=lambda **_kw: None,
        )
        finalize_turn(
            agent,
            final_response="done",
            api_call_count=1,
            interrupted=False,
            failed=False,
            messages=[{"role": "user", "content": "hi"}, {"role": "assistant", "content": "done"}],
            conversation_history=[],
            effective_task_id="t1",
            turn_id="turn1",
            user_message="hi",
            original_user_message="hi",
            _should_review_memory=False,
            _turn_exit_reason="text_response",
        )
        row = db.get_session("s-metrics-model")
        mc = json.loads(row["model_config"])
        assert mc["last_turn_metrics"]["model"] == "google/gemini-2.5-pro"
        assert mc["last_turn_metrics"]["tps"] == 42.0
    finally:
        db.close()
