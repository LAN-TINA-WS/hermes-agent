"""Focused regression tests for ACP adapter hardening (#206 Finding #10)."""

from __future__ import annotations

import asyncio
import logging
import os
import sys
import threading
import types
from unittest.mock import AsyncMock, MagicMock

import pytest

from acp_adapter import entry as acp_entry
from acp_adapter.server import HermesACPAgent
from acp_adapter.session import SessionManager


def test_set_session_model_same_provider_re_resolves_api_mode_and_base_url():
    """Same-provider model switches must not pin stale api_mode/base_url."""
    captured_calls: list[dict] = []

    class FakeAgent:
        def __init__(self, **kwargs):
            self.model = kwargs.get("model")
            self.provider = kwargs.get("provider", "opencode-zen")
            self.api_mode = kwargs.get("api_mode")
            self.base_url = kwargs.get("base_url")

    class FakeSessionManager:
        def __init__(self):
            self.state = types.SimpleNamespace(
                session_id="sess-zen",
                cwd=".",
                model="claude-sonnet-4",
                agent=FakeAgent(
                    model="claude-sonnet-4",
                    provider="opencode-zen",
                    api_mode="anthropic_messages",
                    base_url="https://opencode.ai/zen/v1/messages",
                ),
            )
            self.saved: list[str] = []

        def get_session(self, session_id: str):
            return self.state if session_id == "sess-zen" else None

        def _make_agent(self, **kwargs):
            captured_calls.append(dict(kwargs))
            # Verify caller did NOT pass stale api_mode/base_url so runtime
            # resolution derives them for the new target_model.
            return FakeAgent(
                model=kwargs["model"],
                provider=kwargs["requested_provider"],
                api_mode=kwargs.get("api_mode") or "chat_completions",
                base_url=kwargs.get("base_url") or "https://opencode.ai/zen/v1",
            )

        def save_session(self, session_id: str):
            self.saved.append(session_id)

    mgr = FakeSessionManager()
    acp_agent = HermesACPAgent(session_manager=mgr)

    resp = asyncio.run(
        acp_agent.set_session_model(
            model_id="opencode-zen:gpt-5",
            session_id="sess-zen",
        )
    )

    assert resp is not None
    assert len(captured_calls) == 1
    call = captured_calls[0]
    assert call["model"] == "gpt-5"
    assert call["requested_provider"] == "opencode-zen"
    assert call.get("base_url") is None
    assert call.get("api_mode") is None
    assert mgr.state.agent.api_mode == "chat_completions"
    assert mgr.state.agent.base_url == "https://opencode.ai/zen/v1"
    assert mgr.saved == ["sess-zen"]


def test_make_agent_passes_target_model_and_forwards_runtime_fields(monkeypatch):
    """_make_agent() passes target_model and forwards credential_pool, headers, and Bedrock fields."""
    sentinel_pool = object()
    resolve_calls: list[dict] = []
    agent_kwargs_captured: dict = {}

    class CapturingAgent:
        def __init__(self, **kwargs):
            agent_kwargs_captured.update(kwargs)
            self.model = kwargs.get("model")
            self._client_kwargs = {"default_headers": {"X-Base": "1"}}

    def fake_resolve_runtime_provider(*, requested=None, target_model=None, **_kwargs):
        resolve_calls.append({"requested": requested, "target_model": target_model})
        return {
            "provider": "bedrock",
            "requested_provider": "bedrock",
            "api_mode": "anthropic_messages",
            "base_url": "https://bedrock-runtime.eu-west-1.amazonaws.com",
            "api_key": "aws-sdk",
            "command": None,
            "args": [],
            "region": "eu-west-1",
            "bedrock_anthropic": True,
            "guardrail_config": {
                "guardrailIdentifier": "gr-abc",
                "guardrailVersion": "2",
            },
            "credential_pool": sentinel_pool,
            "extra_headers": {"X-Tenant": "acme"},
        }

    def _mod(name: str, **attrs):
        m = types.ModuleType(name)
        for k, v in attrs.items():
            setattr(m, k, v)
        return m

    monkeypatch.setitem(sys.modules, "run_agent", _mod("run_agent", AIAgent=CapturingAgent))
    monkeypatch.setitem(
        sys.modules,
        "hermes_cli.config",
        _mod("hermes_cli.config", load_config=lambda: {"model": {"default": "old-model", "provider": "bedrock"}}),
    )
    monkeypatch.setitem(
        sys.modules,
        "hermes_cli.runtime_provider",
        _mod("hermes_cli.runtime_provider", resolve_runtime_provider=fake_resolve_runtime_provider),
    )
    monkeypatch.setattr("acp_adapter.session._register_task_cwd", lambda _sid, _cwd: None)
    monkeypatch.setitem(
        sys.modules,
        "hermes_cli.mcp_startup",
        _mod("hermes_cli.mcp_startup", ensure_mcp_discovery_before_agent_build=lambda **_kw: None),
    )

    mgr = SessionManager(db=None)
    agent = mgr._make_agent(
        session_id="acp-br-1",
        cwd=".",
        model="us.anthropic.claude-3-7-sonnet-20250219-v1:0",
        requested_provider="bedrock",
    )

    assert resolve_calls == [
        {
            "requested": "bedrock",
            "target_model": "us.anthropic.claude-3-7-sonnet-20250219-v1:0",
        }
    ]
    assert agent_kwargs_captured["credential_pool"] is sentinel_pool
    assert agent_kwargs_captured["requested_provider"] == "bedrock"
    assert agent_kwargs_captured["api_mode"] == "anthropic_messages"
    assert agent_kwargs_captured["request_overrides"]["extra_headers"] == {"X-Tenant": "acme"}
    assert agent._bedrock_region == "eu-west-1"
    assert agent._bedrock_anthropic is True
    assert agent._bedrock_guardrail_config == {
        "guardrailIdentifier": "gr-abc",
        "guardrailVersion": "2",
    }
    assert agent._runtime_extra_headers == {"X-Tenant": "acme"}
    assert agent._client_kwargs["default_headers"]["X-Tenant"] == "acme"


def test_prompt_uses_contextvar_without_mutating_process_global_env(monkeypatch):
    """Concurrent ACP prompts isolate HERMES_SESSION_ID via ContextVar without mutating os.environ."""
    from acp.schema import TextContentBlock
    from gateway.session_context import get_session_env

    monkeypatch.setenv("HERMES_SESSION_ID", "outer-process-sentinel")

    barrier = threading.Barrier(2, timeout=5.0)
    observations: dict[str, dict[str, str | None]] = {}

    def _make_fake_agent(expected_sid: str):
        agent = MagicMock()
        agent.model = "test-model"
        agent.provider = "openrouter"
        agent.session_id = expected_sid
        agent.tools = []
        agent.valid_tool_names = set()
        agent.enabled_toolsets = ["hermes-acp"]

        def _run_conversation(**_kwargs):
            barrier.wait()
            observations[expected_sid] = {
                "ctx_session_id": get_session_env("HERMES_SESSION_ID"),
                "env_session_id": os.environ.get("HERMES_SESSION_ID"),
            }
            return {"final_response": f"ok:{expected_sid}", "messages": []}

        agent.run_conversation = _run_conversation
        return agent

    mgr = SessionManager(db=None, agent_factory=lambda: _make_fake_agent("init"))
    s1 = mgr.create_session(cwd=".")
    s2 = mgr.create_session(cwd=".")
    s1.agent = _make_fake_agent(s1.session_id)
    s2.agent = _make_fake_agent(s2.session_id)

    acp_agent = HermesACPAgent(session_manager=mgr)
    mock_conn = MagicMock()
    mock_conn.session_update = AsyncMock()
    acp_agent._conn = mock_conn

    async def _run_both():
        await asyncio.gather(
            acp_agent.prompt(
                prompt=[TextContentBlock(type="text", text="hello 1")],
                session_id=s1.session_id,
            ),
            acp_agent.prompt(
                prompt=[TextContentBlock(type="text", text="hello 2")],
                session_id=s2.session_id,
            ),
        )

    asyncio.run(_run_both())

    assert observations[s1.session_id]["ctx_session_id"] == s1.session_id
    assert observations[s2.session_id]["ctx_session_id"] == s2.session_id
    # Process-global os.environ was never clobbered by either concurrent session.
    assert observations[s1.session_id]["env_session_id"] == "outer-process-sentinel"
    assert observations[s2.session_id]["env_session_id"] == "outer-process-sentinel"
    assert os.environ.get("HERMES_SESSION_ID") == "outer-process-sentinel"


def test_entry_setup_logging_attaches_redacting_formatter():
    """acp_adapter.entry._setup_logging() must attach RedactingFormatter to stderr."""
    from agent.redact import RedactingFormatter

    root = logging.getLogger()
    prev_handlers = list(root.handlers)
    prev_level = root.level
    try:
        acp_entry._setup_logging()
        assert len(root.handlers) == 1
        handler = root.handlers[0]
        assert isinstance(handler.formatter, RedactingFormatter)

        fake_secret = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890ABCD"
        rec = logging.LogRecord(
            name="acp_adapter.test",
            level=logging.INFO,
            pathname=__file__,
            lineno=1,
            msg="Sending auth key %s",
            args=(fake_secret,),
            exc_info=None,
        )
        formatted = handler.formatter.format(rec)
        assert fake_secret not in formatted
    finally:
        root.handlers.clear()
        for h in prev_handlers:
            root.addHandler(h)
        root.setLevel(prev_level)
