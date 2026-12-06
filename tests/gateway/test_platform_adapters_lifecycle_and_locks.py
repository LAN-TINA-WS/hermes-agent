"""Regression tests for M4 Platform Adapter lifecycle & locks (GWC-01..03, GWC-08..09, GWC-10c..d).

Covers:
  - GWC-01: WeCom _read_events / _listen_loop backoff on closed WS (no 0-sleep
    spin) and _open_connection session cleanup on handshake failure.
  - GWC-02: QQBot _open_ws cleanup on error, _get_gateway_url 401 token
    invalidation, _listen_loop fatal exit cleanup, _dispatch_payload via _create_task.
  - GWC-03: Buzz / IRC / LINE tuple unpacking of acquire_scoped_lock() and
    Buzz lock release on post-lock connect failure.
  - GWC-08: Weixin send_image() disconnected guard, connect() cleanup on
    restore failure, and _send_file() -14 retry without stale context_token.
  - GWC-09: A2A negative Content-Length rejection (400, no rfile.read(-1)) and
    non-blocking disconnect() resolving pending futures before shutdown.
  - GWC-10c: DingTalk connect() closes _http_client on downstream failure.
  - GWC-10d: HomeAssistant _ws_connect() closes session on ws_connect/receive failure.
"""

from __future__ import annotations

import asyncio
import json
import threading
from concurrent.futures import Future
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from gateway.config import PlatformConfig
from gateway.platforms.base import SendResult
from gateway.platforms.qqbot.adapter import QQAdapter, QQCloseError
from gateway.platforms.weixin import ContextTokenStore, WeixinAdapter
from tests.gateway._plugin_adapter_loader import load_plugin_adapter


# ---------------------------------------------------------------------------
# GWC-01: WeCom
# ---------------------------------------------------------------------------


class TestGWC01WeComLifecycle:
    def test_listen_loop_backs_off_instead_of_zero_sleep_spin_when_ws_closed(
        self, monkeypatch
    ):
        wecom_mod = load_plugin_adapter("wecom")
        cfg = PlatformConfig(
            enabled=True,
            extra={"bot_id": "bot-1", "secret": "sec-1"},
        )
        adapter = wecom_mod.WeComAdapter(cfg)
        adapter._running = True

        closed_ws = MagicMock()
        closed_ws.closed = True
        closed_ws.close = AsyncMock()
        adapter._ws = closed_ws

        sleep_delays: list[float] = []
        reconnect_calls = 0

        async def fake_sleep(delay):
            sleep_delays.append(delay)

        async def fake_open():
            nonlocal reconnect_calls
            reconnect_calls += 1
            adapter._running = False

        monkeypatch.setattr(wecom_mod.asyncio, "sleep", fake_sleep)
        monkeypatch.setattr(adapter, "_open_connection", fake_open)
        monkeypatch.setattr(adapter, "_mark_connected", lambda: None)

        asyncio.run(asyncio.wait_for(adapter._listen_loop(), timeout=2.0))
        assert sleep_delays, "expected exponential backoff sleep on closed WS"
        assert sleep_delays[0] > 0
        assert reconnect_calls == 1

    def test_open_connection_closes_session_on_handshake_failure(self, monkeypatch):
        wecom_mod = load_plugin_adapter("wecom")
        cfg = PlatformConfig(
            enabled=True,
            extra={"bot_id": "bot-1", "secret": "sec-1"},
        )
        adapter = wecom_mod.WeComAdapter(cfg)

        created_sessions: list[MagicMock] = []

        class FakeSession:
            def __init__(self, **_kwargs):
                self.closed = False
                created_sessions.append(self)

            async def ws_connect(self, *_a, **_kw):
                raise RuntimeError("ws handshake failed")

            async def close(self):
                self.closed = True

        monkeypatch.setattr(wecom_mod.aiohttp, "ClientSession", FakeSession)

        with pytest.raises(RuntimeError, match="ws handshake failed"):
            asyncio.run(adapter._open_connection())

        assert len(created_sessions) == 1
        assert created_sessions[0].closed is True
        assert adapter._session is None
        assert adapter._ws is None


# ---------------------------------------------------------------------------
# GWC-02: QQBot
# ---------------------------------------------------------------------------


class TestGWC02QQBotLifecycle:
    def test_open_ws_closes_session_when_ws_connect_fails(self, monkeypatch):
        from gateway.platforms.qqbot import adapter as qq_mod

        adapter = QQAdapter(
            PlatformConfig(enabled=True, extra={"app_id": "a1", "client_secret": "s1"})
        )
        created_sessions: list[object] = []

        class FakeSession:
            def __init__(self, **_kwargs):
                self.closed = False
                created_sessions.append(self)

            async def ws_connect(self, *_a, **_kw):
                raise ConnectionError("dial failed")

            async def close(self):
                self.closed = True

        monkeypatch.setattr(qq_mod.aiohttp, "ClientSession", FakeSession)

        with pytest.raises(ConnectionError, match="dial failed"):
            asyncio.run(adapter._open_ws("wss://example.invalid/ws"))

        assert len(created_sessions) == 1
        assert created_sessions[0].closed is True
        assert adapter._session is None
        assert adapter._ws is None

    def test_get_gateway_url_invalidates_token_on_401(self, monkeypatch):
        adapter = QQAdapter(
            PlatformConfig(enabled=True, extra={"app_id": "a1", "client_secret": "s1"})
        )
        invalidated = []

        async def fake_invalidate(stale_token=None):
            invalidated.append(stale_token)

        monkeypatch.setattr(adapter, "_invalidate_token", fake_invalidate)

        tokens = iter(["stale-revoked-token", "fresh-token"])
        monkeypatch.setattr(adapter, "_ensure_token", AsyncMock(side_effect=lambda: next(tokens)))

        req = httpx.Request("GET", "https://api.sgroup.qq.com/gateway")
        resp_401 = httpx.Response(401, request=req)
        resp_200 = httpx.Response(200, request=req, json={"url": "wss://gateway.qq.test"})

        fake_http = MagicMock()
        fake_http.get = AsyncMock(side_effect=[resp_401, resp_200])
        adapter._http_client = fake_http

        url = asyncio.run(adapter._get_gateway_url())
        assert url == "wss://gateway.qq.test"
        assert invalidated == ["stale-revoked-token"]

    def test_listen_loop_fatal_exit_cleans_up_heartbeat_and_lock(self, monkeypatch):
        adapter = QQAdapter(
            PlatformConfig(enabled=True, extra={"app_id": "a1", "client_secret": "s1"})
        )
        adapter._running = True

        cleanup_called = []
        lock_released = []
        monkeypatch.setattr(
            adapter, "_cleanup", AsyncMock(side_effect=lambda: cleanup_called.append(True))
        )
        monkeypatch.setattr(adapter, "_release_platform_lock", lambda: lock_released.append(True))
        monkeypatch.setattr(adapter, "_notify_fatal_error", AsyncMock())
        monkeypatch.setattr(adapter, "_set_fatal_error", lambda *_a, **_kw: None)
        monkeypatch.setattr(
            adapter,
            "_read_events",
            AsyncMock(side_effect=QQCloseError(4914, "offline")),
        )

        async def _scenario():
            async def sleeper():
                await asyncio.sleep(60)

            hb_task = asyncio.create_task(sleeper())
            adapter._heartbeat_task = hb_task
            await asyncio.wait_for(adapter._listen_loop(), timeout=2.0)
            await asyncio.sleep(0)
            return hb_task

        hb_task = asyncio.run(_scenario())
        assert hb_task.cancelled() or hb_task.done()
        assert cleanup_called, "fatal exit should call _cleanup()"
        assert lock_released, "fatal exit should release platform lock"

    def test_dispatch_payload_routes_messages_through_create_task(self, monkeypatch):
        adapter = QQAdapter(
            PlatformConfig(enabled=True, extra={"app_id": "a1", "client_secret": "s1"})
        )
        created_coros = []

        def fake_create_task(coro):
            created_coros.append(coro)
            coro.close()
            return MagicMock()

        monkeypatch.setattr(adapter, "_create_task", fake_create_task)
        monkeypatch.setattr(adapter, "_on_message", AsyncMock())

        async def _run():
            adapter._dispatch_payload(
                {"op": 0, "t": "C2C_MESSAGE_CREATE", "d": {"id": "m1"}}
            )

        asyncio.run(_run())
        assert len(created_coros) == 1


# ---------------------------------------------------------------------------
# GWC-03: Buzz / IRC / LINE scoped locks
# ---------------------------------------------------------------------------


class TestGWC03ScopedLockTupleUnpacking:
    def test_buzz_irc_line_honor_false_tuple_and_buzz_releases_on_fail(
        self, tmp_path, monkeypatch
    ):
        import gateway.status as status_mod

        buzz_mod = load_plugin_adapter("buzz")
        irc_mod = load_plugin_adapter("irc")
        line_mod = load_plugin_adapter("line")

        monkeypatch.setattr(
            status_mod,
            "acquire_scoped_lock",
            lambda *_a, **_kw: (False, {"pid": 999999}),
        )

        monkeypatch.setenv("BUZZ_PRIVATE_KEY", "a" * 64)
        fake_buzz_cli = tmp_path / "buzz"
        fake_buzz_cli.write_text("", encoding="utf-8")
        buzz_cfg = PlatformConfig(
            enabled=True,
            extra={
                "relay_url": "wss://relay.invalid",
                "cli_path": str(fake_buzz_cli),
            },
        )
        buzz = buzz_mod.BuzzAdapter(buzz_cfg)
        monkeypatch.setattr(
            buzz,
            "_run_cli",
            AsyncMock(
                return_value=(0, json.dumps([{"pubkey": "ab" * 32, "display_name": "b"}]), "")
            ),
        )
        assert asyncio.run(buzz.connect()) is False

        irc = irc_mod.IRCAdapter(
            PlatformConfig(
                enabled=True,
                extra={"server": "irc.invalid", "channel": "#test", "nickname": "hermes"},
            )
        )
        assert asyncio.run(irc.connect()) is False

        line = line_mod.LineAdapter(
            PlatformConfig(
                enabled=True,
                extra={"channel_access_token": "tok-123", "channel_secret": "sec-123"},
            )
        )
        assert asyncio.run(line.connect()) is False

        released: list[str] = []
        monkeypatch.setattr(
            status_mod,
            "acquire_scoped_lock",
            lambda *_a, **_kw: (True, None),
        )
        monkeypatch.setattr(
            status_mod,
            "release_scoped_lock",
            lambda _platform, key: released.append(key),
        )
        buzz2 = buzz_mod.BuzzAdapter(buzz_cfg)

        async def _cli_seq(args):
            if args[:2] == ["users", "get"]:
                return (0, json.dumps([{"pubkey": "cd" * 32, "display_name": "b2"}]), "")
            return (1, "", "channels failed")

        monkeypatch.setattr(buzz2, "_run_cli", _cli_seq)
        assert asyncio.run(buzz2.connect()) is False
        assert released, "Buzz connect() failure after lock acquisition must release_scoped_lock"


# ---------------------------------------------------------------------------
# GWC-08: Weixin
# ---------------------------------------------------------------------------


class TestGWC08WeixinLifecycleAndSend:
    def test_send_image_when_disconnected_returns_failure_not_assertion(self, tmp_path):
        adapter = WeixinAdapter(
            PlatformConfig(enabled=True, token="tok", extra={"account_id": "acc"})
        )
        adapter._hermes_home = str(tmp_path)
        adapter._token_store = ContextTokenStore(str(tmp_path))
        adapter._send_session = None

        res = asyncio.run(adapter.send_image("user@im.wechat", "https://example.com/pic.png"))
        assert isinstance(res, SendResult)
        assert res.success is False

    def test_connect_closes_both_sessions_when_token_store_restore_fails(
        self, tmp_path, monkeypatch
    ):
        from gateway.platforms import weixin as wx_mod

        adapter = WeixinAdapter(
            PlatformConfig(enabled=True, token="tok", extra={"account_id": "acc"})
        )
        adapter._hermes_home = str(tmp_path)
        adapter._token_store = ContextTokenStore(str(tmp_path))
        monkeypatch.setattr(adapter, "_acquire_platform_lock", lambda *_a, **_kw: True)

        sessions = []

        class FakeSession:
            def __init__(self, **_kwargs):
                self.closed = False
                sessions.append(self)

            async def close(self):
                self.closed = True

        monkeypatch.setattr(wx_mod.aiohttp, "ClientSession", FakeSession)
        monkeypatch.setattr(
            adapter._token_store,
            "restore",
            lambda _acc: (_ for _ in ()).throw(RuntimeError("corrupt store")),
        )

        with pytest.raises(RuntimeError, match="corrupt store"):
            asyncio.run(adapter.connect())

        assert len(sessions) == 2
        assert all(s.closed for s in sessions)
        assert adapter._poll_session is None
        assert adapter._send_session is None

    def test_send_file_retries_without_context_token_on_errcode_minus_14(
        self, tmp_path, monkeypatch
    ):
        from gateway.platforms import weixin as wx_mod

        adapter = WeixinAdapter(
            PlatformConfig(enabled=True, token="tok", extra={"account_id": "acc"})
        )
        adapter._hermes_home = str(tmp_path)
        adapter._token_store = ContextTokenStore(str(tmp_path))
        adapter._send_session = MagicMock()
        adapter._token_store.set(adapter._account_id, "u1@im.wechat", "stale-ctx-tok")

        blob = tmp_path / "img.png"
        blob.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)

        monkeypatch.setattr(
            wx_mod,
            "_get_upload_url",
            AsyncMock(return_value={"upload_full_url": "https://cdn.invalid/up"}),
        )
        monkeypatch.setattr(
            wx_mod,
            "_upload_ciphertext",
            AsyncMock(return_value="enc-param"),
        )

        sent_payloads = []

        async def fake_api_post(_session, *, base_url, endpoint, payload, token, timeout_ms):
            sent_payloads.append(payload)
            if len(sent_payloads) == 1:
                return {"ret": -14, "errcode": -14, "errmsg": "session expired"}
            return {"ret": 0, "errcode": 0}

        monkeypatch.setattr(wx_mod, "_api_post", fake_api_post)

        msg_id = asyncio.run(adapter._send_file("u1@im.wechat", str(blob), ""))
        assert msg_id.startswith("hermes-weixin-")
        assert len(sent_payloads) == 2
        assert sent_payloads[0]["msg"].get("context_token") == "stale-ctx-tok"
        assert "context_token" not in sent_payloads[1]["msg"]

    def test_send_file_raises_runtime_error_when_disconnected_or_missing_token(
        self, tmp_path
    ):
        blob = tmp_path / "img.png"
        blob.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)

        # Case 1: _send_session is None
        adapter_no_sess = WeixinAdapter(
            PlatformConfig(enabled=True, token="tok", extra={"account_id": "acc"})
        )
        adapter_no_sess._hermes_home = str(tmp_path)
        adapter_no_sess._token_store = ContextTokenStore(str(tmp_path))
        adapter_no_sess._send_session = None
        with pytest.raises(RuntimeError, match="not connected"):
            asyncio.run(adapter_no_sess._send_file("u1@im.wechat", str(blob), ""))

        # Case 2: _send_session is set, but _token is None
        adapter_no_tok = WeixinAdapter(
            PlatformConfig(enabled=True, token="", extra={"account_id": "acc"})
        )
        adapter_no_tok._hermes_home = str(tmp_path)
        adapter_no_tok._token_store = ContextTokenStore(str(tmp_path))
        adapter_no_tok._send_session = MagicMock()
        adapter_no_tok._token = None
        with pytest.raises(RuntimeError, match="not connected"):
            asyncio.run(adapter_no_tok._send_file("u1@im.wechat", str(blob), ""))


# ---------------------------------------------------------------------------
# GWC-09: A2A
# ---------------------------------------------------------------------------


class TestGWC09A2ASecurityAndDisconnect:
    def test_do_post_rejects_negative_content_length_without_eof_read(self):
        from plugins.platforms.a2a import adapter as a2a_mod
        handler = object.__new__(a2a_mod.A2ARequestHandler)
        handler.client_address = ("127.0.0.1", 12345)
        handler.headers = {"Content-Length": "-1", "Authorization": ""}
        handler.server = SimpleNamespace(adapter=SimpleNamespace())

        read_calls: list[int] = []
        fake_rfile = MagicMock()
        fake_rfile.read = lambda n=-1: read_calls.append(n) or b"{}"
        handler.rfile = fake_rfile

        responses: list[tuple[int, dict]] = []
        handler._json = lambda status, payload: responses.append((status, payload))

        with patch.object(a2a_mod.security, "authenticate", return_value="local"):
            handler.do_POST()

        assert responses and responses[0][0] == 400
        assert -1 not in read_calls

    def test_disconnect_fails_pending_before_offloading_httpd_shutdown(self):
        from plugins.platforms.a2a import adapter as a2a_mod
        adapter = a2a_mod.A2AAdapter(PlatformConfig(enabled=True, extra={"port": 0}))

        fut: Future = Future()
        with adapter._pending_lock:
            adapter._pending["t1"] = ("ctx-1", fut)

        shutdown_thread_ids: list[int] = []

        class BlockingHttpd:
            def shutdown(self):
                shutdown_thread_ids.append(threading.get_ident())
                assert fut.done(), "pending future must fail before _httpd.shutdown()"

            def server_close(self):
                pass

        adapter._httpd = BlockingHttpd()
        loop_thread_id = threading.get_ident()

        asyncio.run(asyncio.wait_for(adapter.disconnect(), timeout=2.0))
        assert fut.done()
        assert shutdown_thread_ids and shutdown_thread_ids[0] != loop_thread_id


# ---------------------------------------------------------------------------
# GWC-10c & GWC-10d: DingTalk & HomeAssistant session cleanup
# ---------------------------------------------------------------------------


class TestGWC10cdDingTalkAndHACleanup:
    def test_dingtalk_connect_closes_http_client_on_error(self, monkeypatch):
        dt_mod = load_plugin_adapter("dingtalk")
        monkeypatch.setattr(dt_mod, "DINGTALK_STREAM_AVAILABLE", True)
        monkeypatch.setattr(dt_mod, "HTTPX_AVAILABLE", True)

        created_clients = []

        class FakeAsyncClient:
            def __init__(self, **_kwargs):
                self.closed = False
                created_clients.append(self)

            async def aclose(self):
                self.closed = True

        monkeypatch.setattr(dt_mod.httpx, "AsyncClient", FakeAsyncClient)

        fake_stream_mod = SimpleNamespace(
            Credential=lambda *_a: (_ for _ in ()).throw(RuntimeError("dingtalk init boom"))
        )
        monkeypatch.setattr(dt_mod, "dingtalk_stream", fake_stream_mod, raising=False)

        adapter = dt_mod.DingTalkAdapter(
            PlatformConfig(enabled=True, extra={"client_id": "cid", "client_secret": "csec"})
        )
        ok = asyncio.run(adapter.connect())
        assert ok is False
        assert len(created_clients) == 1
        assert created_clients[0].closed is True
        assert adapter._http_client is None

    def test_homeassistant_ws_connect_closes_session_on_failure(self, monkeypatch):
        ha_mod = load_plugin_adapter("homeassistant")
        monkeypatch.setattr(ha_mod, "AIOHTTP_AVAILABLE", True)

        sessions = []

        class FakeSession:
            def __init__(self, **_kwargs):
                self.closed = False
                sessions.append(self)

            async def ws_connect(self, *_a, **_kw):
                raise ConnectionError("ha unreachable")

            async def close(self):
                self.closed = True

        monkeypatch.setattr(ha_mod.aiohttp, "ClientSession", FakeSession)

        adapter = ha_mod.HomeAssistantAdapter(
            PlatformConfig(
                enabled=True,
                token="hass-tok",
                extra={"url": "http://127.0.0.1:8123"},
            )
        )
        ok = asyncio.run(adapter.connect())
        assert ok is False
        assert len(sessions) == 1
        assert sessions[0].closed is True
        assert adapter._session is None
