"""Regression tests for opt-in ``gemini_native: true`` on custom providers.

Ensures third-party Gemini-compatible relays (e.g. TOKENSHOP /v1beta) can use
GeminiNativeClient cleanly without affecting official Google AI Studio,
Vertex AI, or OpenAI-compatible sibling endpoints on the same host (/v1).
"""

from __future__ import annotations

import base64
import json
from pathlib import Path

import httpx
import yaml

from agent.gemini_native_adapter import (
    GeminiNativeClient,
    clear_rejected_thought_signatures_cache,
    is_native_gemini_base_url,
)


def _write_test_config(tmp_path: Path, data: dict) -> Path:
    cfg = tmp_path / "config.yaml"
    cfg.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")
    return cfg


def test_opt_in_isolation_and_official_channels_unchanged(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    clear_rejected_thought_signatures_cache()

    _write_test_config(
        tmp_path,
        {
            "providers": {
                "tokenshop": {
                    "name": "TOKENSHOP",
                    "base_url": "https://relay.example.test/v1beta",
                    "gemini_native": True,
                    "api_key": "sk-relay-test",
                    "models": {"gemini-3.8-flash": {"supports_vision": True}},
                },
                "tokenshopclaude": {
                    "name": "TOKENSHOP-CLAUDE",
                    "base_url": "https://relay.example.test/v1",
                    "api_key": "sk-claude-test",
                },
                "other_unflagged": {
                    "name": "OTHER",
                    "base_url": "https://other.example.test/v1beta",
                    "api_key": "sk-other-test",
                },
            }
        },
    )

    # Opt-in custom provider /v1beta matches.
    assert is_native_gemini_base_url("https://relay.example.test/v1beta")
    assert is_native_gemini_base_url("https://relay.example.test/v1beta/")

    # Same-host OpenAI-compat /v1 sibling and unflagged /v1beta stay False.
    assert not is_native_gemini_base_url("https://relay.example.test/v1")
    assert not is_native_gemini_base_url("https://other.example.test/v1beta")

    # Official Google AI Studio and Vertex AI remain untouched.
    assert is_native_gemini_base_url("https://generativelanguage.googleapis.com/v1beta")
    assert not is_native_gemini_base_url("https://generativelanguage.googleapis.com/v1beta/openai")
    assert is_native_gemini_base_url(
        "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/lan-tian/locations/eu/publishers/google"
    )
    assert not is_native_gemini_base_url(
        "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/lan-tian/locations/eu/endpoints/openapi"
    )


def test_custom_native_disables_gzip_while_official_keeps_gzip(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    clear_rejected_thought_signatures_cache()
    _write_test_config(
        tmp_path,
        {
            "providers": {
                "tokenshop": {
                    "name": "TOKENSHOP",
                    "base_url": "https://relay.example.test/v1beta",
                    "gemini_native": True,
                    "api_key": "sk-relay-test",
                }
            }
        },
    )

    large_req = {
        "contents": [{"role": "user", "parts": [{"text": "hello world " * 2500}]}],
    }

    with GeminiNativeClient(
        api_key="sk-relay-test",
        base_url="https://relay.example.test/v1beta",
    ) as relay_client:
        _, _, hdrs, used_gzip = relay_client._prepare_request_body(large_req, relay_client._headers())
        assert used_gzip is False
        assert "Content-Encoding" not in hdrs
        assert hdrs["x-goog-api-key"] == "sk-relay-test"
        assert "Authorization" not in hdrs

    with GeminiNativeClient(
        api_key="AIza-official-test",
        base_url="https://generativelanguage.googleapis.com/v1beta",
    ) as official_client:
        _, _, hdrs, used_gzip = official_client._prepare_request_body(
            large_req, official_client._headers()
        )
        assert used_gzip is True
        assert hdrs["Content-Encoding"] == "gzip"


def test_custom_native_agent_thinking_config_video_and_signature_replay(tmp_path, monkeypatch):
    from run_agent import AIAgent
    from tools.video_attach_tool import VIDEO_ATTACH_SCHEMA

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    clear_rejected_thought_signatures_cache()
    relay_base = "https://relay.example.test/v1beta"
    _write_test_config(
        tmp_path,
        {
            "model": {"supports_vision": True},
            "providers": {
                "tokenshop": {
                    "name": "TOKENSHOP",
                    "base_url": relay_base,
                    "gemini_native": True,
                    "api_key": "sk-relay-test",
                    "models": {"gemini-3.8-flash": {"supports_vision": True}},
                }
            },
        },
    )

    video = tmp_path / "clip.mp4"
    video.write_bytes(b"fake-mp4-bytes-for-unit-test")

    seen_requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["x-goog-api-key"] == "sk-relay-test"
        assert "Content-Encoding" not in request.headers
        assert request.url.path == "/v1beta/models/gemini-3.8-flash:streamGenerateContent"
        payload = json.loads(request.content)
        seen_requests.append(payload)
        if len(seen_requests) == 1:
            event = {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "functionCall": {
                                        "name": "video_attach",
                                        "args": {"video_path": str(video)},
                                    },
                                    "thoughtSignature": "relay-sig-123",
                                }
                            ]
                        },
                        "finishReason": "STOP",
                    }
                ]
            }
        else:
            parts = [p for c in payload["contents"] for p in c["parts"]]
            fc_part = next(p for p in parts if "functionCall" in p)
            assert fc_part["thoughtSignature"] == "relay-sig-123"
            media = next(p["inlineData"] for p in parts if "inlineData" in p)
            assert media["mimeType"] == "video/mp4"
            assert base64.b64decode(media["data"]) == video.read_bytes()
            event = {
                "candidates": [
                    {
                        "content": {"parts": [{"text": "Green"}]},
                        "finishReason": "STOP",
                    }
                ],
                "usageMetadata": {
                    "promptTokenCount": 12,
                    "candidatesTokenCount": 1,
                    "thoughtsTokenCount": 5,
                    "totalTokenCount": 18,
                },
            }
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="data: " + json.dumps(event) + "\n\n",
        )

    agent = AIAgent(
        api_key="sk-relay-test",
        base_url=relay_base,
        provider="custom",
        model="gemini-3.8-flash",
        quiet_mode=True,
        skip_context_files=True,
        skip_memory=True,
        session_db=None,
        checkpoints_enabled=False,
        enabled_toolsets=["video"],
    )
    assert isinstance(agent.client, GeminiNativeClient)
    agent._client_kwargs["http_client"] = httpx.Client(transport=httpx.MockTransport(handler))
    agent._interrupt_requested = False

    # Verify transport translates custom reasoning_config into Gemini thinking_config
    agent.reasoning_config = {"enabled": True, "effort": "high"}
    built = agent._build_api_kwargs([{"role": "user", "content": "hi"}], tools_for_api=[])
    assert "reasoning_effort" not in built
    assert built["extra_body"]["thinking_config"] == {
        "includeThoughts": True,
        "thinkingLevel": "high",
    }

    messages = [{"role": "user", "content": "Watch the clip"}]
    kwargs = {
        "model": agent.model,
        "messages": messages,
        "tools": [{"type": "function", "function": VIDEO_ATTACH_SCHEMA}],
        "max_tokens": 1024,
    }
    resp1 = agent._interruptible_streaming_api_call(kwargs)
    msg1 = agent._get_transport().normalize_response(resp1)
    messages.append(agent._build_assistant_message(msg1, "tool_calls"))
    agent._execute_tool_calls(msg1, messages, effective_task_id="custom-native-media", api_call_count=1)
    resp2 = agent._interruptible_streaming_api_call(kwargs)
    assert resp2.choices[0].message.content == "Green"
    assert len(seen_requests) == 2


def test_auxiliary_resolve_named_custom_gemini_native(tmp_path, monkeypatch):
    from agent.auxiliary_client import resolve_provider_client

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    clear_rejected_thought_signatures_cache()
    _write_test_config(
        tmp_path,
        {
            "providers": {
                "tokenshop": {
                    "name": "TOKENSHOP",
                    "base_url": "https://relay.example.test/v1beta",
                    "gemini_native": True,
                    "api_key": "sk-relay-test",
                    "models": {"gemini-3.8-flash": {"supports_vision": True}},
                },
                "tokenshopclaude": {
                    "name": "TOKENSHOP-CLAUDE",
                    "base_url": "https://relay.example.test/v1",
                    "api_key": "sk-claude-test",
                    "models": {"claude-opus-5-5": {"supports_vision": True}},
                },
            }
        },
    )

    client, model = resolve_provider_client("tokenshop", model="gemini-3.8-flash")
    assert isinstance(client, GeminiNativeClient)
    assert model == "gemini-3.8-flash"
    client.close()

    sibling_client, sibling_model = resolve_provider_client("tokenshopclaude", model="claude-opus-5-5")
    assert not isinstance(sibling_client, GeminiNativeClient)
    assert sibling_model == "claude-opus-5-5"


def test_switch_model_from_vertex_to_bare_named_custom_gemini_native(tmp_path, monkeypatch):
    """Switching mid-session from Vertex AI to a bare provider slug ('tokenshop')
    must rebuild a GeminiNativeClient and translate thinking_config cleanly."""
    from run_agent import AIAgent

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    clear_rejected_thought_signatures_cache()
    vertex_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
    relay_base = "https://relay.example.test/v1beta"
    _write_test_config(
        tmp_path,
        {
            "model": {"supports_vision": True},
            "providers": {
                "tokenshop": {
                    "name": "TOKENSHOP",
                    "base_url": relay_base,
                    "gemini_native": True,
                    "api_key": "sk-relay-test",
                    "models": {"gemini-4-argon-high": {"supports_vision": True}},
                }
            },
        },
    )

    monkeypatch.setattr("agent.vertex_adapter.get_vertex_config", lambda: ("vertex-tok", vertex_base))

    agent = AIAgent(
        api_key="vertex-tok",
        base_url=vertex_base,
        provider="vertex",
        model="google/gemini-4-argon",
        quiet_mode=True,
        skip_context_files=True,
        skip_memory=True,
        session_db=None,
        checkpoints_enabled=False,
    )
    assert isinstance(agent.client, GeminiNativeClient)
    assert agent.provider == "vertex"

    # Desktop switch_model sets bare provider slug 'tokenshop' (not 'custom' or 'custom:tokenshop').
    agent.switch_model(
        "gemini-4-argon-high",
        "tokenshop",
        api_key="sk-relay-test",
        base_url=relay_base,
        api_mode="chat_completions",
    )
    assert agent.provider == "tokenshop"
    assert isinstance(agent.client, GeminiNativeClient)
    assert agent.client.base_url == relay_base
    assert agent.client._auto_region_failover is None

    # Legacy transport path (no registered ProviderProfile for 'tokenshop') must still emit thinking_config.
    agent.reasoning_config = {"enabled": True, "effort": "high"}
    built = agent._build_api_kwargs([{"role": "user", "content": "hi"}], tools_for_api=[])
    assert "reasoning_effort" not in built
    assert built["extra_body"]["thinking_config"] == {
        "includeThoughts": True,
        "thinkingLevel": "high",
    }


def test_provider_scoped_gemini_native_and_path_case_preservation(tmp_path, monkeypatch):
    """Two custom providers sharing one relay URL (only one with gemini_native: true)
    must not collide, and URL path casing must be preserved during normalization."""
    from agent.auxiliary_client import resolve_provider_client

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    clear_rejected_thought_signatures_cache()
    shared_url = "https://Relay.Example.Test/v1Beta/CustomPath"
    _write_test_config(
        tmp_path,
        {
            "providers": {
                "relay_native": {
                    "name": "Relay-Native",
                    "base_url": shared_url,
                    "gemini_native": True,
                    "api_key": "sk-native-test",
                },
                "relay_openai": {
                    "name": "Relay-OpenAI",
                    "base_url": shared_url,
                    "gemini_native": False,
                    "api_key": "sk-openai-test",
                },
            }
        },
    )

    # Scheme/host case-insensitive, path case-sensitive
    assert is_native_gemini_base_url("https://relay.example.test/v1Beta/CustomPath/", provider="relay_native")
    assert is_native_gemini_base_url("https://relay.example.test/v1Beta/CustomPath", provider="custom:relay-native")
    assert not is_native_gemini_base_url("https://relay.example.test/v1beta/custompath", provider="relay_native")

    # Sibling sharing exact same URL without gemini_native must NOT match
    assert not is_native_gemini_base_url(shared_url, provider="relay_openai")
    assert not is_native_gemini_base_url(shared_url, provider="custom:relay_openai")

    # Bare custom / empty provider must NOT guess native on an ambiguous URL
    # shared by both a native and a non-native custom provider.
    assert not is_native_gemini_base_url(shared_url)
    assert not is_native_gemini_base_url(shared_url, provider="custom")

    # resolve_provider_client respects provider scoping
    native_client, _ = resolve_provider_client("relay_native", model="gemini-3.8-flash")
    assert isinstance(native_client, GeminiNativeClient)
    native_client.close()

    openai_client, _ = resolve_provider_client("relay_openai", model="gemini-3.8-flash")
    assert not isinstance(openai_client, GeminiNativeClient)


def test_empty_usage_metadata_returns_none_non_streaming_and_streaming():
    """Empty or tokenless usageMetadata must yield None, never a truthy all-zero namespace."""
    from agent.gemini_native_adapter import (
        _build_usage_namespace,
        translate_gemini_response,
        translate_stream_event,
    )

    assert _build_usage_namespace(None) is None
    assert _build_usage_namespace({}) is None
    assert _build_usage_namespace({"trafficType": "ON_DEMAND"}) is None

    resp = translate_gemini_response(
        {
            "candidates": [
                {"content": {"parts": [{"text": "hello"}]}, "finishReason": "STOP"}
            ],
            "usageMetadata": {},
        },
        model="gemini-3.8-flash",
    )
    assert resp.usage is None

    # Streaming: empty usageMetadata on finish event leaves usage as None,
    # and empty candidates + empty usageMetadata emits no bogus usage chunk.
    chunks_finish = translate_stream_event(
        {
            "candidates": [
                {"content": {"parts": [{"text": "hi"}]}, "finishReason": "STOP"}
            ],
            "usageMetadata": {},
        },
        model="gemini-3.8-flash",
        tool_call_indices={},
    )
    assert all(getattr(c, "usage", None) is None for c in chunks_finish)
    assert translate_stream_event(
        {"candidates": [], "usageMetadata": {}},
        model="gemini-3.8-flash",
        tool_call_indices={},
    ) == []


