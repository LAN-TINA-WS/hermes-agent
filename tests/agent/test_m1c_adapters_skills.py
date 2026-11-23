"""Regression tests for Milestone M1C backend adapters and skill commands."""

from __future__ import annotations

import json
import logging
import textwrap
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest


# ---------------------------------------------------------------------------
# T1-P0-3 (Anthropic Adapter side): anthropic_content_blocks fallback & guards
# ---------------------------------------------------------------------------


def test_t1_p0_3_popped_anthropic_content_blocks_falls_back_cleanly():
    from agent.anthropic_adapter import convert_messages_to_anthropic

    msg = {
        "role": "assistant",
        "content": "[Summary of earlier turns]",
        "tool_calls": [],
    }
    _, out = convert_messages_to_anthropic(
        [{"role": "user", "content": "hi"}, msg],
        base_url="https://api.anthropic.com",
        model="claude-sonnet-4-6",
    )
    assistant = out[1]
    assert assistant["role"] == "assistant"
    assert assistant["content"] == [{"type": "text", "text": "[Summary of earlier turns]"}]
    assert "anthropic_content_blocks" not in assistant
    assert "_thinking_signature_invalidated" not in assistant


def test_t1_p0_3_compressed_summary_and_tool_calls_mismatch_ignore_stale_blocks():
    from agent.anthropic_adapter import convert_messages_to_anthropic

    # Case 1: _compressed_summary=True bypasses stale anthropic_content_blocks
    summary_msg = {
        "role": "assistant",
        "content": "Compacted summary",
        "_compressed_summary": True,
        "anthropic_content_blocks": [
            {"type": "thinking", "thinking": "old thought", "signature": "sig_old"},
            {"type": "tool_use", "id": "call_1", "name": "read_file", "input": {"path": "x"}},
        ],
    }
    _, out1 = convert_messages_to_anthropic(
        [{"role": "user", "content": "u"}, summary_msg],
        base_url="https://api.anthropic.com",
        model="claude-sonnet-4-6",
    )
    assert out1[1]["content"] == [{"type": "text", "text": "Compacted summary"}]

    # Case 2: tool_calls stripped to subset while stale anthropic_content_blocks remained
    stripped_msg = {
        "role": "assistant",
        "content": "Checking file",
        "tool_calls": [
            {"id": "call_keep", "type": "function", "function": {"name": "read_file", "arguments": '{"path": "a.py"}'}}
        ],
        "anthropic_content_blocks": [
            {"type": "thinking", "thinking": "stale plan", "signature": "sig_stale"},
            {"type": "tool_use", "id": "call_keep", "name": "read_file", "input": {"path": "a.py"}},
            {"type": "tool_use", "id": "call_orphan", "name": "terminal", "input": {"command": "ls"}},
        ],
        "reasoning_details": [
            {"type": "thinking", "thinking": "stale plan", "signature": "sig_stale"}
        ],
    }
    _, out2 = convert_messages_to_anthropic(
        [
            {"role": "user", "content": "go"},
            stripped_msg,
            {"role": "tool", "tool_call_id": "call_keep", "content": "ok"},
        ],
        base_url="https://api.anthropic.com",
        model="claude-sonnet-4-6",
    )
    assistant = out2[1]
    tool_uses = [b for b in assistant["content"] if b.get("type") == "tool_use"]
    assert [b["id"] for b in tool_uses] == ["call_keep"]
    # Thinking signature must be demoted to plain text since the block set changed
    assert not any(b.get("type") == "thinking" for b in assistant["content"])
    assert any(b.get("type") == "text" and b.get("text") == "stale plan" for b in assistant["content"])
    assert "_thinking_signature_invalidated" not in assistant


# ---------------------------------------------------------------------------
# T1-P0-6: merge signature invalidation & multi-system accumulation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "base_url",
    [
        "https://api.anthropic.com",
        "https://inference-api.nousresearch.com/v1",
    ],
)
def test_t1_p0_6_merge_consecutive_assistant_demotes_signed_thinking(base_url):
    from agent.anthropic_adapter import convert_messages_to_anthropic

    messages = [
        {"role": "user", "content": "hello"},
        {
            "role": "assistant",
            "content": "part 1",
            "reasoning_details": [
                {"type": "thinking", "thinking": "secret thought", "signature": "sig_abc"}
            ],
        },
        {
            "role": "assistant",
            "content": "part 2",
            "reasoning_details": [
                {"type": "thinking", "thinking": "second thought", "signature": "sig_def"}
            ],
        },
    ]
    _, out = convert_messages_to_anthropic(messages, base_url=base_url, model="claude-sonnet-4-6")
    assert len(out) == 2
    assistant = out[1]
    assert assistant["role"] == "assistant"
    assert "_thinking_signature_invalidated" not in assistant
    assert not any(b.get("type") in {"thinking", "redacted_thinking"} for b in assistant["content"])
    texts = [b.get("text") for b in assistant["content"] if b.get("type") == "text"]
    assert "secret thought" in texts
    assert "part 1" in texts
    assert "part 2" in texts


def test_t1_p0_6_accumulates_multiple_system_messages_without_overwriting():
    from agent.anthropic_adapter import convert_messages_to_anthropic

    # str + str + empty str
    sys1, _ = convert_messages_to_anthropic(
        [
            {"role": "system", "content": "Primary system prompt"},
            {"role": "system", "content": ""},
            {"role": "system", "content": "Secondary instructions"},
            {"role": "user", "content": "hi"},
        ]
    )
    assert sys1 == "Primary system prompt\n\nSecondary instructions"

    # cache_control list + str (must not mutate caller list)
    cached_list = [{"type": "text", "text": "Primary", "cache_control": {"type": "ephemeral"}}]
    sys2, _ = convert_messages_to_anthropic(
        [
            {"role": "system", "content": cached_list},
            {"role": "system", "content": "Appended"},
            {"role": "user", "content": "hi"},
        ]
    )
    assert len(cached_list) == 1
    assert sys2 == [
        {"type": "text", "text": "Primary", "cache_control": {"type": "ephemeral"}},
        {"type": "text", "text": "Appended"},
    ]

    # str + cache_control list
    sys3, _ = convert_messages_to_anthropic(
        [
            {"role": "system", "content": "Primary"},
            {"role": "system", "content": [{"type": "text", "text": "Cached", "cache_control": {"type": "ephemeral"}}]},
            {"role": "user", "content": "hi"},
        ]
    )
    assert sys3 == [
        {"type": "text", "text": "Primary"},
        {"type": "text", "text": "Cached", "cache_control": {"type": "ephemeral"}},
    ]

    # cache_control list + list (including missing text key safety)
    sys4, _ = convert_messages_to_anthropic(
        [
            {"role": "system", "content": [{"type": "text", "text": "A", "cache_control": {"type": "ephemeral"}}]},
            {"role": "system", "content": [{"type": "text", "text": "B"}]},
            {"role": "user", "content": "hi"},
        ]
    )
    assert sys4 == [
        {"type": "text", "text": "A", "cache_control": {"type": "ephemeral"}},
        {"type": "text", "text": "B"},
    ]


# ---------------------------------------------------------------------------
# T1-P1-1: manual-thinking max_tokens clamping & budget fitting
# ---------------------------------------------------------------------------


def test_t1_p1_1_manual_thinking_respects_context_length_and_clamp_flag():
    from agent.anthropic_adapter import build_anthropic_kwargs

    msgs = [{"role": "user", "content": "hi"}]
    rc = {"enabled": True, "effort": "high"}

    # Small context_length=12000 clamps max_tokens to 11999 and shrinks budget to 11999 - 4096
    kw1 = build_anthropic_kwargs(
        model="claude-sonnet-4-20250514",
        messages=msgs,
        tools=None,
        max_tokens=None,
        reasoning_config=rc,
        context_length=12000,
    )
    assert kw1["max_tokens"] == 11999
    assert kw1["thinking"] == {"type": "enabled", "budget_tokens": 11999 - 4096}
    assert kw1["temperature"] == 1

    # Tight context_length=3000 shrinks budget using minimum headroom (1024)
    kw2 = build_anthropic_kwargs(
        model="claude-sonnet-4-20250514",
        messages=msgs,
        tools=None,
        max_tokens=None,
        reasoning_config=rc,
        context_length=3000,
    )
    assert kw2["max_tokens"] == 2999
    assert kw2["thinking"] == {"type": "enabled", "budget_tokens": 2999 - 1024}

    # Tiny context_length=1500 omits thinking rather than violating cap
    kw3 = build_anthropic_kwargs(
        model="claude-sonnet-4-20250514",
        messages=msgs,
        tools=None,
        max_tokens=None,
        reasoning_config=rc,
        context_length=1500,
    )
    assert kw3["max_tokens"] == 1499
    assert "thinking" not in kw3
    assert "temperature" not in kw3

    # Explicit clamp_max_tokens=True preserves max_tokens=9936 even with 200k context
    kw4 = build_anthropic_kwargs(
        model="claude-sonnet-4-20250514",
        messages=msgs,
        tools=None,
        max_tokens=9936,
        reasoning_config=rc,
        context_length=200_000,
        clamp_max_tokens=True,
    )
    assert kw4["max_tokens"] == 9936
    assert kw4["thinking"] == {"type": "enabled", "budget_tokens": 9936 - 4096}

    # Explicit clamp_max_tokens=True with max_tokens=1500 omits thinking
    kw5 = build_anthropic_kwargs(
        model="claude-sonnet-4-20250514",
        messages=msgs,
        tools=None,
        max_tokens=1500,
        reasoning_config=rc,
        context_length=200_000,
        clamp_max_tokens=True,
    )
    assert kw5["max_tokens"] == 1500
    assert "thinking" not in kw5


# ---------------------------------------------------------------------------
# T1-P1-4 (Anthropic Adapter side): tool user screenshot eviction & audio/video
# ---------------------------------------------------------------------------


def test_t1_p1_4_evicts_tool_user_screenshots_but_keeps_human_images():
    from agent.anthropic_adapter import convert_messages_to_anthropic

    def _img(tag: str) -> dict:
        return {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{tag}"}}

    messages = [
        # Genuine human-uploaded image in turn 1 (must survive!)
        {"role": "user", "content": [{"type": "text", "text": "What is in this photo?"}, _img("HUMAN")]},
    ]
    # Add 5 tool-result + [Framework Attachment: ...] follow-up screenshot turns
    for i in range(5):
        call_id = f"call_{i}"
        messages.extend(
            [
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {"id": call_id, "type": "function", "function": {"name": "screenshot", "arguments": "{}"}}
                    ],
                },
                {"role": "tool", "tool_call_id": call_id, "content": f"ok {i}"},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": f'[Framework Attachment: ref_id="r{i}" from tool "screenshot"]'},
                        _img(f"TOOL_{i}"),
                    ],
                },
            ]
        )

    _, out = convert_messages_to_anthropic(messages)
    # Collect surviving image data payloads across all converted user messages
    surviving_images = []
    evicted_placeholders = 0
    for msg in out:
        if msg["role"] != "user" or not isinstance(msg["content"], list):
            continue
        for blk in msg["content"]:
            if blk.get("type") == "image":
                surviving_images.append(blk["source"]["data"])
            elif blk.get("type") == "text" and blk.get("text") == "[screenshot removed to save context]":
                evicted_placeholders += 1

    assert "HUMAN" in surviving_images
    assert surviving_images == ["HUMAN", "TOOL_2", "TOOL_3", "TOOL_4"]
    assert evicted_placeholders == 2


def test_t1_p1_4_converts_audio_and_video_parts_to_text_placeholders():
    from agent.anthropic_adapter import _convert_content_part_to_anthropic, convert_messages_to_anthropic

    audio_part = {"type": "input_audio", "input_audio": {"data": "AAAA", "format": "wav"}, "cache_control": {"type": "ephemeral"}}
    video_part = {"type": "video_url", "video_url": {"url": "https://example.com/a.mp4"}}
    fake_img_video = {"type": "image_url", "image_url": {"url": "data:video/mp4;base64,BBBB"}}
    fake_img_audio = {"type": "image_url", "image_url": {"url": "data:audio/wav;base64,CCCC"}}

    c_audio = _convert_content_part_to_anthropic(audio_part)
    assert c_audio == {
        "type": "text",
        "text": "[Audio attachment unsupported on Anthropic Messages API]",
        "cache_control": {"type": "ephemeral"},
    }
    assert _convert_content_part_to_anthropic(video_part) == {
        "type": "text",
        "text": "[Video attachment unsupported on Anthropic Messages API]",
    }
    assert _convert_content_part_to_anthropic(fake_img_video) == {
        "type": "text",
        "text": "[Video attachment unsupported on Anthropic Messages API]",
    }
    assert _convert_content_part_to_anthropic(fake_img_audio) == {
        "type": "text",
        "text": "[Audio attachment unsupported on Anthropic Messages API]",
    }

    _, out = convert_messages_to_anthropic(
        [
            {"role": "user", "content": [video_part, fake_img_audio]},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "a", "arguments": "{}"}}]},
            {
                "role": "tool",
                "tool_call_id": "c1",
                "content": {"_multimodal": True, "content": [fake_img_video, {"type": "audio_url", "audio_url": {"url": "x"}}]},
            },
        ]
    )
    user_blocks = out[0]["content"]
    assert all(b["type"] == "text" for b in user_blocks)
    tool_inner = out[2]["content"][0]["content"]
    assert all(b["type"] == "text" for b in tool_inner)


# ---------------------------------------------------------------------------
# T1-P2-2 (OAuth side): tool_choice wire name normalization
# ---------------------------------------------------------------------------


def test_t1_p2_2_oauth_tool_choice_prefixes_named_tools_only():
    from agent.anthropic_adapter import build_anthropic_kwargs

    tools = [
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "read",
                "parameters": {"type": "object", "properties": {}},
            },
        }
    ]
    msgs = [{"role": "user", "content": "hi"}]

    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice="read_file", is_oauth=True)["tool_choice"] == {
        "type": "tool",
        "name": "mcp__read_file",
    }
    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice="mcp_linear_get_issue", is_oauth=True)["tool_choice"] == {
        "type": "tool",
        "name": "mcp__linear_get_issue",
    }
    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice="mcp__already_prefixed", is_oauth=True)["tool_choice"] == {
        "type": "tool",
        "name": "mcp__already_prefixed",
    }
    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice={"type": "tool", "name": "read_file"}, is_oauth=True)["tool_choice"] == {
        "type": "tool",
        "name": "mcp__read_file",
    }
    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice={"type": "function", "function": {"name": "read_file"}}, is_oauth=True)["tool_choice"] == {
        "type": "tool",
        "name": "mcp__read_file",
    }
    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice="auto", is_oauth=True)["tool_choice"] == {"type": "auto"}
    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice="required", is_oauth=True)["tool_choice"] == {"type": "any"}
    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice=None, is_oauth=True)["tool_choice"] == {"type": "auto"}
    kw_none = build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice="none", is_oauth=True)
    assert "tools" not in kw_none
    assert build_anthropic_kwargs("claude-sonnet-4-6", msgs, tools, 1024, None, tool_choice="read_file", is_oauth=False)["tool_choice"] == {
        "type": "tool",
        "name": "read_file",
    }


# ---------------------------------------------------------------------------
# T1-P2-1: Gemini streaming tool-call coalescing & per-attempt header refresh
# ---------------------------------------------------------------------------


def test_t1_p2_1_parallel_identical_calls_without_id_stay_separate():
    from agent.gemini_native_adapter import GeminiNativeClient

    sse_body = (
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_time","args":{}}}]}}]}\n\n'
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_time","args":{}}}]},"finishReason":"STOP"}]}\n\n'
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse_body)

    with GeminiNativeClient(
        api_key="AIza-test",
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
    ) as client:
        chunks = list(
            client.chat.completions.create(
                model="gemini-2.5-flash",
                messages=[{"role": "user", "content": "times"}],
                stream=True,
            )
        )

    deltas = [
        tc
        for ch in chunks
        if ch.choices and ch.choices[0].delta.tool_calls
        for tc in ch.choices[0].delta.tool_calls
    ]
    assert [d.index for d in deltas] == [0, 1]
    assert deltas[0].id != deltas[1].id
    assert [d.function.arguments for d in deltas] == ["{}", "{}"]


def test_t1_p2_1_parallel_identical_nonempty_calls_without_id_stay_separate():
    from agent.gemini_native_adapter import translate_stream_event

    tool_call_indices = {}
    event = {
        "candidates": [
            {"content": {"parts": [{"functionCall": {"name": "read_file", "args": {"path": "a.txt"}}}]}}
        ]
    }
    c1 = translate_stream_event(event, model="gemini-2.5-flash", tool_call_indices=tool_call_indices)
    c2 = translate_stream_event(event, model="gemini-2.5-flash", tool_call_indices=tool_call_indices)
    assert c1[0].choices[0].delta.tool_calls[0].index == 0
    assert c2[0].choices[0].delta.tool_calls[0].index == 1
    assert c1[0].choices[0].delta.tool_calls[0].id != c2[0].choices[0].delta.tool_calls[0].id


def test_t1_p2_1_coalesces_matching_fc_id_and_strict_prefix_growth():
    from agent.gemini_native_adapter import translate_stream_event

    # Matching fc_id coalesces
    id_indices = {}
    ev_id = {
        "candidates": [
            {"content": {"parts": [{"functionCall": {"id": "call_same", "name": "get_time", "args": {}}}]}}
        ]
    }
    a1 = translate_stream_event(ev_id, model="gemini-2.5-flash", tool_call_indices=id_indices)
    a2 = translate_stream_event(ev_id, model="gemini-2.5-flash", tool_call_indices=id_indices)
    assert a1[0].choices[0].delta.tool_calls[0].index == 0
    assert a2[0].choices[0].delta.tool_calls[0].index == 0
    assert a2[0].choices[0].delta.tool_calls[0].function.arguments == ""

    # Strict prefix growth on pre-seeded partial slot coalesces, equal-length does not
    base_key = json.dumps(
        {"part_index": 0, "name": "search", "thought_signature": "", "call_id": ""},
        sort_keys=True,
    )
    prefix_indices = {
        f"{base_key}#0": {
            "index": 0,
            "id": "call_partial",
            "last_arguments": '{"q": "',
            "base_key": base_key,
            "seq": 0,
        }
    }
    ev_grow = {
        "candidates": [
            {"content": {"parts": [{"functionCall": {"name": "search", "args": {"q": "abc"}}}]}}
        ]
    }
    g1 = translate_stream_event(ev_grow, model="gemini-2.5-flash", tool_call_indices=prefix_indices)
    assert g1[0].choices[0].delta.tool_calls[0].index == 0
    assert g1[0].choices[0].delta.tool_calls[0].function.arguments == 'abc"}'

    # Subsequent identical args without fc_id opens index 1
    g2 = translate_stream_event(ev_grow, model="gemini-2.5-flash", tool_call_indices=prefix_indices)
    assert g2[0].choices[0].delta.tool_calls[0].index == 1


def test_t1_p2_1_stream_refreshes_callable_api_key_per_retry_and_failover():
    from agent.gemini_native_adapter import GeminiNativeClient
    import agent.vertex_adapter as va

    va.clear_vertex_region_throttles()

    # (a) Same-region thoughtSignature 400 retry refreshes token
    tokens_a = iter(["tok-1", "tok-2"])
    seen_auth_a = []

    def handler_retry(request: httpx.Request) -> httpx.Response:
        seen_auth_a.append(request.headers.get("authorization"))
        if len(seen_auth_a) == 1:
            return httpx.Response(
                400,
                json={"error": {"code": 400, "message": "Function call is missing a thought_signature"}},
            )
        ev = {"candidates": [{"content": {"parts": [{"text": "recovered"}]}, "finishReason": "STOP"}]}
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=f"data: {json.dumps(ev)}\n\n")

    ai_base = "https://aiplatform.googleapis.com/v1beta1/projects/p1/locations/global/publishers/google"
    with GeminiNativeClient(
        api_key=lambda: next(tokens_a),
        base_url=ai_base,
        http_client=httpx.Client(transport=httpx.MockTransport(handler_retry)),
    ) as c1:
        chunks = list(
            c1.chat.completions.create(
                model="google/gemini-2.5-flash",
                messages=[
                    {"role": "user", "content": "hi"},
                    {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": "call_1",
                                "type": "function",
                                "function": {"name": "search", "arguments": "{}"},
                                "extra_content": {"google": {"thought_signature": "bad_sig"}},
                            }
                        ],
                    },
                    {"role": "tool", "tool_call_id": "call_1", "content": "ok"},
                ],
                stream=True,
            )
        )
    assert "".join(ch.choices[0].delta.content or "" for ch in chunks if ch.choices) == "recovered"
    assert seen_auth_a == ["Bearer tok-1", "Bearer tok-2"]

    # (b) Cross-region Vertex 429 failover refreshes token
    va.clear_vertex_region_throttles()
    tokens_b = iter(["tok-eu", "tok-us"])
    seen_auth_b = []

    def handler_failover(request: httpx.Request) -> httpx.Response:
        seen_auth_b.append((request.url.host, request.headers.get("authorization")))
        if "eu.rep" in request.url.host:
            return httpx.Response(429, json={"error": {"code": 429, "message": "exhausted"}})
        ev = {"candidates": [{"content": {"parts": [{"text": "us ok"}]}, "finishReason": "STOP"}]}
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=f"data: {json.dumps(ev)}\n\n")

    eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
    with GeminiNativeClient(
        api_key=lambda: next(tokens_b),
        base_url=eu_base,
        http_client=httpx.Client(transport=httpx.MockTransport(handler_failover)),
    ) as c2:
        chunks2 = list(
            c2.chat.completions.create(
                model="google/gemini-4-hydrogen",
                messages=[{"role": "user", "content": "hi"}],
                stream=True,
            )
        )
    assert "".join(ch.choices[0].delta.content or "" for ch in chunks2 if ch.choices) == "us ok"
    assert seen_auth_b == [
        ("aiplatform.eu.rep.googleapis.com", "Bearer tok-eu"),
        ("aiplatform.us.rep.googleapis.com", "Bearer tok-us"),
    ]
    va.clear_vertex_region_throttles()


# ---------------------------------------------------------------------------
# T7-P1-8: Vertex credentials path expansion, per-key lock & region fallback
# ---------------------------------------------------------------------------


def test_t7_p1_8_resolve_credentials_path_expands_tilde(tmp_path, monkeypatch):
    import agent.vertex_adapter as va

    fake_home = tmp_path / "home"
    fake_home.mkdir()
    sa_file = fake_home / "sa.json"
    sa_file.write_text('{"type": "service_account"}', encoding="utf-8")

    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setenv("USERPROFILE", str(fake_home))
    monkeypatch.delenv("VERTEX_CREDENTIALS_PATH", raising=False)
    monkeypatch.delenv("GOOGLE_APPLICATION_CREDENTIALS", raising=False)

    res1 = va._resolve_credentials_path("~/sa.json")
    assert res1 is not None and Path(res1) == sa_file
    res2 = va._resolve_credentials_path(Path("~/sa.json"))
    assert res2 is not None and Path(res2) == sa_file
    assert va._resolve_credentials_path("~/missing.json") is None

    monkeypatch.setenv("VERTEX_CREDENTIALS_PATH", "~/sa.json")
    res3 = va._resolve_credentials_path(None)
    assert res3 is not None and Path(res3) == sa_file

    monkeypatch.delenv("VERTEX_CREDENTIALS_PATH", raising=False)
    monkeypatch.setenv("GOOGLE_APPLICATION_CREDENTIALS", "~/sa.json")
    res4 = va._resolve_credentials_path(None)
    assert res4 is not None and Path(res4) == sa_file


def test_t7_p1_8_per_key_lock_does_not_block_unrelated_key_during_refresh(tmp_path, monkeypatch):
    import agent.vertex_adapter as va

    va._creds_cache.clear()
    sa_a = tmp_path / "a.json"
    sa_b = tmp_path / "b.json"
    sa_a.write_text("{}", encoding="utf-8")
    sa_b.write_text("{}", encoding="utf-8")

    a_entered_refresh = threading.Event()
    a_release_refresh = threading.Event()
    refresh_counts = {"a": 0, "b": 0}
    count_lock = threading.Lock()

    class _Creds:
        def __init__(self, key_name: str):
            self.key_name = key_name
            self.project_id = f"proj-{key_name}"
            self.token = None
            self.expired = False
            self.expiry = None

        def refresh(self, _req):
            with count_lock:
                refresh_counts[self.key_name] += 1
            if self.key_name == "a":
                a_entered_refresh.set()
                assert a_release_refresh.wait(timeout=5.0)
            self.token = f"tok-{self.key_name}"
            from datetime import datetime, timedelta, timezone

            self.expiry = datetime.now(timezone.utc) + timedelta(hours=1)

    def _from_sa_file(path, scopes=None):
        return _Creds("a" if Path(path) == sa_a else "b")

    monkeypatch.setattr(va.service_account.Credentials, "from_service_account_file", _from_sa_file)
    monkeypatch.setattr(va, "google", SimpleNamespace(auth=SimpleNamespace(transport=SimpleNamespace(requests=SimpleNamespace(Request=lambda: None)))))

    res_a1 = []
    res_a2 = []
    t_a1 = threading.Thread(target=lambda: res_a1.append(va.get_vertex_credentials(str(sa_a))))
    t_a1.start()
    assert a_entered_refresh.wait(timeout=2.0)

    # Same-key thread should wait for t_a1 and reuse its refreshed token (refresh count stays 1)
    t_a2 = threading.Thread(target=lambda: res_a2.append(va.get_vertex_credentials(str(sa_a))))
    t_a2.start()

    # Unrelated key B must complete immediately without waiting for A's blocked refresh
    t0 = time.monotonic()
    tok_b, proj_b = va.get_vertex_credentials(str(sa_b))
    elapsed = time.monotonic() - t0
    assert elapsed < 1.0
    assert (tok_b, proj_b) == ("tok-b", "proj-b")

    a_release_refresh.set()
    t_a1.join(timeout=2.0)
    t_a2.join(timeout=2.0)
    assert res_a1 == [("tok-a", "proj-a")]
    assert res_a2 == [("tok-a", "proj-a")]
    assert refresh_counts["a"] == 1
    assert refresh_counts["b"] == 1
    va._creds_cache.clear()


@pytest.mark.parametrize(
    "model,preferred,expected",
    [
        ("google/gemini-4-hydrogen", "us-central1", ["us", "eu", "global"]),
        ("google/gemini-4-hydrogen", "us-east4", ["us", "eu", "global"]),
        ("google/gemini-4-hydrogen", "europe-west1", ["eu", "us", "global"]),
        ("google/gemini-4-hydrogen", "europe-west4", ["eu", "us", "global"]),
        ("google/gemini-4-hydrogen", "asia-southeast1", ["global", "eu", "us"]),
        ("google/gemini-3.8-flash", "asia-northeast1", ["global", "eu", "us"]),
        ("google/gemini-3.6-pro", "southamerica-east1", ["global", "eu", "us"]),
        ("google/gemini-4-argon", "us-central1", ["us", "eu", "asia-southeast1", "global", "europe-west2"]),
        ("google/gemini-4-argon", "europe-west2", ["europe-west2", "eu", "us", "asia-southeast1", "global"]),
        ("google/gemini-2.5-flash", "us-central1", ["us-central1", "us", "eu", "global"]),
        ("google/gemini-4-hydrogen", None, ["eu", "us", "global"]),
        ("google/gemini-3.1-pro-preview", "us-central1", ["global"]),
    ],
)
def test_t7_p1_8_resolve_regions_continent_preserving_fallback(model, preferred, expected):
    import agent.vertex_adapter as va

    assert va.resolve_vertex_regions_for_model(model, preferred) == expected


def test_t7_p1_8_vertex_base_url_for_model_uses_continent_multi_region():
    import agent.vertex_adapter as va

    va.clear_vertex_region_throttles()
    us_single = "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p1/locations/us-central1/publishers/google"
    assert va.vertex_base_url_for_model(us_single, "google/gemini-4-hydrogen") == (
        "https://aiplatform.us.rep.googleapis.com/v1beta1/projects/p1/locations/us/publishers/google"
    )


# ---------------------------------------------------------------------------
# T8-P0-3: thread-safe skill_commands scan, atomic swap & dynamic skills dir
# ---------------------------------------------------------------------------


def _write_test_skill(skills_dir: Path, name: str, description: str = "") -> None:
    d = skills_dir / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(
        textwrap.dedent(
            f"""\
            ---
            name: {name}
            description: {description or f'{name} desc'}
            ---
            body
            """
        ),
        encoding="utf-8",
    )


def test_t8_p0_3_concurrent_scan_and_read_no_self_collision_or_partial_reads(tmp_path, monkeypatch, caplog):
    import agent.skill_commands as sc
    import tools.skills_tool as st

    skills_dir = tmp_path / "skills"
    expected_keys = set()
    for i in range(20):
        name = f"m1c-skill-{i:02d}"
        _write_test_skill(skills_dir, name)
        expected_keys.add(f"/{name}")

    monkeypatch.setattr(st, "SKILLS_DIR", skills_dir, raising=False)
    monkeypatch.setattr(st, "get_skills_dir", lambda: skills_dir, raising=False)
    monkeypatch.setattr("agent.skill_utils.get_external_skills_dirs", lambda: [])
    monkeypatch.setattr(sc, "_skill_commands", {}, raising=False)
    monkeypatch.setattr(sc, "_skill_commands_platform", None, raising=False)

    # Prime once so readers see a complete snapshot from t=0 while writers rescan
    initial = sc.scan_skill_commands()
    assert expected_keys.issubset(initial.keys())

    errors = []
    barrier = threading.Barrier(8)

    def worker(idx: int):
        try:
            barrier.wait(timeout=5.0)
            for _ in range(10):
                if idx % 2 == 0:
                    cmds = sc.scan_skill_commands()
                else:
                    cmds = sc.get_skill_commands()
                assert expected_keys.issubset(cmds.keys()), f"Partial snapshot observed: {len(cmds)}"
        except Exception as exc:
            errors.append(exc)

    with caplog.at_level(logging.WARNING, logger="agent.skill_commands"):
        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15.0)

    assert not errors
    assert not any("already claimed by" in rec.message for rec in caplog.records)


def test_t8_p0_3_atomic_swap_preserves_prior_snapshot_during_in_progress_scan(tmp_path, monkeypatch):
    import agent.skill_commands as sc
    import agent.skill_utils as su
    import tools.skills_tool as st

    skills_dir = tmp_path / "skills"
    _write_test_skill(skills_dir, "alpha-skill", "alpha")
    monkeypatch.setattr(st, "SKILLS_DIR", skills_dir, raising=False)
    monkeypatch.setattr(st, "get_skills_dir", lambda: skills_dir, raising=False)
    monkeypatch.setattr(su, "get_external_skills_dirs", lambda: [])
    monkeypatch.setattr(sc, "_skill_commands", {}, raising=False)
    monkeypatch.setattr(sc, "_skill_commands_platform", None, raising=False)

    first = sc.scan_skill_commands()
    assert "/alpha-skill" in first

    _write_test_skill(skills_dir, "beta-skill", "beta")
    entered = threading.Event()
    release = threading.Event()
    orig_iter = su.iter_skill_index_files

    def slow_iter(scan_dir, filename="SKILL.md"):
        entered.set()
        assert release.wait(timeout=5.0)
        return orig_iter(scan_dir, filename)

    monkeypatch.setattr(su, "iter_skill_index_files", slow_iter)

    scan_done = []
    t = threading.Thread(target=lambda: scan_done.append(sc.scan_skill_commands()))
    t.start()
    assert entered.wait(timeout=2.0)

    # Concurrent reader during mid-scan must immediately observe prior complete snapshot
    t0 = time.monotonic()
    mid_cmds = sc.get_skill_commands()
    assert time.monotonic() - t0 < 1.0
    assert "/alpha-skill" in mid_cmds

    release.set()
    t.join(timeout=5.0)
    assert "/beta-skill" in scan_done[0]
    assert "/beta-skill" in sc.get_skill_commands()


def test_t8_p0_3_resolve_skills_dir_prefers_get_skills_dir_and_falls_back(tmp_path, monkeypatch):
    import agent.skill_commands as sc
    import tools.skills_tool as st

    dir_a = tmp_path / "dir_a"
    dir_b = tmp_path / "dir_b"
    dir_a.mkdir()
    dir_b.mkdir()
    _write_test_skill(dir_a, "from-get-dir")
    _write_test_skill(dir_b, "from-fallback-dir")

    monkeypatch.setattr("agent.skill_utils.get_external_skills_dirs", lambda: [])
    monkeypatch.setattr(sc, "_skill_commands", {}, raising=False)

    # Case 1: get_skills_dir exposed
    monkeypatch.setattr(st, "get_skills_dir", lambda: dir_a, raising=False)
    monkeypatch.setattr(st, "SKILLS_DIR", dir_b, raising=False)
    assert sc._resolve_skills_dir() == dir_a
    cmds1 = sc.scan_skill_commands()
    assert "/from-get-dir" in cmds1
    assert "/from-fallback-dir" not in cmds1

    # Case 2: get_skills_dir and _skills_dir absent -> falls back to SKILLS_DIR
    monkeypatch.delattr(st, "get_skills_dir", raising=False)
    monkeypatch.setattr(st, "_skills_dir", None, raising=False)
    cmds2 = sc.scan_skill_commands()
    assert sc._resolve_skills_dir() == dir_b
    assert "/from-fallback-dir" in cmds2
