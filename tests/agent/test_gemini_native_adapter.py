"""Tests for the native Google AI Studio Gemini adapter."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest


class DummyResponse:
    def __init__(self, status_code=200, payload=None, headers=None, text=None):
        self.status_code = status_code
        self._payload = payload or {}
        self.headers = headers or {}
        self.text = text if text is not None else json.dumps(self._payload)

    def json(self):
        return self._payload











def test_followup_user_turn_is_not_merged_into_function_response_turn():
    """Human follow-up after tool results must stay its own user content.

    The split pair is kept alternation-valid by interposing a placeholder
    model turn between the functionResponse content and the human text
    content (mirrors gemini-cli#28700's INTERRUPTED_RESPONSE_PLACEHOLDER).

    Scope: only the functionResponse↔human-text boundary. Ordinary same-role
    merges (parallel tool results, back-to-back plain user texts) remain
    required for Gemini alternation and are covered by sibling tests.
    """
    from agent.gemini_native_adapter import (
        _INTERRUPTED_RESPONSE_PLACEHOLDER,
        _build_gemini_contents,
    )

    messages = [
        {"role": "user", "content": "Load the skill"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {
                        "name": "skill_view",
                        "arguments": '{"name":"hermes-agent"}',
                    },
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_1", "content": "loaded"},
        {"role": "user", "content": "Continue"},
    ]

    contents, _ = _build_gemini_contents(messages)

    assert [content["role"] for content in contents] == [
        "user",
        "model",
        "user",
        "model",
        "user",
    ]
    assert "functionResponse" in contents[2]["parts"][0]
    assert contents[3]["parts"] == [{"text": _INTERRUPTED_RESPONSE_PLACEHOLDER}]
    assert contents[-1]["parts"] == [{"text": "Continue"}]


def test_parallel_tool_results_merge_into_one_user_content():
    """Gemini requires strict user/model alternation; two consecutive `user`
    contents are rejected with HTTP 400. Parallel tool calls produce two tool
    results in a row, so their functionResponses must be grouped into a single
    user content instead of two consecutive ones."""
    from agent.gemini_native_adapter import _build_gemini_contents

    messages = [
        {"role": "user", "content": "Read a.txt and b.txt"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "call_1", "type": "function",
                 "function": {"name": "read_file", "arguments": '{"path": "a.txt"}'}},
                {"id": "call_2", "type": "function",
                 "function": {"name": "read_file", "arguments": '{"path": "b.txt"}'}},
            ],
        },
        {"role": "tool", "tool_call_id": "call_1", "content": "AAA"},
        {"role": "tool", "tool_call_id": "call_2", "content": "BBB"},
    ]

    contents, _ = _build_gemini_contents(messages)
    roles = [c["role"] for c in contents]

    # No two adjacent contents may share a role.
    assert all(roles[i] != roles[i - 1] for i in range(1, len(roles))), roles
    assert roles == ["user", "model", "user"]

    # Both parallel functionResponses land in the single trailing user content.
    response_parts = [
        p for p in contents[2]["parts"] if "functionResponse" in p
    ]
    outputs = [p["functionResponse"]["response"]["output"] for p in response_parts]
    assert outputs == ["AAA", "BBB"]


def test_consecutive_user_messages_merge_for_gemini_alternation():
    """Back-to-back user messages must also be merged, not sent as two
    consecutive user contents."""
    from agent.gemini_native_adapter import _build_gemini_contents

    messages = [
        {"role": "user", "content": "first"},
        {"role": "user", "content": "second"},
        {"role": "assistant", "content": "ok"},
    ]
    contents, _ = _build_gemini_contents(messages)
    roles = [c["role"] for c in contents]
    assert roles == ["user", "model"], roles




def test_translate_native_response_surfaces_reasoning_and_tool_calls():
    from agent.gemini_native_adapter import translate_gemini_response

    payload = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {"thought": True, "text": "thinking..."},
                        {"functionCall": {"name": "search", "args": {"q": "hermes"}}},
                    ]
                },
                "finishReason": "STOP",
            }
        ],
        "usageMetadata": {
            "promptTokenCount": 10,
            "candidatesTokenCount": 5,
            "totalTokenCount": 15,
        },
    }

    response = translate_gemini_response(payload, model="gemini-2.5-flash")
    choice = response.choices[0]
    assert choice.finish_reason == "tool_calls"
    assert choice.message.reasoning == "thinking..."
    assert choice.message.tool_calls[0].function.name == "search"
    assert json.loads(choice.message.tool_calls[0].function.arguments) == {"q": "hermes"}


def test_native_client_uses_x_goog_api_key_and_native_models_endpoint(monkeypatch):
    from agent.gemini_native_adapter import GeminiNativeClient

    recorded = {}

    class DummyHTTP:
        def post(self, url, json=None, headers=None, timeout=None):
            recorded["url"] = url
            recorded["json"] = json
            recorded["headers"] = headers
            return DummyResponse(
                payload={
                    "candidates": [
                        {
                            "content": {"parts": [{"text": "hello"}]},
                            "finishReason": "STOP",
                        }
                    ],
                    "usageMetadata": {
                        "promptTokenCount": 1,
                        "candidatesTokenCount": 1,
                        "totalTokenCount": 2,
                    },
                }
            )

        def close(self):
            return None

    monkeypatch.setattr("agent.gemini_native_adapter.httpx.Client", lambda *a, **k: DummyHTTP())

    client = GeminiNativeClient(api_key="AIza-test", base_url="https://generativelanguage.googleapis.com/v1beta")
    response = client.chat.completions.create(
        model="gemini-2.5-flash",
        messages=[{"role": "user", "content": "Hello"}],
    )

    assert recorded["url"] == "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
    assert recorded["headers"]["x-goog-api-key"] == "AIza-test"
    assert "Authorization" not in recorded["headers"]
    assert response.choices[0].message.content == "hello"








def test_native_client_accepts_injected_http_client():
    from agent.gemini_native_adapter import GeminiNativeClient

    injected = SimpleNamespace(close=lambda: None)
    client = GeminiNativeClient(api_key="AIza-test", http_client=injected)
    assert client._http is injected


def test_native_client_rejects_empty_api_key_with_actionable_message():
    """Empty/whitespace api_key must raise at construction, not produce a cryptic
    Google GFE 'Error 400 (Bad Request)!!1' HTML page on the first request."""
    from agent.gemini_native_adapter import GeminiNativeClient

    for bad in ("", "   ", None):
        with pytest.raises(RuntimeError) as excinfo:
            GeminiNativeClient(api_key=bad)  # type: ignore[arg-type]
        msg = str(excinfo.value)
        assert "GOOGLE_API_KEY" in msg and "GEMINI_API_KEY" in msg
        assert "aistudio.google.com" in msg


@pytest.mark.asyncio
async def test_async_native_client_streams_without_requiring_async_iterator_from_sync_client():
    from agent.gemini_native_adapter import AsyncGeminiNativeClient

    chunk = SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="hi"), finish_reason=None)])
    sync_stream = iter([chunk])

    def _advance(iterator):
        try:
            return False, next(iterator)
        except StopIteration:
            return True, None

    sync_client = SimpleNamespace(
        api_key="AIza-test",
        base_url="https://generativelanguage.googleapis.com/v1beta",
        chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **kwargs: sync_stream)),
        _advance_stream_iterator=_advance,
        close=lambda: None,
    )

    async_client = AsyncGeminiNativeClient(sync_client)
    stream = await async_client.chat.completions.create(stream=True)
    collected = []
    async for item in stream:
        collected.append(item)
    assert collected == [chunk]


def test_stream_event_translation_emits_tool_call_delta_with_stable_index():
    from agent.gemini_native_adapter import translate_stream_event

    tool_call_indices = {}
    event_with_id = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {"functionCall": {"id": "call_search_1", "name": "search", "args": {"q": "abc"}}}
                    ]
                },
                "finishReason": "STOP",
            }
        ]
    }

    first = translate_stream_event(event_with_id, model="gemini-2.5-flash", tool_call_indices=tool_call_indices)
    second = translate_stream_event(event_with_id, model="gemini-2.5-flash", tool_call_indices=tool_call_indices)

    assert first[0].choices[0].delta.tool_calls[0].index == 0
    assert second[0].choices[0].delta.tool_calls[0].index == 0
    assert first[0].choices[0].delta.tool_calls[0].id == "call_search_1"
    assert second[0].choices[0].delta.tool_calls[0].id == "call_search_1"
    assert first[0].choices[0].delta.tool_calls[0].function.arguments == '{"q": "abc"}'
    assert second[0].choices[0].delta.tool_calls[0].function.arguments == ""
    assert first[-1].choices[0].finish_reason == "tool_calls"

    # Un-ID'd identical parallel calls in consecutive SSE chunks must get distinct indices.
    unkeyed_indices = {}
    event_no_id = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {"functionCall": {"name": "search", "args": {"q": "abc"}}}
                    ]
                },
            }
        ]
    }
    p1 = translate_stream_event(event_no_id, model="gemini-2.5-flash", tool_call_indices=unkeyed_indices)
    p2 = translate_stream_event(event_no_id, model="gemini-2.5-flash", tool_call_indices=unkeyed_indices)
    assert p1[0].choices[0].delta.tool_calls[0].index == 0
    assert p2[0].choices[0].delta.tool_calls[0].index == 1
    assert p1[0].choices[0].delta.tool_calls[0].id != p2[0].choices[0].delta.tool_calls[0].id
    assert p2[0].choices[0].delta.tool_calls[0].function.arguments == '{"q": "abc"}'










# ---------------------------------------------------------------------------
# X-Goog-Api-Client header tests
# ---------------------------------------------------------------------------


def test_prohibited_content_and_safety_finish_reasons_map_to_content_filter():
    from agent.gemini_native_adapter import (
        _map_gemini_finish_reason,
        translate_gemini_response,
        translate_stream_event,
    )

    for reason in (
        "SAFETY",
        "RECITATION",
        "PROHIBITED_CONTENT",
        "BLOCKLIST",
        "SPII",
        "IMAGE_SAFETY",
        "IMAGE_PROHIBITED_CONTENT",
        "IMAGE_RECITATION",
        "MODEL_ARMOR",
        "ESCALATION",
        "PUP_LIMITED_DISABLED",
    ):
        assert _map_gemini_finish_reason(reason) == "content_filter", reason

    assert _map_gemini_finish_reason("MAX_TOKENS") == "length"
    assert _map_gemini_finish_reason("CONTINUATION") == "length"
    assert _map_gemini_finish_reason("STOP") == "stop"

    # Streaming partial text followed by PROHIBITED_CONTENT + finishMessage
    tool_call_indices = {}
    first = translate_stream_event(
        {"candidates": [{"content": {"parts": [{"text": "五"}]}}]},
        model="gemini-4-carbon",
        tool_call_indices=tool_call_indices,
    )
    assert first[0].choices[0].delta.content == "五"

    second = translate_stream_event(
        {
            "candidates": [
                {
                    "content": {"parts": []},
                    "finishReason": "PROHIBITED_CONTENT",
                    "finishMessage": "The model output could not be generated.",
                }
            ],
            "usageMetadata": {
                "promptTokenCount": 100,
                "candidatesTokenCount": 1,
                "totalTokenCount": 101,
            },
        },
        model="gemini-4-carbon",
        tool_call_indices=tool_call_indices,
    )
    assert second[-1].choices[0].finish_reason == "content_filter"
    assert "[PROHIBITED_CONTENT]" in (second[-1].choices[0].delta.refusal or "")
    assert "could not be generated" in (second[-1].choices[0].delta.refusal or "")

    # Prompt-level blockReason when candidates is empty
    blocked_prompt = translate_gemini_response(
        {
            "promptFeedback": {
                "blockReason": "PROHIBITED_CONTENT",
                "blockReasonMessage": "Prompt blocked due to policy.",
            }
        },
        model="gemini-4-carbon",
    )
    assert blocked_prompt.choices[0].finish_reason == "content_filter"
    assert "PROHIBITED_CONTENT" in (blocked_prompt.choices[0].message.refusal or "")


def test_build_gemini_request_uses_65536_default_output_ceiling():
    from agent.gemini_native_adapter import GEMINI_DEFAULT_MAX_OUTPUT_TOKENS, build_gemini_request

    wire = build_gemini_request(
        messages=[{"role": "user", "content": "hi"}],
        model="gemini-4-hydrogen",
        max_tokens=None,
    )
    assert GEMINI_DEFAULT_MAX_OUTPUT_TOKENS == 65536
    assert wire["generationConfig"]["maxOutputTokens"] == 65536


def test_stream_parallel_same_tool_calls_without_thought_signatures_stay_separate():
    import httpx
    from agent.gemini_native_adapter import GeminiNativeClient

    sse_events = [
        {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"functionCall": {"name": "skill_view", "args": {"name": "colab-cli-gpu"}}}
                        ]
                    }
                }
            ]
        },
        {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"functionCall": {"name": "skill_view", "args": {"name": "style-lora-training-protocol"}}}
                        ]
                    },
                    "finishReason": "STOP",
                }
            ],
            "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 12, "totalTokenCount": 22},
        },
    ]
    sse_body = "".join(f"data: {json.dumps(ev)}\n\n" for ev in sse_events)

    def handler(_req):
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=sse_body,
        )

    with GeminiNativeClient(
        api_key="test-key",
        base_url="https://aiplatform.googleapis.com/v1beta1/projects/p/locations/global/publishers/google",
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
    ) as client:
        chunks = list(
            client.chat.completions.create(
                model="google/gemini-4-hydrogen",
                messages=[{"role": "user", "content": "view both skills"}],
                stream=True,
            )
        )

    acc = {}
    for chunk in chunks:
        for choice in chunk.choices:
            for tc in choice.delta.tool_calls or []:
                slot = acc.setdefault(tc.index, {"id": "", "name": "", "arguments": ""})
                if tc.id:
                    slot["id"] = tc.id
                if tc.function and tc.function.name:
                    slot["name"] += tc.function.name
                if tc.function and tc.function.arguments:
                    slot["arguments"] += tc.function.arguments

    assert sorted(acc.keys()) == [0, 1]
    assert acc[0]["id"] != acc[1]["id"]
    assert json.loads(acc[0]["arguments"]) == {"name": "colab-cli-gpu"}
    assert json.loads(acc[1]["arguments"]) == {"name": "style-lora-training-protocol"}


def test_malformed_function_call_surfaces_provider_finish_and_trailing_usage(caplog):
    import logging
    import httpx
    from agent.gemini_native_adapter import (
        GeminiNativeClient,
        translate_gemini_response,
        translate_stream_event,
    )

    caplog.set_level(logging.WARNING)
    # 1) Non-streaming MALFORMED_FUNCTION_CALL preserves provider_finish_reason & logs warning
    non_stream = translate_gemini_response(
        {
            "candidates": [
                {
                    "content": {"parts": []},
                    "finishReason": "MALFORMED_FUNCTION_CALL",
                    "finishMessage": "Malformed JSON arguments for terminal.",
                }
            ],
            "usageMetadata": {"promptTokenCount": 50, "candidatesTokenCount": 0, "thoughtsTokenCount": 120},
        },
        model="gemini-4-hydrogen",
    )
    assert non_stream.choices[0].finish_reason == "stop"
    assert non_stream.choices[0].provider_finish_reason == "MALFORMED_FUNCTION_CALL"
    assert "Malformed JSON arguments" in non_stream.choices[0].provider_finish_message
    assert non_stream.usage.completion_tokens == 120
    assert any("MALFORMED_FUNCTION_CALL" in r.message for r in caplog.records)

    # 2) Streaming empty-candidates trailing usage chunk is preserved AND missing-trailing-newline SSE flushes
    usage_only = translate_stream_event(
        {"usageMetadata": {"promptTokenCount": 50, "candidatesTokenCount": 0, "thoughtsTokenCount": 88}},
        model="gemini-4-hydrogen",
        tool_call_indices={},
    )
    assert len(usage_only) == 1
    assert usage_only[0].choices == []
    assert usage_only[0].usage.completion_tokens_details.reasoning_tokens == 88

    sse_no_trailing_nl = (
        'data: {"candidates":[{"content":{"parts":[]},"finishReason":"MALFORMED_FUNCTION_CALL","finishMessage":"bad call"}]}\n\n'
        'data: {"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":0,"thoughtsTokenCount":33}}'
    )
    with GeminiNativeClient(
        api_key="test-key",
        http_client=httpx.Client(
            transport=httpx.MockTransport(
                lambda _req: httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=sse_no_trailing_nl,
                )
            )
        ),
    ) as client:
        chunks = list(
            client.chat.completions.create(
                model="gemini-4-hydrogen",
                messages=[{"role": "user", "content": "hi"}],
                stream=True,
            )
        )
    assert any(
        ch.choices and getattr(ch.choices[0], "provider_finish_reason", None) == "MALFORMED_FUNCTION_CALL"
        for ch in chunks
    )
    assert any(getattr(ch, "usage", None) and ch.usage.completion_tokens == 33 for ch in chunks)


def test_transient_transport_error_retries_once_on_single_endpoint(monkeypatch):
    import time as _time
    import httpx
    from agent.gemini_native_adapter import GeminiNativeClient

    monkeypatch.setattr(_time, "sleep", lambda _s: None)
    attempts = []

    def handler(_req):
        attempts.append(1)
        if len(attempts) == 1:
            raise httpx.ReadError("[SSL: UNEXPECTED_EOF_WHILE_READING]")
        event = {"candidates": [{"content": {"parts": [{"text": "reconnected-ok"}]}, "finishReason": "STOP"}]}
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="data: " + json.dumps(event) + "\n\n",
        )

    statuses = []
    with GeminiNativeClient(
        api_key="test-key",
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
    ) as client:
        client._status_callback = statuses.append
        chunks = list(
            client.chat.completions.create(
                model="gemini-4-hydrogen",
                messages=[{"role": "user", "content": "hi"}],
                stream=True,
            )
        )
    assert len(attempts) == 2
    assert "".join(c.choices[0].delta.content or "" for c in chunks if c.choices) == "reconnected-ok"
    assert any("ReadError" in s for s in statuses)


def test_gemini_http_error_parses_retry_info_and_retry_in_message():
    import httpx
    from agent.gemini_native_adapter import gemini_http_error

    resp_details = httpx.Response(
        429,
        json={
            "error": {
                "code": 429,
                "status": "RESOURCE_EXHAUSTED",
                "message": "Quota exceeded. Please retry in 11.89s.",
                "details": [
                    {
                        "@type": "type.googleapis.com/google.rpc.RetryInfo",
                        "retryDelay": "12s",
                    }
                ],
            }
        },
    )
    err1 = gemini_http_error(resp_details)
    assert err1.retry_after == 12.0

    resp_msg = httpx.Response(
        429,
        json={
            "error": {
                "code": 429,
                "status": "RESOURCE_EXHAUSTED",
                "message": "Quota exceeded.\nPlease retry in 11.8s.",
            }
        },
    )
    err2 = gemini_http_error(resp_msg)
    assert err2.retry_after == pytest.approx(12.05)









