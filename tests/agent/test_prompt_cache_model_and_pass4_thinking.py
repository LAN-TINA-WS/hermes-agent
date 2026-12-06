"""Regression tests for M6 Prompt Cache model forwarding & Pass 4 thinking invalidation (TMA-07, TMA-08).

Covers:
  - TMA-07: conversation_loop.py passes model=getattr(agent, "model", None) to
    build_prompt_cache_plan() in both _redecorate_prompt_cache_for_provider and
    run_conversation initial planning so non-Claude models clamp 1h TTL to 5m
    ephemeral while Claude models retain ttl="1h".
  - TMA-08: ContextCompressor._truncate_tool_call_args_at() sets
    _thinking_signature_invalidated = True when popping anthropic_content_blocks
    under Pass 4 pressure, and convert_messages_to_anthropic() strips/demotes
    stale signed thinking blocks instead of replaying invalid signatures.
"""

from __future__ import annotations

import types
from unittest.mock import MagicMock

import pytest

from agent import conversation_loop as conv_loop
from agent.anthropic_adapter import convert_messages_to_anthropic
from agent.context_compressor import ContextCompressor


# ---------------------------------------------------------------------------
# TMA-07: build_prompt_cache_plan receives model= in conversation_loop
# ---------------------------------------------------------------------------


class TestTMA07PromptCacheModelForwarding:
    def test_redecorate_prompt_cache_passes_model_and_clamps_non_claude_ttl(self):
        msgs = [
            {"role": "system", "content": "You are Hermes."},
            {"role": "user", "content": "Hello"},
            {"role": "assistant", "content": "Hi"},
            {"role": "user", "content": "Next"},
        ]

        non_claude = types.SimpleNamespace(
            model="gpt-5",
            provider="openrouter",
            tools=[],
            _use_prompt_caching=True,
            _use_native_cache_layout=True,
            _cache_ttl="1h",
            _cached_system_prompt_static="You are Hermes.",
            _direct_native_anthropic_tool_cache_capability=lambda: False,
        )
        out_non_claude, _ = conv_loop._redecorate_prompt_cache_for_provider(
            non_claude, msgs, system_message="You are Hermes."
        )
        cache_controls = []
        for m in out_non_claude:
            c = m.get("content")
            if isinstance(c, list):
                for blk in c:
                    if isinstance(blk, dict) and "cache_control" in blk:
                        cache_controls.append(blk["cache_control"])
            if isinstance(m, dict) and "cache_control" in m:
                cache_controls.append(m["cache_control"])
        assert cache_controls, "expected prompt cache breakpoints"
        assert all(cc.get("ttl") != "1h" for cc in cache_controls)

        claude = types.SimpleNamespace(
            model="claude-sonnet-4-6",
            provider="anthropic",
            tools=[],
            _use_prompt_caching=True,
            _use_native_cache_layout=True,
            _cache_ttl="1h",
            _cached_system_prompt_static="You are Hermes.",
            _direct_native_anthropic_tool_cache_capability=lambda: False,
        )
        out_claude, _ = conv_loop._redecorate_prompt_cache_for_provider(
            claude, msgs, system_message="You are Hermes."
        )
        claude_controls = []
        for m in out_claude:
            c = m.get("content")
            if isinstance(c, list):
                for blk in c:
                    if isinstance(blk, dict) and "cache_control" in blk:
                        claude_controls.append(blk["cache_control"])
            if isinstance(m, dict) and "cache_control" in m:
                claude_controls.append(m["cache_control"])
        assert any(cc.get("ttl") == "1h" for cc in claude_controls)

    def test_run_conversation_initial_cache_plan_passes_model(
        self, tmp_path, monkeypatch
    ):
        from agent.prompt_caching import build_prompt_cache_plan as real_build
        from tests.agent.test_media_413_and_usage_fixes import _make_minimal_loop_agent

        seen_models: list[object] = []

        class _StopAfterPlan(Exception):
            pass

        def spy_build(*args, **kwargs):
            seen_models.append(kwargs.get("model"))
            real_build(*args, **kwargs)
            raise _StopAfterPlan()

        monkeypatch.setattr(conv_loop, "build_prompt_cache_plan", spy_build)

        agent, _call_log = _make_minimal_loop_agent(
            tmp_path,
            base_url="https://openrouter.ai/api/v1",
            responses=[],
        )
        agent.model = "gpt-5"
        agent._use_prompt_caching = True
        agent._use_native_cache_layout = True
        agent._cache_ttl = "1h"
        agent._cached_system_prompt_static = "sys"
        agent._tool_guardrails = types.SimpleNamespace(reset_for_turn=lambda: None)
        agent._restore_primary_runtime = lambda: None
        agent._compression_warning = None
        agent._user_turn_count = 0
        agent._memory_nudge_interval = 0
        agent._turns_since_memory = 0
        agent._cleanup_dead_connections = lambda: False
        agent._build_system_prompt = lambda **_kw: "sys"

        def _fake_build_turn_context(ag, user_message, *_a, **_kw):
            return types.SimpleNamespace(
                user_message=user_message,
                original_user_message=user_message,
                messages=[{"role": "user", "content": user_message}],
                conversation_history=[],
                active_system_prompt="sys",
                effective_task_id="t1",
                turn_id="turn1",
                current_turn_user_idx=0,
                should_review_memory=False,
                plugin_user_context=None,
                ext_prefetch_cache=None,
                preflight_compression_blocked=False,
                effective_model=ag.model,
                effective_provider=ag.provider,
                effective_base_url=ag.base_url,
                effective_api_mode=ag.api_mode,
                task_id="t1",
            )

        monkeypatch.setattr(conv_loop, "build_turn_context", _fake_build_turn_context)

        try:
            with pytest.raises(_StopAfterPlan):
                conv_loop.run_conversation(
                    agent,
                    user_message="hi",
                    conversation_history=[],
                )
            assert seen_models == ["gpt-5"]
        finally:
            if getattr(agent, "_session_db", None) is not None:
                agent._session_db.close()


# ---------------------------------------------------------------------------
# TMA-08: Pass 4 tool_call arg truncation invalidates thinking signature
# ---------------------------------------------------------------------------


class TestTMA08Pass4ThinkingSignatureInvalidation:
    def test_pass4_truncation_marks_thinking_signature_invalidated_and_avoids_replay(
        self,
    ):
        compressor = ContextCompressor(model="claude-sonnet-4-6")
        large_content = "A" * 4000
        assistant_msg = {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "toolu_big",
                    "type": "function",
                    "function": {
                        "name": "write_file",
                        "arguments": f'{{"path": "out.txt", "content": "{large_content}"}}',
                    },
                }
            ],
            "anthropic_content_blocks": [
                {"type": "thinking", "thinking": "step 1", "signature": "sig1"},
                {
                    "type": "tool_use",
                    "id": "toolu_big",
                    "name": "write_file",
                    "input": {"path": "out.txt", "content": large_content},
                },
                {"type": "thinking", "thinking": "step 2", "signature": "sig2"},
            ],
            "reasoning_details": [
                {"type": "thinking", "thinking": "step 1", "signature": "sig1"},
                {"type": "thinking", "thinking": "step 2", "signature": "sig2"},
            ],
        }
        messages = [
            {"role": "user", "content": "write the file"},
            assistant_msg,
            {"role": "tool", "tool_call_id": "toolu_big", "content": "ok"},
            {"role": "user", "content": "continue"},
        ]

        pruned, _pruned_count = compressor._prune_old_tool_results(
            messages,
            protect_tail_count=len(messages),
            protect_tail_tokens=50,
        )

        target = pruned[1]
        assert "anthropic_content_blocks" not in target
        assert target.get("_thinking_signature_invalidated") is True

        # Convert for direct Anthropic API — must NOT replay stale signed thinking blocks
        _sys, api_msgs = convert_messages_to_anthropic(
            pruned,
            base_url="https://api.anthropic.com",
            model="claude-sonnet-4-6",
        )
        api_assistants = [m for m in api_msgs if m.get("role") == "assistant"]
        assert len(api_assistants) == 1
        assert "_thinking_signature_invalidated" not in api_assistants[0]
        replayed_sigs = [
            b.get("signature")
            for b in api_assistants[0].get("content", [])
            if isinstance(b, dict) and b.get("type") == "thinking" and b.get("signature")
        ]
        assert replayed_sigs == [], (
            f"stale signatures must not be replayed after Pass 4 arg truncation: {replayed_sigs!r}"
        )
