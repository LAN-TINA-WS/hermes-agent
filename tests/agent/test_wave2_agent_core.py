"""Wave 2 Agent Core, Streaming, Error Classification, Provider & Perf regression tests.

Covers all verified findings from board post #211 (#1–#14 except #12b owned by
fix-rewind-core) plus production-log-proven #207 A-01 and A-05.
"""

from __future__ import annotations

import contextvars
import gc
import io
import json
import subprocess
import sys
import threading
import time
import tomllib
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import httpx
import pytest


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_stream_chunk(content=None, tool_calls=None, finish_reason=None):
    delta = SimpleNamespace(
        content=content,
        tool_calls=tool_calls,
        reasoning_content=None,
        reasoning=None,
    )
    choice = SimpleNamespace(index=0, delta=delta, finish_reason=finish_reason)
    return SimpleNamespace(choices=[choice], model="test/model", usage=None)


def _make_tool_call_delta(index=0, tc_id=None, name=None, arguments=None):
    func = SimpleNamespace(name=name, arguments=arguments)
    return SimpleNamespace(index=index, id=tc_id, function=func)


def _make_streaming_agent(api_mode: str = "chat_completions"):
    from run_agent import AIAgent

    agent = AIAgent(
        api_key="test-key",
        base_url="https://example.com/v1",
        model="test/model",
        quiet_mode=True,
        skip_context_files=True,
        skip_memory=True,
    )
    agent.api_mode = api_mode
    agent._interrupt_requested = False
    return agent


class _FakeAPIError(Exception):
    def __init__(self, message: str, *, status_code=None, body=None):
        super().__init__(message)
        self.status_code = status_code
        self.body = body


# ---------------------------------------------------------------------------
# #1 (P0): Streaming Tool-Call Truncation Bypass + LIFO String-Aware Repair
# ---------------------------------------------------------------------------

class TestP0StreamingToolCallTruncationAndRepair:
    def test_repair_closes_nested_structures_in_lifo_order_and_ignores_strings(self):
        from agent.message_sanitization import _repair_tool_call_arguments

        # Nested array inside object: must close ] BEFORE }
        repaired_nested = _repair_tool_call_arguments('{"a": [1, 2', "test_tool")
        assert json.loads(repaired_nested) == {"a": [1, 2]}

        # Braces/brackets inside quoted strings must not confuse nesting counts
        raw_with_string_braces = '{"code": "if (x) { arr[0", "items": [1, 2'
        repaired_str = _repair_tool_call_arguments(raw_with_string_braces, "write_file")
        assert json.loads(repaired_str) == {"code": "if (x) { arr[0", "items": [1, 2]}

        # Excess closing brace with opening brace inside string literal
        repaired_excess = _repair_tool_call_arguments('{"code": "{"}}', "write_file")
        assert json.loads(repaired_excess) == {"code": "{"}

        # Comma+brace inside quoted string must not be stripped
        repaired_comma_in_str = _repair_tool_call_arguments(
            '{"code": "a,}", "b": 1', "write_file"
        )
        assert json.loads(repaired_comma_in_str) == {"code": "a,}", "b": 1}

    @patch("run_agent.AIAgent._create_request_openai_client")
    @patch("run_agent.AIAgent._close_request_openai_client")
    def test_length_truncated_tool_args_never_repaired(
        self, _mock_close, mock_create, monkeypatch
    ):
        """finish_reason='length' with cut-off JSON must NOT have '}' appended."""
        truncated_args = '{"path": "config.py", "content": "partial"'

        def _stream():
            yield _make_stream_chunk(tool_calls=[
                _make_tool_call_delta(index=0, tc_id="call_1", name="write_file"),
            ])
            yield _make_stream_chunk(tool_calls=[
                _make_tool_call_delta(index=0, arguments=truncated_args),
            ])
            yield _make_stream_chunk(finish_reason="length")

        mock_client = MagicMock()
        mock_client.chat.completions.create.side_effect = lambda *a, **kw: _stream()
        mock_create.return_value = mock_client

        agent = _make_streaming_agent()
        monkeypatch.setenv("HERMES_STREAM_RETRIES", "0")
        resp = agent._interruptible_streaming_api_call({})

        assert resp.choices[0].finish_reason == "length"
        raw_args = resp.choices[0].message.tool_calls[0].function.arguments
        assert raw_args == truncated_args
        with pytest.raises(json.JSONDecodeError):
            json.loads(raw_args)

    @patch("run_agent.AIAgent._create_request_openai_client")
    @patch("run_agent.AIAgent._close_request_openai_client")
    def test_no_finish_reason_truncated_tool_args_routes_to_partial_stub(
        self, _mock_close, mock_create, monkeypatch
    ):
        """finish_reason=None with cut-off tool args must NOT repair or execute."""
        from hermes_constants import FINISH_REASON_LENGTH, PARTIAL_STREAM_STUB_ID

        def _stream():
            yield _make_stream_chunk(tool_calls=[
                _make_tool_call_delta(index=0, tc_id="call_rm", name="terminal"),
            ])
            yield _make_stream_chunk(tool_calls=[
                _make_tool_call_delta(index=0, arguments='{"command": "rm -rf build"'),
            ])
            # Stream drops cleanly with no finish_reason

        mock_client = MagicMock()
        mock_client.chat.completions.create.side_effect = lambda *a, **kw: _stream()
        mock_create.return_value = mock_client

        agent = _make_streaming_agent()
        monkeypatch.setenv("HERMES_STREAM_RETRIES", "0")
        resp = agent._interruptible_streaming_api_call({})

        assert resp.id == PARTIAL_STREAM_STUB_ID
        assert resp.choices[0].finish_reason == FINISH_REASON_LENGTH
        assert resp.choices[0].message.tool_calls is None
        assert getattr(resp, "_dropped_tool_names", None) == ["terminal"]

    @patch("run_agent.AIAgent._create_request_openai_client")
    @patch("run_agent.AIAgent._close_request_openai_client")
    def test_no_finish_reason_after_complete_tool1_routes_to_partial_stub(
        self, _mock_close, mock_create, monkeypatch
    ):
        """Stream drop with finish_reason=None after valid tool 1 must not stamp 'stop'."""
        from hermes_constants import FINISH_REASON_LENGTH, PARTIAL_STREAM_STUB_ID

        def _stream():
            yield _make_stream_chunk(tool_calls=[
                _make_tool_call_delta(
                    index=0, tc_id="call_1", name="write_file",
                    arguments='{"path": "a.txt", "content": "ok"}',
                ),
            ])
            # Stream ends with finish_reason=None (dropped mid multi-tool batch)

        mock_client = MagicMock()
        mock_client.chat.completions.create.side_effect = lambda *a, **kw: _stream()
        mock_create.return_value = mock_client

        agent = _make_streaming_agent()
        monkeypatch.setenv("HERMES_STREAM_RETRIES", "0")
        resp = agent._interruptible_streaming_api_call({})

        assert resp.id == PARTIAL_STREAM_STUB_ID
        assert resp.choices[0].finish_reason == FINISH_REASON_LENGTH
        assert resp.choices[0].message.tool_calls is None
        assert getattr(resp, "_dropped_tool_names", None) == ["write_file"]

    @patch("run_agent.AIAgent._create_request_openai_client")
    @patch("run_agent.AIAgent._close_request_openai_client")
    def test_normal_finish_reason_still_repairs_malformed_args(
        self, _mock_close, mock_create, monkeypatch
    ):
        def _stream():
            yield _make_stream_chunk(tool_calls=[
                _make_tool_call_delta(
                    index=0, tc_id="call_ok", name="search",
                    arguments='{"items": [1, 2',
                ),
            ])
            yield _make_stream_chunk(finish_reason="tool_calls")

        mock_client = MagicMock()
        mock_client.chat.completions.create.side_effect = lambda *a, **kw: _stream()
        mock_create.return_value = mock_client

        agent = _make_streaming_agent()
        monkeypatch.setenv("HERMES_STREAM_RETRIES", "0")
        resp = agent._interruptible_streaming_api_call({})

        assert resp.choices[0].finish_reason == "tool_calls"
        parsed = json.loads(resp.choices[0].message.tool_calls[0].function.arguments)
        assert parsed == {"items": [1, 2]}


# ---------------------------------------------------------------------------
# #2 (P1): StreamingContextScrubber Unicode Safety + flush() Boundary Reset
# ---------------------------------------------------------------------------

class TestStreamingContextScrubberFixes:
    def test_turkish_dotted_i_does_not_leak_or_truncate(self):
        from agent.memory_manager import StreamingContextScrubber

        s1 = StreamingContextScrubber()
        out1 = s1.feed("İ\n<memory-context>\nSECRET_MEM\n</memory-context>\nHello") + s1.flush()
        assert "SECRET_MEM" not in out1
        assert "<memory-context>" not in out1
        assert out1 == "İ\n\nHello"

        s2 = StreamingContextScrubber()
        out2 = s2.feed("<memory-context>\nİİİİ\n</memory-context>\nHelloWorld") + s2.flush()
        assert "İ" not in out2
        assert out2 == "\nHelloWorld"

    def test_flush_resets_block_boundary_for_next_stream(self):
        from agent.memory_manager import StreamingContextScrubber

        scrubber = StreamingContextScrubber()
        # Stream 1 ends mid-line (no trailing newline)
        first = scrubber.feed("Hello") + scrubber.flush()
        assert first == "Hello"
        # Stream 2 opens at byte 0 with <memory-context>
        second = (
            scrubber.feed("<memory-context>\nSECRET_NEXT\n</memory-context>\nVisible")
            + scrubber.flush()
        )
        assert "SECRET_NEXT" not in second
        assert "<memory-context>" not in second
        assert second == "\nVisible"


# ---------------------------------------------------------------------------
# #3 (P1): _MSG_TOKENS_CACHE RAM Leak + image_cost + Thread Safety
# ---------------------------------------------------------------------------

class TestMsgTokensCacheFixes:
    def test_large_base64_and_large_text_not_pinned_in_cache(self):
        import agent.model_metadata as mm

        mm._MSG_TOKENS_CACHE.clear()
        big_b64 = "data:image/png;base64," + ("A" * 500_000)
        big_txt = "B" * 20_000
        b64_id = id(big_b64)
        txt_id = id(big_txt)

        img_msg = {
            "role": "user",
            "content": [
                {"type": "text", "text": "describe"},
                {"type": "image_url", "image_url": {"url": big_b64}},
            ],
        }
        txt_msg = {"role": "tool", "content": big_txt}

        assert mm.estimate_messages_tokens_rough([img_msg, txt_msg]) > 1500

        # Ensure neither large string is referenced in any cache pins list
        for pins, _toks in mm._MSG_TOKENS_CACHE.values():
            for p in pins:
                assert id(p) != b64_id
                assert id(p) != txt_id
                assert len(p) <= mm._MSG_TOKENS_MAX_PIN_LEN
                assert not p.startswith("data:")

        del img_msg, txt_msg, big_b64, big_txt
        gc.collect()
        # No retained huge string inside _MSG_TOKENS_CACHE
        total_pinned = sum(
            len(s) for pins, _ in mm._MSG_TOKENS_CACHE.values() for s in pins
        )
        assert total_pinned < 4096

    def test_image_cost_not_stale_across_calls(self):
        import agent.model_metadata as mm

        mm._MSG_TOKENS_CACHE.clear()
        msg = {
            "role": "user",
            "content": [
                {"type": "text", "text": "look"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
            ],
        }
        t1 = mm._estimate_message_tokens_cached(msg, 1000)
        t2 = mm._estimate_message_tokens_cached(msg, 5000)
        assert t2 - t1 == 4000

    def test_concurrent_eviction_respects_max_cap(self):
        import agent.model_metadata as mm

        mm._MSG_TOKENS_CACHE.clear()
        orig_max = mm._MSG_TOKENS_CACHE_MAX
        mm._MSG_TOKENS_CACHE_MAX = 128
        errors = []
        try:
            def _worker(tid: int):
                try:
                    for i in range(100):
                        mm._estimate_message_tokens_cached(
                            {"role": "user", "content": f"t{tid}-m{i}"}, 1500
                        )
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=_worker, args=(t,)) for t in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            assert not errors
            assert len(mm._MSG_TOKENS_CACHE) <= 128
        finally:
            mm._MSG_TOKENS_CACHE_MAX = orig_max
            mm._MSG_TOKENS_CACHE.clear()


# ---------------------------------------------------------------------------
# #4 (P1) + #207 A-01: Error Classification (451, 429 Billing, OpenRouter raw)
# ---------------------------------------------------------------------------

class TestErrorClassifierFixes:
    def test_http_451_and_censorship_blocked(self):
        from agent.error_classifier import FailoverReason, classify_api_error

        err_stepfun = _FakeAPIError(
            "Error code: 451",
            status_code=451,
            body={
                "type": "censorship_blocked",
                "message": "The content you provided or machine outputted is blocked.",
            },
        )
        cls1 = classify_api_error(err_stepfun, provider="stepfun", model="step-5")
        assert cls1.reason == FailoverReason.content_policy_blocked
        assert cls1.retryable is False
        assert cls1.should_fallback is True

        # Bare 451 without censorship_blocked text
        err_451 = _FakeAPIError("Unavailable For Legal Reasons", status_code=451)
        cls2 = classify_api_error(err_451, provider="custom", model="m")
        assert cls2.reason == FailoverReason.content_policy_blocked
        assert cls2.retryable is False
        assert cls2.should_fallback is True

        # censorship_blocked on non-451 status
        err_body_only = _FakeAPIError(
            "Request failed",
            status_code=400,
            body={"type": "censorship_blocked", "message": "blocked"},
        )
        cls3 = classify_api_error(err_body_only, provider="stepfun", model="step-5")
        assert cls3.reason == FailoverReason.content_policy_blocked
        assert cls3.retryable is False
        assert cls3.should_fallback is True

    def test_http_429_billing_and_zero_quota_classify_as_billing(self):
        from agent.error_classifier import FailoverReason, classify_api_error

        err_openai = _FakeAPIError(
            "You exceeded your current quota, please check your plan and billing details.",
            status_code=429,
            body={
                "error": {
                    "message": "You exceeded your current quota",
                    "type": "insufficient_quota",
                    "code": "insufficient_quota",
                }
            },
        )
        cls1 = classify_api_error(err_openai, provider="openai", model="gpt-5")
        assert cls1.reason == FailoverReason.billing
        assert cls1.retryable is False
        assert cls1.should_rotate_credential is True
        assert cls1.should_fallback is True

        err_gemini = _FakeAPIError(
            "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0",
            status_code=429,
        )
        cls2 = classify_api_error(err_gemini, provider="gemini", model="gemini-2.5-pro")
        assert cls2.reason == FailoverReason.billing
        assert cls2.retryable is False
        assert cls2.should_fallback is True

    def test_openrouter_metadata_raw_array_flat_and_plain_text(self):
        from agent.error_classifier import (
            FailoverReason,
            _extract_openrouter_upstream_error,
            classify_api_error,
        )

        # JSON array (Gemini/Vertex via OpenRouter)
        raw_array = json.dumps([
            {
                "error": {
                    "code": 400,
                    "message": "Request payload size exceeds the limit: 20971520 bytes.",
                    "status": "INVALID_ARGUMENT",
                }
            }
        ])
        err = _FakeAPIError(
            "Error code: 400",
            status_code=400,
            body={
                "error": {
                    "message": "Provider returned error",
                    "code": 400,
                    "metadata": {"raw": raw_array, "provider_name": "Google"},
                }
            },
        )
        cls = classify_api_error(err, provider="openrouter", model="google/gemini-2.5-pro")
        assert cls.reason == FailoverReason.payload_too_large

        # Flat dict and plain text
        assert _extract_openrouter_upstream_error('{"message": "flat err"}') == "flat err"
        assert _extract_openrouter_upstream_error('{"error": "string err"}') == "string err"
        assert _extract_openrouter_upstream_error("plain upstream failure") == "plain upstream failure"


# ---------------------------------------------------------------------------
# #5 (P1): Anthropic Streaming Mid-Tool Recovery & Watchdog Cancel Guard
# ---------------------------------------------------------------------------

class TestAnthropicStreamingRecoveryAndCancelGuard:
    @patch("run_agent.AIAgent._create_request_anthropic_client")
    @patch("run_agent.AIAgent._close_request_anthropic_client")
    def test_anthropic_mid_tool_drop_silently_retries_after_preamble(
        self, _mock_close, mock_create, monkeypatch
    ):
        attempts = {"n": 0}
        final_msg = SimpleNamespace(
            id="msg_ok",
            content=[SimpleNamespace(type="text", text="done")],
            stop_reason="end_turn",
            usage=None,
        )

        class _FakeAnthropicStream:
            def __init__(self, fail: bool):
                self._fail = fail
                self.response = None

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def __iter__(self):
                yield SimpleNamespace(
                    type="content_block_delta",
                    delta=SimpleNamespace(type="text_delta", text="Let me edit "),
                )
                yield SimpleNamespace(
                    type="content_block_start",
                    content_block=SimpleNamespace(type="tool_use", name="write_file"),
                )
                if self._fail:
                    raise httpx.ReadError("TLS EOF mid-tool")

            def get_final_message(self):
                return final_msg

        def _make_client(**_kw):
            attempts["n"] += 1
            fail = attempts["n"] == 1
            client = MagicMock()
            client.messages.stream.side_effect = lambda **kw: _FakeAnthropicStream(fail)
            return client

        mock_create.side_effect = _make_client
        agent = _make_streaming_agent(api_mode="anthropic_messages")
        monkeypatch.setenv("HERMES_STREAM_RETRIES", "1")
        resp = agent._interruptible_streaming_api_call({"model": "claude-sonnet-4"})

        assert attempts["n"] == 2
        assert resp is final_msg

    @patch("run_agent.AIAgent._create_request_anthropic_client")
    @patch("run_agent.AIAgent._close_request_anthropic_client")
    def test_anthropic_exhausted_mid_tool_drop_populates_partial_tool_names(
        self, _mock_close, mock_create, monkeypatch
    ):
        from hermes_constants import PARTIAL_STREAM_STUB_ID

        class _FailingStream:
            response = None

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def __iter__(self):
                yield SimpleNamespace(
                    type="content_block_delta",
                    delta=SimpleNamespace(type="text_delta", text="Starting "),
                )
                yield SimpleNamespace(
                    type="content_block_start",
                    content_block=SimpleNamespace(type="tool_use", name="terminal"),
                )
                raise httpx.ReadError("dropped")

        client = MagicMock()
        client.messages.stream.side_effect = lambda **kw: _FailingStream()
        mock_create.return_value = client

        agent = _make_streaming_agent(api_mode="anthropic_messages")
        monkeypatch.setenv("HERMES_STREAM_RETRIES", "0")
        resp = agent._interruptible_streaming_api_call({"model": "claude-sonnet-4"})

        assert resp.id == PARTIAL_STREAM_STUB_ID
        assert getattr(resp, "_dropped_tool_names", None) == ["terminal"]

    @patch("run_agent.AIAgent._create_request_anthropic_client")
    @patch("run_agent.AIAgent._close_request_anthropic_client")
    def test_anthropic_stale_watchdog_cancel_blocks_get_final_message(
        self, _mock_close, mock_create, monkeypatch
    ):
        """Stale watchdog kill ending on clean EOF must NOT call get_final_message()."""
        final_called = {"yes": False}
        attempts = {"n": 0}
        complete_msg = SimpleNamespace(
            id="msg_attempt2",
            content=[SimpleNamespace(type="text", text="recovered")],
            stop_reason="end_turn",
            usage=None,
        )

        class _StaleThenCleanEOFStream:
            def __init__(self, stale: bool):
                self._stale = stale
                self.response = None
                self._unblock = threading.Event()

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def __iter__(self):
                if self._stale:
                    # Wait until stale watchdog kills the request client,
                    # then exit cleanly with EOF (no exception raised).
                    self._unblock.wait(timeout=3.0)
                    return
                yield SimpleNamespace(
                    type="content_block_delta",
                    delta=SimpleNamespace(type="text_delta", text="recovered"),
                )

            def get_final_message(self):
                if self._stale:
                    final_called["yes"] = True
                    return SimpleNamespace(
                        id="msg_truncated",
                        content=[SimpleNamespace(type="text", text="partial")],
                        stop_reason="end_turn",
                        usage=None,
                    )
                return complete_msg

        stream_holder = {}

        def _make_client(**_kw):
            attempts["n"] += 1
            stale = attempts["n"] == 1
            st = _StaleThenCleanEOFStream(stale)
            if stale:
                stream_holder["stale"] = st
            client = MagicMock()
            client.messages.stream.side_effect = lambda **kw: st
            return client

        def _on_close(_client, **_kw):
            if "stale" in stream_holder:
                stream_holder["stale"]._unblock.set()

        mock_create.side_effect = _make_client
        _mock_close.side_effect = _on_close

        agent = _make_streaming_agent(api_mode="anthropic_messages")
        monkeypatch.setenv("HERMES_STREAM_RETRIES", "1")
        monkeypatch.setenv("HERMES_STREAM_STALE_TIMEOUT", "0.15")
        resp = agent._interruptible_streaming_api_call({"model": "claude-sonnet-4"})

        assert final_called["yes"] is False
        assert attempts["n"] == 2
        assert resp is complete_msg


# ---------------------------------------------------------------------------
# #6 (P1): Post-Tool delta.content Scrubbers & Single-Writer Fence
# ---------------------------------------------------------------------------

class TestPostToolDeltaScrubbing:
    @patch("run_agent.AIAgent._create_request_openai_client")
    @patch("run_agent.AIAgent._close_request_openai_client")
    def test_post_tool_delta_never_hits_raw_stream_delta_callback(
        self, _mock_close, mock_create, monkeypatch
    ):
        raw_deltas: list[str] = []
        reasoning_deltas: list[str] = []

        def _stream():
            yield _make_stream_chunk(tool_calls=[
                _make_tool_call_delta(
                    index=0, tc_id="c1", name="terminal", arguments='{"command":"ls"}'
                ),
            ])
            yield _make_stream_chunk(
                content="<memory-context>\nSECRET\n</memory-context>chatty prose <thi"
            )
            yield _make_stream_chunk(content="nk>deep thought</think>more prose")
            yield _make_stream_chunk(finish_reason="tool_calls")

        mock_client = MagicMock()
        mock_client.chat.completions.create.side_effect = lambda *a, **kw: _stream()
        mock_create.return_value = mock_client

        agent = _make_streaming_agent()
        agent.stream_delta_callback = raw_deltas.append
        agent.reasoning_callback = reasoning_deltas.append
        monkeypatch.setenv("HERMES_STREAM_RETRIES", "0")
        agent._interruptible_streaming_api_call({})

        assert raw_deltas == []
        assert getattr(agent, "_current_streamed_assistant_text", "") == ""
        assert "".join(reasoning_deltas) == "deep thought"


# ---------------------------------------------------------------------------
# #7 (P1): Codex Incomplete Stream & httpx Retry Tuples
# ---------------------------------------------------------------------------

class TestCodexRuntimeFixes:
    def test_codex_partial_text_and_reasoning_only_without_terminal_marked_incomplete(self):
        from agent.codex_runtime import _consume_codex_event_stream

        # Partial text deltas with no output_item.done and no response.completed
        res_text = _consume_codex_event_stream(
            [
                SimpleNamespace(type="response.created"),
                SimpleNamespace(type="response.output_text.delta", delta="Half answer"),
            ],
            model="gpt-5-codex",
        )
        assert res_text.status == "incomplete"
        assert res_text.incomplete_details == {"reason": "stream_ended_without_terminal"}
        assert res_text.output[0].status == "incomplete"

        # Reasoning item only, closed cleanly without response.completed
        reasoning_item = SimpleNamespace(
            type="reasoning",
            status="completed",
            summary=[SimpleNamespace(type="summary_text", text="thinking")],
        )
        res_reasoning = _consume_codex_event_stream(
            [
                SimpleNamespace(type="response.created"),
                SimpleNamespace(type="response.output_item.done", item=reasoning_item),
            ],
            model="gpt-5-codex",
        )
        assert res_reasoning.status == "incomplete"

    @pytest.mark.parametrize(
        "exc_cls",
        [httpx.ReadError, httpx.WriteError, httpx.ConnectTimeout, httpx.PoolTimeout],
    )
    def test_codex_stream_retries_on_extended_httpx_errors(self, exc_cls):
        from agent.codex_runtime import run_codex_stream

        attempts = {"connect": 0, "mid": 0}
        ok_item = SimpleNamespace(
            type="message",
            status="completed",
            content=[SimpleNamespace(type="output_text", text="ok")],
        )

        # Connect-phase failure -> retries and succeeds
        def _connect_create(**_kw):
            attempts["connect"] += 1
            if attempts["connect"] == 1:
                raise exc_cls("connect boom")
            return iter([
                SimpleNamespace(type="response.output_item.done", item=ok_item),
                SimpleNamespace(
                    type="response.completed",
                    response=SimpleNamespace(status="completed"),
                ),
            ])

        agent = _make_streaming_agent(api_mode="codex_responses")
        client1 = SimpleNamespace(responses=SimpleNamespace(create=_connect_create))
        res1 = run_codex_stream(agent, {"model": "gpt-5-codex"}, client=client1)
        assert attempts["connect"] == 2
        assert res1.status == "completed"

        # Mid-iteration failure before any delta -> retries and succeeds
        def _mid_create(**_kw):
            attempts["mid"] += 1
            if attempts["mid"] == 1:
                def _bad_gen():
                    yield SimpleNamespace(type="response.created")
                    raise exc_cls("mid boom")
                return _bad_gen()
            return iter([
                SimpleNamespace(type="response.output_item.done", item=ok_item),
                SimpleNamespace(
                    type="response.completed",
                    response=SimpleNamespace(status="completed"),
                ),
            ])

        client2 = SimpleNamespace(responses=SimpleNamespace(create=_mid_create))
        res2 = run_codex_stream(agent, {"model": "gpt-5-codex"}, client=client2)
        assert attempts["mid"] == 2
        assert res2.status == "completed"


# ---------------------------------------------------------------------------
# #8 (P1): MoA /stop Skips Aggregator + DaemonThreadPoolExecutor
# ---------------------------------------------------------------------------

class TestMoALoopInterruptAndDaemonPool:
    def test_moa_interrupt_raises_before_paid_aggregator_call(
        self, monkeypatch, tmp_path
    ):
        from agent import moa_loop
        from agent.usage_pricing import CanonicalUsage

        home = tmp_path / ".hermes"
        home.mkdir()
        (home / "config.yaml").write_text(
            """
moa:
  default_preset: review
  presets:
    review:
      reference_models:
        - provider: openrouter
          model: advisor
      aggregator:
        provider: openrouter
        model: claude-opus-4.8
""".strip(),
            encoding="utf-8",
        )
        monkeypatch.setenv("HERMES_HOME", str(home))

        fake_agent = SimpleNamespace(_interrupt_requested=False)
        aggregator_called = {"yes": False}

        def _fake_fanout(*args, **kwargs):
            # Simulate /stop firing during reference fan-out
            fake_agent._interrupt_requested = True
            return [
                (
                    "openrouter:advisor",
                    moa_loop._INTERRUPTED_REFERENCE_NOTE,
                    moa_loop._RefAccounting(CanonicalUsage()),
                )
            ]

        def _forbidden_aggregator(*args, **kwargs):
            aggregator_called["yes"] = True
            raise AssertionError("Paid aggregator must not be called after /stop")

        monkeypatch.setattr(moa_loop, "_run_references_parallel", _fake_fanout)
        monkeypatch.setattr(moa_loop, "call_llm", _forbidden_aggregator)
        monkeypatch.setattr(
            moa_loop,
            "_slot_runtime",
            lambda slot: {"provider": slot["provider"], "model": slot["model"]},
        )

        facade = moa_loop.MoAChatCompletions("review", agent=fake_agent)
        with pytest.raises(InterruptedError):
            facade.create(messages=[{"role": "user", "content": "hi"}], tools=[])

        assert aggregator_called["yes"] is False

    def test_moa_reference_pool_uses_daemon_threads(self, monkeypatch):
        from agent import moa_loop
        from agent.usage_pricing import CanonicalUsage

        seen_daemon = []

        def _fake_run_ref(slot, ref_messages, **kw):
            seen_daemon.append(threading.current_thread().daemon)
            return ("p:m", "advice", moa_loop._RefAccounting(CanonicalUsage()))

        monkeypatch.setattr(moa_loop, "_run_reference", _fake_run_ref)
        out = moa_loop._run_references_parallel(
            [{"provider": "openrouter", "model": "m1"}],
            [{"role": "user", "content": "hi"}],
        )
        assert len(out) == 1
        assert seen_daemon == [True]


# ---------------------------------------------------------------------------
# #9 (P1): Auxiliary Vertex 401 Refresh Evicts "auto"
# ---------------------------------------------------------------------------

class TestAuxiliaryVertexEvictsAuto:
    def test_vertex_refresh_evicts_both_vertex_and_auto_clients(self, monkeypatch):
        import agent.auxiliary_client as aux

        evicted: list[str] = []
        monkeypatch.setattr(
            aux, "_evict_cached_clients", lambda provider: evicted.append(provider)
        )
        with patch(
            "agent.vertex_adapter.get_vertex_config",
            return_value=("fresh-token", "https://us-central1-aiplatform.googleapis.com/v1"),
        ):
            ok = aux._refresh_provider_credentials("vertex")

        assert ok is True
        assert "vertex" in evicted
        assert "auto" in evicted


# ---------------------------------------------------------------------------
# #10 (P1) + #207 A-05: conversation_loop.py should_fallback & prefill reset
# ---------------------------------------------------------------------------

class TestConversationLoopFallbackFixes:
    def test_non_retryable_respects_should_fallback_false_and_passes_reason(self):
        from agent.error_classifier import FailoverReason

        with (
            patch("run_agent.get_tool_definitions", return_value=[]),
            patch("run_agent.check_toolset_requirements", return_value={}),
            patch("run_agent.OpenAI"),
        ):
            from run_agent import AIAgent

            agent = AIAgent(
                api_key="test-key-1234567890",
                base_url="https://openrouter.ai/api/v1",
                provider="openrouter",
                model="test/model",
                quiet_mode=True,
                skip_context_files=True,
                skip_memory=True,
            )
            agent.client = MagicMock()
            agent._cached_system_prompt = "sys"
            agent._use_prompt_caching = False
            agent.compression_enabled = False
            agent.save_trajectories = False

            # Case A: provider_policy_blocked has should_fallback=False
            policy_err = _FakeAPIError(
                "No endpoints available matching your data policy",
                status_code=404,
            )
            agent.client.chat.completions.create.side_effect = policy_err
            fallback_calls = []

            def _record_fb(reason=None):
                fallback_calls.append(reason)
                return False

            with (
                patch.object(agent, "_try_activate_fallback", side_effect=_record_fb),
                patch.object(agent, "_has_pending_fallback", return_value=True),
                patch.object(agent, "_persist_session"),
                patch.object(agent, "_save_trajectory"),
                patch.object(agent, "_cleanup_task_resources"),
            ):
                res = agent.run_conversation("hello")

            assert res["completed"] is False
            assert fallback_calls == [], "should_fallback=False must NOT invoke fallback"

            # Case B: HTTP 451 has should_fallback=True and must pass reason
            err_451 = _FakeAPIError(
                "Error code: 451",
                status_code=451,
                body={"type": "censorship_blocked", "message": "blocked"},
            )
            agent.client.chat.completions.create.side_effect = err_451
            fallback_calls.clear()
            with (
                patch.object(agent, "_try_activate_fallback", side_effect=_record_fb),
                patch.object(agent, "_has_pending_fallback", return_value=True),
                patch.object(agent, "_persist_session"),
                patch.object(agent, "_save_trajectory"),
                patch.object(agent, "_cleanup_task_resources"),
            ):
                agent.run_conversation("hello")

            assert fallback_calls == [FailoverReason.content_policy_blocked]

    def test_empty_response_fallback_resets_thinking_prefill_and_ephemeral_overrides(self):
        import inspect
        from agent import conversation_loop

        src = inspect.getsource(conversation_loop.run_conversation)
        idx = src.index("Empty response after %d retries")
        block = src[idx : idx + 1200]
        assert "agent._thinking_prefill_retries = 0" in block
        assert "agent._ephemeral_tool_choice = None" in block
        assert "agent._ephemeral_reasoning_config = None" in block

        # Behavioral check on the live conversation loop: after thinking-only
        # prefill + empty-response retries exhaust and fallback activates, the
        # fallback model gets a clean _thinking_prefill_retries == 0 and no
        # stale ephemeral tool_choice / reasoning_config overrides.
        with (
            patch("run_agent.get_tool_definitions", return_value=[]),
            patch("run_agent.check_toolset_requirements", return_value={}),
            patch("run_agent.OpenAI"),
        ):
            from run_agent import AIAgent

            agent = AIAgent(
                api_key="test-key-1234567890",
                base_url="https://openrouter.ai/api/v1",
                provider="openrouter",
                model="primary/thinking-model",
                quiet_mode=True,
                skip_context_files=True,
                skip_memory=True,
            )
            agent.client = MagicMock()
            agent._cached_system_prompt = "sys"
            agent._use_prompt_caching = False
            agent.compression_enabled = False
            agent.save_trajectories = False
            agent._fallback_chain = [{"provider": "openrouter", "model": "fallback/model"}]

            empty_thinking_resp = SimpleNamespace(
                id="resp_1",
                model="primary/thinking-model",
                choices=[
                    SimpleNamespace(
                        index=0,
                        message=SimpleNamespace(
                            role="assistant",
                            content="",
                            tool_calls=None,
                            reasoning_content="still thinking",
                        ),
                        finish_reason="stop",
                    )
                ],
                usage=None,
            )
            ok_fallback_resp = SimpleNamespace(
                id="resp_2",
                model="fallback/model",
                choices=[
                    SimpleNamespace(
                        index=0,
                        message=SimpleNamespace(
                            role="assistant",
                            content="Fallback answer!",
                            tool_calls=None,
                            reasoning_content=None,
                        ),
                        finish_reason="stop",
                    )
                ],
                usage=None,
            )

            observed_after_fb = {}
            fb_called = {"n": 0}
            call_n = {"n": 0}

            def _fake_create(**_kw):
                call_n["n"] += 1
                # Calls 1..2: thinking prefill 1/2, 2/2;
                # Calls 3..5: empty retries 1/3, 2/3, 3/3;
                # Call 6: triggers fallback activation!
                if call_n["n"] <= 6:
                    return empty_thinking_resp
                if call_n["n"] == 7:
                    # First call on fallback model: all latches must be reset!
                    observed_after_fb["model"] = agent.model
                    observed_after_fb["thinking_prefill_retries"] = agent._thinking_prefill_retries
                    observed_after_fb["ephemeral_tool_choice"] = agent._ephemeral_tool_choice
                    observed_after_fb["ephemeral_reasoning_config"] = agent._ephemeral_reasoning_config
                    return empty_thinking_resp
                # Call 8: fallback model was allowed to use thinking-prefill 1/2!
                observed_after_fb["fallback_prefill_used"] = agent._thinking_prefill_retries
                return ok_fallback_resp

            def _fake_fb(reason=None):
                fb_called["n"] += 1
                agent.model = "fallback/model"
                return True

            agent.client.chat.completions.create.side_effect = _fake_create
            # Also patch time.time to skip the 0.2s backoff polling loop immediately
            fake_clock = {"t": 1000.0}

            def _fast_time():
                fake_clock["t"] += 120.0
                return fake_clock["t"]

            with (
                patch.object(agent, "_try_activate_fallback", side_effect=_fake_fb),
                patch.object(agent, "_persist_session"),
                patch.object(agent, "_save_trajectory"),
                patch.object(agent, "_cleanup_task_resources"),
                patch("agent.conversation_loop.time.sleep", lambda _s: None),
                patch("agent.conversation_loop.time.time", side_effect=_fast_time),
            ):
                res = agent.run_conversation("hello")

            assert fb_called["n"] == 1
            assert res["completed"] is True
            assert res["final_response"] == "Fallback answer!"
            assert observed_after_fb == {
                "model": "fallback/model",
                "thinking_prefill_retries": 0,
                "ephemeral_tool_choice": None,
                "ephemeral_reasoning_config": None,
                "fallback_prefill_used": 1,
            }


# ---------------------------------------------------------------------------
# #11 (P1): codex_app_server.py Windows TOML, .cmd, EOF Wake, Pipe/Tree Kill
# ---------------------------------------------------------------------------

class TestCodexAppServerFixes:
    def test_windows_kanban_root_produces_valid_toml_and_uses_which(self, monkeypatch):
        from agent.transports import codex_app_server as cas

        captured = {}

        class _FakePopen:
            def __init__(self, cmd, *args, **kwargs):
                captured["cmd"] = list(cmd)
                self.stdin = None
                self.stdout = None
                self.stderr = None
                self.pid = 4242
                self.returncode = 0

            def poll(self):
                return 0

            def terminate(self):
                pass

            def wait(self, timeout=None):
                return 0

            def kill(self):
                pass

        win_kanban = r"C:\Users\Administrator\.hermes\kanban\boards\b1\kanban.db"
        monkeypatch.setattr(subprocess, "Popen", _FakePopen)
        monkeypatch.setattr(cas.shutil, "which", lambda b: r"C:\npm\codex.cmd")
        monkeypatch.setenv("HERMES_KANBAN_TASK", "t1")
        monkeypatch.setenv("HERMES_KANBAN_DB", win_kanban)

        client = cas.CodexAppServerClient(codex_bin="codex")
        client._closed = True

        cmd = captured["cmd"]
        assert cmd[0] == r"C:\npm\codex.cmd"
        wr_arg = next(a for a in cmd if a.startswith("sandbox_workspace_write.writable_roots="))
        parsed = tomllib.loads(wr_arg)
        assert parsed["sandbox_workspace_write"]["writable_roots"] == [
            r"C:\Users\Administrator\.hermes\kanban\boards\b1"
        ]

    def test_check_codex_binary_uses_shutil_which(self, monkeypatch):
        from agent.transports import codex_app_server as cas

        seen_cmd = []
        monkeypatch.setattr(cas.shutil, "which", lambda b: r"C:\npm\codex.cmd")

        def _fake_run(cmd, **kw):
            seen_cmd.extend(cmd)
            return SimpleNamespace(returncode=0, stdout="codex-cli 0.130.0\n", stderr="")

        monkeypatch.setattr(subprocess, "run", _fake_run)
        ok, ver = cas.check_codex_binary("codex")
        assert ok is True
        assert ver == "0.130.0"
        assert seen_cmd == [r"C:\npm\codex.cmd", "--version"]

    def test_stdout_eof_wakes_pending_request_immediately(self, monkeypatch):
        from agent.transports import codex_app_server as cas

        release_eof = threading.Event()

        class _BlockingEOFStdout:
            closed = False

            def readline(self):
                release_eof.wait(timeout=5.0)
                return b""

            def close(self):
                self.closed = True

        class _FakeStdin:
            closed = False

            def write(self, data):
                return len(data)

            def flush(self):
                pass

            def close(self):
                self.closed = True

        class _FakePopen:
            def __init__(self, *a, **kw):
                self.stdin = _FakeStdin()
                self.stdout = _BlockingEOFStdout()
                self.stderr = io.BytesIO(b"")
                self.pid = 9999
                self.returncode = 1

            def poll(self):
                return 1

            def terminate(self):
                pass

            def wait(self, timeout=None):
                return 1

            def kill(self):
                pass

        monkeypatch.setattr(subprocess, "Popen", _FakePopen)
        client = cas.CodexAppServerClient(codex_bin="codex")

        # Trigger EOF shortly after request() blocks
        threading.Timer(0.05, release_eof.set).start()
        t0 = time.monotonic()
        with pytest.raises(cas.CodexAppServerError, match="EOF"):
            client.request("initialize", timeout=15.0)
        elapsed = time.monotonic() - t0
        assert elapsed < 2.0
        client.close()
        assert client._proc.stdout.closed is True
        assert client._proc.stderr.closed is True

    def test_close_tree_kills_on_windows_and_closes_pipes(self, monkeypatch):
        from agent.transports import codex_app_server as cas

        taskkill_calls = []

        class _TrackPipe:
            def __init__(self):
                self.closed = False

            def readline(self):
                return b""

            def close(self):
                self.closed = True

        class _AlivePopen:
            def __init__(self, *a, **kw):
                self.stdin = _TrackPipe()
                self.stdout = _TrackPipe()
                self.stderr = _TrackPipe()
                self.pid = 54321
                self._alive = True

            def poll(self):
                return None if self._alive else 0

            def wait(self, timeout=None):
                if self._alive:
                    raise subprocess.TimeoutExpired("codex", timeout or 0)
                return 0

            def kill(self):
                self._alive = False

            def terminate(self):
                self._alive = False

        monkeypatch.setattr(subprocess, "Popen", _AlivePopen)
        monkeypatch.setattr(cas.sys, "platform", "win32")

        def _fake_run(cmd, **kw):
            taskkill_calls.append(cmd)
            client._proc._alive = False
            return SimpleNamespace(returncode=0)

        monkeypatch.setattr(subprocess, "run", _fake_run)
        client = cas.CodexAppServerClient(codex_bin="codex")
        client.close(timeout=0.05)

        assert taskkill_calls == [["taskkill", "/F", "/T", "/PID", "54321"]]
        assert client._proc.stdin.closed is True
        assert client._proc.stdout.closed is True
        assert client._proc.stderr.closed is True

    def test_close_does_not_deadlock_when_grandchild_holds_stdout_pipe(self, monkeypatch):
        """Windows UCRT pipe-close deadlock guard: when a child spawns a
        grandchild inheriting stdout and exits cleanly (_proc.poll() == 0),
        _reader stays blocked in stdout.readline() holding UCRT _lock_fhandle.
        close() must join briefly and skip stream.close() while _reader is
        still alive instead of deadlocking.
        """
        import os
        from agent.transports import codex_app_server as cas

        child_code = (
            "import json, subprocess, sys; "
            "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(10)'], "
            "stdout=sys.stdout, stderr=subprocess.DEVNULL); "
            "sys.stdout.write(json.dumps({'method': 'grandchild', 'params': {'pid': p.pid}}) + '\\n'); "
            "sys.stdout.flush()"
        )
        real_popen = subprocess.Popen

        def _spawn_test_child(cmd, *a, **kw):
            return real_popen([sys.executable, "-c", child_code], *a, **kw)

        monkeypatch.setattr(subprocess, "Popen", _spawn_test_child)
        client = cas.CodexAppServerClient(codex_bin=sys.executable)
        grandchild_pid = None
        try:
            note = client.take_notification(timeout=5.0)
            assert note is not None and note.get("method") == "grandchild"
            grandchild_pid = int(note["params"]["pid"])
            # Wait for parent to exit while grandchild still holds stdout open
            client._proc.wait(timeout=5.0)
            assert client._proc.poll() == 0
            assert client._reader.is_alive() is True

            t0 = time.monotonic()
            client.close(timeout=0.1)
            elapsed = time.monotonic() - t0
            assert elapsed < 2.5, f"close() deadlocked on active pipe reader ({elapsed:.2f}s)"
        finally:
            if grandchild_pid is not None:
                try:
                    if sys.platform == "win32":
                        subprocess.run(
                            ["taskkill", "/F", "/T", "/PID", str(grandchild_pid)],
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=5,
                            check=False,
                        )
                    else:
                        os.kill(grandchild_pid, 9)
                except Exception:
                    pass
            try:
                client._reader.join(timeout=2.0)
            except Exception:
                pass


# ---------------------------------------------------------------------------
# #12a (P1 Perf): COW strip_anthropic_tool_cache_control + identity `is` check
# ---------------------------------------------------------------------------

class TestPromptCachingToolsCowAndIdentityCheck:
    def test_strip_anthropic_tool_cache_control_is_top_level_cow(self):
        from agent.prompt_caching import (
            build_prompt_cache_plan,
            strip_anthropic_tool_cache_control,
        )

        tools = [
            {"type": "function", "function": {"name": f"t{i}", "parameters": {"type": "object"}}}
            for i in range(10)
        ]
        tools[-1]["cache_control"] = {"type": "ephemeral"}

        cleaned = strip_anthropic_tool_cache_control(tools)
        assert cleaned is not tools
        # Unmarked tool dicts are shared references (no deepcopy)
        for i in range(9):
            assert cleaned[i] is tools[i]
        # Marked tool dict is shallow-copied with cache_control stripped
        assert cleaned[-1] is not tools[-1]
        assert "cache_control" not in cleaned[-1]
        assert "cache_control" in tools[-1]
        assert cleaned[-1]["function"] is tools[-1]["function"]

        # build_prompt_cache_plan with direct_native_tool_cache must not mutate caller tools
        plain_tools = [
            {"type": "function", "function": {"name": f"t{i}", "parameters": {"type": "object"}}}
            for i in range(5)
        ]
        plan = build_prompt_cache_plan(
            [{"role": "system", "content": "sys"}, {"role": "user", "content": "hi"}],
            plain_tools,
            native_anthropic=True,
            direct_native_tool_cache=True,
        )
        assert "cache_control" not in plain_tools[-1]
        assert "cache_control" in plan.tools[-1]
        assert plan.tools[0] is plain_tools[0]
        assert plan.tools[-1] is not plain_tools[-1]

    def test_conversation_loop_uses_identity_check_for_tools_for_api(self):
        import inspect
        from agent import conversation_loop

        src = inspect.getsource(conversation_loop.run_conversation)
        assert "if tools_for_api is agent.tools:" in src
        assert "if tools_for_api == agent.tools:" not in src


# ---------------------------------------------------------------------------
# #13 (P2): DeepSeek Reasoning Echo Scoping + Anthropic PDF Attachment
# ---------------------------------------------------------------------------

class TestDeepSeekEchoScopingAndAnthropicPdf:
    @pytest.mark.parametrize(
        "provider,model,base_url,expected",
        [
            ("groq", "deepseek-r1-distill-llama-70b", "https://api.groq.com/openai/v1", False),
            ("cerebras", "deepseek-r1-distill-llama-70b", "https://api.cerebras.ai/v1", False),
            ("sambanova", "DeepSeek-R1", "https://api.sambanova.ai/v1", False),
            ("custom", "deepseek-r1-distill-llama-70b", "https://api.groq.com/openai/v1", False),
            ("deepseek", "deepseek-reasoner", "https://api.deepseek.com/v1", True),
            ("openrouter", "deepseek/deepseek-v3", "https://openrouter.ai/api/v1", True),
            ("custom", "deepseek-chat", "https://api.deepseek.com/v1", True),
        ],
    )
    def test_deepseek_reasoning_echo_excludes_strict_hosts(
        self, provider, model, base_url, expected
    ):
        from agent.message_sanitization import needs_reasoning_echo

        assert needs_reasoning_echo(provider, model, base_url) is expected

    def test_anthropic_converts_file_input_file_and_pdf_data_urls_to_document(self):
        from agent.anthropic_adapter import _convert_content_part_to_anthropic

        p_file = {
            "type": "file",
            "file": {"filename": "spec.pdf", "file_data": "data:application/pdf;base64,JVBERi0x"},
        }
        assert _convert_content_part_to_anthropic(p_file) == {
            "type": "document",
            "source": {
                "type": "base64",
                "media_type": "application/pdf",
                "data": "JVBERi0x",
            },
        }

        p_input_file = {
            "type": "input_file",
            "filename": "spec.pdf",
            "file_data": "data:application/pdf;base64,JVBERi0y",
        }
        assert _convert_content_part_to_anthropic(p_input_file) == {
            "type": "document",
            "source": {
                "type": "base64",
                "media_type": "application/pdf",
                "data": "JVBERi0y",
            },
        }

        p_img_pdf = {
            "type": "image_url",
            "image_url": {"url": "data:application/pdf;base64,JVBERi0z"},
        }
        assert _convert_content_part_to_anthropic(p_img_pdf) == {
            "type": "document",
            "source": {
                "type": "base64",
                "media_type": "application/pdf",
                "data": "JVBERi0z",
            },
        }


# ---------------------------------------------------------------------------
# #14 (P2): providers Lock, subagent_lifecycle Lock+ContextVars, extra_headers Merge
# ---------------------------------------------------------------------------

class TestProviderDiscoverySubagentAndExtraHeaders:
    def test_discover_providers_blocks_concurrent_readers_until_complete(self, monkeypatch):
        import providers
        from providers.base import ProviderProfile

        orig_reg = dict(providers._REGISTRY)
        orig_aliases = dict(providers._ALIASES)
        orig_cache = providers._PROVIDER_LIST_CACHE
        orig_discovered = providers._discovered

        entered = threading.Event()
        release = threading.Event()
        sentinel = ProviderProfile(name="_wave2_race_test_provider")

        def _slow_import(plugin_dir, source):
            if not entered.is_set():
                entered.set()
                release.wait(timeout=3.0)
                providers.register_provider(sentinel)

        try:
            providers._REGISTRY.clear()
            providers._ALIASES.clear()
            providers._PROVIDER_LIST_CACHE = None
            providers._discovered = False

            monkeypatch.setattr(providers, "_import_plugin_dir", _slow_import)
            monkeypatch.setattr(providers, "_user_plugins_dir", lambda: None)

            results = {}

            def _t1():
                results["t1"] = providers.get_provider_profile("_wave2_race_test_provider")

            def _t2():
                entered.wait(timeout=3.0)
                results["t2"] = providers.get_provider_profile("_wave2_race_test_provider")

            t1 = threading.Thread(target=_t1)
            t2 = threading.Thread(target=_t2)
            t1.start()
            t2.start()
            assert entered.wait(timeout=3.0)
            time.sleep(0.05)
            assert "t2" not in results, "concurrent reader must wait for discovery lock"
            release.set()
            t1.join(timeout=5.0)
            t2.join(timeout=5.0)

            assert results.get("t1") is sentinel
            assert results.get("t2") is sentinel
            assert providers._discovered is True
        finally:
            providers._REGISTRY.clear()
            providers._REGISTRY.update(orig_reg)
            providers._ALIASES.clear()
            providers._ALIASES.update(orig_aliases)
            providers._PROVIDER_LIST_CACHE = orig_cache
            providers._discovered = orig_discovered

    def test_subagent_launch_propagates_contextvars_and_binds_future_under_lock(
        self, monkeypatch
    ):
        import agent.subagent_lifecycle as sl

        test_var: contextvars.ContextVar[str] = contextvars.ContextVar(
            "wave2_test_var", default="unset"
        )
        observed = {}

        def _fake_build_child(**_kw):
            return SimpleNamespace(
                _subagent_id="sub_wave2_ctx_1",
                provider="openrouter",
                model="test/model",
                _delegate_role="general",
                _delegate_depth=1,
            )

        def _fake_run_child(idx, goal, child, parent):
            observed["var"] = test_var.get()
            return {"status": "completed", "summary": "done"}

        parent = SimpleNamespace(
            session_id="sess_w2",
            _delegate_depth=0,
            valid_tool_names=set(),
        )
        svc = sl.SubagentLifecycleService(lambda: parent)
        monkeypatch.setattr(svc, "_validate_request", lambda req, p: None)

        with (
            patch(
                "tools.delegate_tool._build_child_preserving_parent_tools",
                side_effect=_fake_build_child,
            ),
            patch(
                "tools.delegate_tool._run_child_lifecycle",
                side_effect=_fake_run_child,
            ),
        ):
            tok = test_var.set("secret-scope-value")
            try:
                handle = svc.launch(sl.SubagentLaunchRequest(goal="check ctx"))
            finally:
                test_var.reset(tok)

            term = svc.wait(handle, timeout_seconds=5.0)
            assert term.completed is True
            assert term.state == sl.SubagentState.SUCCEEDED
            assert observed["var"] == "secret-scope-value"

    def test_chat_completions_transport_merges_extra_headers(self):
        from agent.transports.chat_completions import ChatCompletionsTransport
        from providers.base import ProviderProfile

        class _HeaderProfile(ProviderProfile):
            def build_api_kwargs_extras(self, **_kw):
                return {}, {"extra_headers": {"x-grok-conv-id": "conv-123", "x-shared": "profile"}}

        profile = _HeaderProfile(name="openrouter")
        transport = ChatCompletionsTransport()
        profile_headers_before = {"x-user-header": "user-val", "x-shared": "override"}
        kwargs = transport.build_kwargs(
            model="x-ai/grok-4",
            messages=[{"role": "user", "content": "hi"}],
            tools=[],
            provider_profile=profile,
            request_overrides={"extra_headers": profile_headers_before},
        )
        assert kwargs["extra_headers"] == {
            "x-grok-conv-id": "conv-123",
            "x-shared": "override",
            "x-user-header": "user-val",
        }
