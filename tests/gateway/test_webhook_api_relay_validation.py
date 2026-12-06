"""Regression tests for M4 Webhook, API Server, Feishu & Relay validation (GWC-05..07, GWC-10b).

Covers:
  - GWC-05: Non-object JSON payloads ([1, 2], "str", 123, null) return HTTP 400
    instead of unhandled AttributeError (500) on Webhook, APIServerAdapter, and
    Feishu webhook endpoints.
  - GWC-06: WebSocketRelayTransport.disconnect() fails pending _descriptor_ready
    (unblocking handshake()), resets _closing on reconnect, and skips non-dict
    frames in _handle_frame().
  - GWC-07: APIServerAdapter.connect() cleans up / does not leak sweep task on
    bind OSError, disconnect() cancels _background_tasks, and _handle_cron_fire
    passes gateway_runner.adapters to provider.fire_due.
  - GWC-10b: WebhookAdapter._deliver_cross_platform() honors delivery['profile']
    for both adapter selection and home_channel resolution.
"""

from __future__ import annotations

import asyncio
import errno
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from gateway.config import GatewayConfig, HomeChannel, Platform, PlatformConfig
from gateway.platforms.api_server import APIServerAdapter
from gateway.platforms.base import SendResult
from gateway.platforms.webhook import WebhookAdapter, _INSECURE_NO_AUTH
from gateway.relay.ws_transport import WEBSOCKETS_AVAILABLE, WebSocketRelayTransport
from tests.gateway._plugin_adapter_loader import load_plugin_adapter


# ---------------------------------------------------------------------------
# GWC-05: Non-object JSON returns HTTP 400 across HTTP JSON endpoints
# ---------------------------------------------------------------------------


class TestGWC05NonObjectJsonValidation:
    @pytest.mark.parametrize("raw_json", ["[1, 2]", '"str"', "123", "null"])
    def test_webhook_rejects_non_dict_json_with_400(self, raw_json):
        adapter = WebhookAdapter(
            PlatformConfig(
                enabled=True,
                extra={
                    "host": "127.0.0.1",
                    "port": 0,
                    "secret": _INSECURE_NO_AUTH,
                    "routes": {"hook": {"prompt": "hi {{event_type}}"}},
                },
            )
        )
        app = web.Application()
        app.router.add_post("/webhooks/{route_name}", adapter._handle_webhook)

        async def _run():
            async with TestClient(TestServer(app)) as client:
                resp = await client.post(
                    "/webhooks/hook",
                    data=raw_json,
                    headers={"Content-Type": "application/json"},
                )
                assert resp.status == 400

        asyncio.run(_run())

    @pytest.mark.parametrize("raw_json", ["[1, 2]", '"str"', "123", "null"])
    def test_api_server_endpoints_reject_non_dict_json_with_400(
        self, raw_json, monkeypatch
    ):
        adapter = APIServerAdapter(
            PlatformConfig(enabled=True, extra={"key": "sk-test", "port": 0})
        )
        adapter._check_auth = lambda _req: None
        adapter._check_jobs_available = lambda: None
        adapter._concurrency_limited_response = lambda: None
        adapter._run_statuses["run-1"] = {"status": "running"}
        adapter._run_approval_sessions["run-1"] = "sess-1"

        monkeypatch.setattr(
            "plugins.cron_providers.chronos.verify.get_fire_verifier",
            lambda: (lambda **_kw: {"purpose": "cron_fire"}),
        )

        app = web.Application()
        app.router.add_post("/v1/chat/completions", adapter._handle_chat_completions)
        app.router.add_post("/v1/responses", adapter._handle_responses)
        app.router.add_post("/api/jobs", adapter._handle_create_job)
        app.router.add_patch("/api/jobs/{job_id}", adapter._handle_update_job)
        app.router.add_post("/api/cron/fire", adapter._handle_cron_fire)
        app.router.add_post("/api/runs", adapter._handle_runs)
        app.router.add_post("/api/runs/{run_id}/approval", adapter._handle_run_approval)

        headers = {"Content-Type": "application/json"}

        async def _run():
            async with TestClient(TestServer(app)) as client:
                for method, path in [
                    ("POST", "/v1/chat/completions"),
                    ("POST", "/v1/responses"),
                    ("POST", "/api/jobs"),
                    ("PATCH", "/api/jobs/job12345"),
                    ("POST", "/api/cron/fire"),
                    ("POST", "/api/runs"),
                    ("POST", "/api/runs/run-1/approval"),
                ]:
                    resp = await client.request(
                        method, path, data=raw_json, headers=headers
                    )
                    assert resp.status == 400, (
                        f"{method} {path} returned {resp.status} for {raw_json}"
                    )

        asyncio.run(_run())

    @pytest.mark.parametrize("raw_json", ["[1, 2]", '"str"', "123", "null"])
    def test_feishu_webhook_rejects_non_dict_json_with_400(self, raw_json):
        feishu_mod = load_plugin_adapter("feishu")
        adapter = feishu_mod.FeishuAdapter.__new__(feishu_mod.FeishuAdapter)
        adapter._app_id = "test-app"
        adapter._webhook_path = "/feishu/webhook"
        adapter._webhook_rate_counts = {}
        adapter._webhook_anomaly_counts = {}
        adapter._verification_token = "tok"
        adapter._encrypt_key = ""
        adapter._record_webhook_anomaly = lambda *_a, **_kw: None
        adapter._check_webhook_rate_limit = lambda *_a, **_kw: True

        req = MagicMock()
        req.remote = "127.0.0.1"
        req.headers = {}
        req.content_length = None
        req.read = AsyncMock(return_value=raw_json.encode("utf-8"))

        resp = asyncio.run(adapter._handle_webhook_request(req))
        assert resp.status == 400


# ---------------------------------------------------------------------------
# GWC-06: Relay WebSocket transport
# ---------------------------------------------------------------------------


class TestGWC06RelayTransportLifecycle:
    def test_disconnect_unblocks_handshake_and_allows_reconnect(self, monkeypatch):
        if not WEBSOCKETS_AVAILABLE:
            pytest.skip("websockets not installed")
        from gateway.relay import ws_transport as wst_mod

        fake_ws = MagicMock()
        fake_ws.send = AsyncMock()
        fake_ws.close = AsyncMock()

        async def _empty_iter(_self):
            await asyncio.sleep(10)
            if False:
                yield ""

        fake_ws.__aiter__ = _empty_iter

        monkeypatch.setattr(wst_mod.websockets, "connect", AsyncMock(return_value=fake_ws))

        async def _run():
            tr = WebSocketRelayTransport(
                url="ws://127.0.0.1:1/ws",
                platform="discord",
                bot_id="bot1",
                identities=[("discord", "bot1")],
                connect_timeout_s=5.0,
            )
            await tr.connect()
            hs_task = asyncio.create_task(tr.handshake())
            await asyncio.sleep(0.02)

            await tr.disconnect()
            with pytest.raises(RuntimeError):
                await asyncio.wait_for(hs_task, timeout=1.0)

            await tr.connect()
            assert tr._closing is False
            await tr.disconnect()

        asyncio.run(_run())

    @pytest.mark.parametrize("raw_frame", ["[1, 2]", "null", "123", '"hello"'])
    def test_handle_frame_ignores_non_dict_json(self, raw_frame):
        tr = WebSocketRelayTransport(
            url="ws://127.0.0.1:1/ws",
            platform="discord",
            bot_id="bot1",
            identities=[("discord", "bot1")],
        )
        asyncio.run(tr._handle_frame(raw_frame))


# ---------------------------------------------------------------------------
# GWC-07: APIServerAdapter background tasks & cron fire adapters
# ---------------------------------------------------------------------------


class TestGWC07ApiServerTasksAndCronAdapters:
    def test_connect_bind_oserror_does_not_leak_background_tasks(self, monkeypatch):
        adapter = APIServerAdapter(
            PlatformConfig(enabled=True, extra={"key": "sk-test", "port": 0})
        )
        adapter._response_store = None

        class FailingSite:
            def __init__(self, *_a, **_kw):
                pass

            async def start(self):
                raise OSError(errno.EADDRINUSE, "Address in use")

        monkeypatch.setattr(web, "TCPSite", FailingSite)
        ok = asyncio.run(adapter.connect())
        assert ok is False
        assert len(adapter._background_tasks) == 0

    def test_disconnect_cancels_background_tasks(self):
        adapter = APIServerAdapter(
            PlatformConfig(enabled=True, extra={"key": "sk-test", "port": 0})
        )
        cancelled = False

        async def sleeper():
            nonlocal cancelled
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                cancelled = True
                raise

        async def _run():
            t = asyncio.create_task(sleeper())
            adapter._background_tasks.add(t)
            await asyncio.sleep(0)
            await adapter.disconnect()

        asyncio.run(_run())
        assert cancelled is True
        assert len(adapter._background_tasks) == 0

    def test_cron_fire_passes_gateway_runner_adapters_to_fire_due(self, monkeypatch):
        fake_adapters = {Platform.TELEGRAM: MagicMock()}
        runner = SimpleNamespace(
            _draining=False,
            _external_drain_active=False,
            adapters=fake_adapters,
        )
        adapter = APIServerAdapter(
            PlatformConfig(enabled=True, extra={"key": "sk-test", "port": 0})
        )
        adapter.gateway_runner = runner

        seen_calls: list[tuple] = []

        class SpyProvider:
            def fire_due(self, job_id, *, adapters=None, loop=None):
                seen_calls.append((job_id, adapters, loop))
                return True

        monkeypatch.setattr("cron.scheduler_provider.resolve_cron_scheduler", SpyProvider)
        monkeypatch.setattr(
            "plugins.cron_providers.chronos.verify.get_fire_verifier",
            lambda: (lambda **_kw: {"purpose": "cron_fire"}),
        )

        app = web.Application()
        app.router.add_post("/api/cron/fire", adapter._handle_cron_fire)

        async def _run():
            async with TestClient(TestServer(app)) as client:
                resp = await client.post(
                    "/api/cron/fire",
                    json={"job_id": "job-abc"},
                    headers={"Authorization": "Bearer fire-tok"},
                )
                assert resp.status == 202
                await asyncio.sleep(0.05)

        asyncio.run(_run())
        assert seen_calls
        assert seen_calls[0][0] == "job-abc"
        assert seen_calls[0][1] is fake_adapters


# ---------------------------------------------------------------------------
# GWC-10b: Webhook cross-platform profile routing
# ---------------------------------------------------------------------------


class TestGWC10bWebhookCrossPlatformProfile:
    def test_deliver_cross_platform_prefers_requested_profile_adapter_and_home_channel(
        self, tmp_path, monkeypatch
    ):
        default_slack = MagicMock()
        default_slack.send = AsyncMock(return_value=SendResult(success=True, message_id="def"))

        work_slack = MagicMock()
        work_slack.send = AsyncMock(return_value=SendResult(success=True, message_id="work"))

        default_cfg = GatewayConfig()
        default_cfg.platforms[Platform.SLACK] = PlatformConfig(
            enabled=True,
            home_channel=HomeChannel(
                platform=Platform.SLACK, chat_id="C_DEFAULT", name="default"
            ),
        )

        work_dir = tmp_path / "profiles" / "work"
        work_dir.mkdir(parents=True)
        (work_dir / "config.yaml").write_text(
            "platforms:\n"
            "  slack:\n"
            "    enabled: true\n"
            "    home_channel:\n"
            "      platform: slack\n"
            "      chat_id: C_WORK\n"
            "      name: work\n",
            encoding="utf-8",
        )
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))

        runner = SimpleNamespace(
            config=default_cfg,
            adapters={Platform.SLACK: default_slack},
            _profile_adapters={"work": {Platform.SLACK: work_slack}},
        )
        wh = WebhookAdapter(PlatformConfig(enabled=True, extra={"port": 0}))
        wh.gateway_runner = runner

        res = asyncio.run(
            wh._deliver_cross_platform(
                "slack",
                "hello work profile",
                {"platform": "slack", "profile": "work"},
            )
        )
        assert res.success is True
        work_slack.send.assert_awaited_once()
        assert work_slack.send.call_args.args[0] == "C_WORK"
        default_slack.send.assert_not_awaited()
