"""Regression tests for Track 3 fixes:

1. Desktop auto-start of messaging gateway (hermes_cli/web_server.py)
2. Windows Scheduled Task VBS exit-code propagation (hermes_cli/gateway_windows.py)
3. tui_gateway/server.py:
   - Canonical custom provider slug in _session_info & _make_agent (requested_provider + request_overrides)
   - Cold-resume / lazy-build model-switch override precedence & in-flight reconcile
   - _get_usage 100% cache hit input=0 & explicit null reset keys
   - _LONG_HANDLERS concurrency additions
4. tui_gateway/ws.py:
   - Adjacent streaming delta & agent.terminal.output frame merging
   - Per-send timeout & max pending send-task backpressure guard
"""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import subprocess
import sys
import threading
import types
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest


# ---------------------------------------------------------------------------
# 1. Desktop messaging gateway auto-start (hermes_cli/web_server.py)
# ---------------------------------------------------------------------------


class TestDesktopGatewayAutostart:
    def test_respects_env_opt_out(self, monkeypatch, tmp_path):
        import hermes_cli.web_server as web_server

        monkeypatch.setenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", "0")
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        spawned = []
        monkeypatch.setattr(
            "hermes_cli.gateway_windows._spawn_detached",
            lambda *a, **k: spawned.append(True) or 9999,
        )

        assert web_server._maybe_autostart_desktop_gateway() is False
        assert spawned == []

    def test_respects_config_opt_out(self, monkeypatch, tmp_path):
        import hermes_cli.web_server as web_server

        monkeypatch.delenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", raising=False)
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(
            web_server,
            "load_config",
            lambda: {"gateway": {"auto_start_with_desktop": False}},
        )
        spawned = []
        monkeypatch.setattr(
            "hermes_cli.gateway_windows._spawn_detached",
            lambda *a, **k: spawned.append(True) or 9999,
        )

        assert web_server._maybe_autostart_desktop_gateway() is False
        assert spawned == []

    def test_skips_when_already_running_via_check_or_pids(self, monkeypatch, tmp_path):
        import hermes_cli.gateway as gateway_mod
        import hermes_cli.profiles as profiles_mod
        import hermes_cli.web_server as web_server

        monkeypatch.delenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", raising=False)
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(web_server, "load_config", lambda: {})
        monkeypatch.setattr(
            web_server, "_load_configured_gateway_platforms", lambda: {"telegram"}
        )

        spawned = []
        monkeypatch.setattr(
            "hermes_cli.gateway_windows._spawn_detached",
            lambda *a, **k: spawned.append(True) or 9999,
        )

        # Case A: _check_gateway_running returns True
        monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda home: True)
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda: [])
        assert web_server._maybe_autostart_desktop_gateway() is False
        assert spawned == []

        # Case B: find_gateway_pids returns a live PID
        monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda home: False)
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda: [44688])
        assert web_server._maybe_autostart_desktop_gateway() is False
        assert spawned == []

    def test_skips_when_no_platform_or_service_configured(self, monkeypatch, tmp_path):
        import hermes_cli.gateway as gateway_mod
        import hermes_cli.gateway_windows as gateway_windows
        import hermes_cli.profiles as profiles_mod
        import hermes_cli.web_server as web_server

        monkeypatch.delenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", raising=False)
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(web_server, "load_config", lambda: {})
        monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda home: False)
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda: [])
        monkeypatch.setattr(web_server, "_load_configured_gateway_platforms", lambda: set())
        monkeypatch.setattr(web_server, "read_runtime_status", lambda path=None: None)
        monkeypatch.setattr(
            gateway_windows,
            "get_startup_entry_path",
            lambda: tmp_path / "Startup" / "Hermes_Gateway.vbs",
        )
        monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: False)

        spawned = []
        monkeypatch.setattr(
            gateway_windows,
            "_spawn_detached",
            lambda *a, **k: spawned.append(True) or 9999,
        )

        assert web_server._maybe_autostart_desktop_gateway() is False
        assert spawned == []

    def test_autostarts_on_windows_when_platform_configured_and_logs_pid(
        self, monkeypatch, tmp_path, caplog
    ):
        import hermes_cli.gateway as gateway_mod
        import hermes_cli.gateway_windows as gateway_windows
        import hermes_cli.profiles as profiles_mod
        import hermes_cli.web_server as web_server

        monkeypatch.delenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", raising=False)
        monkeypatch.setattr(web_server.sys, "platform", "win32")
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(web_server, "load_config", lambda: {})
        monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda home: False)
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda: [])
        monkeypatch.setattr(
            web_server, "_load_configured_gateway_platforms", lambda: {"feishu"}
        )
        spawned = []
        monkeypatch.setattr(
            gateway_windows,
            "_spawn_detached",
            lambda *a, **k: spawned.append("win") or 31337,
        )

        with caplog.at_level(logging.INFO, logger=web_server._log.name):
            ok = web_server._maybe_autostart_desktop_gateway()

        assert ok is True
        assert spawned == ["win"]
        assert any(
            "Auto-started messaging gateway on Desktop launch (pid=31337)" in rec.getMessage()
            for rec in caplog.records
        )

    def test_autostarts_when_windows_startup_entry_present_for_home(
        self, monkeypatch, tmp_path
    ):
        import hermes_cli.gateway as gateway_mod
        import hermes_cli.gateway_windows as gateway_windows
        import hermes_cli.profiles as profiles_mod
        import hermes_cli.web_server as web_server

        monkeypatch.delenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", raising=False)
        monkeypatch.setattr(web_server.sys, "platform", "win32")
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(web_server, "load_config", lambda: {})
        monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda home: False)
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda: [])
        monkeypatch.setattr(web_server, "_load_configured_gateway_platforms", lambda: set())
        monkeypatch.setattr(web_server, "read_runtime_status", lambda path=None: None)

        startup_vbs = tmp_path / "Startup" / "Hermes_Gateway.vbs"
        startup_vbs.parent.mkdir(parents=True)
        startup_vbs.write_text(
            f'target = "{tmp_path / "gateway-service" / "Hermes_Gateway.vbs"}"\r\n',
            encoding="utf-8",
        )
        monkeypatch.setattr(gateway_windows, "get_startup_entry_path", lambda: startup_vbs)

        spawned = []
        monkeypatch.setattr(
            gateway_windows,
            "_spawn_detached",
            lambda *a, **k: spawned.append("startup") or 7777,
        )

        assert web_server._maybe_autostart_desktop_gateway() is True
        assert spawned == ["startup"]

    def test_autostart_failure_is_non_fatal(self, monkeypatch, tmp_path):
        import hermes_cli.gateway as gateway_mod
        import hermes_cli.gateway_windows as gateway_windows
        import hermes_cli.profiles as profiles_mod
        import hermes_cli.web_server as web_server

        monkeypatch.delenv("HERMES_DESKTOP_AUTOSTART_GATEWAY", raising=False)
        monkeypatch.setattr(web_server.sys, "platform", "win32")
        monkeypatch.setattr(web_server, "get_hermes_home", lambda: tmp_path)
        monkeypatch.setattr(web_server, "load_config", lambda: {})
        monkeypatch.setattr(profiles_mod, "_check_gateway_running", lambda home: False)
        monkeypatch.setattr(gateway_mod, "find_gateway_pids", lambda: [])
        monkeypatch.setattr(
            web_server, "_load_configured_gateway_platforms", lambda: {"telegram"}
        )

        def _boom(*_a, **_k):
            raise OSError("spawn blocked")

        monkeypatch.setattr(gateway_windows, "_spawn_detached", _boom)

        assert web_server._maybe_autostart_desktop_gateway() is False


# ---------------------------------------------------------------------------
# 2. Windows Scheduled Task VBS exit-code propagation (gateway_windows.py)
# ---------------------------------------------------------------------------


class TestWindowsGatewayVbsExitCode:
    def test_vbs_propagates_exit_code_by_default_and_keeps_async_flag(self, monkeypatch):
        import hermes_cli.gateway_windows as gateway_windows

        monkeypatch.setattr(
            gateway_windows,
            "_resolve_detached_python",
            lambda exe: (r"C:\venv\Scripts\python.exe", Path(r"C:\venv"), []),
        )
        content = gateway_windows._build_gateway_vbs_script(
            r"C:\venv\Scripts\python.exe",
            r"C:\Hermes",
            r"C:\Hermes",
            "",
        )
        assert "rc = sh.Run(cmd, 0, True)" in content
        assert "WScript.Quit rc" in content
        assert "sh.Run cmd, 0, False" in content
        # VBScript `And` does not short-circuit — must guard Count > 0 in an outer If.
        assert "WScript.Arguments.Count > 0 And" not in content

        startup_content = gateway_windows._build_startup_launcher(
            Path(r"C:\Hermes\gateway-service\Hermes_Gateway.cmd")
        )
        assert ", 0, False" in startup_content

    @pytest.mark.skipif(
        sys.platform != "win32" or shutil.which("wscript.exe") is None,
        reason="Real wscript.exe exit-code check requires Windows",
    )
    def test_vbs_real_wscript_propagates_nonzero_and_zero_exit_codes(
        self, tmp_path, monkeypatch
    ):
        import hermes_cli.gateway_windows as gateway_windows

        monkeypatch.setattr(
            gateway_windows,
            "_resolve_detached_python",
            lambda exe: (sys.executable, Path(sys.executable).parent.parent, []),
        )
        vbs = gateway_windows._build_gateway_vbs_script(
            sys.executable,
            str(tmp_path),
            str(tmp_path),
            "",
        )
        # Swap the `cmd = "..."` command to tiny python exit probes so we test
        # the exact generated VBScript control flow without launching a real gateway.
        orig_marker = "-m hermes_cli.main gateway run"
        assert orig_marker in vbs

        fail_vbs = tmp_path / "fail_42.vbs"
        fail_vbs.write_text(
            vbs.replace(orig_marker, '-c ""import sys; sys.exit(42)""'),
            encoding="utf-8",
            newline="",
        )
        proc_fail = subprocess.run(
            ["wscript.exe", "//B", "//Nologo", str(fail_vbs)],
            timeout=15,
            check=False,
        )
        assert proc_fail.returncode == 42

        ok_vbs = tmp_path / "ok_0.vbs"
        ok_vbs.write_text(
            vbs.replace(orig_marker, '-c ""import sys; sys.exit(0)""'),
            encoding="utf-8",
            newline="",
        )
        proc_ok = subprocess.run(
            ["wscript.exe", "//B", "//Nologo", str(ok_vbs)],
            timeout=15,
            check=False,
        )
        assert proc_ok.returncode == 0


# ---------------------------------------------------------------------------
# 3. tui_gateway/server.py P0/P1 fixes
# ---------------------------------------------------------------------------


class TestTuiGatewayServerFixes:
    def test_session_info_resolves_bare_custom_to_canonical_slug_and_preserves_official(
        self, monkeypatch
    ):
        import hermes_cli.runtime_provider as rp
        from tui_gateway import server

        cfg = {
            "providers": {
                "openrouter_flex": {
                    "base_url": "https://openrouter.ai/api/v1",
                    "api_key": "sk-flex",
                },
                "tokenshop": {
                    "base_url": "https://tokenshop.example/v1",
                    "api_key": "sk-ts",
                },
            }
        }
        monkeypatch.setattr(server, "_load_cfg", lambda: cfg)
        monkeypatch.setattr(rp, "load_config", lambda: cfg)

        # Case 1: agent has bare provider="custom" + requested_provider="custom:openrouter_flex"
        agent_req = types.SimpleNamespace(
            tools=[],
            model="anthropic/claude-sonnet-4.6",
            provider="custom",
            requested_provider="custom:openrouter_flex",
            base_url="https://openrouter.ai/api/v1",
        )
        info_req = server._session_info(agent_req)
        assert info_req["provider"] == "openrouter_flex"

        # Case 2: agent has bare provider="custom" without requested_provider -> heals via base_url
        agent_url = types.SimpleNamespace(
            tools=[],
            model="claude-opus-4-6",
            provider="custom",
            base_url="https://tokenshop.example/v1",
        )
        info_url = server._session_info(agent_url)
        assert info_url["provider"] == "tokenshop"

        # Case 3: Official providers (vertex, gemini, openrouter, anthropic) remain untouched
        for official in ("vertex", "gemini", "openrouter", "anthropic"):
            ag = types.SimpleNamespace(
                tools=[], model="gemini-2.5-pro", provider=official, base_url=""
            )
            assert server._session_info(ag)["provider"] == official

    def test_make_agent_preserves_requested_provider_request_overrides_and_canonical_identity(
        self, monkeypatch
    ):
        import hermes_cli.runtime_provider as rp
        from tui_gateway import server

        cfg = {
            "agent": {"system_prompt": ""},
            "model": {"default": "anthropic/claude-sonnet-4.6", "provider": "openrouter_flex"},
            "providers": {
                "openrouter_flex": {
                    "base_url": "https://openrouter.ai/api/v1",
                    "api_key": "sk-flex",
                    "extra_body": {"provider": {"sort": "price"}},
                }
            },
        }
        fake_runtime = {
            "provider": "custom",
            "requested_provider": "custom:openrouter_flex",
            "base_url": "https://openrouter.ai/api/v1",
            "api_key": "sk-flex",
            "api_mode": "chat_completions",
            "request_overrides": {"extra_body": {"provider": {"sort": "price"}}},
        }

        created_kwargs = {}

        class _StubAgent:
            def __init__(self, **kw):
                created_kwargs.update(kw)
                self.model = kw["model"]
                self.provider = kw["provider"]
                self.requested_provider = kw.get("requested_provider")
                self.request_overrides = dict(kw.get("request_overrides") or {})
                self._primary_runtime = {
                    "provider": self.provider,
                    "requested_provider": self.requested_provider,
                }

        monkeypatch.setattr(rp, "load_config", lambda: cfg)
        with (
            patch("tui_gateway.server._load_cfg", return_value=cfg),
            patch("tui_gateway.server._get_db", return_value=MagicMock()),
            patch("tui_gateway.server._load_reasoning_config", return_value=None),
            patch("tui_gateway.server._load_service_tier", return_value=None),
            patch("tui_gateway.server._load_enabled_toolsets", return_value=None),
            patch(
                "hermes_cli.runtime_provider.resolve_runtime_provider",
                return_value=fake_runtime,
            ),
            patch("run_agent.AIAgent", side_effect=_StubAgent),
        ):
            agent = server._make_agent(
                "sid-flex",
                "key-flex",
                model_override={
                    "model": "anthropic/claude-sonnet-4.6",
                    "provider": "custom:openrouter_flex",
                    "base_url": "https://openrouter.ai/api/v1",
                },
            )

        assert created_kwargs["provider"] == "custom"
        assert created_kwargs["requested_provider"] == "openrouter_flex"
        assert created_kwargs["request_overrides"] == {
            "extra_body": {"provider": {"sort": "price"}}
        }
        # Constructed agent retains canonical slug so system_prompt's `Provider:`
        # stays "openrouter_flex" across Desktop restarts.
        assert agent.provider == "openrouter_flex"
        assert agent.requested_provider == "openrouter_flex"
        assert agent._primary_runtime["provider"] == "openrouter_flex"

    def test_lazy_model_switch_updates_resume_overrides_emits_info_and_wins_build(
        self, monkeypatch
    ):
        from tui_gateway import server

        class _FakeResult:
            success = True
            error_message = ""
            warning_message = ""
            new_model = "gemini-2.5-pro"
            target_provider = "vertex"
            base_url = ""
            api_key = ""
            api_mode = "chat_completions"
            model_info = None

        emitted = []
        session = {
            "agent": None,
            "agent_ready": threading.Event(),
            "session_key": "k-cold",
            "cwd": "/tmp",
            "history": [],
            "history_lock": threading.Lock(),
            "resume_session_id": "k-cold",
            "resume_runtime_overrides": {
                "model_override": {
                    "model": "old-db-model",
                    "provider": "old-db-provider",
                    "base_url": "https://old.example/v1",
                    "api_mode": "chat_completions",
                },
                "provider_override": "old-db-provider",
                "reasoning_config_override": {"effort": "high"},
            },
            "model_override": {
                "model": "old-db-model",
                "provider": "old-db-provider",
            },
        }

        with (
            patch(
                "hermes_cli.model_switch.parse_model_flags",
                return_value=("gemini-2.5-pro", "vertex", False, False, True),
            ),
            patch(
                "hermes_cli.model_switch.resolve_persist_behavior",
                return_value=False,
            ),
            patch("hermes_cli.model_switch.switch_model", return_value=_FakeResult()),
            patch("tui_gateway.server._emit", side_effect=lambda *a: emitted.append(a)),
        ):
            res = server._apply_model_switch("sid-cold", session, "gemini-2.5-pro --provider vertex")

        assert res["value"] == "gemini-2.5-pro"
        assert session["model_override"]["model"] == "gemini-2.5-pro"
        assert session["model_override"]["provider"] == "vertex"
        # Stale DB model/provider in resume_runtime_overrides must be overwritten
        # while keeping unrelated reasoning_config_override intact.
        assert session["resume_runtime_overrides"]["model_override"]["model"] == "gemini-2.5-pro"
        assert session["resume_runtime_overrides"]["provider_override"] == "vertex"
        assert session["resume_runtime_overrides"]["reasoning_config_override"] == {
            "effort": "high"
        }
        # session.info emitted immediately even though agent is still None.
        assert any(
            ev == "session.info"
            and sid == "sid-cold"
            and payload.get("model") == "gemini-2.5-pro"
            and payload.get("provider") == "vertex"
            for ev, sid, payload in emitted
        )

    def test_start_agent_build_prefers_newer_model_override_and_reconciles_inflight_switch(
        self, monkeypatch
    ):
        from tui_gateway import server

        sid = "sid-lazy-race"
        build_entered = threading.Event()
        release_build = threading.Event()
        seen_kw = {}
        switched_to = []

        class _FakeAgent:
            def __init__(self, model, provider):
                self.model = model
                self.provider = provider
                self.tools = []

            def switch_model(self, **kw):
                switched_to.append(kw)
                self.model = kw["new_model"]
                self.provider = kw["new_provider"]

        def _fake_make_agent(_sid, _key, **kw):
            seen_kw.update(kw)
            build_entered.set()
            release_build.wait(timeout=5.0)
            ov = kw.get("model_override") or {}
            return _FakeAgent(
                ov.get("model", "fallback"),
                ov.get("provider", kw.get("provider_override", "")),
            )

        session = {
            "agent": None,
            "agent_ready": threading.Event(),
            "session_key": "k-lazy-race",
            "cwd": "/tmp",
            "history": [],
            "history_lock": threading.Lock(),
            # Deliberately stale resume_runtime_overrides vs newer model_override!
            "resume_runtime_overrides": {
                "model_override": {"model": "stale-db-model", "provider": "stale-prov"},
                "provider_override": "stale-prov",
                "reasoning_config_override": {"effort": "medium"},
            },
            "model_override": {"model": "picked-before-build", "provider": "vertex"},
            "source": "desktop",
        }

        server._sessions[sid] = session
        try:
            with (
                patch("tui_gateway.server._make_agent", side_effect=_fake_make_agent),
                patch("tui_gateway.server._wire_callbacks"),
                patch("tui_gateway.server._start_notification_poller", return_value=threading.Event()),
                patch("tui_gateway.server._notify_session_boundary"),
                patch("tui_gateway.server._schedule_mcp_late_refresh"),
                patch("tui_gateway.server._emit"),
                patch("tui_gateway.server._probe_config_health", return_value=""),
                patch("tui_gateway.server._config_model_target", return_value=("", "")),
                patch("tui_gateway.entry.ensure_mcp_discovery_started"),
            ):
                server._start_agent_build(sid, session)
                assert build_entered.wait(timeout=5.0)
                # Verify _make_agent got the newer model_override, NOT stale-db-model!
                assert seen_kw["model_override"]["model"] == "picked-before-build"
                assert seen_kw["provider_override"] == "vertex"
                assert seen_kw["reasoning_config_override"] == {"effort": "medium"}

                # Now simulate ANOTHER model switch arriving WHILE _make_agent is running!
                session["model_override"] = {
                    "model": "picked-during-build",
                    "provider": "gemini",
                    "base_url": "",
                    "api_key": "",
                    "api_mode": "chat_completions",
                }
                release_build.set()
                assert session["agent_ready"].wait(timeout=5.0)

            assert session["agent"] is not None
            assert len(switched_to) == 1
            assert session["agent"].model == "picked-during-build"
            assert session["agent"].provider == "gemini"
        finally:
            server._sessions.pop(sid, None)

    def test_get_usage_100_percent_cache_hit_keeps_input_zero_and_nulls_absent_metrics(self):
        from tui_gateway import server

        # 100% cache hit: session_input_tokens == 0, prompt == 50000, cache_read == 50000
        cached_agent = types.SimpleNamespace(
            model="claude-opus-4-6",
            session_input_tokens=0,
            session_prompt_tokens=50_000,
            session_output_tokens=200,
            session_completion_tokens=200,
            session_reasoning_tokens=0,
            session_total_tokens=50_200,
            session_api_calls=1,
            session_cache_read_tokens=50_000,
            session_cache_write_tokens=0,
            _last_completed_turn_metrics=None,
            _last_turn_usage=None,
            base_url="https://api.anthropic.com",
        )
        usage = server._get_usage(cached_agent)
        assert usage["input"] == 0
        assert usage["prompt"] == 50_000
        assert usage["cache_read"] == 50_000
        assert usage["cache_write"] == 0
        # Explicit nulls allow frontend shallow-merge to clear stale per-turn/provider fields.
        assert usage["last_prompt_tokens"] is None
        assert usage["last_cache_read"] is None
        assert usage["last_output_tokens"] is None
        assert usage["last_latency_s"] is None
        assert usage["vertex_region"] is None

        # Legacy stub agent without session_input_tokens still falls back to session_prompt_tokens
        legacy_agent = types.SimpleNamespace(
            model="legacy",
            session_prompt_tokens=1234,
            session_completion_tokens=56,
            session_total_tokens=1290,
            session_api_calls=1,
        )
        legacy_usage = server._get_usage(legacy_agent)
        assert legacy_usage["input"] == 1234
        assert legacy_usage["output"] == 56

    def test_long_handlers_includes_heavy_rpcs_and_excludes_lifecycle_ordered_rpcs(self):
        from tui_gateway import server

        for method in (
            "file.attach",
            "image.attach_bytes",
            "session.history",
            "session.save",
            "preview.restart",
        ):
            assert method in server._LONG_HANDLERS

        # Lifecycle methods that must keep strict ordering with prompt.submit stay inline.
        for ordered_method in (
            "session.activate",
            "session.create",
            "session.close",
            "session.delete",
        ):
            assert ordered_method not in server._LONG_HANDLERS


# ---------------------------------------------------------------------------
# 4. tui_gateway/ws.py coalescing & backpressure
# ---------------------------------------------------------------------------


class TestWSTransportCoalescingAndBackpressure:
    def test_merges_adjacent_delta_and_terminal_output_frames(self):
        from tui_gateway import ws as ws_mod

        async def scenario():
            sent: list[dict] = []

            class FakeWS:
                async def send_text(self, line: str):
                    sent.append(json.loads(line))

            loop = asyncio.get_running_loop()
            transport = ws_mod.WSTransport(FakeWS(), loop, peer="merge-test")

            caller_frame_1 = {
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "message.delta",
                    "session_id": "s1",
                    "payload": {"text": "Hello"},
                },
            }
            caller_frame_2 = {
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "message.delta",
                    "session_id": "s1",
                    "payload": {"text": ", world!"},
                },
            }
            # Different session -> must NOT merge into s1
            caller_frame_s2 = {
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "message.delta",
                    "session_id": "s2",
                    "payload": {"text": "Other"},
                },
            }
            # Adjacent agent.terminal.output for same process -> merges
            term_1 = {
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "agent.terminal.output",
                    "session_id": "s1",
                    "payload": {"process_id": "p1", "chunk": "line1\n"},
                },
            }
            term_2 = {
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "agent.terminal.output",
                    "session_id": "s1",
                    "payload": {"process_id": "p1", "chunk": "line2\n"},
                },
            }
            # Different process_id -> separate frame
            term_other_proc = {
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "agent.terminal.output",
                    "session_id": "s1",
                    "payload": {"process_id": "p2", "chunk": "proc2\n"},
                },
            }

            assert transport.write(caller_frame_1) is True
            assert transport.write(caller_frame_2) is True
            assert transport.write(caller_frame_s2) is True
            assert transport.write(term_1) is True
            assert transport.write(term_2) is True
            assert transport.write(term_other_proc) is True

            # Non-streaming frame flushes all coalesced frames ahead of itself in order.
            ok = await transport.write_async(
                {
                    "jsonrpc": "2.0",
                    "method": "event",
                    "params": {
                        "type": "message.complete",
                        "session_id": "s1",
                        "payload": {"text": "Hello, world!"},
                    },
                }
            )
            assert ok is True
            transport.close()

            # Caller dicts were never mutated by in-place buffer merging.
            assert caller_frame_1["params"]["payload"]["text"] == "Hello"
            assert term_1["params"]["payload"]["chunk"] == "line1\n"

            assert len(sent) == 5
            assert sent[0]["params"]["type"] == "message.delta"
            assert sent[0]["params"]["session_id"] == "s1"
            assert sent[0]["params"]["payload"]["text"] == "Hello, world!"

            assert sent[1]["params"]["type"] == "message.delta"
            assert sent[1]["params"]["session_id"] == "s2"
            assert sent[1]["params"]["payload"]["text"] == "Other"

            assert sent[2]["params"]["type"] == "agent.terminal.output"
            assert sent[2]["params"]["payload"] == {
                "process_id": "p1",
                "chunk": "line1\nline2\n",
            }

            assert sent[3]["params"]["type"] == "agent.terminal.output"
            assert sent[3]["params"]["payload"] == {
                "process_id": "p2",
                "chunk": "proc2\n",
            }

            assert sent[4]["params"]["type"] == "message.complete"

        asyncio.run(scenario())

    def test_safe_send_many_times_out_stalled_socket_and_closes(self, monkeypatch):
        from tui_gateway import ws as ws_mod

        monkeypatch.setattr(ws_mod, "_WS_SEND_TIMEOUT_S", 0.05)

        async def scenario():
            closed = []

            class HangingWS:
                async def send_text(self, line: str):
                    await asyncio.sleep(5.0)

                async def close(self):
                    closed.append(True)

            transport = ws_mod.WSTransport(
                HangingWS(), asyncio.get_running_loop(), peer="timeout-test"
            )
            await transport._safe_send_many(['{"ping": 1}'])
            assert transport._closed is True
            assert closed == [True]

        asyncio.run(scenario())

    def test_backpressure_guard_drops_stalled_connection_when_pending_tasks_hit_limit(
        self, monkeypatch
    ):
        from tui_gateway import ws as ws_mod

        monkeypatch.setattr(ws_mod, "_WS_MAX_PENDING_SEND_TASKS", 2)

        async def scenario():
            gate = asyncio.Event()
            closed = []

            class SlowWS:
                async def send_text(self, line: str):
                    await gate.wait()

                async def close(self):
                    closed.append(True)

            loop = asyncio.get_running_loop()
            transport = ws_mod.WSTransport(SlowWS(), loop, peer="backpressure-test")

            # Queue up to the limit (2 non-streaming tasks on loop).
            assert transport.write({"idx": 1}) is True
            assert transport.write({"idx": 2}) is True
            # 3rd write hits _WS_MAX_PENDING_SEND_TASKS -> closes transport instead of piling up.
            assert transport.write({"idx": 3}) is False
            assert transport._closed is True

            gate.set()
            await asyncio.sleep(0.05)
            assert closed == [True]

        asyncio.run(scenario())
