"""Regression tests for Gemini/OpenRouter thinking-only & MALFORMED_RESPONSE recovery."""

from types import SimpleNamespace

from agent.chat_completion_helpers import build_api_kwargs
from agent.conversation_compression import _strip_ephemeral_scaffolding_for_compaction
from agent.conversation_loop import (
    _CODEX_INCOMPLETE_NUDGE,
    _extract_provider_finish_reason,
    _last_turn_ended_with_tool,
    _malformed_response_recovery_reasoning_config,
    _should_nudge_instead_of_thinking_prefill,
    _stepped_down_reasoning_config_for_recovery,
)
from agent.transports.chat_completions import ChatCompletionsTransport
from run_agent import AIAgent


def _make_agent(
    *,
    provider: str = "openrouter_flex",
    base_url: str = "https://openrouter.ai/api/v1",
    model: str = "google/gemini-4-hydrogen",
    reasoning_config=None,
):
    transport = ChatCompletionsTransport()
    agent = SimpleNamespace(
        provider=provider,
        base_url=base_url,
        _base_url_lower=base_url.lower(),
        model=model,
        tools=[],
        api_mode="chat_completions",
        max_tokens=None,
        reasoning_config=reasoning_config if reasoning_config is not None else {"enabled": True, "effort": "high"},
        request_overrides=None,
        session_id="sess-test-1",
        openrouter_min_coding_score=None,
        _ollama_num_ctx=None,
        _ephemeral_max_output_tokens=None,
        _ephemeral_reasoning_config=None,
        _get_transport=lambda: transport,
        _resolved_api_call_timeout=lambda: 120.0,
        _max_tokens_param=lambda n: {"max_tokens": n},
        _supports_reasoning_extra_body=lambda: True,
        _prepare_messages_for_non_vision_model=lambda msgs: msgs,
        _is_copilot_url=lambda: False,
        _is_openrouter_url=lambda: "openrouter.ai" in base_url,
        _is_qwen_portal=lambda: False,
        providers_allowed=None,
        providers_ignored=None,
        providers_order=None,
        provider_sort=None,
        provider_require_parameters=False,
        provider_data_collection=None,
        _github_models_reasoning_extra_body=lambda: None,
        _lmstudio_reasoning_options_cached=lambda: None,
        _qwen_prepare_chat_messages=None,
        _qwen_prepare_chat_messages_inplace=None,
    )
    return agent


def test_gemini_via_openrouter_uses_user_nudge_not_bare_prefill():
    or_gemini = _make_agent(
        provider="openrouter_flex",
        base_url="https://openrouter.ai/api/v1",
        model="google/gemini-4-hydrogen",
    )
    assert _should_nudge_instead_of_thinking_prefill(or_gemini) is True

    native_gemini = _make_agent(
        provider="gemini",
        base_url="https://generativelanguage.googleapis.com/v1beta",
        model="gemini-4-hydrogen",
    )
    assert _should_nudge_instead_of_thinking_prefill(native_gemini) is True

    non_gemini = _make_agent(
        provider="openrouter",
        base_url="https://openrouter.ai/api/v1",
        model="deepseek/deepseek-r1",
    )
    assert _should_nudge_instead_of_thinking_prefill(non_gemini) is False


def test_stepped_down_reasoning_config_protects_official_google_and_never_drops_below_medium():
    # Official Google channels must never be altered.
    for provider, base_url in [
        ("vertex", "https://aiplatform.googleapis.com/v1beta1"),
        ("gemini", "https://generativelanguage.googleapis.com/v1beta"),
        ("custom_gemini", "https://generativelanguage.googleapis.com/v1beta/openai"),
    ]:
        agent = _make_agent(provider=provider, base_url=base_url, model="gemini-4-hydrogen")
        assert _stepped_down_reasoning_config_for_recovery(agent) is None

    # High / Max / XHigh / Ultra on OpenRouter step down to medium only.
    for effort in ("high", "xhigh", "max", "ultra"):
        or_agent = _make_agent(
            provider="openrouter_flex",
            base_url="https://openrouter.ai/api/v1",
            model="google/gemini-4-hydrogen",
            reasoning_config={"enabled": True, "effort": effort},
        )
        assert _stepped_down_reasoning_config_for_recovery(or_agent) == {"enabled": True, "effort": "medium"}

    # Medium MUST NOT drop to low (low triggers deterministic MALFORMED_RESPONSE on Gemini 4).
    med_agent = _make_agent(reasoning_config={"enabled": True, "effort": "medium"})
    assert _stepped_down_reasoning_config_for_recovery(med_agent) is None

    # Already low or disabled -> no-op.
    low_agent = _make_agent(reasoning_config={"enabled": True, "effort": "low"})
    assert _stepped_down_reasoning_config_for_recovery(low_agent) is None

    off_agent = _make_agent(reasoning_config={"enabled": False, "effort": "high"})
    assert _stepped_down_reasoning_config_for_recovery(off_agent) is None


def test_malformed_response_recovery_reasoning_config():
    # Official Google channels are never altered on any attempt.
    official = _make_agent(
        provider="vertex",
        base_url="https://aiplatform.googleapis.com/v1beta1",
        model="gemini-4-hydrogen",
        reasoning_config={"enabled": True, "effort": "low"},
    )
    for attempt in range(1, 7):
        assert _malformed_response_recovery_reasoning_config(official, attempt) is None

    # OpenRouter at medium: keep identical params for attempts 1-3 (cache hit), then try high (never low!).
    med = _make_agent(reasoning_config={"enabled": True, "effort": "medium"})
    assert _malformed_response_recovery_reasoning_config(med, 1) is None
    assert _malformed_response_recovery_reasoning_config(med, 2) is None
    assert _malformed_response_recovery_reasoning_config(med, 3) is None
    assert _malformed_response_recovery_reasoning_config(med, 4) == {"enabled": True, "effort": "high"}

    # OpenRouter at high: keep identical for 1-2, step to medium on 3+.
    high = _make_agent(reasoning_config={"enabled": True, "effort": "high"})
    assert _malformed_response_recovery_reasoning_config(high, 1) is None
    assert _malformed_response_recovery_reasoning_config(high, 2) is None
    assert _malformed_response_recovery_reasoning_config(high, 3) == {"enabled": True, "effort": "medium"}

    # OpenRouter at low/minimal: rescue by bumping UP to medium from attempt 2+.
    for low_eff in ("low", "minimal"):
        low_ag = _make_agent(reasoning_config={"enabled": True, "effort": low_eff})
        assert _malformed_response_recovery_reasoning_config(low_ag, 1) is None
        assert _malformed_response_recovery_reasoning_config(low_ag, 2) == {"enabled": True, "effort": "medium"}


def test_extract_provider_finish_reason_reads_openrouter_native_finish_reason():
    msg = SimpleNamespace(content="", reasoning_content="thinking...")
    choice_attr = SimpleNamespace(finish_reason="error", native_finish_reason="MALFORMED_RESPONSE")
    resp_attr = SimpleNamespace(choices=[choice_attr])
    assert _extract_provider_finish_reason(resp_attr, msg) == "MALFORMED_RESPONSE"

    choice_extra = SimpleNamespace(
        finish_reason="error",
        model_extra={"native_finish_reason": "MALFORMED_RESPONSE"},
    )
    resp_extra = SimpleNamespace(choices=[choice_extra])
    assert _extract_provider_finish_reason(resp_extra, msg) == "MALFORMED_RESPONSE"

    msg_pfr = SimpleNamespace(content="", provider_finish_reason="MALFORMED_FUNCTION_CALL")
    assert _extract_provider_finish_reason(SimpleNamespace(choices=[]), msg_pfr) == "MALFORMED_FUNCTION_CALL"


def test_last_turn_ended_with_tool_avoids_false_positives():
    # Direct tool result at tail -> True
    assert _last_turn_ended_with_tool([
        {"role": "user", "content": "run"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "1"}]},
        {"role": "tool", "tool_call_id": "1", "content": "ok"},
    ]) is True

    # Tool result followed by Framework Attachment media wrapper -> True
    assert _last_turn_ended_with_tool([
        {"role": "assistant", "content": "", "tool_calls": [{"id": "1"}]},
        {"role": "tool", "tool_call_id": "1", "content": "Image loaded"},
        {"role": "user", "content": '[Framework Attachment: ref_id="1" from tool "vision_analyze"]'},
    ]) is True

    # Prior completed turn had a tool, then assistant stopped, then new user turn -> False!
    assert _last_turn_ended_with_tool([
        {"role": "tool", "tool_call_id": "1", "content": "todos"},
        {"role": "assistant", "content": "全部完成啦！", "finish_reason": "stop"},
        {"role": "user", "content": "展示给我看！"},
        {"role": "assistant", "content": "Interrupted by user."},
        {"role": "user", "content": "[System: model changed]\n\n展示给我看！"},
    ]) is False

    # Synthetic nudges after a real user message still resolve to False
    assert _last_turn_ended_with_tool([
        {"role": "tool", "tool_call_id": "1", "content": "todos"},
        {"role": "assistant", "content": "done"},
        {"role": "user", "content": "展示给我看！"},
        {"role": "assistant", "content": "(empty)", "_empty_recovery_synthetic": True},
        {"role": "user", "content": _CODEX_INCOMPLETE_NUDGE, "_empty_recovery_synthetic": True},
    ]) is False


def test_build_api_kwargs_consumes_ephemeral_reasoning_config_once():
    agent = _make_agent(
        provider="openrouter_flex",
        base_url="https://openrouter.ai/api/v1",
        model="google/gemini-4-hydrogen",
        reasoning_config={"enabled": True, "effort": "high"},
    )
    agent._ephemeral_reasoning_config = {"enabled": True, "effort": "medium"}

    first_kwargs = build_api_kwargs(agent, [{"role": "user", "content": _CODEX_INCOMPLETE_NUDGE}])
    assert first_kwargs["extra_body"]["reasoning"] == {"enabled": True, "effort": "medium"}
    assert agent._ephemeral_reasoning_config is None

    # Subsequent normal turn automatically returns to configured high effort.
    second_kwargs = build_api_kwargs(agent, [{"role": "user", "content": "next turn"}])
    assert second_kwargs["extra_body"]["reasoning"] == {"enabled": True, "effort": "high"}


def test_build_api_kwargs_consumes_ephemeral_tool_choice_once():
    agent = _make_agent(
        provider="vertex",
        base_url="https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p/locations/eu/publishers/google",
        model="google/gemini-4-hydrogen",
        reasoning_config={"enabled": True, "effort": "high"},
    )
    agent.tools = [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}}]
    agent._ephemeral_tool_choice = "none"

    first_kwargs = build_api_kwargs(agent, [{"role": "user", "content": "continue"}])
    assert first_kwargs["tool_choice"] == "none"
    assert first_kwargs["tools"] == agent.tools
    assert agent._ephemeral_tool_choice is None

    second_kwargs = build_api_kwargs(agent, [{"role": "user", "content": "next turn"}])
    assert "tool_choice" not in second_kwargs


def test_gemini_native_adapter_preserves_malformed_response_finish_reason():
    from agent.gemini_native_adapter import translate_gemini_response, translate_stream_event

    raw_event = {
        "candidates": [
            {
                "content": {"role": "model", "parts": [{"thought": True, "text": "Internal thought"}]},
                "finishReason": "MALFORMED_RESPONSE",
            }
        ],
        "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 12, "thoughtsTokenCount": 500, "totalTokenCount": 612},
    }

    # Streaming path
    chunks = translate_stream_event(raw_event, "gemini-4-hydrogen", {})
    finish_chunk = next(ch for ch in chunks if ch.choices and ch.choices[0].finish_reason)
    assert finish_chunk.choices[0].finish_reason == "error"
    assert finish_chunk.choices[0].provider_finish_reason == "MALFORMED_RESPONSE"

    # Non-streaming path
    resp = translate_gemini_response(raw_event, "gemini-4-hydrogen")
    assert resp.choices[0].finish_reason == "error"
    assert resp.choices[0].provider_finish_reason == "MALFORMED_RESPONSE"
    assert resp.choices[0].message.provider_finish_reason == "MALFORMED_RESPONSE"


def test_has_content_after_think_block_rejects_parroted_empty_sentinel():
    dummy = SimpleNamespace(_strip_think_blocks=lambda s: AIAgent._strip_think_blocks(None, s))
    assert AIAgent._has_content_after_think_block(dummy, "(empty)") is False
    assert AIAgent._has_content_after_think_block(dummy, "  (EMPTY)\n") is False
    assert AIAgent._has_content_after_think_block(dummy, "<think>internal</think> (empty)") is False
    assert AIAgent._has_content_after_think_block(dummy, "The output file is (empty) right now.") is True
    assert AIAgent._has_content_after_think_block(dummy, "第 10 集第 06 段已完成！") is True


def test_compaction_strips_ephemeral_empty_recovery_scaffolding():
    raw = [
        {"role": "user", "content": "继续"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "t", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "ok"},
        {"role": "assistant", "content": "(empty)", "_empty_recovery_synthetic": True},
        {"role": "user", "content": "You just executed tool calls...", "_empty_recovery_synthetic": True},
        {"role": "assistant", "content": "", "_thinking_prefill": True},
        {"role": "assistant", "content": "(empty)", "_empty_terminal_sentinel": True},
        {"role": "user", "content": "[Your active task list]", "_todo_snapshot_synthetic": True},
        {"role": "assistant", "content": "Real answer."},
    ]
    cleaned = _strip_ephemeral_scaffolding_for_compaction(raw)
    assert [m["content"] for m in cleaned] == [
        "继续",
        "",
        "ok",
        "[Your active task list]",
        "Real answer.",
    ]
