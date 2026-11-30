"""Focused regression tests for agent core, url_safety, registry, and voice/TTS/STT/wake_word fixes."""

from __future__ import annotations

import asyncio
import io
import json
import logging
import os
import queue
import socket
import sys
import tarfile
import tempfile
import threading
import time
import types
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import httpx
import pytest


# ---------------------------------------------------------------------------
# 1. agent/conversation_loop.py (#61 #1, #2, #3, #4, #5, #22a)
# ---------------------------------------------------------------------------


def test_reset_retry_state_for_fallback_uses_api_max_retries_and_clears_ephemeral():
    from agent.conversation_loop import _reset_retry_state_for_fallback
    from agent.turn_retry_state import TurnRetryState

    retry = TurnRetryState()
    retry.has_retried_429 = True
    retry.llama_cpp_grammar_retry_attempted = True

    # Real AIAgent defines _api_max_retries, NOT max_retries.
    agent = SimpleNamespace(
        _api_max_retries=5,
        _vision_supported=False,
        _ephemeral_tool_choice="none",
        _ephemeral_reasoning_config={"effort": "low"},
        _thinking_prefill_retries=2,
    )
    assert not hasattr(agent, "max_retries")

    restored = _reset_retry_state_for_fallback(retry, agent)
    assert restored == 5
    assert agent._vision_supported is True
    assert agent._ephemeral_tool_choice is None
    assert agent._ephemeral_reasoning_config is None
    assert agent._thinking_prefill_retries == 0
    assert retry.has_retried_429 is False
    assert retry.llama_cpp_grammar_retry_attempted is False


def test_canonicalize_api_tool_calls_copy_on_write_and_guards_non_dict_function():
    from agent.conversation_loop import _canonicalize_api_tool_calls

    orig_fn = {"name": "search", "arguments": "{broken json"}
    orig_tc = {"id": "call_1", "type": "function", "function": orig_fn}
    bad_tc = {"id": "call_2", "type": "function", "function": None}
    api_messages = [{"role": "assistant", "tool_calls": [orig_tc, bad_tc]}]

    _canonicalize_api_tool_calls(api_messages)

    # Original dict was NOT mutated in place.
    assert orig_fn["arguments"] == "{broken json"
    # Repaired copy is valid JSON or string on the new list.
    assert api_messages[0]["tool_calls"][0]["function"] is not orig_fn
    assert api_messages[0]["tool_calls"][1] == bad_tc


# ---------------------------------------------------------------------------
# 2. run_agent.py (#61 #15, #16, #22b)
# ---------------------------------------------------------------------------


def test_run_agent_httpx_mounts_inherit_keepalive_limits():
    from run_agent import AIAgent

    with patch("run_agent._get_proxy_for_base_url", return_value=None):
        client = AIAgent._build_keepalive_http_client("https://api.example.com/v1")
    assert client is not None
    try:
        mounts = client._mounts
        assert mounts
        for transport in mounts.values():
            pool = transport._pool
            assert getattr(pool, "_keepalive_expiry", None) == 20.0
    finally:
        client.close()


def test_run_agent_anthropic_client_closed_on_release_close_rebuild_and_swap():
    from run_agent import AIAgent

    agent = AIAgent.__new__(AIAgent)
    agent._active_children_lock = threading.Lock()
    agent._active_children = []
    agent._task_ids = set()
    agent.session_id = ""
    agent.provider = "anthropic"
    agent.model = "claude-sonnet-4-6"
    agent.api_mode = "anthropic_messages"
    agent._anthropic_api_key = "old-key"
    agent._anthropic_base_url = "https://api.anthropic.com"
    agent._oauth_1m_beta_disabled = True
    agent.base_url = "https://api.anthropic.com"
    agent.api_key = "old-key"
    agent.client = None
    agent._close_cached_request_openai_client = MagicMock()

    # 1. release_clients closes _anthropic_client
    c1 = MagicMock()
    agent._anthropic_client = c1
    agent.release_clients()
    c1.close.assert_called_once()
    assert agent._anthropic_client is None

    # 2. close() closes _anthropic_client
    c2 = MagicMock()
    agent._anthropic_client = c2
    agent.close()
    c2.close.assert_called_once()
    assert agent._anthropic_client is None

    # 3. _rebuild_anthropic_client builds new before closing old
    c3 = MagicMock()
    c4 = MagicMock()
    agent._anthropic_client = c3
    with patch("agent.anthropic_adapter.build_anthropic_client", return_value=c4) as mock_build:
        agent._rebuild_anthropic_client()
    assert agent._anthropic_client is c4
    c3.close.assert_called_once()
    assert mock_build.call_args.kwargs.get("drop_context_1m_beta") is True

    # 4. _swap_credential builds new before closing old and forwards drop_context_1m_beta
    c5 = MagicMock()
    entry = SimpleNamespace(id="e2", runtime_api_key="new-key", runtime_base_url="https://api.anthropic.com")
    with patch("agent.anthropic_adapter.build_anthropic_client", return_value=c5) as mock_build:
        agent._swap_credential(entry)
    assert agent._anthropic_client is c5
    c4.close.assert_called_once()
    assert mock_build.call_args.kwargs.get("drop_context_1m_beta") is True

    # 5. If build_anthropic_client fails in _swap_credential, old client is NOT closed prematurely
    with patch("agent.anthropic_adapter.build_anthropic_client", side_effect=RuntimeError("boom")):
        with pytest.raises(RuntimeError):
            agent._swap_credential(entry)
    c5.close.assert_not_called()
    assert agent._anthropic_client is c5


def test_describe_image_fallback_skips_empty_source_and_does_not_cache_errors():
    from run_agent import AIAgent

    agent = AIAgent.__new__(AIAgent)
    agent._anthropic_image_fallback_cache = {}
    agent._materialize_data_url_for_vision = MagicMock(return_value=("", None))

    # Empty materialized source short-circuits and is not cached
    note1 = agent._describe_image_for_anthropic_fallback("data:image/png;base64,HUGE", "user")
    assert "unavailable" in note1.lower() or "failed" in note1.lower()
    assert agent._anthropic_image_fallback_cache == {}

    # Transient vision_analyze_tool error is NOT cached
    async def _fail_vision(**_kw):
        return json.dumps({"success": False, "error": "temporary 503"})

    with patch("tools.vision_tools.vision_analyze_tool", side_effect=_fail_vision):
        note2 = agent._describe_image_for_anthropic_fallback("https://example.com/a.png", "user")
    assert "failed" in note2.lower()
    assert agent._anthropic_image_fallback_cache == {}

    # Successful analysis IS cached
    async def _ok_vision(**_kw):
        return json.dumps({"success": True, "analysis": "A blue cat on a desk."})

    with patch("tools.vision_tools.vision_analyze_tool", side_effect=_ok_vision):
        note3 = agent._describe_image_for_anthropic_fallback("https://example.com/a.png", "user")
    assert "A blue cat on a desk." in note3
    assert len(agent._anthropic_image_fallback_cache) == 1


# ---------------------------------------------------------------------------
# 3. agent/model_metadata.py (#61 #6, #7, #21)
# ---------------------------------------------------------------------------


def test_model_metadata_shadow_skips_anthropic_blocks_and_inline_media_base64():
    from agent.model_metadata import (
        _wire_message_shadow,
        estimate_messages_tokens_rough,
    )

    huge_b64 = "A" * 200_000
    assistant_msg = {
        "role": "assistant",
        "content": "hello",
        "anthropic_content_blocks": [
            {"type": "thinking", "thinking": "x", "signature": huge_b64},
            {"type": "text", "text": "hello"},
        ],
    }
    shadow = _wire_message_shadow(assistant_msg)
    assert "anthropic_content_blocks" not in shadow
    assert estimate_messages_tokens_rough([assistant_msg]) < 100

    media_msg = {
        "role": "user",
        "content": [
            {"type": "text", "text": "transcribe"},
            {"type": "input_audio", "input_audio": {"data": huge_b64, "format": "wav"}},
            {"type": "audio_url", "audio_url": {"url": f"data:audio/mp3;base64,{huge_b64}"}},
            {"type": "video_url", "video_url": {"url": f"data:video/mp4;base64,{huge_b64}"}},
            {"type": "file", "file": {"file_data": f"data:application/pdf;base64,{huge_b64}", "filename": "a.pdf"}},
            {"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": huge_b64}},
        ],
    }
    est = estimate_messages_tokens_rough([media_msg])
    # 5 inline media parts * 1500 flat tokens + tiny text overhead << raw base64 (~250K tokens)
    assert 7000 <= est <= 9000


def test_model_metadata_case_insensitive_hf_defaults_and_atomic_yaml(tmp_path, monkeypatch):
    from agent import model_metadata as mm

    # Mixed-case HF key "deepseek-ai/DeepSeek-V3.2": 65536 (not generic "deepseek": 128000)
    with patch.object(mm, "fetch_model_metadata", return_value={}):
        ctx = mm.get_model_context_length("deepseek-ai/DeepSeek-V3.2")
    assert ctx == 65536

    # Atomic write via os.replace for save_context_length & _invalidate_cached_context_length
    cache_file = tmp_path / "context_length_cache.yaml"
    monkeypatch.setattr(mm, "_get_context_cache_path", lambda: cache_file)
    replace_calls = []
    real_replace = os.replace

    def _spy_replace(src, dst):
        replace_calls.append((src, dst))
        return real_replace(src, dst)

    monkeypatch.setattr(os, "replace", _spy_replace)
    mm.save_context_length("my-model", "http://localhost:8000/v1", 32768)
    assert mm.get_cached_context_length("my-model", "http://localhost:8000/v1") == 32768
    assert len(replace_calls) == 1

    mm._invalidate_cached_context_length("my-model", "http://localhost:8000/v1")
    assert mm.get_cached_context_length("my-model", "http://localhost:8000/v1") is None
    assert len(replace_calls) == 2

    # Concurrent blackhole expiry does not raise KeyError
    mm._endpoint_blackhole_cache["example.com"] = time.monotonic() - 9999
    assert mm._endpoint_blackholed("https://example.com/v1") is False


# ---------------------------------------------------------------------------
# 4. agent/context_compressor.py (#61 #8, #9, #10, #11, #19)
# ---------------------------------------------------------------------------


def test_context_compressor_fixes():
    from agent.context_compressor import (
        COMPRESSED_SUMMARY_METADATA_KEY,
        MICRO_COMPACT_MARKER_KEY,
        SUMMARY_PREFIX,
        _SUMMARY_END_MARKER,
        ContextCompressor,
    )

    comp = ContextCompressor(model="test-model", quiet_mode=True)
    comp.context_length = 100_000

    # #19b: forced user-leading merged summary classified as "merged", standalone as "standalone"
    standalone = f"{SUMMARY_PREFIX}\nSome summary\n\n{_SUMMARY_END_MARKER}"
    forced_merged = f"{SUMMARY_PREFIX}\nSome summary\n\n{_SUMMARY_END_MARKER}\n\nActual user question"
    assert ContextCompressor.classify_summary_content(standalone) == "standalone"
    assert ContextCompressor.classify_summary_content(forced_merged) == "merged"

    # #11: lifecycle hooks reset micro-compact & auth/network failure state
    comp._micro_compact_cursor = 9
    comp._micro_compact_rolling_summary = "stale"
    comp._flush_scan_cursor_invalidated = True
    comp._last_summary_auth_failure = True
    comp._last_summary_network_failure = True
    comp.on_session_end("sess-a", [])
    assert comp._micro_compact_cursor == 0
    assert comp._micro_compact_rolling_summary == ""
    assert comp._flush_scan_cursor_invalidated is False
    assert comp._last_summary_auth_failure is False
    assert comp._last_summary_network_failure is False

    comp._last_summary_auth_failure = True
    comp._micro_compact_rolling_summary = "stale2"
    comp.bind_session_state(None, "sess-b")
    assert comp._last_summary_auth_failure is False
    assert comp._micro_compact_rolling_summary == ""

    # #10 + #19a: _resolve_compact_cursor sets COMPRESSED_SUMMARY_METADATA_KEY & redacts secrets
    secret = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456"
    marker_msg = {
        "role": "assistant",
        "content": f"{SUMMARY_PREFIX}\n\n## Historical Task Snapshot\nKey={secret}\n\n{_SUMMARY_END_MARKER}",
    }
    msgs = [
        {"role": "user", "content": "head"},
        marker_msg,
        {"role": "user", "content": "tail"},
    ]
    comp._resolve_compact_cursor(msgs, head_end=1, tail_start=2)
    assert marker_msg.get(COMPRESSED_SUMMARY_METADATA_KEY) is True
    assert marker_msg.get(MICRO_COMPACT_MARKER_KEY) is True
    assert secret not in comp._micro_compact_rolling_summary

    # #8: Pass-3 tool-call arg pruning pops stale anthropic_content_blocks
    big_val = "x" * 2000
    prunable_msgs = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "tc1",
                    "type": "function",
                    "function": {"name": "write_file", "arguments": json.dumps({"content": big_val})},
                }
            ],
            "anthropic_content_blocks": [{"type": "tool_use", "id": "tc1", "name": "write_file", "input": {"content": big_val}}],
        },
        {"role": "tool", "tool_call_id": "tc1", "content": "ok"},
        {"role": "user", "content": "recent 1"},
        {"role": "assistant", "content": "recent 2"},
        {"role": "user", "content": "recent 3"},
    ]
    pruned, _ = comp._prune_old_tool_results(prunable_msgs, protect_tail_count=3)
    assert "anthropic_content_blocks" not in pruned[1]

    # #9: thinking-only summary raises RuntimeError internally -> routes through fallback/cooldown
    # instead of injecting raw <think>...</think> into _previous_summary
    fake_resp = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content="<think>only private reasoning</think>"))]
    )
    with (
        patch("agent.context_compressor.call_llm", return_value=fake_resp),
        patch.object(comp, "_record_compression_failure_cooldown") as mock_cd,
    ):
        summary_out = comp._generate_summary([{"role": "user", "content": "hello"}])
    assert summary_out is None
    assert comp._previous_summary is None
    assert "only private reasoning" not in (summary_out or "")
    assert "thinking-only" in (comp._last_summary_error or "")
    mock_cd.assert_called()


# ---------------------------------------------------------------------------
# 5. agent/codex_runtime.py (#61 #12)
# ---------------------------------------------------------------------------


def test_codex_stream_preserves_failed_status_and_blocks_post_delta_retry():
    from agent.codex_runtime import _consume_codex_event_stream, run_codex_stream

    # Missing status on response.failed must NOT become "completed"
    events_failed = [
        SimpleNamespace(type="response.failed", response=SimpleNamespace(error={"message": "quota"})),
    ]
    res_failed = _consume_codex_event_stream(events_failed, model="gpt-5-codex")
    assert res_failed.status == "failed"

    events_incomplete = [
        SimpleNamespace(type="response.incomplete", response=SimpleNamespace(incomplete_details={"reason": "max_output_tokens"})),
    ]
    res_inc = _consume_codex_event_stream(events_incomplete, model="gpt-5-codex")
    assert res_inc.status == "incomplete"

    # Mid-stream error after a text delta was emitted must NOT silently retry
    attempts = {"count": 0}
    streamed = []

    def _fake_create(**_kwargs):
        attempts["count"] += 1

        def _gen():
            yield SimpleNamespace(type="response.output_text.delta", delta="partial ")
            raise httpx.RemoteProtocolError("dropped mid-stream")

        return _gen()

    fake_client = SimpleNamespace(responses=SimpleNamespace(create=_fake_create))
    fake_agent = SimpleNamespace(
        _interrupt_requested=False,
        session_id="s1",
        provider="openai-codex",
        is_subagent=False,
        _fallback_index=0,
        _current_api_request_id="req1",
        interim_assistant_callback=None,
        show_commentary=False,
        _fire_stream_delta=streamed.append,
        _fire_reasoning_delta=lambda _t: None,
        _fire_streamed_codex_commentary=lambda _t: None,
        _touch_activity=lambda _m: None,
        _client_log_context=lambda: "ctx",
    )
    with pytest.raises(httpx.RemoteProtocolError):
        run_codex_stream(fake_agent, {"model": "gpt-5-codex"}, client=fake_client)
    assert attempts["count"] == 1
    assert streamed == ["partial "]


# ---------------------------------------------------------------------------
# 6. agent/auxiliary_client.py (#61 #13, #14, #17)
# ---------------------------------------------------------------------------


def test_auxiliary_client_usage_preservation_and_lifecycle():
    from agent import auxiliary_client as aux

    # #17a: Anthropic adapter folds cache tokens into prompt_tokens/total_tokens
    fake_anth_resp = SimpleNamespace(
        content=[SimpleNamespace(type="text", text="ok")],
        stop_reason="end_turn",
        usage=SimpleNamespace(
            input_tokens=100,
            output_tokens=20,
            cache_read_input_tokens=500,
            cache_creation_input_tokens=50,
        ),
    )
    adapter = aux._AnthropicCompletionsAdapter(MagicMock(), "claude-sonnet-4-6")
    with patch("agent.anthropic_adapter.create_anthropic_message", return_value=fake_anth_resp):
        out = adapter.create(messages=[{"role": "user", "content": "hi"}], model="claude-sonnet-4-6")
    assert out.usage.prompt_tokens == 650
    assert out.usage.completion_tokens == 20
    assert out.usage.total_tokens == 670
    assert out.usage.cache_read_input_tokens == 500
    assert out.usage.cache_creation_input_tokens == 50

    # #13a: _refresh_provider_credentials returns False when fallback yields identical expired token
    with (
        patch("agent.anthropic_adapter.read_claude_code_credentials", return_value={"accessToken": "tok-old"}),
        patch("agent.anthropic_adapter.resolve_anthropic_token", return_value="tok-old"),
    ):
        assert aux._refresh_provider_credentials("anthropic", previous_token="tok-old") is False

    # #14a: _to_async_client preserves default_query and closes throwaway sync_client
    sync_client = MagicMock()
    sync_client.api_key = "k"
    sync_client.base_url = "https://example.azure.com/openai/deployments/d"
    sync_client.default_query = {"api-version": "2024-10-21"}
    sync_client._hermes_custom_extra_headers = None
    captured = {}

    class _FakeAsyncOpenAI:
        def __init__(self, **kw):
            captured.update(kw)

    with patch("openai.AsyncOpenAI", _FakeAsyncOpenAI):
        aux._to_async_client(sync_client, "gpt-4o")
    assert captured.get("default_query") == {"api-version": "2024-10-21"}
    sync_client.close.assert_called_once()

    # #14d: _relay_sync_completion routes stream-only endpoints via _create_with_progress(force_stream=True)
    stream_client = SimpleNamespace(base_url="https://api.copilot.tencent.com/v1")
    with patch.object(aux, "_create_with_progress", return_value="streamed-ok") as mock_cwp:
        res = aux._relay_sync_completion(stream_client, {"model": "m"}, provider="custom")
    assert res == "streamed-ok"
    assert mock_cwp.call_args.kwargs.get("force_stream") is True


# ---------------------------------------------------------------------------
# 7. agent/gemini_native_adapter.py (#61 #18)
# ---------------------------------------------------------------------------


def test_gemini_native_stream_no_arg_gluing_and_async_stream_closes():
    from agent.gemini_native_adapter import AsyncGeminiNativeClient, translate_stream_event

    # Repeated fc_id with updated JSON args must NOT glue {...}{...}
    indices = {}
    ev1 = {"candidates": [{"content": {"parts": [{"functionCall": {"id": "fc_1", "name": "tool", "args": {"a": 1}}}]}}]}
    ev2 = {"candidates": [{"content": {"parts": [{"functionCall": {"id": "fc_1", "name": "tool", "args": {"a": 1, "b": 2}}}]}}]}
    c1 = translate_stream_event(ev1, "gemini-2.5-flash", indices)
    c2 = translate_stream_event(ev2, "gemini-2.5-flash", indices)
    accumulated = (
        c1[0].choices[0].delta.tool_calls[0].function.arguments
        + c2[0].choices[0].delta.tool_calls[0].function.arguments
    )
    assert json.loads(accumulated) == {"a": 1}

    # willContinue=True holds partial args until final chunk
    indices2 = {}
    w1 = {"candidates": [{"content": {"parts": [{"functionCall": {"id": "fc_2", "name": "tool", "args": {"a": 1}, "willContinue": True}}]}}]}
    w2 = {"candidates": [{"content": {"parts": [{"functionCall": {"id": "fc_2", "name": "tool", "args": {"a": 1, "b": 2}}}]}}]}
    wc1 = translate_stream_event(w1, "gemini-2.5-flash", indices2)
    wc2 = translate_stream_event(w2, "gemini-2.5-flash", indices2)
    acc2 = (
        wc1[0].choices[0].delta.tool_calls[0].function.arguments
        + wc2[0].choices[0].delta.tool_calls[0].function.arguments
    )
    assert json.loads(acc2) == {"a": 1, "b": 2}

    # AsyncGeminiNativeClient._async_stream closes sync generator on early break
    closed = {"flag": False}

    def _sync_gen():
        try:
            yield "chunk1"
            yield "chunk2"
        finally:
            closed["flag"] = True

    def _advance(it):
        try:
            return False, next(it)
        except StopIteration:
            return True, None

    fake_sync = SimpleNamespace(
        api_key="k",
        base_url="https://example.com",
        chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **_kw: _sync_gen())),
        _advance_stream_iterator=_advance,
        close=lambda: None,
    )
    async_client = AsyncGeminiNativeClient(fake_sync)

    async def _run():
        stream = await async_client._create_chat_completion(stream=True)
        async for item in stream:
            assert item == "chunk1"
            break
        await stream.aclose()

    asyncio.run(_run())
    assert closed["flag"] is True


# ---------------------------------------------------------------------------
# 8. agent/usage_pricing.py (#61 #20)
# ---------------------------------------------------------------------------


def test_usage_pricing_rejects_negative_openrouter_rates():
    from agent.usage_pricing import _pricing_entry_from_metadata

    metadata = {
        "openrouter/auto": {
            "pricing": {"prompt": "-1", "completion": "-1", "request": "0"},
        }
    }
    entry = _pricing_entry_from_metadata(
        metadata,
        "openrouter/auto",
        source_url="https://openrouter.ai",
        pricing_version="test",
    )
    assert entry is None


# ---------------------------------------------------------------------------
# 9. tools/url_safety.py & tools/registry.py (#53)
# ---------------------------------------------------------------------------


def test_url_safety_tun_fake_ip_allows_public_domains_blocks_literals_and_private():
    from tools.url_safety import SSRFConnectionBlocked, _resolved_http_connect_ips, is_safe_url

    def _resolve(ip):
        return patch(
            "socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 0))],
        )

    with _resolve("198.18.0.69"):
        assert is_safe_url("https://i0.hdslb.com/bfs/pic.jpg") is True
        assert _resolved_http_connect_ips("i0.hdslb.com", 443, "https") == ["198.18.0.69"]
        # Literal 198.18.x.x URLs and internal/single-label hostnames stay strictly blocked
        assert is_safe_url("https://198.18.0.69/secret") is False
        assert is_safe_url("http://intranet.local/secret") is False
        assert is_safe_url("http://localhost/secret") is False
        with pytest.raises(SSRFConnectionBlocked):
            _resolved_http_connect_ips("198.18.0.69", 443, "https")

    for bad_ip in ("127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254"):
        with _resolve(bad_ip):
            assert is_safe_url("https://i0.hdslb.com/bfs/pic.jpg") is False


def test_registry_check_fn_false_logged_at_debug_not_warning(caplog):
    from tools.registry import _check_fn_cached, invalidate_check_fn_cache

    invalidate_check_fn_cache()
    try:
        def _opt_false():
            return False

        def _opt_raises():
            raise RuntimeError("broken probe")

        with caplog.at_level(logging.DEBUG, logger="tools.registry"):
            assert _check_fn_cached(_opt_false) is False
            assert _check_fn_cached(_opt_raises) is False

        false_recs = [r for r in caplog.records if "_opt_false" in r.message]
        raise_recs = [r for r in caplog.records if "_opt_raises" in r.message]
        assert false_recs and all(r.levelno == logging.DEBUG for r in false_recs)
        assert raise_recs and any(r.levelno == logging.WARNING for r in raise_recs)
    finally:
        invalidate_check_fn_cache()


# ---------------------------------------------------------------------------
# 10. Voice / TTS / STT / Wake-Word (#58 #16 + #59)
# ---------------------------------------------------------------------------


def test_tts_streaming_cjk_boundaries_elevenlabs_cap_xai_ws15_and_openai_managed(monkeypatch):
    import tools.tts_streaming as ts

    # CJK boundaries
    c = ts.SentenceChunker(min_len=4)
    out = c.feed("你好世界！这是第二句话。尾巴")
    assert out == ["你好世界！", "这是第二句话。"]
    assert c.flush() == ["尾巴"]

    # ElevenLabs _capped
    monkeypatch.setattr(ts, "_STREAM_SENTENCE_BYTE_CAP", 10)
    fake_el_client = MagicMock()
    fake_el_client.text_to_speech.convert.return_value = iter([b"a" * 6, b"b" * 6, b"c" * 6])
    monkeypatch.setattr("tools.tts_tool._import_elevenlabs", lambda: (lambda **_kw: fake_el_client))
    monkeypatch.setattr(ts, "_resolve_key", lambda *_a: "el-key")
    el = ts.ElevenLabsStreamer({}, {})
    assert list(el.stream("hi")) == [b"a" * 6]

    # XAIStreamer uses additional_headers when websockets.connect accepts it & re-raises non-ConnectionClosed
    ws_captured = {}

    class _FakeWS:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def send(self, _payload):
            pass

        async def recv(self):
            raise RuntimeError("socket kaboom")

    def _fake_connect(url, *, additional_headers=None):
        ws_captured["url"] = url
        ws_captured["additional_headers"] = additional_headers
        return _FakeWS()

    fake_ws_mod = types.ModuleType("websockets")
    fake_ws_mod.connect = _fake_connect
    monkeypatch.setitem(sys.modules, "websockets", fake_ws_mod)
    monkeypatch.setattr("tools.xai_http.resolve_xai_http_credentials", lambda: {"api_key": "xai-tok"})
    xai = ts.XAIStreamer({}, {})
    with pytest.raises(RuntimeError, match="socket kaboom"):
        list(xai.stream("hello"))
    assert ws_captured["additional_headers"] == {"Authorization": "Bearer xai-tok"}

    # OpenAIStreamer supports Nous managed gateway
    monkeypatch.setattr(ts, "_openai_config_api_key", lambda: "")
    monkeypatch.setattr(ts, "resolve_openai_audio_api_key", lambda: "")
    fake_gw = SimpleNamespace(nous_user_token="nous-tok", gateway_origin="https://gw.nous.example")
    monkeypatch.setattr("tools.managed_tool_gateway.resolve_managed_tool_gateway", lambda _name: fake_gw)
    assert ts.OpenAIStreamer.available() is True


def test_tts_tool_barge_in_no_deadlock_and_sync_pipeline_reads_file_path(tmp_path, monkeypatch):
    from tools import tts_tool

    # 1. _SyncSentencePipeline reads returned file_path and removes unused tmp_path
    rewritten = tmp_path / "rewritten.ogg"
    rewritten.write_bytes(b"OggS1234")
    created_tmps = []

    def _fake_tts(text, output_path):
        created_tmps.append(output_path)
        return json.dumps({"success": True, "file_path": str(rewritten)})

    monkeypatch.setattr(tts_tool, "text_to_speech_tool", _fake_tts)
    stop_evt = threading.Event()
    pipe = tts_tool._SyncSentencePipeline(stop_evt)
    try:
        res_path = pipe._synthesize_to_tmp("hello")
        assert res_path == str(rewritten)
        assert created_tmps and not os.path.exists(created_tmps[0])
    finally:
        stop_evt.set()
        pipe.close()

    # 2. stream_tts_to_speaker barge-in on full chunk_queue terminates quickly without deadlock
    pytest.importorskip("numpy")
    class _FloodStreamer:
        sample_rate = 24000
        channels = 1

        def stream(self, _text):
            for _ in range(200):
                yield b"\x00\x01" * 160

    fake_out = MagicMock()
    fake_out.write.side_effect = lambda _arr: time.sleep(0.05)
    fake_sd = SimpleNamespace(OutputStream=lambda **_kw: fake_out)

    monkeypatch.setattr("tools.tts_streaming.resolve_streaming_provider", lambda *_a, **_kw: _FloodStreamer())
    monkeypatch.setattr(tts_tool, "_import_sounddevice", lambda: fake_sd)
    monkeypatch.setattr(tts_tool.platform, "system", lambda: "Windows")

    text_q = queue.Queue()
    stop_event = threading.Event()
    done_event = threading.Event()
    for i in range(4):
        text_q.put(f"This is sentence number {i} long enough to flush immediately. ")

    t = threading.Thread(
        target=tts_tool.stream_tts_to_speaker,
        args=(text_q, stop_event, done_event),
        daemon=True,
    )
    t.start()
    time.sleep(0.2)
    stop_event.set()
    assert done_event.wait(timeout=3.0), "stream_tts_to_speaker deadlocked on barge-in"
    t.join(timeout=2.0)


def test_transcription_tools_fixes(tmp_path, monkeypatch):
    from tools import transcription_tools as stt

    # #13a: _resolve_openai_audio_client_config honors cfg_base_url with env key
    monkeypatch.setattr(
        stt,
        "_load_stt_config",
        lambda: {"openai": {"base_url": "https://proxy.example/v1"}},
    )
    monkeypatch.setattr(stt, "resolve_openai_audio_api_key", lambda: "env-openai-key")
    key, base = stt._resolve_openai_audio_client_config()
    assert key == "env-openai-key"
    assert base == "https://proxy.example/v1"

    # #13b: explicit provider == "mistral" allowed even when _HAS_MISTRAL is False
    monkeypatch.setattr(stt, "_HAS_MISTRAL", False)
    monkeypatch.setattr(stt, "_resolve_provider_key", lambda env, _p: "mistral-key" if env == "MISTRAL_API_KEY" else "")
    assert stt._get_provider({"provider": "mistral"}) == "mistral"

    # #13c: _try_lazy_install_stt sets _HAS_FASTER_WHISPER = True
    monkeypatch.setattr(stt, "_HAS_FASTER_WHISPER", False)
    monkeypatch.setattr("tools.lazy_deps.ensure", lambda *_a, **_kw: None)
    monkeypatch.setattr("importlib.util.find_spec", lambda name: object() if name == "faster_whisper" else None)
    assert stt._try_lazy_install_stt() is True
    assert stt._HAS_FASTER_WHISPER is True

    # #16: _convert_caf_to_wav writes to a temp file, never clobbering sibling <stem>.wav
    src_caf = tmp_path / "voice.caf"
    src_caf.write_bytes(b"caff")
    sibling_wav = tmp_path / "voice.wav"
    sibling_wav.write_bytes(b"KEEP_ME")

    def _fake_run(cmd, **_kw):
        Path(cmd[-1]).write_bytes(b"RIFFconverted")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(stt, "_find_ffmpeg_binary", lambda: "ffmpeg")
    monkeypatch.setattr(stt.subprocess, "run", _fake_run)
    tmp_wav = stt._convert_caf_to_wav(str(src_caf))
    try:
        assert tmp_wav is not None
        assert Path(tmp_wav) != sibling_wav
        assert sibling_wav.read_bytes() == b"KEEP_ME"
    finally:
        if tmp_wav and os.path.exists(tmp_wav):
            os.unlink(tmp_wav)


def test_voice_mode_stops_prior_playback_and_windows_non_wav_fallback(tmp_path, monkeypatch):
    import tools.voice_mode as vm

    mp3 = tmp_path / "clip.mp3"
    mp3.write_bytes(b"ID3fake")

    stopped = {"called": 0}
    orig_stop = vm.stop_playback

    def _spy_stop():
        stopped["called"] += 1
        orig_stop()

    cmds = []

    def _fake_popen(cmd, **_kw):
        cmds.append(cmd)
        proc = MagicMock()
        proc.wait.return_value = 0
        proc.returncode = 0
        return proc

    monkeypatch.setattr(vm, "stop_playback", _spy_stop)
    monkeypatch.setattr(vm.platform, "system", lambda: "Windows")
    monkeypatch.setattr(
        vm.shutil,
        "which",
        lambda name: "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
        if "powershell" in name.lower()
        else None,
    )
    monkeypatch.setattr(vm.subprocess, "Popen", _fake_popen)

    assert vm.play_audio_file(str(mp3)) is True
    assert stopped["called"] == 1
    assert cmds and "powershell" in cmds[0][0].lower()


def test_wake_word_numeric_selector_wdm_disambiguation_multilingual_and_atomic_download(tmp_path, monkeypatch):
    from tools import wake_word as ww

    # #6a: digit-only string selector converted to int
    assert ww._input_device({"input_device": "65"}) == 65
    assert ww._input_device({"input_device": " 0 "}) == 0

    # #6b: device present in WASAPI + WDM-KS still gets ", Windows WASAPI" selector
    fake_hostapis = [{"name": "Windows WASAPI"}, {"name": "Windows WDM-KS"}]
    fake_devices = [
        {"name": "USB Mic", "max_input_channels": 1, "default_samplerate": 16000.0, "hostapi": 0},
        {"name": "USB Mic", "max_input_channels": 1, "default_samplerate": 16000.0, "hostapi": 1},
    ]
    fake_sd = SimpleNamespace(
        default=SimpleNamespace(device=(0, 0)),
        query_devices=lambda: fake_devices,
        query_hostapis=lambda: fake_hostapis,
    )
    monkeypatch.setattr(ww, "_import_audio", lambda: (fake_sd, None))
    devs = ww.list_input_devices()
    assert len(devs) == 1
    assert devs[0]["selector"] == "USB Mic, Windows WASAPI"

    # #58 #16 + #59 #7a/b: Multilingual EN + ZH profile routing runs BOTH spotters in parallel
    en_dir = tmp_path / "en_model"
    zh_dir = tmp_path / "zh_model"
    for d, is_en in ((en_dir, True), (zh_dir, False)):
        d.mkdir()
        (d / "tokens.txt").write_text("a 1\n", encoding="utf-8")
        if is_en:
            (d / "bpe.model").write_bytes(b"bpe")
        for f in ("encoder-1.onnx", "decoder-1.onnx", "joiner-1.onnx"):
            (d / f).write_bytes(b"x")

    created_kw_files = []

    class _FakeSpotter:
        def __init__(self, **kw):
            created_kw_files.append(kw["keywords_file"])

        def create_stream(self):
            return SimpleNamespace(accept_waveform=lambda *_a: None)

        def is_ready(self, _s):
            return False

    fake_sherpa = types.ModuleType("sherpa_onnx")
    fake_sherpa.KeywordSpotter = _FakeSpotter
    fake_sherpa.text2token = lambda texts, **_kw: [["tok"] for _ in texts]
    monkeypatch.setitem(sys.modules, "sherpa_onnx", fake_sherpa)
    orig_ensure_sherpa_model = ww._ensure_sherpa_model
    monkeypatch.setattr("tools.lazy_deps.ensure", lambda *_a, **_kw: None)
    monkeypatch.setattr(ww, "_ensure_sherpa_model", lambda *, language="en": zh_dir if language == "zh" else en_dir)
    monkeypatch.setattr(ww, "enrolled_profile_phrases", lambda: {"zh_prof": "你好星猫"})

    eng = ww._SherpaKwsEngine({"phrase": "hey\thermes@home", "profile_routing": True, "sherpa": {"language": "auto"}})
    try:
        assert len(eng._spotters) == 2
        all_kw_text = "\n".join(Path(p).read_text(encoding="utf-8") for p in created_kw_files)
        assert "@HEY_HERMES_HOME" in all_kw_text
        assert "@你好星猫" in all_kw_text
    finally:
        eng.close()
    assert all(not os.path.exists(p) for p in created_kw_files)

    # #7c: _ensure_sherpa_model downloads with timeout and extracts atomically with sentinel
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:bz2") as tf:
        for fname in ("tokens.txt", "encoder-1.onnx", "decoder-1.onnx", "joiner-1.onnx"):
            data = b"ok"
            ti = tarfile.TarInfo(name=f"{ww._SHERPA_KWS_MODEL_DIR}/{fname}")
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    archive_bytes = buf.getvalue()

    class _FakeResp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

    seen_timeout = {}

    def _fake_urlopen(req, timeout=None):
        seen_timeout["timeout"] = timeout
        return _FakeResp(archive_bytes)

    monkeypatch.setattr(ww, "_ensure_sherpa_model", orig_ensure_sherpa_model)
    dl_root = tmp_path / "dl"
    # Pre-seed an incomplete target (tokens.txt only) to verify it gets re-downloaded & replaced
    incomplete = dl_root / ww._SHERPA_KWS_MODEL_DIR
    incomplete.mkdir(parents=True)
    (incomplete / "tokens.txt").write_text("partial", encoding="utf-8")

    with patch("urllib.request.urlopen", side_effect=_fake_urlopen):
        res_dir = ww._ensure_sherpa_model(root=dl_root, language="en")
    assert seen_timeout["timeout"] is not None and seen_timeout["timeout"] > 0
    assert (res_dir / ".complete").exists()
    assert (res_dir / "encoder-1.onnx").exists()
