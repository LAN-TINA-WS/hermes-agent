"""Regression tests for dead-provider model switch & resume-tombstone recovery.

Covers all 6 backend fixes from the dead-provider deadlock investigation:
  (a) Cold deferred resume of a DB-saved session whose provider was removed /
      lacks credentials -> graceful fallback to active default provider,
      persistence to state.db, warning notification.show, and updated session.info.
      Also verifies explicit user selection of a broken provider does NOT
      silently fall back.
  (b) Model switch on a tombstoned agent_error session (with --provider,
      without --provider even when default provider raises AuthError, and via
      /model slash side effects) -> clears agent_error, persists to state.db
      while agent is None, rebuilds agent, and prompt.submit succeeds.
  (c) Model switch racing an in-flight failing _build():
      - generation-token superseding via _apply_model_switch (obsolete gen
        cannot overwrite agent or stamp agent_error; waiters follow new Event)
      - in-flight _model_override_version bump retry inside _build()
      - pre-build create_reasoning_override / create_service_tier_override
        winning over stale resume_runtime_overrides
      - deferred build failure warning logging
  (d) Eager session.resume of a dead-provider session -> graceful fallback +
      DB persistence + notification.show, plus optional explicit model/provider
      params across cold deferred, eager, lazy, and live fast-path resume.
  (e) reload.env clearing tombstoned agent_error on live agent=None sessions
      and triggering rebuild without disturbing healthy/in-flight sessions.
  (f) methods_prompt.py emitting _fallback_session_info(session) on failed
      build so model/provider pill is never overwritten with empty strings.
"""

from __future__ import annotations

import json
import logging
import threading
import time
import types
from pathlib import Path
from typing import Any

import pytest

from hermes_cli.auth import AuthError
from persistence.conversation.sessions import ReplaceSessionConfig
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_read import session_row
from tests.fixtures.storage_seed import seed_messages, seed_session
from tui_gateway import server


@pytest.fixture(autouse=True)
def _clean_sessions():
    """Keep server._sessions isolated per test."""
    snapshot = dict(server._sessions)
    server._sessions.clear()
    try:
        yield
    finally:
        for sid, sess in list(server._sessions.items()):
            stop = sess.get("_notif_stop") if isinstance(sess, dict) else None
            if stop is not None and hasattr(stop, "set"):
                stop.set()
        server._sessions.clear()
        server._sessions.update(snapshot)


def _seed_stepfun_session(
    db,
    session_key: str,
    *,
    model_config: dict[str, Any] | None = None,
    with_messages: bool = False,
) -> None:
    cfg = model_config or {
        "model": "step-5",
        "provider": "stepfun",
        "reasoning_config": {"enabled": True, "effort": "max"},
        "base_url": "https://api.stepfun.com/step_plan/v1",
        "api_mode": "chat_completions",
    }
    seed_session(db, session_key, "tui", model="step-5")
    db.sessions.replace_session_config(session_key, ReplaceSessionConfig(cfg, "step-5"))
    db.usage.set_billing_route(
        session_key,
        provider="stepfun",
        base_url="https://api.stepfun.com/step_plan/v1",
    )
    if with_messages:
        seed_messages(
            db,
            session_key,
            {"role": "user", "content": "previous question"},
            {"role": "assistant", "content": "previous answer"},
        )


def _create_dead_stepfun_db(tmp_path: Path, session_key: str = "20260704_132738_3cdf8d"):
    db = open_persistence(profile_scope(home=tmp_path))
    _seed_stepfun_session(db, session_key, with_messages=True)
    return db


class _FakeAgent:
    """Minimal AIAgent stand-in for gateway tests."""

    def __init__(
        self,
        *,
        model: str = "deepseek-v4.1-flash-uncensored",
        provider: str = "yeta",
        requested_provider: str | None = None,
        base_url: str = "https://yeta.example/v1",
        api_key: str = "sk-yeta",
        api_mode: str = "chat_completions",
        reasoning_config: dict | None = None,
        service_tier: str | None = None,
        session_id: str = "",
        session_db: Any = None,
        reply: str = "ok reply",
        **_extra,
    ):
        self.model = model
        self.provider = provider
        self.requested_provider = requested_provider or provider
        self.base_url = base_url
        self.api_key = api_key
        self.api_mode = api_mode
        self.reasoning_config = reasoning_config
        self.service_tier = service_tier
        self.session_id = session_id
        self._session_db = session_db
        self._primary_runtime = {
            "provider": provider,
            "requested_provider": requested_provider or provider,
        }
        self.reply = reply
        self.closed = False
        self.prompts_seen: list[Any] = []
        self.switch_calls: list[dict] = []

    def switch_model(
        self,
        *,
        new_model: str,
        new_provider: str = "",
        api_key: str = "",
        base_url: str = "",
        api_mode: str = "",
    ):
        self.switch_calls.append(
            {
                "new_model": new_model,
                "new_provider": new_provider,
                "api_key": api_key,
                "base_url": base_url,
                "api_mode": api_mode,
            }
        )
        self.model = new_model
        if new_provider:
            self.provider = new_provider
            self.requested_provider = new_provider
        if base_url:
            self.base_url = base_url
        if api_key:
            self.api_key = api_key
        if api_mode:
            self.api_mode = api_mode

    def clear_interrupt(self):
        pass

    def run_conversation(self, prompt, conversation_history=None, **_kwargs):
        self.prompts_seen.append(prompt)
        return {
            "final_response": self.reply,
            "messages": [
                *(conversation_history or []),
                {"role": "user", "content": prompt},
                {"role": "assistant", "content": self.reply},
            ],
        }

    def close(self):
        self.closed = True


def _patch_lightweight_build_hooks(monkeypatch, emits: list[tuple[str, str, dict | None]]):
    monkeypatch.setattr(server, "_emit", lambda ev, sid, data=None: emits.append((ev, sid, data)))
    monkeypatch.setattr(server, "_set_session_context", lambda _key, **_kw: [])
    monkeypatch.setattr(server, "_clear_session_context", lambda _toks, **_kw: None)
    monkeypatch.setattr(server, "_wire_callbacks", lambda _sid, **_kw: None)
    monkeypatch.setattr(server, "_start_notification_poller", lambda _sid, _s: None)
    monkeypatch.setattr(server, "_notify_session_boundary", lambda *_a, **_k: None)
    monkeypatch.setattr(server, "_probe_config_health", lambda _cfg: None)
    monkeypatch.setattr(server, "_schedule_mcp_late_refresh", lambda _sid, _a: None)
    monkeypatch.setattr(server, "_config_model_target", lambda: ("", ""))
    monkeypatch.setattr(server, "_load_memory_notifications", lambda: False)
    monkeypatch.setattr(server, "_enable_gateway_prompts", lambda: None)
    monkeypatch.setattr(server, "_schedule_session_cap_enforcement", lambda: None)
    monkeypatch.setattr(server, "_maybe_schedule_auto_continue", lambda *_a, **_k: None)
    monkeypatch.setattr(server, "_restart_slash_worker", lambda *_a, **_k: None)
    monkeypatch.setattr("agent.title_generator.maybe_auto_title", lambda *_a, **_k: None)
    monkeypatch.setattr("tui_gateway.entry.ensure_mcp_discovery_started", lambda: None)
    monkeypatch.setattr("tui_gateway.entry.wait_for_mcp_discovery", lambda *_a, **_k: None)
    monkeypatch.setattr("hermes_cli.mcp_startup.wait_for_mcp_discovery", lambda *_a, **_k: None)


def _patch_stepfun_dead_yeta_default(monkeypatch):
    """Configure runtime mocks where 'stepfun' raises AuthError and active default 'yeta' works."""
    monkeypatch.delenv("HERMES_MODEL", raising=False)
    monkeypatch.delenv("HERMES_INFERENCE_MODEL", raising=False)
    monkeypatch.delenv("HERMES_TUI_PROVIDER", raising=False)
    monkeypatch.setattr(
        server,
        "_load_cfg",
        lambda: {
            "model": {
                "default": "deepseek-v4.1-flash-uncensored",
                "provider": "yeta",
            },
            "fallback_model": None,
        },
    )
    monkeypatch.setattr(server, "_load_fallback_model", lambda *_a, **_k: [])
    monkeypatch.setattr(server, "_load_enabled_toolsets", lambda *_a, **_k: ["file"])
    monkeypatch.setattr(server, "_load_provider_routing", lambda *_a, **_k: {})
    monkeypatch.setattr(server, "_load_reasoning_config", lambda *_a, **_k: None)
    monkeypatch.setattr(server, "_load_service_tier", lambda *_a, **_k: None)
    monkeypatch.setattr(server, "_agent_cbs", lambda *_a, **_k: {})

    def fake_resolve_runtime_provider(requested=None, target_model=None, **_kwargs):
        if requested == "stepfun":
            raise AuthError(
                "No usable credentials found for provider 'stepfun'. Set STEPFUN_API_KEY.",
                provider="stepfun",
                code="missing_api_key",
            )
        if requested in (None, "yeta"):
            return {
                "provider": "custom",
                "requested_provider": "yeta",
                "base_url": "https://yeta.example/v1",
                "api_key": "sk-yeta",
                "api_mode": "chat_completions",
                "command": None,
                "args": None,
                "credential_pool": None,
            }
        if requested == "grok-provider":
            return {
                "provider": "custom",
                "requested_provider": "grok-provider",
                "base_url": "https://grok.example/v1",
                "api_key": "sk-grok",
                "api_mode": "chat_completions",
                "command": None,
                "args": None,
                "credential_pool": None,
            }
        raise AuthError(f"Unknown provider '{requested}'", provider=str(requested or ""))

    monkeypatch.setattr(
        "hermes_cli.runtime_provider.resolve_runtime_provider",
        fake_resolve_runtime_provider,
    )
    monkeypatch.setattr(
        "hermes_cli.runtime_provider.canonical_custom_identity",
        lambda **_kw: None,
    )
    monkeypatch.setattr(
        "hermes_cli.runtime_provider_custom.session_provider_identity",
        lambda provider, requested_provider=None, *_a, **_kw: requested_provider or provider,
    )
    monkeypatch.setattr(
        server,
        "_is_routable_provider",
        lambda provider: str(provider or "").strip() in {"stepfun", "yeta", "grok-provider"},
    )
    monkeypatch.setattr("run_agent.AIAgent", _FakeAgent)


# ---------------------------------------------------------------------------
# (a) Cold deferred resume of dead stepfun session -> graceful fallback
# ---------------------------------------------------------------------------


def test_cold_deferred_resume_dead_provider_falls_back_to_default_and_persists(
    monkeypatch, tmp_path, caplog
):
    """Cold deferred resume of a dead stepfun DB row must gracefully fall back
    to the active configured default (yeta), emit a warning notification.show +
    updated session.info, clear stale stepfun from session & state.db."""
    db = _create_dead_stepfun_db(tmp_path)
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    _patch_stepfun_dead_yeta_default(monkeypatch)
    monkeypatch.setattr(server, "_get_db", lambda: db)
    monkeypatch.setattr(server, "_schedule_agent_build", lambda sid, delay=0.05: None)

    try:
        resp = server.handle_request(
            {
                "id": "r1",
                "method": "session.resume",
                "params": {"session_id": "20260704_132738_3cdf8d", "source": "desktop"},
            }
        )
        assert "result" in resp, resp
        sid = resp["result"]["session_id"]
        session = server._sessions[sid]

        # Run the deferred build now and wait for completion.
        with caplog.at_level(logging.WARNING):
            server._start_agent_build(sid, session)
            assert session["agent_ready"].wait(timeout=3.0)

        assert session["agent_error"] is None
        agent = session["agent"]
        assert agent is not None
        assert agent.model == "deepseek-v4.1-flash-uncensored"
        assert agent.requested_provider == "yeta"
        assert agent.base_url == "https://yeta.example/v1"

        # Session runtime overrides cleared of stale stepfun
        assert session["model_override"]["provider"] == "yeta"
        assert session["model_override"]["model"] == "deepseek-v4.1-flash-uncensored"
        assert session["resume_runtime_overrides"]["provider_override"] == "yeta"

        # Persisted to state.db so restart never re-enters stepfun deadlock
        row = session_row(db, "20260704_132738_3cdf8d")
        assert row["model"] == "deepseek-v4.1-flash-uncensored"
        assert row["billing_provider"] == "yeta"
        assert row["billing_base_url"] == "https://yeta.example/v1"
        saved_cfg = json.loads(row["model_config"])
        assert saved_cfg["provider"] == "yeta"
        assert saved_cfg["model"] == "deepseek-v4.1-flash-uncensored"
        assert saved_cfg["base_url"] == "https://yeta.example/v1"

        # Visible notification.show warning + updated session.info emitted
        notices = [data for ev, esid, data in emits if ev == "notification.show" and esid == sid]
        assert len(notices) == 1
        assert "stepfun" in notices[0]["text"]
        assert "deepseek-v4.1-flash-uncensored" in notices[0]["text"]
        assert notices[0]["level"] == "warn"
        assert notices[0]["kind"] == "ttl"

        infos = [data for ev, esid, data in emits if ev == "session.info" and esid == sid]
        assert infos
        assert infos[-1]["model"] == "deepseek-v4.1-flash-uncensored"
        assert infos[-1]["provider"] == "yeta"

        assert any("stepfun" in rec.message for rec in caplog.records)
    finally:
        db.close()


def test_explicit_broken_provider_does_not_silently_fallback(monkeypatch, caplog):
    """When a user explicitly requests a broken provider (fallback_to_startup_default=False),
    _make_agent must still raise AuthError rather than silently falling back."""
    _patch_stepfun_dead_yeta_default(monkeypatch)
    monkeypatch.setattr(server, "_get_db", lambda: None)

    with pytest.raises(AuthError, match="stepfun"):
        server._make_agent(
            "sid-explicit",
            "key-explicit",
            model_override={"model": "step-5", "provider": "stepfun"},
            provider_override="stepfun",
            fallback_to_startup_default=False,
        )


# ---------------------------------------------------------------------------
# (b) Model switch on tombstoned agent_error session recovers + persists + prompt succeeds
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("mode", ["with_provider", "without_provider", "slash_model"])
def test_model_switch_recovers_tombstoned_session_persists_and_unblocks_prompt(
    monkeypatch, tmp_path, mode
):
    """Switching model via config.set (--provider), config.set (no --provider,
    even when default provider raises AuthError), or /model slash on a
    tombstoned agent_error session clears the tombstone, persists to state.db,
    rebuilds the agent, and lets prompt.submit succeed."""
    db = _create_dead_stepfun_db(tmp_path)
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    monkeypatch.setattr(server, "_get_db", lambda: db)
    monkeypatch.setattr(server, "_get_usage", lambda _a: {})
    monkeypatch.setattr(server, "render_message", lambda text, _c: str(text))

    # Simulate a session that already hit a dead-provider build failure.
    failed_ready = threading.Event()
    failed_ready.set()
    sid = f"dead-{mode}"
    session = server._deferred_session_record(
        "20260704_132738_3cdf8d",
        cols=96,
        cwd=str(tmp_path),
        history=[{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}],
        lease=None,
        source="desktop",
        model_override={
            "model": "step-5",
            "provider": "stepfun",
            "base_url": "https://api.stepfun.com/step_plan/v1",
            "api_mode": "chat_completions",
        },
        resume_runtime_overrides={
            "model_override": {
                "model": "step-5",
                "provider": "stepfun",
                "base_url": "https://api.stepfun.com/step_plan/v1",
                "api_mode": "chat_completions",
            },
            "provider_override": "stepfun",
            "reasoning_config_override": {"enabled": True, "effort": "max"},
        },
    )
    session["agent_ready"] = failed_ready
    session["agent_build_started"] = True
    session["agent_error"] = "No usable credentials found for provider 'stepfun'. Set STEPFUN_API_KEY."
    session["_agent_build_gen"] = 1
    server._sessions[sid] = session

    # Broken default provider for without_provider / slash_model cases to prove
    # resolve_runtime_provider(requested=None) raising AuthError does not block switch.
    monkeypatch.setattr(
        "hermes_cli.runtime_provider.resolve_runtime_provider",
        lambda requested=None, **_kw: (_ for _ in ()).throw(
            AuthError("No usable credentials found for provider 'stepfun'.", provider="stepfun")
        ),
    )

    switch_result = types.SimpleNamespace(
        success=True,
        new_model="grok-4.7",
        target_provider="yeta",
        api_key="sk-yeta",
        base_url="https://yeta.example/v1",
        api_mode="chat_completions",
        warning_message="",
        model_info=None,
    )
    monkeypatch.setattr("hermes_cli.model_switch.switch_model", lambda **_kw: switch_result)

    built_kwargs: list[dict] = []
    build_done = threading.Event()

    def fake_make_agent(_sid, _key, **kwargs):
        built_kwargs.append(kwargs)
        agent = _FakeAgent(
            model=kwargs["model_override"]["model"],
            provider=kwargs["model_override"]["provider"],
            base_url=kwargs["model_override"]["base_url"],
            api_mode=kwargs["model_override"]["api_mode"],
            session_id="20260704_132738_3cdf8d",
            session_db=db,
            reply="fresh grok reply",
        )
        return agent

    monkeypatch.setattr(server, "_make_agent", fake_make_agent)

    scheduled: list[tuple[str, float]] = []

    def immediate_schedule(target_sid, delay=0.05):
        scheduled.append((target_sid, delay))
        # Verify DB persistence happened BEFORE/WITHOUT requiring agent to exist
        row_pre_build = session_row(db, "20260704_132738_3cdf8d")
        assert row_pre_build["model"] == "grok-4.7"
        assert row_pre_build["billing_provider"] == "yeta"
        assert json.loads(row_pre_build["model_config"])["provider"] == "yeta"
        assert session["agent_error"] is None
        assert session["agent_build_started"] is False
        assert session["_agent_build_gen"] >= 2
        server._start_agent_build(target_sid, server._sessions[target_sid])
        build_done.set()

    monkeypatch.setattr(server, "_schedule_agent_build", immediate_schedule)

    try:
        if mode == "with_provider":
            resp = server.handle_request(
                {
                    "id": "sw1",
                    "method": "config.set",
                    "params": {
                        "session_id": sid,
                        "key": "model",
                        "value": "grok-4.7 --provider yeta --session",
                    },
                }
            )
            assert "result" in resp, resp
            assert resp["result"]["value"] == "grok-4.7"
        elif mode == "without_provider":
            resp = server.handle_request(
                {
                    "id": "sw2",
                    "method": "config.set",
                    "params": {
                        "session_id": sid,
                        "key": "model",
                        "value": "grok-4.7 --session",
                    },
                }
            )
            assert "result" in resp, resp
            assert resp["result"]["value"] == "grok-4.7"
        else:
            warning = server._mirror_slash_side_effects(sid, session, "/model grok-4.7 --session")
            assert warning == ""

        assert scheduled == [(sid, 0.0)]
        assert build_done.wait(timeout=3.0)
        assert session["agent_ready"].wait(timeout=3.0)
        assert session["agent_error"] is None
        assert session["agent"] is not None
        assert session["agent"].model == "grok-4.7"
        assert session["agent"].provider == "yeta"
        assert built_kwargs[-1]["model_override"]["model"] == "grok-4.7"
        assert built_kwargs[-1]["provider_override"] == "yeta"
        # Explicit user switch must NOT pass fallback_to_startup_default=True
        assert not built_kwargs[-1].get("fallback_to_startup_default")

        # Now submit a prompt — must succeed without any stale stepfun error!
        prompt_resp = server.handle_request(
            {
                "id": "p1",
                "method": "prompt.submit",
                "params": {"session_id": sid, "text": "hello after switch"},
            }
        )
        assert prompt_resp["result"]["status"] == "streaming"
        # Wait deterministically until the turn finishes (session["running"]
        # clears in _run_prompt_submit's finally block after message.complete).
        deadline = time.monotonic() + 5.0
        while session.get("running") and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not session.get("running")
        rt = session.get("_run_thread")
        if rt is not None and rt.is_alive():
            rt.join(timeout=5.0)
        assert rt is None or not rt.is_alive()

        assert session["agent"].prompts_seen == ["hello after switch"]
        complete_events = [data for ev, esid, data in emits if ev == "message.complete" and esid == sid]
        assert complete_events
        assert complete_events[-1].get("status") != "error"
        assert "stepfun" not in json.dumps(complete_events)
    finally:
        db.close()


# ---------------------------------------------------------------------------
# (c) In-flight build race, override order, and failure logging
# ---------------------------------------------------------------------------


def test_model_switch_supersedes_inflight_failing_build_via_generation_token(
    monkeypatch, tmp_path
):
    """If the user switches models while gen=1 _build() is paused inside
    _make_agent and gen=1 later raises AuthError, gen=1 must NOT overwrite
    agent or stamp agent_error, and waiters on gen=1's Event follow gen=2."""
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    monkeypatch.setattr(server, "_get_db", lambda: None)

    sid = "race-gen-sid"
    session = server._deferred_session_record(
        "race-gen-key",
        cols=80,
        cwd=str(tmp_path),
        history=[],
        lease=None,
        source="desktop",
        model_override={"model": "step-5", "provider": "stepfun"},
        resume_runtime_overrides={
            "model_override": {"model": "step-5", "provider": "stepfun"},
            "provider_override": "stepfun",
        },
    )
    server._sessions[sid] = session

    gen1_entered = threading.Event()
    release_gen1 = threading.Event()

    def fake_make_agent(_sid, _key, **kwargs):
        ov = kwargs.get("model_override") or {}
        if ov.get("provider") == "stepfun":
            gen1_entered.set()
            assert release_gen1.wait(timeout=5.0)
            raise AuthError("No usable credentials found for provider 'stepfun'.", provider="stepfun")
        return _FakeAgent(
            model=ov.get("model") or "grok-4.7",
            provider=ov.get("provider") or "yeta",
            base_url="https://yeta.example/v1",
            session_id="race-gen-key",
        )

    monkeypatch.setattr(server, "_make_agent", fake_make_agent)
    switch_result = types.SimpleNamespace(
        success=True,
        new_model="grok-4.7",
        target_provider="yeta",
        api_key="sk-yeta",
        base_url="https://yeta.example/v1",
        api_mode="chat_completions",
        warning_message="",
        model_info=None,
    )
    monkeypatch.setattr("hermes_cli.model_switch.switch_model", lambda **_kw: switch_result)

    # Start gen=1 (which blocks inside _make_agent on stepfun).
    server._start_agent_build(sid, session)
    assert gen1_entered.wait(timeout=3.0)
    gen1_thread = session["_agent_build_thread"]

    # Park a waiter on gen=1's agent_ready Event BEFORE the switch happens.
    waiter_result: list[Any] = []

    def _waiter():
        waiter_result.append(server._wait_agent(session, "w1", timeout=5.0))

    waiter_thread = threading.Thread(target=_waiter, daemon=True)
    waiter_thread.start()

    # Switch model while gen=1 is still in flight -> resets & schedules gen=2 immediately.
    resp = server.handle_request(
        {
            "id": "sw-race",
            "method": "config.set",
            "params": {
                "session_id": sid,
                "key": "model",
                "value": "grok-4.7 --provider yeta --session",
            },
        }
    )
    assert "result" in resp, resp

    # Wait for gen=2 to publish the working grok-4.7 agent.
    assert session["agent_ready"].wait(timeout=5.0)
    assert session["agent"] is not None
    assert session["agent"].model == "grok-4.7"
    assert session["agent_error"] is None

    # Now release obsolete gen=1 so it raises AuthError("stepfun").
    release_gen1.set()
    gen1_thread.join(timeout=5.0)
    assert not gen1_thread.is_alive()

    # Waiter parked on gen=1's Event must have followed gen=2 cleanly with no error.
    waiter_thread.join(timeout=5.0)
    assert waiter_result == [None]

    # Obsolete gen=1 MUST NOT have poisoned agent_error, replaced agent, or emitted error.
    assert session["agent_error"] is None
    assert session["agent"].model == "grok-4.7"
    error_emits = [data for ev, esid, data in emits if ev == "error" and esid == sid]
    assert error_emits == []


def test_inflight_build_retries_when_model_override_version_bumps(monkeypatch, tmp_path):
    """If _make_agent raises while _model_override_version bumped in-place
    (same build generation), _build() retries with the newer model_override
    instead of tombstoning with the obsolete provider's error."""
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    monkeypatch.setattr(server, "_get_db", lambda: None)

    sid = "retry-version-sid"
    session = server._deferred_session_record(
        "retry-version-key",
        cols=80,
        cwd=str(tmp_path),
        history=[],
        lease=None,
        source="desktop",
        model_override={"model": "step-5", "provider": "stepfun"},
        resume_runtime_overrides={
            "model_override": {"model": "step-5", "provider": "stepfun"},
            "provider_override": "stepfun",
        },
    )
    server._sessions[sid] = session

    attempts: list[tuple[str, str]] = []

    def fake_make_agent(_sid, _key, **kwargs):
        ov = kwargs.get("model_override") or {}
        attempts.append((ov.get("model"), ov.get("provider")))
        if ov.get("provider") == "stepfun":
            # Simulate a newer model_override landing mid-flight on the same gen.
            with server._sessions_lock:
                session["model_override"] = {"model": "grok-4.7", "provider": "yeta"}
                session["_model_override_version"] = 1
            raise AuthError("No usable credentials for stepfun", provider="stepfun")
        return _FakeAgent(model=ov["model"], provider=ov["provider"], session_id="retry-version-key")

    monkeypatch.setattr(server, "_make_agent", fake_make_agent)

    server._start_agent_build(sid, session)
    assert session["agent_ready"].wait(timeout=3.0)

    assert attempts == [("step-5", "stepfun"), ("grok-4.7", "yeta")]
    assert session["agent_error"] is None
    assert session["agent"] is not None
    assert session["agent"].model == "grok-4.7"
    assert session["agent"].provider == "yeta"


def test_deferred_build_applies_prebuild_reasoning_and_fast_over_resume_overrides(
    monkeypatch, tmp_path
):
    """Pre-build create_reasoning_override and create_service_tier_override on a
    resumed session must override stale DB resume_runtime_overrides."""
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    monkeypatch.setattr(server, "_get_db", lambda: None)

    sid = "override-order-sid"
    session = server._deferred_session_record(
        "override-order-key",
        cols=80,
        cwd=str(tmp_path),
        history=[],
        lease=None,
        source="desktop",
        model_override={"model": "grok-4.7", "provider": "yeta"},
        resume_runtime_overrides={
            "model_override": {"model": "grok-4.7", "provider": "yeta"},
            "provider_override": "yeta",
            "reasoning_config_override": {"enabled": True, "effort": "low"},
            "service_tier_override": "",
        },
    )
    session["create_reasoning_override"] = {"enabled": True, "effort": "max"}
    session["create_service_tier_override"] = "priority"
    server._sessions[sid] = session

    captured: dict[str, Any] = {}

    def fake_make_agent(_sid, _key, **kwargs):
        captured.update(kwargs)
        return _FakeAgent(
            model="grok-4.7",
            provider="yeta",
            reasoning_config=kwargs.get("reasoning_config_override"),
            service_tier=kwargs.get("service_tier_override"),
        )

    monkeypatch.setattr(server, "_make_agent", fake_make_agent)

    server._start_agent_build(sid, session)
    assert session["agent_ready"].wait(timeout=3.0)

    assert captured["reasoning_config_override"] == {"enabled": True, "effort": "max"}
    assert captured["service_tier_override"] == "priority"


def test_deferred_build_failure_logs_warning(monkeypatch, tmp_path, caplog):
    """When _build() fails, it must log a warning (with exc_info) rather than
    silently swallowing the traceback."""
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    monkeypatch.setattr(server, "_get_db", lambda: None)

    sid = "log-fail-sid"
    session = server._deferred_session_record(
        "log-fail-key",
        cols=80,
        cwd=str(tmp_path),
        history=[],
        lease=None,
        source="desktop",
    )
    server._sessions[sid] = session

    monkeypatch.setattr(
        server,
        "_make_agent",
        lambda *_a, **_k: (_ for _ in ()).throw(AuthError("No credentials for stepfun", provider="stepfun")),
    )

    with caplog.at_level(logging.WARNING):
        server._start_agent_build(sid, session)
        assert session["agent_ready"].wait(timeout=3.0)

    assert session["agent_error"] == "No credentials for stepfun"
    assert any(
        "deferred agent build failed" in rec.message and rec.exc_info is not None
        for rec in caplog.records
    )


# ---------------------------------------------------------------------------
# (d) Eager session.resume dead-provider fallback + explicit model/provider params
# ---------------------------------------------------------------------------


def test_eager_session_resume_dead_provider_falls_back_and_persists(
    monkeypatch, tmp_path
):
    """Eager session.resume (eager_build=True) on a dead stepfun session must
    NOT fail with RPC 5000; it must fall back to the active default provider,
    update session['model_override'], persist to state.db, and emit notice."""
    db = _create_dead_stepfun_db(tmp_path)
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    _patch_stepfun_dead_yeta_default(monkeypatch)
    monkeypatch.setattr(server, "_get_db", lambda: db)

    try:
        resp = server.handle_request(
            {
                "id": "e1",
                "method": "session.resume",
                "params": {
                    "session_id": "20260704_132738_3cdf8d",
                    "eager_build": True,
                    "source": "desktop",
                },
            }
        )
        assert "result" in resp, resp
        sid = resp["result"]["session_id"]
        assert resp["result"]["info"]["model"] == "deepseek-v4.1-flash-uncensored"
        assert resp["result"]["info"]["provider"] == "yeta"

        session = server._sessions[sid]
        assert session["agent"].model == "deepseek-v4.1-flash-uncensored"
        assert session["agent"].requested_provider == "yeta"
        assert session["model_override"]["provider"] == "yeta"

        row = session_row(db, "20260704_132738_3cdf8d")
        assert row["model"] == "deepseek-v4.1-flash-uncensored"
        assert row["billing_provider"] == "yeta"
        assert json.loads(row["model_config"])["provider"] == "yeta"

        notices = [data for ev, esid, data in emits if ev == "notification.show" and esid == sid]
        assert len(notices) == 1
        assert "stepfun" in notices[0]["text"]
        assert notices[0]["level"] == "warn"
    finally:
        db.close()


def test_session_resume_honors_explicit_model_and_provider_params(
    monkeypatch, tmp_path
):
    """session.resume accepts optional model/provider params (mirroring
    session.create) on both cold deferred and eager resume paths."""
    db = _create_dead_stepfun_db(tmp_path, session_key="explicit-resume-cold")
    _seed_stepfun_session(
        db,
        "explicit-resume-eager",
        model_config={"model": "step-5", "provider": "stepfun"},
    )
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    _patch_stepfun_dead_yeta_default(monkeypatch)
    monkeypatch.setattr(server, "_get_db", lambda: db)
    monkeypatch.setattr(server, "_schedule_agent_build", lambda sid, delay=0.05: None)

    try:
        # 1. Cold deferred resume with explicit model/provider
        cold_resp = server.handle_request(
            {
                "id": "rc1",
                "method": "session.resume",
                "params": {
                    "session_id": "explicit-resume-cold",
                    "model": "grok-4.7",
                    "provider": "grok-provider",
                    "source": "desktop",
                },
            }
        )
        assert "result" in cold_resp, cold_resp
        assert cold_resp["result"]["info"]["model"] == "grok-4.7"
        assert cold_resp["result"]["info"]["provider"] == "grok-provider"
        cold_sid = cold_resp["result"]["session_id"]
        cold_sess = server._sessions[cold_sid]
        assert cold_sess["model_override"] == {
            "model": "grok-4.7",
            "provider": "grok-provider",
        }
        server._start_agent_build(cold_sid, cold_sess)
        assert cold_sess["agent_ready"].wait(timeout=3.0)
        assert cold_sess["agent"].model == "grok-4.7"
        assert cold_sess["agent"].requested_provider == "grok-provider"
        # No fallback toast because explicit override succeeded directly
        assert not [d for ev, esid, d in emits if ev == "notification.show" and esid == cold_sid]
        # Explicit choice AND resolved base_url/api_mode persisted to state.db & session
        cold_row = session_row(db, "explicit-resume-cold")
        assert cold_row["model"] == "grok-4.7"
        assert cold_row["billing_provider"] == "grok-provider"
        assert cold_row["billing_base_url"] == "https://grok.example/v1"
        cold_cfg = json.loads(cold_row["model_config"])
        assert cold_cfg["provider"] == "grok-provider"
        assert cold_cfg["base_url"] == "https://grok.example/v1"
        assert cold_cfg["api_mode"] == "chat_completions"
        assert cold_sess["model_override"]["base_url"] == "https://grok.example/v1"
        assert cold_sess["model_override"]["api_mode"] == "chat_completions"

        # 2. Eager resume with explicit model/provider
        eager_resp = server.handle_request(
            {
                "id": "re1",
                "method": "session.resume",
                "params": {
                    "session_id": "explicit-resume-eager",
                    "model": "grok-4.7",
                    "provider": "grok-provider",
                    "eager_build": True,
                    "source": "desktop",
                },
            }
        )
        assert "result" in eager_resp, eager_resp
        assert eager_resp["result"]["info"]["model"] == "grok-4.7"
        assert eager_resp["result"]["info"]["provider"] == "grok-provider"
        eager_sid = eager_resp["result"]["session_id"]
        assert server._sessions[eager_sid]["agent"].model == "grok-4.7"
        assert server._sessions[eager_sid]["agent"].requested_provider == "grok-provider"
        eager_row = session_row(db, "explicit-resume-eager")
        assert eager_row["model"] == "grok-4.7"
        assert eager_row["billing_provider"] == "grok-provider"
        assert eager_row["billing_base_url"] == "https://grok.example/v1"
        eager_cfg = json.loads(eager_row["model_config"])
        assert eager_cfg["provider"] == "grok-provider"
        assert eager_cfg["base_url"] == "https://grok.example/v1"
        assert eager_cfg["api_mode"] == "chat_completions"

        # 3. Eager model-only resume (no provider param) must persist resolved
        # provider + base_url + api_mode from the built agent, never wipe them.
        _seed_stepfun_session(
            db,
            "explicit-resume-model-only",
            model_config={
                "model": "step-5",
                "provider": "stepfun",
                "base_url": "https://api.stepfun.com/step_plan/v1",
                "api_mode": "chat_completions",
            },
        )
        mo_resp = server.handle_request(
            {
                "id": "rmo1",
                "method": "session.resume",
                "params": {
                    "session_id": "explicit-resume-model-only",
                    "model": "deepseek-v4.1-flash-uncensored",
                    "eager_build": True,
                    "source": "desktop",
                },
            }
        )
        assert "result" in mo_resp, mo_resp
        mo_sid = mo_resp["result"]["session_id"]
        assert server._sessions[mo_sid]["agent"].requested_provider == "yeta"
        assert server._sessions[mo_sid]["model_override"]["provider"] == "yeta"
        assert server._sessions[mo_sid]["model_override"]["base_url"] == "https://yeta.example/v1"
        mo_row = session_row(db, "explicit-resume-model-only")
        assert mo_row["model"] == "deepseek-v4.1-flash-uncensored"
        assert mo_row["billing_provider"] == "yeta"
        assert mo_row["billing_base_url"] == "https://yeta.example/v1"
        mo_cfg = json.loads(mo_row["model_config"])
        assert mo_cfg["provider"] == "yeta"
        assert mo_cfg["base_url"] == "https://yeta.example/v1"
        assert mo_cfg["api_mode"] == "chat_completions"

        # 4. Provider-only resume must drop stale stepfun base_url/api_mode so
        # the dead endpoint URL never leaks onto the new provider.
        _seed_stepfun_session(
            db,
            "explicit-resume-provider-only",
            model_config={
                "model": "step-5",
                "provider": "stepfun",
                "base_url": "https://api.stepfun.com/step_plan/v1",
                "api_mode": "responses",
            },
        )
        po_resp = server.handle_request(
            {
                "id": "rpo1",
                "method": "session.resume",
                "params": {
                    "session_id": "explicit-resume-provider-only",
                    "provider": "yeta",
                    "eager_build": True,
                    "source": "desktop",
                },
            }
        )
        assert "result" in po_resp, po_resp
        po_sid = po_resp["result"]["session_id"]
        assert server._sessions[po_sid]["agent"].requested_provider == "yeta"
        assert server._sessions[po_sid]["agent"].base_url == "https://yeta.example/v1"
        assert server._sessions[po_sid]["agent"].api_mode == "chat_completions"
        po_row = session_row(db, "explicit-resume-provider-only")
        assert po_row["billing_provider"] == "yeta"
        assert po_row["billing_base_url"] == "https://yeta.example/v1"
        po_cfg = json.loads(po_row["model_config"])
        assert po_cfg["base_url"] == "https://yeta.example/v1"
        assert po_cfg["api_mode"] == "chat_completions"
    finally:
        db.close()


# ---------------------------------------------------------------------------
# (e) reload.env clears tombstoned agent_error and schedules rebuild
# ---------------------------------------------------------------------------


def test_reload_env_clears_tombstoned_agent_error_and_rebuilds(monkeypatch, tmp_path):
    """reload.env must reset tombstoned agent_error sessions and schedule
    rebuilds while leaving healthy live agents and in-flight builds untouched."""
    import sys

    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)

    # 1. Tombstoned dead-provider session
    dead_ready = threading.Event()
    dead_ready.set()
    dead_sess = server._deferred_session_record(
        "dead-key", cols=80, cwd=str(tmp_path), history=[], lease=None
    )
    dead_sess["agent_ready"] = dead_ready
    dead_sess["agent_build_started"] = True
    dead_sess["agent_error"] = "No usable credentials found for provider 'stepfun'."
    dead_sess["_agent_build_gen"] = 1
    server._sessions["dead-sid"] = dead_sess

    # 2. Healthy live session (must not be touched)
    healthy_agent = _FakeAgent(model="grok-4.7", provider="yeta")
    server._sessions["live-sid"] = {
        "agent": healthy_agent,
        "session_key": "live-key",
        "agent_error": None,
    }

    # 3. Healthy in-flight build (agent_ready NOT set, no agent_error -> must not be interrupted)
    inflight_ready = threading.Event()
    inflight_sess = server._deferred_session_record(
        "inflight-key", cols=80, cwd=str(tmp_path), history=[], lease=None
    )
    inflight_sess["agent_ready"] = inflight_ready
    inflight_sess["agent_build_started"] = True
    inflight_sess["_agent_build_gen"] = 1
    server._sessions["inflight-sid"] = inflight_sess

    scheduled: list[tuple[str, float]] = []
    monkeypatch.setattr(
        server,
        "_schedule_agent_build",
        lambda sid, delay=0.05: scheduled.append((sid, delay)),
    )

    fake_cfg_mod = types.SimpleNamespace(reload_env=lambda: 3)
    monkeypatch.setitem(sys.modules, "hermes_cli.config", fake_cfg_mod)

    resp = server.handle_request({"id": "rel1", "method": "reload.env", "params": {}})
    assert resp["result"] == {"updated": 3}

    # Dead session recovered & scheduled for immediate rebuild
    assert dead_sess["agent_error"] is None
    assert dead_sess["agent_build_started"] is False
    assert dead_sess["_agent_build_gen"] == 2
    assert dead_sess["agent_ready"] is not dead_ready
    assert not dead_sess["agent_ready"].is_set()
    assert scheduled == [("dead-sid", 0.0)]

    # Healthy live & in-flight sessions untouched
    assert server._sessions["live-sid"]["agent"] is healthy_agent
    assert inflight_sess["_agent_build_gen"] == 1
    assert inflight_sess["agent_ready"] is inflight_ready


# ---------------------------------------------------------------------------
# (f) methods_prompt.py preserves model/provider in session.info on failed build
# ---------------------------------------------------------------------------


def test_prompt_submit_failed_build_preserves_model_and_provider_in_session_info(
    monkeypatch, tmp_path
):
    """When prompt.submit fails in _wait_agent_for_prompt with agent=None,
    methods_prompt.py must emit _fallback_session_info(session) so the UI pill
    keeps model/provider instead of receiving empty strings."""
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    monkeypatch.setattr(server, "_get_db", lambda: None)
    monkeypatch.setattr(server, "_ensure_session_db_row", lambda _s: None)
    monkeypatch.setattr(server, "_persist_branch_seed", lambda _s: None)

    failed_ready = threading.Event()
    failed_ready.set()
    sid = "fail-info-sid"
    session = server._deferred_session_record(
        "fail-info-key",
        cols=80,
        cwd=str(tmp_path),
        history=[],
        lease=None,
        source="desktop",
        model_override={"model": "grok-4.7", "provider": "yeta"},
    )
    session["agent_ready"] = failed_ready
    session["agent_build_started"] = True
    session["agent_error"] = "simulated init failure"
    server._sessions[sid] = session

    resp = server.handle_request(
        {
            "id": "pf1",
            "method": "prompt.submit",
            "params": {"session_id": sid, "text": "hello"},
        }
    )
    assert resp["result"]["status"] == "streaming"
    deadline = time.monotonic() + 5.0
    while session.get("running") and time.monotonic() < deadline:
        time.sleep(0.01)
    assert not session.get("running")
    run_thread = session.get("_run_thread")
    if run_thread is not None and run_thread.is_alive():
        run_thread.join(timeout=5.0)
    assert run_thread is None or not run_thread.is_alive()

    infos = [data for ev, esid, data in emits if ev == "session.info" and esid == sid]
    assert infos, "expected session.info event after failed build"
    assert infos[-1]["model"] == "grok-4.7"
    assert infos[-1]["provider"] == "yeta"


def test_session_resume_live_fast_path_recovers_tombstoned_session_with_explicit_model(
    monkeypatch, tmp_path
):
    """When session.resume hits the live fast path on an idle tombstoned
    session and the caller passes explicit model/provider, it applies the
    switch, clears agent_error, persists to state.db, and schedules rebuild."""
    db = _create_dead_stepfun_db(tmp_path, session_key="live-fast-dead")
    emits: list[tuple[str, str, dict]] = []
    _patch_lightweight_build_hooks(monkeypatch, emits)
    monkeypatch.setattr(server, "_get_db", lambda: db)

    failed_ready = threading.Event()
    failed_ready.set()
    sid = "live-fast-sid"
    session = server._deferred_session_record(
        "live-fast-dead",
        cols=96,
        cwd=str(tmp_path),
        history=[{"role": "user", "content": "hi"}],
        lease=None,
        source="desktop",
        model_override={"model": "step-5", "provider": "stepfun"},
    )
    session["agent_ready"] = failed_ready
    session["agent_build_started"] = True
    session["agent_error"] = "No usable credentials found for provider 'stepfun'."
    session["_agent_build_gen"] = 1
    server._sessions[sid] = session

    switch_result = types.SimpleNamespace(
        success=True,
        new_model="grok-4.7",
        target_provider="yeta",
        api_key="sk-yeta",
        base_url="https://yeta.example/v1",
        api_mode="chat_completions",
        warning_message="",
        model_info=None,
    )
    monkeypatch.setattr("hermes_cli.model_switch.switch_model", lambda **_kw: switch_result)
    scheduled: list[tuple[str, float]] = []
    monkeypatch.setattr(
        server,
        "_schedule_agent_build",
        lambda target_sid, delay=0.05: scheduled.append((target_sid, delay)),
    )

    try:
        resp = server.handle_request(
            {
                "id": "lf1",
                "method": "session.resume",
                "params": {
                    "session_id": "live-fast-dead",
                    "model": "grok-4.7",
                    "provider": "yeta",
                },
            }
        )
        assert "result" in resp, resp
        assert resp["result"]["session_id"] == sid
        assert resp["result"]["info"]["model"] == "grok-4.7"
        assert resp["result"]["info"]["provider"] == "yeta"
        assert session["agent_error"] is None
        assert session["agent_build_started"] is False
        assert scheduled == [(sid, 0.0)]
        assert session_row(db, "live-fast-dead")["model"] == "grok-4.7"
        assert session_row(db, "live-fast-dead")["billing_provider"] == "yeta"
    finally:
        db.close()
