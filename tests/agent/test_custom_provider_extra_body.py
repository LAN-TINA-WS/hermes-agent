from types import SimpleNamespace

from agent.agent_init import _merge_custom_provider_extra_body




def test_custom_provider_extra_body_preserves_caller_override():
    agent = SimpleNamespace(
        provider="custom",
        model="google/gemma-4-31b-it",
        base_url="https://example.test/v1",
        request_overrides={
            "extra_body": {
                "reasoning_effort": "low",
                "caller_only": True,
            }
        },
    )

    _merge_custom_provider_extra_body(
        agent,
        [
            {
                "name": "gemma",
                "base_url": "https://example.test/v1",
                "model": "google/gemma-4-31b-it",
                "extra_body": {
                    "enable_thinking": True,
                    "reasoning_effort": "high",
                },
            }
        ],
    )

    assert agent.request_overrides["extra_body"] == {
        "enable_thinking": True,
        "reasoning_effort": "low",
        "caller_only": True,
    }




def test_named_custom_provider_extra_body_matches_provider_key():
    agent = SimpleNamespace(
        provider="custom:zai-coding-plan",
        model="glm-5.2",
        base_url="https://api.z.ai/api/coding/paas/v4",
        request_overrides={},
    )

    _merge_custom_provider_extra_body(
        agent,
        [
            {
                "provider_key": "other-provider",
                "name": "Other Provider",
                "base_url": "https://api.z.ai/api/coding/paas/v4",
                "model": "glm-5.2",
                "extra_body": {"enable_thinking": True},
            },
            {
                "provider_key": "zai-coding-plan",
                "name": "Z.AI Coding Plan",
                "base_url": "https://api.z.ai/api/coding/paas/v4/",
                "model": "glm-5.2",
                "extra_body": {"enable_thinking": False},
            },
        ],
    )

    assert agent.request_overrides == {"extra_body": {"enable_thinking": False}}


def test_switch_model_refreshes_and_scrubs_custom_provider_extra_body(tmp_path, monkeypatch):
    import yaml
    from run_agent import AIAgent

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    vertex_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
    cfg = {
        "model": {"supports_vision": True},
        "providers": {
            "openrouter_flex": {
                "name": "OpenRouter-Flex",
                "base_url": "https://openrouter.ai/api/v1",
                "api_key": "sk-or-test",
                "extra_body": {
                    "service_tier": "flex",
                    "provider": {"only": ["google-ai-studio"], "allow_fallbacks": False},
                },
                "models": {"google/gemini-4-hydrogen": {"supports_vision": True}},
            }
        },
    }
    (tmp_path / "config.yaml").write_text(yaml.safe_dump(cfg, sort_keys=False), encoding="utf-8")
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
    assert "extra_body" not in (agent.request_overrides or {})

    # Mid-session switch into bare 'openrouter_flex' must apply Flex extra_body,
    # clear old metrics, and keep OpenRouter Gemini on implicit caching (no explicit cache_control).
    agent._last_completed_turn_metrics = {"cache_hit_percent": 88, "tps": 42.0}
    agent._last_turn_usage = {"prompt_tokens": 1234}
    agent.switch_model(
        "google/gemini-4-hydrogen",
        "openrouter_flex",
        api_key="sk-or-test",
        base_url="https://openrouter.ai/api/v1",
        api_mode="chat_completions",
    )
    assert agent._last_completed_turn_metrics == {}
    assert agent._last_turn_usage == {}
    assert agent.request_overrides["extra_body"]["service_tier"] == "flex"
    assert agent.request_overrides["extra_body"]["provider"] == {
        "only": ["google-ai-studio"],
        "allow_fallbacks": False,
    }
    assert agent._use_prompt_caching is False
    assert agent._use_native_cache_layout is False

    built_or = agent._build_api_kwargs([{"role": "user", "content": "hi"}], tools_for_api=[])
    assert built_or["extra_body"]["service_tier"] == "flex"
    assert built_or["extra_body"]["provider"]["only"] == ["google-ai-studio"]
    assert built_or["extra_body"].get("session_id")
    # OpenRouter Gemini 4 supports reasoning extra_body!
    assert agent._supports_reasoning_extra_body() is True
    assert built_or["extra_body"].get("reasoning") == {"enabled": True, "effort": "medium"}

    # Fallback mutation + restore_primary_runtime must restore request_overrides cleanly
    agent._fallback_activated = True
    agent.request_overrides = {"extra_body": {"service_tier": "standard"}}
    agent._custom_provider_extra_body_keys = set()
    assert agent._restore_primary_runtime() is True
    assert agent.request_overrides["extra_body"]["service_tier"] == "flex"
    assert "service_tier" in agent._custom_provider_extra_body_keys

    # Switching back to official Vertex must cleanly scrub Flex extra_body (zero leakage!)
    agent.switch_model(
        "google/gemini-4-argon",
        "vertex",
        api_key="vertex-tok",
        base_url=vertex_base,
        api_mode="chat_completions",
    )
    assert "extra_body" not in (agent.request_overrides or {})
    built_v = agent._build_api_kwargs([{"role": "user", "content": "hi"}], tools_for_api=[])
    assert "service_tier" not in (built_v.get("extra_body") or {})
    assert "provider" not in (built_v.get("extra_body") or {})
    assert "session_id" not in (built_v.get("extra_body") or {})


def test_models_catalog_without_default_model_does_not_wildcard_match():
    """An entry with a models: catalog and no default `model` field must NEVER
    wildcard-match unrelated models sharing https://openrouter.ai/api/v1."""
    from agent.agent_init import _custom_provider_extra_body_for_agent

    entry = {
        "provider_key": "openrouter_flex",
        "name": "OpenRouter-Flex",
        "base_url": "https://openrouter.ai/api/v1",
        "extra_body": {"service_tier": "flex"},
        "models": {"google/gemini-4-hydrogen": {"supports_vision": True}},
    }
    assert _custom_provider_extra_body_for_agent(
        provider="custom",
        model="google/gemini-4-hydrogen",
        base_url="https://openrouter.ai/api/v1",
        custom_providers=[entry],
    ) == {"service_tier": "flex"}
    assert _custom_provider_extra_body_for_agent(
        provider="custom",
        model="anthropic/claude-opus-4-6",
        base_url="https://openrouter.ai/api/v1",
        custom_providers=[entry],
    ) is None


def test_openrouter_gemini_no_explicit_cache_control_while_claude_kimi_kept():
    from agent.agent_runtime_helpers import anthropic_prompt_cache_policy

    for gemini_model in ("google/gemini-4-hydrogen", "google/gemini-3.8-flash"):
        stub = SimpleNamespace(
            provider="openrouter",
            base_url="https://openrouter.ai/api/v1",
            api_mode="chat_completions",
            model=gemini_model,
            _cache_disabled=False,
        )
        assert anthropic_prompt_cache_policy(stub) == (False, False)

    for cached_model in ("anthropic/claude-sonnet-4.6", "moonshotai/kimi-k2.6"):
        stub = SimpleNamespace(
            provider="openrouter",
            base_url="https://openrouter.ai/api/v1",
            api_mode="chat_completions",
            model=cached_model,
            _cache_disabled=False,
        )
        assert anthropic_prompt_cache_policy(stub) == (True, False)


def test_prompt_caching_never_marks_media_parts_and_gates_1h_ttl():
    from agent.prompt_caching import (
        _apply_cache_marker,
        _build_marker,
        _can_carry_marker,
        build_prompt_cache_plan,
    )

    marker = {"type": "ephemeral"}
    img_only = {
        "role": "user",
        "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AAA"}}],
    }
    vid_only = {
        "role": "user",
        "content": [{"type": "video_url", "video_url": {"url": "data:video/mp4;base64,BBB"}}],
    }
    aud_only = {
        "role": "user",
        "content": [{"type": "audio_url", "audio_url": {"url": "data:audio/mp3;base64,CCC"}}],
    }
    for media_msg in (img_only, vid_only, aud_only):
        assert _can_carry_marker(media_msg, native_anthropic=False) is False
        assert _can_carry_marker(media_msg, native_anthropic=True) is False
        _apply_cache_marker(media_msg, marker, native_anthropic=False)
        assert "cache_control" not in media_msg["content"][0]

    # Mixed [text, image_url] walks backwards and marks the text part, NEVER image_url
    mixed = {
        "role": "user",
        "content": [
            {"type": "text", "text": "Inspect this frame"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,DDD"}},
        ],
    }
    assert _can_carry_marker(mixed, native_anthropic=False) is True
    _apply_cache_marker(mixed, marker, native_anthropic=False)
    assert mixed["content"][0]["cache_control"] == marker
    assert "cache_control" not in mixed["content"][1]

    # Direct native tool cache with static_system_prefix=None still marks system prompt,
    # and unmarked middle messages share references (no full deepcopy of media).
    unmarked_media = {
        "role": "user",
        "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,BIG"}}],
    }
    history = [
        {"role": "system", "content": "System instructions"},
        unmarked_media,
        {"role": "assistant", "content": "Got it"},
        {"role": "user", "content": "Next question"},
    ]
    tools = [{"type": "function", "function": {"name": "t1", "parameters": {"type": "object", "properties": {}}}}]
    plan = build_prompt_cache_plan(
        history,
        tools,
        cache_ttl="1h",
        native_anthropic=True,
        static_system_prefix=None,
        direct_native_tool_cache=True,
        model="claude-opus-4-6",
    )
    assert any("cache_control" in p for p in plan.messages[0]["content"])
    assert plan.messages[1] is unmarked_media

    # 1h TTL is gated to Claude models when model is supplied
    assert _build_marker("1h", model="anthropic/claude-opus-4-6") == {"type": "ephemeral", "ttl": "1h"}
    assert _build_marker("1h", model="moonshotai/kimi-k2.6") == {"type": "ephemeral"}

    # plan_cache_sections_for_destination forwards configured cache_ttl & static_system_prefix
    from agent.agent_runtime_helpers import plan_cache_sections_for_destination

    planned_msgs, _ = plan_cache_sections_for_destination(
        [
            {"role": "system", "content": "STATIC\nVOLATILE"},
            {"role": "user", "content": "hello"},
        ],
        None,
        provider="openrouter",
        base_url="https://openrouter.ai/api/v1",
        api_mode="chat_completions",
        model="anthropic/claude-sonnet-4.6",
        cache_disabled=False,
        cache_ttl="1h",
        static_system_prefix="STATIC",
    )
    assert planned_msgs[0]["content"][0]["text"] == "STATIC"
    assert planned_msgs[0]["content"][0]["cache_control"] == {"type": "ephemeral", "ttl": "1h"}


def test_auxiliary_client_propagates_flex_extra_body_headers_and_session_id(tmp_path, monkeypatch):
    import yaml
    from agent.auxiliary_client import _build_call_kwargs, resolve_provider_client
    from agent.portal_tags import reset_conversation_context, set_conversation_context

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    cfg = {
        "providers": {
            "openrouter_flex": {
                "name": "OpenRouter-Flex",
                "base_url": "https://openrouter.ai/api/v1",
                "api_key": "sk-or-aux-test",
                "extra_headers": {"X-Custom-Flex": "yes"},
                "extra_body": {
                    "service_tier": "flex",
                    "provider": {"only": ["google-ai-studio"], "allow_fallbacks": False},
                },
                "models": {"google/gemini-4-hydrogen": {"supports_vision": True}},
            }
        }
    }
    (tmp_path / "config.yaml").write_text(yaml.safe_dump(cfg, sort_keys=False), encoding="utf-8")

    client, resolved_model = resolve_provider_client(
        "openrouter_flex", model="google/gemini-4-hydrogen"
    )
    assert resolved_model == "google/gemini-4-hydrogen"
    assert client.default_headers.get("X-Custom-Flex") == "yes"
    assert "HTTP-Referer" in client.default_headers or "X-Title" in client.default_headers
    assert client._hermes_provider_extra_body["service_tier"] == "flex"

    token = set_conversation_context("sess_sticky_123")
    try:
        kwargs = _build_call_kwargs(
            "openrouter_flex",
            "google/gemini-4-hydrogen",
            [{"role": "user", "content": "hi"}],
            base_url="https://openrouter.ai/api/v1",
            provider_extra_body=client._hermes_provider_extra_body,
        )
        assert kwargs["extra_body"]["service_tier"] == "flex"
        assert kwargs["extra_body"]["provider"] == {
            "only": ["google-ai-studio"],
            "allow_fallbacks": False,
        }
        assert kwargs["extra_body"].get("session_id")

        # Caller override wins over provider-level extra_body while keeping other Flex keys
        kwargs_override = _build_call_kwargs(
            "auto",
            "google/gemini-4-hydrogen",
            [{"role": "user", "content": "hi"}],
            extra_body={"service_tier": "priority"},
            base_url="https://openrouter.ai/api/v1",
            provider_extra_body=client._hermes_provider_extra_body,
        )
        assert kwargs_override["extra_body"]["service_tier"] == "priority"
        assert kwargs_override["extra_body"]["provider"]["only"] == ["google-ai-studio"]
        assert kwargs_override["extra_body"].get("session_id")
    finally:
        reset_conversation_context(token)


def test_custom_profile_on_openrouter_and_chat_completions_wire_sanitization():
    from agent.transports.chat_completions import ChatCompletionsTransport
    from providers import get_provider_profile

    custom_profile = get_provider_profile("custom")
    assert custom_profile is not None

    # On openrouter.ai: no 65536 default floor, no think=False, no reasoning_effort
    assert custom_profile.get_max_tokens("google/gemini-4-hydrogen", base_url="https://openrouter.ai/api/v1") is None
    assert custom_profile.get_max_tokens("llama3", base_url="http://localhost:11434/v1") == 65536

    eb_off, top_off = custom_profile.build_api_kwargs_extras(
        reasoning_config={"enabled": False},
        supports_reasoning=True,
        model="google/gemini-4-hydrogen",
        base_url="https://openrouter.ai/api/v1",
    )
    assert "think" not in eb_off
    assert "reasoning_effort" not in top_off
    assert eb_off["reasoning"] == {"enabled": False}

    eb_claude, top_claude = custom_profile.build_api_kwargs_extras(
        reasoning_config={"enabled": True, "effort": "high"},
        supports_reasoning=True,
        model="anthropic/claude-opus-4.6",
        base_url="https://openrouter.ai/api/v1",
    )
    assert "reasoning" not in eb_claude
    assert top_claude == {"verbosity": "high"}

    # ChatCompletionsTransport: strips message_id, observed, anthropic_content_blocks
    # and respects reasoning_config={"enabled": False} on the legacy path.
    transport = ChatCompletionsTransport()
    msgs = [
        {
            "role": "assistant",
            "content": "hello",
            "message_id": 42,
            "observed": True,
            "anthropic_content_blocks": [{"type": "text", "text": "hello"}],
        }
    ]
    sanitized = transport.convert_messages(msgs, model="google/gemini-4-hydrogen")
    assert "message_id" not in sanitized[0]
    assert "observed" not in sanitized[0]
    assert "anthropic_content_blocks" not in sanitized[0]

    legacy_kwargs = transport.build_kwargs(
        model="google/gemini-4-hydrogen",
        messages=[{"role": "user", "content": "hi"}],
        base_url="https://openrouter.ai/api/v1",
        is_openrouter=True,
        supports_reasoning=True,
        reasoning_config={"enabled": False},
    )
    assert legacy_kwargs["extra_body"]["reasoning"] == {"enabled": False}


def test_strip_image_parts_falls_back_to_framework_attachment_user_messages():
    from run_agent import AIAgent

    agent = AIAgent.__new__(AIAgent)
    agent.provider = "openrouter"
    agent.model = "google/gemini-4-hydrogen"
    msgs = [
        {"role": "tool", "tool_call_id": "call_1", "content": "screenshot captured"},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": '[Framework Attachment: ref_id="call_1" from tool "browser_snapshot"]'},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,HUGE"}},
            ],
        },
    ]
    assert agent._try_strip_image_parts_from_tool_messages(msgs, remember_model=False) is True
    assert isinstance(msgs[1]["content"], str)
    assert "Framework Attachment" in msgs[1]["content"]


def test_openrouter_preflight_inline_media_prune_preserves_newest_turn():
    from agent.conversation_loop import (
        _OMITTED_INLINE_MEDIA_PLACEHOLDER,
        _prune_inline_media_to_byte_budget,
    )

    big_img_1 = "data:image/png;base64," + ("A" * 7_000_000)
    big_img_2 = "data:image/png;base64," + ("B" * 7_000_000)
    fresh_img = "data:image/png;base64," + ("C" * 5_000_000)
    msgs = [
        {"role": "user", "content": [{"type": "text", "text": "old1"}, {"type": "image_url", "image_url": {"url": big_img_1}}]},
        {"role": "assistant", "content": "reviewed old1"},
        {"role": "user", "content": [{"type": "text", "text": "old2"}, {"type": "image_url", "image_url": {"url": big_img_2}}]},
        {"role": "assistant", "content": "reviewed old2"},
        {"role": "user", "content": [{"type": "text", "text": "fresh"}, {"type": "image_url", "image_url": {"url": fresh_img}}]},
    ]
    # Total ~19 MB > 16.5 MB trigger -> prunes old1 & old2 down to 5 MB (<= 10 MB target), keeping fresh_img intact!
    removed, saved = _prune_inline_media_to_byte_budget(msgs)
    assert removed == 2
    assert saved >= 14_000_000
    assert msgs[0]["content"][1] == {"type": "text", "text": _OMITTED_INLINE_MEDIA_PLACEHOLDER}
    assert msgs[2]["content"][1] == {"type": "text", "text": _OMITTED_INLINE_MEDIA_PLACEHOLDER}
    assert msgs[4]["content"][1]["image_url"]["url"] == fresh_img


