"""Comprehensive regression tests for Weixin & QQBot adapter findings.

Covers:
- Weixin A-06: force_close=True on _poll_session TCPConnector + single immediate
  DEBUG retry on aiohttp.ServerDisconnectedError before backoff.
- Weixin #7: Short echo-only content dedup (never dropping distinct message_ids
  for 5 min) + slash commands bypassing text debounce.
- Weixin #8a: _download_remote_media() allow_redirects=False + per-hop SSRF
  is_safe_url() validation + bounded max redirects + streaming byte cap.
- Weixin #8b: Persisted context_token eviction on -14 session expiry + per-chunk
  re-read of _get_context_token() in send() + clean abort on persistent -14.
- Weixin #8c: Delivering extracted markdown/HTML images in WeixinAdapter.send().
- QQBot A-04 & #9a: Bounded reconnect loop (no _read_events re-entry on closed
  WS), op 11 ACK timestamp + watchdog closing WS on missed ACK or heartbeat send
  error, bounded receive(timeout=...) & ws_connect(receive_timeout=...), Hello
  wake/reset, expected op 7 close logging INFO and skipping quick_disconnect_count.
- QQBot #9b: Async _qq_media_headers() calling await _ensure_token().
- QQBot #9c: Safe HTTP status/content-type/non-JSON handling in _api_request()
  + 401 token invalidation, single refresh, and single retry.
- QQBot #10a: Retaining reply_to (msg_id) across chunks 2..N with unique
  incrementing msg_seq in send().
- QQBot #10b: _convert_ffmpeg_to_wav() using communicate(), kill()+wait() on
  timeout, and creationflags=windows_hide_flags().
- QQBot #10c: Distinct temp .wav output paths (and fast-path for valid WAV) in
  both _convert_audio_to_wav_file() and _convert_audio_to_wav() so os.unlink
  never self-deletes the output .wav file.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import aiohttp
import httpx
import pytest

from gateway.config import PlatformConfig
from gateway.platforms import weixin
from gateway.platforms.base import MessageEvent, MessageType, SendResult
from gateway.platforms.qqbot.adapter import QQAdapter, QQCloseError
from gateway.platforms.weixin import ContextTokenStore, WeixinAdapter


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _make_weixin_adapter(tmp_path: Path | None = None, **extra) -> WeixinAdapter:
    cfg_extra = {"account_id": "test-account", **extra}
    adapter = WeixinAdapter(
        PlatformConfig(
            enabled=True,
            token="test-token",
            extra=cfg_extra,
        )
    )
    if tmp_path is not None:
        adapter._hermes_home = str(tmp_path)
        adapter._token_store = ContextTokenStore(str(tmp_path))
    return adapter


def _make_qq_adapter(**extra) -> QQAdapter:
    cfg_extra = {"app_id": "app-123", "client_secret": "sec-456", **extra}
    return QQAdapter(PlatformConfig(enabled=True, extra=cfg_extra))


def _make_valid_wav_bytes(payload_size: int = 128) -> bytes:
    """Build minimal valid RIFF/WAVE bytes (>44 bytes)."""
    return b"RIFF" + b"\x00" * 4 + b"WAVEfmt " + b"\x00" * (28 + payload_size)


# ===========================================================================
# Part 1: Weixin Adapter Regression Tests (A-06, #7, #8)
# ===========================================================================


class TestWeixinA06PollSessionAndDisconnectRetry:
    def test_poll_connector_uses_force_close_and_send_uses_keepalive(self):
        async def _drive():
            poll_conn = weixin._make_ssl_connector(force_close=True)
            send_conn = weixin._make_ssl_connector(force_close=False)
            try:
                assert poll_conn is not None
                assert poll_conn.force_close is True
                assert send_conn is not None
                assert send_conn.force_close is False
            finally:
                if poll_conn is not None:
                    await poll_conn.close()
                if send_conn is not None:
                    await send_conn.close()

        asyncio.run(_drive())

    def test_connect_creates_poll_session_with_force_close_connector(self):
        adapter = _make_weixin_adapter()
        adapter._acquire_platform_lock = lambda *a, **kw: True
        adapter._token_store.restore = lambda *a, **kw: None
        session_connectors = []

        class _FakeSession:
            def __init__(self, *args, **kwargs):
                self.closed = False
                self.connector = kwargs.get("connector")
                session_connectors.append(self.connector)

            async def close(self):
                self.closed = True
                if self.connector is not None and hasattr(self.connector, "close"):
                    await self.connector.close()

        async def _idle_poll():
            await asyncio.sleep(60)

        async def _drive():
            with mock.patch("gateway.platforms.weixin.check_weixin_requirements", return_value=True), \
                 mock.patch("gateway.platforms.weixin.aiohttp.ClientSession", _FakeSession), \
                 mock.patch.object(adapter, "_poll_loop", side_effect=_idle_poll):
                assert await adapter.connect() is True
                assert len(session_connectors) == 2
                # First session is _poll_session (force_close=True), second is _send_session
                assert session_connectors[0].force_close is True
                assert session_connectors[1].force_close is False
                await adapter.disconnect()

        asyncio.run(_drive())

    def test_poll_loop_retries_server_disconnected_once_at_debug_without_backoff(
        self, tmp_path, caplog
    ):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._poll_session = object()
        adapter._running = True
        calls = {"n": 0}

        async def _fake_get_updates(*args, **kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                raise aiohttp.ServerDisconnectedError("Server disconnected")
            adapter._running = False
            return {"ret": 0, "msgs": [], "get_updates_buf": "buf-1"}

        sleep_mock = mock.AsyncMock()
        with caplog.at_level(logging.DEBUG, logger="gateway.platforms.weixin"), \
             mock.patch("gateway.platforms.weixin._get_updates", side_effect=_fake_get_updates), \
             mock.patch("gateway.platforms.weixin.asyncio.sleep", sleep_mock):
            asyncio.run(adapter._poll_loop())

        assert calls["n"] == 2
        assert sleep_mock.await_count == 0
        error_msgs = [r.message for r in caplog.records if r.levelno >= logging.ERROR]
        debug_msgs = [r.message for r in caplog.records if r.levelno == logging.DEBUG]
        assert not error_msgs
        assert any("retrying immediately" in m for m in debug_msgs)

    def test_poll_loop_back_to_back_server_disconnected_escalates_to_backoff(
        self, tmp_path, caplog
    ):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._poll_session = object()
        adapter._running = True
        calls = {"n": 0}

        async def _fake_get_updates(*args, **kwargs):
            calls["n"] += 1
            if calls["n"] <= 2:
                raise aiohttp.ServerDisconnectedError("Server disconnected")
            adapter._running = False
            return {"ret": 0, "msgs": [], "get_updates_buf": ""}

        sleep_mock = mock.AsyncMock()
        with caplog.at_level(logging.DEBUG, logger="gateway.platforms.weixin"), \
             mock.patch("gateway.platforms.weixin._get_updates", side_effect=_fake_get_updates), \
             mock.patch("gateway.platforms.weixin.asyncio.sleep", sleep_mock):
            asyncio.run(adapter._poll_loop())

        assert calls["n"] == 3
        # 1st disconnect retried immediately; 2nd disconnect slept RETRY_DELAY_SECONDS
        assert sleep_mock.await_count == 1
        assert sleep_mock.await_args.args == (weixin.RETRY_DELAY_SECONDS,)
        assert any(r.levelno >= logging.ERROR for r in caplog.records)


class TestWeixin07DedupAndCommandBypass:
    def test_distinct_message_ids_not_dropped_within_five_minutes(self, tmp_path):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._poll_session = object()
        adapter._text_batch_delay_seconds = 0.01
        adapter._text_batch_split_delay_seconds = 0.01
        received = []

        async def _capture(event):
            received.append(event.text)

        adapter.handle_message = _capture

        now = [1000.0]

        async def _drive():
            with mock.patch("gateway.platforms.helpers.time.time", side_effect=lambda: now[0]):
                await adapter._process_message(
                    {
                        "from_user_id": "wxid_u1",
                        "message_id": "msg-1",
                        "item_list": [{"type": 1, "text_item": {"text": "ok"}}],
                    }
                )
                await asyncio.sleep(0.05)

                # Advance 5 seconds (well inside the old 300s 5-min window!)
                now[0] = 1005.0
                await adapter._process_message(
                    {
                        "from_user_id": "wxid_u1",
                        "message_id": "msg-2",
                        "item_list": [{"type": 1, "text_item": {"text": "ok"}}],
                    }
                )
                await asyncio.sleep(0.05)

                # Same message_id replayed 100s later is STILL dropped by 300s ID dedup
                now[0] = 1100.0
                await adapter._process_message(
                    {
                        "from_user_id": "wxid_u1",
                        "message_id": "msg-1",
                        "item_list": [{"type": 1, "text_item": {"text": "ok"}}],
                    }
                )
                await asyncio.sleep(0.05)

        asyncio.run(_drive())
        assert received == ["ok", "ok"]

    def test_missing_message_id_uses_short_echo_ttl(self, tmp_path):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._poll_session = object()
        adapter._text_batch_delay_seconds = 0.01
        adapter._text_batch_split_delay_seconds = 0.01
        received = []

        async def _capture(event):
            received.append(event.text)

        adapter.handle_message = _capture
        now = [2000.0]

        async def _drive():
            with mock.patch("gateway.platforms.helpers.time.time", side_effect=lambda: now[0]):
                msg = {
                    "from_user_id": "wxid_u1",
                    "item_list": [{"type": 1, "text_item": {"text": "1"}}],
                }
                await adapter._process_message(dict(msg))
                # Immediate duplicate without message_id is dropped
                await adapter._process_message(dict(msg))
                await asyncio.sleep(0.05)

                # After short echo TTL expires (5s later), repeated "1" is delivered
                now[0] = 2005.0
                await adapter._process_message(dict(msg))
                await asyncio.sleep(0.05)

        asyncio.run(_drive())
        assert received == ["1", "1"]

    def test_distinct_slash_commands_never_dropped_or_merged_with_text(self, tmp_path):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._poll_session = object()
        adapter._text_batch_delay_seconds = 0.08
        adapter._text_batch_split_delay_seconds = 0.08
        received = []

        async def _capture(event):
            received.append((event.message_type, event.text))

        adapter.handle_message = _capture

        async def _drive():
            # Plain text enters debounce buffer
            await adapter._process_message(
                {
                    "from_user_id": "wxid_u1",
                    "message_id": "m-text",
                    "item_list": [{"type": 1, "text_item": {"text": "working on it"}}],
                }
            )
            # Immediate slash commands (including leading whitespace & repeated /status)
            # must bypass debounce immediately and NEVER merge into "working on it\n/stop"
            await adapter._process_message(
                {
                    "from_user_id": "wxid_u1",
                    "message_id": "m-cmd-1",
                    "item_list": [{"type": 1, "text_item": {"text": "/stop"}}],
                }
            )
            await adapter._process_message(
                {
                    "from_user_id": "wxid_u1",
                    "message_id": "m-cmd-2",
                    "item_list": [{"type": 1, "text_item": {"text": "  /status"}}],
                }
            )
            await adapter._process_message(
                {
                    "from_user_id": "wxid_u1",
                    "message_id": "m-cmd-3",
                    "item_list": [{"type": 1, "text_item": {"text": "  /status"}}],
                }
            )

            # Commands were already dispatched before the text debounce fired
            assert len(received) == 3
            assert received[0] == (MessageType.COMMAND, "/stop")
            assert received[1] == (MessageType.COMMAND, "  /status")
            assert received[2] == (MessageType.COMMAND, "  /status")

            # Wait for buffered plain text to flush separately
            await asyncio.sleep(0.15)

        asyncio.run(_drive())
        assert len(received) == 4
        assert received[3] == (MessageType.TEXT, "working on it")

    def test_enqueue_text_event_defensively_bypasses_command_event(self, tmp_path):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._text_batch_delay_seconds = 10.0
        dispatched = []

        async def _capture(event):
            dispatched.append(event.text)

        adapter.handle_message = _capture
        src = adapter.build_source(chat_id="u1", chat_type="dm", user_id="u1")

        async def _drive():
            cmd_event = MessageEvent(text="/stop", message_type=MessageType.TEXT, source=src)
            adapter._enqueue_text_event(cmd_event)
            assert adapter._pending_text_batches == {}
            await asyncio.sleep(0.02)

        asyncio.run(_drive())
        assert dispatched == ["/stop"]


class TestWeixin08aDownloadRemoteMediaSafety:
    def test_disables_auto_redirects_and_blocks_ssrf_redirect(self):
        adapter = _make_weixin_adapter()
        seen_calls = []

        class _RedirectResp:
            status = 302
            headers = {"Location": "http://169.254.169.254/latest/meta-data/"}

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

        class _FakeSession:
            def get(self, url, **kwargs):
                seen_calls.append((url, kwargs))
                return _RedirectResp()

        adapter._send_session = _FakeSession()

        def _fake_safe(u: str) -> bool:
            return u.startswith("https://public.example/")

        with mock.patch("tools.url_safety.is_safe_url", side_effect=_fake_safe):
            with pytest.raises(ValueError, match="Blocked unsafe redirect URL"):
                asyncio.run(adapter._download_remote_media("https://public.example/img.png"))

        # Only the initial public URL was fetched, with allow_redirects=False;
        # the private metadata target was NEVER contacted.
        assert len(seen_calls) == 1
        assert seen_calls[0][0] == "https://public.example/img.png"
        assert seen_calls[0][1].get("allow_redirects") is False

    def test_follows_safe_relative_redirect_and_enforces_max_redirects(self):
        adapter = _make_weixin_adapter()
        seen_urls = []

        class _StreamContent:
            def __init__(self, chunks):
                self._chunks = chunks

            async def iter_chunked(self, _n):
                for c in self._chunks:
                    yield c

        class _Resp:
            def __init__(self, status, headers=None, chunks=()):
                self.status = status
                self.headers = headers or {}
                self.content = _StreamContent(chunks)

            def raise_for_status(self):
                if self.status >= 400:
                    raise RuntimeError(f"HTTP {self.status}")

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

        responses = [
            _Resp(302, headers={"Location": "/cdn/final.png"}),
            _Resp(200, headers={"Content-Type": "image/png"}, chunks=[b"PNG", b"DATA"]),
        ]

        class _FakeSession:
            def get(self, url, **kwargs):
                assert kwargs.get("allow_redirects") is False
                seen_urls.append(url)
                return responses.pop(0)

        adapter._send_session = _FakeSession()
        with mock.patch("tools.url_safety.is_safe_url", return_value=True):
            path = asyncio.run(adapter._download_remote_media("https://public.example/start"))
        try:
            assert seen_urls == [
                "https://public.example/start",
                "https://public.example/cdn/final.png",
            ]
            assert path.endswith(".png")
            assert Path(path).read_bytes() == b"PNGDATA"
        finally:
            if os.path.exists(path):
                os.unlink(path)

        # Redirect loop exceeding max_redirects raises ValueError
        class _LoopSession:
            def get(self, url, **kwargs):
                return _Resp(302, headers={"Location": "https://public.example/next"})

        adapter._send_session = _LoopSession()
        with mock.patch("tools.url_safety.is_safe_url", return_value=True):
            with pytest.raises(ValueError, match="Too many redirects"):
                asyncio.run(
                    adapter._download_remote_media(
                        "https://public.example/loop", max_redirects=2
                    )
                )

    def test_enforces_streaming_byte_cap_and_content_length_cap(self):
        adapter = _make_weixin_adapter()
        yielded_chunks = {"count": 0}

        class _HugeStream:
            async def iter_chunked(self, _n):
                for _ in range(100):
                    yielded_chunks["count"] += 1
                    yield b"x" * 64

        class _StreamResp:
            status = 200
            headers = {}
            content = _HugeStream()

            def raise_for_status(self):
                pass

            async def read(self):
                raise AssertionError("unbounded response.read() must not be called")

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

        class _FakeSession:
            def __init__(self, resp):
                self._resp = resp

            def get(self, url, **kwargs):
                assert kwargs.get("allow_redirects") is False
                return self._resp

        adapter._send_session = _FakeSession(_StreamResp())
        with mock.patch("tools.url_safety.is_safe_url", return_value=True):
            with pytest.raises(ValueError, match="exceeds maximum allowed size"):
                asyncio.run(
                    adapter._download_remote_media(
                        "https://public.example/huge.bin", max_bytes=100
                    )
                )
        # Stopped streaming as soon as chunk 2 crossed 100 bytes (never read all 100 chunks)
        assert yielded_chunks["count"] == 2

        # Fast-reject on Content-Length before streaming
        class _OversizedHeaderResp:
            status = 200
            headers = {"Content-Length": "999999"}
            content = None

            def raise_for_status(self):
                pass

            async def read(self):
                raise AssertionError("read() must not be called when Content-Length exceeds cap")

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

        adapter._send_session = _FakeSession(_OversizedHeaderResp())
        with mock.patch("tools.url_safety.is_safe_url", return_value=True):
            with pytest.raises(ValueError, match="exceeds maximum allowed size"):
                asyncio.run(
                    adapter._download_remote_media(
                        "https://public.example/hdr.bin", max_bytes=100
                    )
                )


class TestWeixin08bAnd08cTokenEvictionAndImages:
    def test_minus14_persists_eviction_and_rereads_token_per_chunk(self, tmp_path):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._send_session = object()
        adapter._send_chunk_delay_seconds = 0
        adapter._send_chunk_retries = 2
        adapter._send_chunk_retry_delay_seconds = 0
        adapter.MAX_MESSAGE_LENGTH = 10

        adapter._token_store.set("test-account", "wxid_u1", "stale-tok-1")
        adapter._token_store.set("test-account", "wxid_u2", "keep-tok-2")

        seen_calls = []

        async def _fake_send_message(*args, **kwargs):
            tok = kwargs.get("context_token")
            seen_calls.append((kwargs.get("text"), tok))
            if tok == "stale-tok-1":
                return {"errcode": -14, "errmsg": "session expired"}
            return {"ret": 0}

        with mock.patch("gateway.platforms.weixin._send_message", side_effect=_fake_send_message):
            res = asyncio.run(adapter.send("wxid_u1", "chunk1\n\nchunk2\n\nchunk3"))

        assert res.success is True
        # Chunk 1 fails once with stale-tok-1, retries with None; chunks 2 and 3
        # re-read _get_context_token() -> None directly (4 total calls, NO storm!)
        assert seen_calls == [
            ("chunk1", "stale-tok-1"),
            ("chunk1", None),
            ("chunk2", None),
            ("chunk3", None),
        ]

        # Reload ContextTokenStore from disk to confirm eviction was persisted
        fresh_store = ContextTokenStore(str(tmp_path))
        fresh_store.restore("test-account")
        assert fresh_store.get("test-account", "wxid_u1") is None
        assert fresh_store.get("test-account", "wxid_u2") == "keep-tok-2"

    def test_persistent_minus14_aborts_cleanly_without_retry_storm(self, tmp_path):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._send_session = object()
        adapter._send_chunk_delay_seconds = 0
        adapter._send_chunk_retries = 4
        adapter._send_chunk_retry_delay_seconds = 0
        adapter.MAX_MESSAGE_LENGTH = 10
        adapter._token_store.set("test-account", "wxid_u1", "stale-tok")

        calls = []

        async def _always_minus14(*args, **kwargs):
            calls.append((kwargs.get("text"), kwargs.get("context_token")))
            return {"errcode": -14, "errmsg": "session expired"}

        with mock.patch("gateway.platforms.weixin._send_message", side_effect=_always_minus14):
            res = asyncio.run(adapter.send("wxid_u1", "chunk1\n\nchunk2"))

        assert res.success is False
        assert "-14" in (res.error or "")
        # Exactly 2 calls on chunk 1 (with token + tokenless fallback), aborted before chunk 2
        assert calls == [("chunk1", "stale-tok"), ("chunk1", None)]

    def test_send_delivers_extracted_markdown_and_html_images(self, tmp_path):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._send_session = object()
        adapter._send_chunk_delay_seconds = 0

        sent_images = []
        sent_texts = []

        async def _fake_send_image(chat_id, image_url, caption="", reply_to=None, metadata=None):
            sent_images.append((chat_id, image_url, caption))
            return SendResult(success=True, message_id=f"img-{len(sent_images)}")

        async def _fake_send_message(*args, **kwargs):
            sent_texts.append(kwargs.get("text"))
            return {"ret": 0}

        adapter.send_image = _fake_send_image  # type: ignore[assignment]

        content = (
            "Report summary\n\n"
            "![Quarterly Chart](https://cdn.example.com/chart.png)\n"
            '<img src="https://cdn.example.com/photo.jpg" />'
        )
        with mock.patch("gateway.platforms.weixin._send_message", side_effect=_fake_send_message):
            res = asyncio.run(adapter.send("wxid_u1", content))

        assert res.success is True
        assert sent_images == [
            ("wxid_u1", "https://cdn.example.com/chart.png", "Quarterly Chart"),
            ("wxid_u1", "https://cdn.example.com/photo.jpg", ""),
        ]
        assert sent_texts == ["Report summary"]

    def test_send_image_only_and_image_error_propagation(self, tmp_path):
        adapter = _make_weixin_adapter(tmp_path)
        adapter._send_session = object()
        adapter.send_image = mock.AsyncMock(
            return_value=SendResult(success=True, message_id="img-only-1")
        )

        with mock.patch("gateway.platforms.weixin._send_message", new_callable=mock.AsyncMock) as text_mock:
            res = asyncio.run(
                adapter.send("wxid_u1", "![only](https://cdn.example.com/only.png)")
            )
        assert res.success is True
        assert res.message_id == "img-only-1"
        assert text_mock.await_count == 0

        # Failing image download still sends text and propagates error
        adapter.send_image = mock.AsyncMock(side_effect=ValueError("Blocked unsafe URL"))
        with mock.patch(
            "gateway.platforms.weixin._send_message",
            new=mock.AsyncMock(return_value={"ret": 0}),
        ) as text_mock:
            res2 = asyncio.run(
                adapter.send("wxid_u1", "caption\n![bad](https://cdn.example.com/bad.png)")
            )
        assert res2.success is False
        assert "Blocked unsafe URL" in (res2.error or "")
        assert text_mock.await_count == 1


# ===========================================================================
# Part 2: QQBot Adapter Regression Tests (A-04, #9, #10)
# ===========================================================================


class TestQQBotA04And09aReconnectHeartbeatAndOp7:
    def test_failed_reconnect_retries_in_bounded_loop_without_reentering_read_events(
        self, caplog
    ):
        adapter = _make_qq_adapter()
        adapter._running = True
        adapter._ws = SimpleNamespace(closed=True)

        read_calls = {"n": 0}
        reconnect_calls = []

        async def _fake_read_events():
            read_calls["n"] += 1
            if read_calls["n"] == 1:
                # Initial disconnect while WS becomes closed
                adapter._ws = SimpleNamespace(closed=True)
                raise QQCloseError(4009, "connection timeout")
            # Second _read_events entry must only happen AFTER _reconnect succeeded
            assert adapter._ws is not None and not adapter._ws.closed
            adapter._running = False

        async def _fake_reconnect(backoff_idx: int) -> bool:
            reconnect_calls.append(backoff_idx)
            if len(reconnect_calls) < 3:
                # WS stays closed on failed reconnects
                return False
            adapter._ws = SimpleNamespace(closed=False)
            return True

        adapter._read_events = _fake_read_events  # type: ignore[assignment]
        adapter._reconnect = _fake_reconnect  # type: ignore[assignment]
        adapter._notify_fatal_error = mock.AsyncMock()

        with caplog.at_level(logging.WARNING, logger="gateway.platforms.qqbot.adapter"):
            asyncio.run(adapter._listen_loop())

        assert reconnect_calls == [0, 1, 2]
        assert read_calls["n"] == 2
        # Only ONE warning from the initial QQCloseError, ZERO duplicate "WebSocket closed"
        warnings = [r.message for r in caplog.records if r.levelno == logging.WARNING]
        assert len(warnings) == 1
        assert "code=4009" in warnings[0]

    def test_open_ws_passes_receive_timeout(self):
        adapter = _make_qq_adapter()
        seen_kwargs = {}

        class _FakeSession:
            closed = False

            async def close(self):
                self.closed = True

            async def ws_connect(self, url, **kwargs):
                seen_kwargs.update(kwargs)
                return SimpleNamespace(closed=False, close=mock.AsyncMock())

        with mock.patch("gateway.platforms.qqbot.adapter.aiohttp.ClientSession", return_value=_FakeSession()):
            asyncio.run(adapter._open_ws("wss://api.sgroup.qq.com/websocket"))

        assert "receive_timeout" in seen_kwargs
        assert seen_kwargs["receive_timeout"] > 0

    def test_read_events_passes_bounded_timeout_and_closes_on_timeout(self):
        adapter = _make_qq_adapter()
        adapter._running = True
        adapter._heartbeat_interval = 0.04
        adapter._server_heartbeat_interval = 0.05

        captured_timeouts = []
        close_mock = mock.AsyncMock()

        class _HangingWS:
            closed = False

            async def receive(self, timeout=None):
                captured_timeouts.append(timeout)
                raise asyncio.TimeoutError()

            async def close(self):
                self.closed = True
                await close_mock()

        adapter._ws = _HangingWS()
        with pytest.raises(RuntimeError, match="receive timed out"):
            asyncio.run(adapter._read_events())

        assert len(captured_timeouts) == 1
        assert captured_timeouts[0] is not None and captured_timeouts[0] > 0
        assert close_mock.await_count == 1

    def test_op11_ack_tracked_and_missed_ack_closes_ws(self):
        adapter = _make_qq_adapter()
        adapter._heartbeat_ack_received = False
        adapter._last_heartbeat_ack_at = 0.0
        adapter._dispatch_payload({"op": 11, "d": None})
        assert adapter._heartbeat_ack_received is True
        assert adapter._last_heartbeat_ack_at > 0

        # Now test watchdog: 1st tick sends op 1, no op 11 arrives -> 2nd tick closes WS
        adapter._running = True
        adapter._heartbeat_interval = 0.025
        sent = []
        closed = asyncio.Event()

        class _SilentWS:
            closed = False

            async def send_json(self, payload):
                sent.append(payload)

            async def close(self):
                self.closed = True
                closed.set()
                adapter._running = False

        adapter._ws = _SilentWS()

        async def _drive():
            task = asyncio.create_task(adapter._heartbeat_loop())
            await asyncio.wait_for(closed.wait(), timeout=2.0)
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

        asyncio.run(_drive())
        assert len(sent) == 1
        assert sent[0]["op"] == 1
        assert adapter._ws.closed is True

    def test_heartbeat_send_error_closes_ws(self):
        adapter = _make_qq_adapter()
        adapter._running = True
        adapter._heartbeat_interval = 0.02
        closed = asyncio.Event()

        class _BrokenWS:
            closed = False

            async def send_json(self, payload):
                raise ConnectionResetError("broken pipe")

            async def close(self):
                self.closed = True
                closed.set()
                adapter._running = False

        adapter._ws = _BrokenWS()

        async def _drive():
            task = asyncio.create_task(adapter._heartbeat_loop())
            await asyncio.wait_for(closed.wait(), timeout=2.0)
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

        asyncio.run(_drive())
        assert adapter._ws.closed is True

    def test_hello_resets_heartbeat_state_and_wakes_loop_immediately(self):
        adapter = _make_qq_adapter()
        adapter._running = True
        adapter._heartbeat_interval = 60.0  # long initial sleep
        adapter._heartbeat_ack_received = False  # stale unacked state from prior socket
        adapter._send_identify = mock.AsyncMock()

        sent_event = asyncio.Event()

        class _FakeWS:
            closed = False

            async def send_json(self, payload):
                if payload.get("op") == 1:
                    sent_event.set()
                    adapter._running = False

            async def close(self):
                self.closed = True

        adapter._ws = _FakeWS()

        async def _drive():
            hb_task = asyncio.create_task(adapter._heartbeat_loop())
            await asyncio.sleep(0.02)
            # Hello switches interval to 50ms (0.04s at 80%), resets ACK state, and wakes loop!
            t0 = time.monotonic()
            adapter._dispatch_payload({"op": 10, "d": {"heartbeat_interval": 50}})
            assert adapter._heartbeat_ack_received is True
            assert adapter._heartbeat_interval == pytest.approx(0.04)
            await asyncio.wait_for(sent_event.wait(), timeout=1.5)
            elapsed = time.monotonic() - t0
            assert elapsed < 1.0  # woke immediately rather than waiting 60s
            hb_task.cancel()
            try:
                await hb_task
            except asyncio.CancelledError:
                pass

        asyncio.run(_drive())

    def test_expected_op7_close_logs_info_and_skips_quick_disconnect_count(self, caplog):
        adapter = _make_qq_adapter()
        adapter._running = True
        adapter._session_id = "sess-keep"
        adapter._last_seq = 77
        adapter._ws = SimpleNamespace(closed=False, close=mock.AsyncMock())
        adapter._notify_fatal_error = mock.AsyncMock()

        cycles = {"n": 0}

        async def _fake_read_events():
            cycles["n"] += 1
            if cycles["n"] <= 4:
                # Server sends op 7, then closes with 4009 immediately (0s duration!)
                adapter._dispatch_payload({"op": 7, "d": None})
                raise QQCloseError(4009, "server rolling reconnect")
            adapter._running = False

        adapter._read_events = _fake_read_events  # type: ignore[assignment]
        adapter._reconnect = mock.AsyncMock(return_value=True)

        with caplog.at_level(logging.INFO, logger="gateway.platforms.qqbot.adapter"):
            asyncio.run(adapter._listen_loop())

        # Completed 4 rapid op-7 reconnects (> MAX_QUICK_DISCONNECT_COUNT=3) without fatal error!
        assert cycles["n"] == 5
        assert not adapter.has_fatal_error
        assert adapter._session_id == "sess-keep"
        assert adapter._notify_fatal_error.await_count == 0
        warn_records = [r for r in caplog.records if r.levelno >= logging.WARNING]
        info_records = [r.message for r in caplog.records if r.levelno == logging.INFO]
        assert not warn_records
        assert any("server reconnect request (op 7)" in m for m in info_records)


class TestQQBot09bAnd09cTokenAndApiRequest:
    def test_media_headers_async_refreshes_expired_token(self, tmp_path):
        adapter = _make_qq_adapter()
        adapter._access_token = "expired-tok"
        adapter._token_expires_at = time.time() - 3600

        seen_get_headers = []

        async def _fake_post(url, **kwargs):
            return httpx.Response(
                200,
                json={"access_token": "fresh-tok-99", "expires_in": 7200},
                request=httpx.Request("POST", url),
            )

        async def _fake_get(url, **kwargs):
            seen_get_headers.append(kwargs.get("headers"))
            return httpx.Response(
                200,
                content=b"\x89PNG\r\n\x1a\n" + b"0" * 32,
                headers={"content-type": "image/png"},
                request=httpx.Request("GET", url),
            )

        adapter._http_client = SimpleNamespace(post=_fake_post, get=_fake_get)

        with mock.patch("tools.url_safety.is_safe_url", return_value=True), \
             mock.patch("gateway.platforms.qqbot.adapter.cache_image_from_bytes", return_value=str(tmp_path / "img.png")):
            path = asyncio.run(
                adapter._download_and_cache("https://multimedia.nt.qq.com.cn/pic.png", "image/png")
            )
            assert path is not None

            # Also verify _stt_voice_attachment awaits _qq_media_headers()
            adapter._access_token = "expired-tok-2"
            adapter._token_expires_at = time.time() - 3600
            adapter._call_stt = mock.AsyncMock(return_value="hello world")
            transcript = asyncio.run(
                adapter._stt_voice_attachment(
                    "https://multimedia.nt.qq.com.cn/v.silk",
                    "audio/silk",
                    "v.silk",
                    voice_wav_url="https://multimedia.nt.qq.com.cn/v.wav",
                )
            )
            assert transcript == "hello world"

        assert seen_get_headers == [
            {"Authorization": "QQBot fresh-tok-99"},
            {"Authorization": "QQBot fresh-tok-99"},
        ]

    def test_api_request_handles_non_json_502_504_200_and_204_safely(self):
        adapter = _make_qq_adapter()
        adapter._access_token = "valid-tok"
        adapter._token_expires_at = time.time() + 3600

        async def _run_with_response(resp: httpx.Response):
            adapter._http_client = SimpleNamespace(
                request=mock.AsyncMock(return_value=resp)
            )
            return await adapter._api_request("POST", "/v2/users/u1/messages", {"content": "hi"})

        # 502 HTML must raise RuntimeError, NEVER json.JSONDecodeError
        resp_502 = httpx.Response(
            502,
            text="<html><body>502 Bad Gateway</body></html>",
            headers={"content-type": "text/html"},
        )
        with pytest.raises(RuntimeError, match=r"QQ Bot API error \[502\]") as exc_502:
            asyncio.run(_run_with_response(resp_502))
        assert "502 Bad Gateway" in str(exc_502.value)

        # 504 plain text
        resp_504 = httpx.Response(
            504,
            text="Gateway Timeout",
            headers={"content-type": "text/plain"},
        )
        with pytest.raises(RuntimeError, match=r"QQ Bot API error \[504\]"):
            asyncio.run(_run_with_response(resp_504))

        # 200 HTML (non-JSON)
        resp_200_html = httpx.Response(
            200,
            text="<html>login page</html>",
            headers={"content-type": "text/html"},
        )
        with pytest.raises(RuntimeError, match="non-JSON response"):
            asyncio.run(_run_with_response(resp_200_html))

        # 204 No Content -> empty dict
        resp_204 = httpx.Response(204, content=b"")
        assert asyncio.run(_run_with_response(resp_204)) == {}

    def test_api_request_401_invalidates_refreshes_and_retries_once(self):
        adapter = _make_qq_adapter()
        adapter._access_token = "stale-tok"
        adapter._token_expires_at = time.time() + 3600  # appears valid locally

        auth_headers_sent = []
        token_refresh_calls = {"n": 0}

        async def _fake_post(url, **kwargs):
            token_refresh_calls["n"] += 1
            return httpx.Response(
                200,
                json={"access_token": f"refreshed-tok-{token_refresh_calls['n']}", "expires_in": 7200},
                request=httpx.Request("POST", url),
            )

        async def _fake_request(method, url, **kwargs):
            auth = kwargs["headers"]["Authorization"]
            auth_headers_sent.append(auth)
            if len(auth_headers_sent) == 1:
                return httpx.Response(401, json={"message": "token invalid"})
            return httpx.Response(200, json={"id": "msg-ok-1"})

        adapter._http_client = SimpleNamespace(post=_fake_post, request=_fake_request)
        result = asyncio.run(adapter._api_request("POST", "/v2/users/u1/messages", {"content": "hi"}))

        assert result == {"id": "msg-ok-1"}
        assert token_refresh_calls["n"] == 1
        assert auth_headers_sent == ["QQBot stale-tok", "QQBot refreshed-tok-1"]

        # Persistent 401 only retries once (2 total requests), then raises RuntimeError
        auth_headers_sent.clear()
        token_refresh_calls["n"] = 0

        async def _always_401(method, url, **kwargs):
            auth_headers_sent.append(kwargs["headers"]["Authorization"])
            return httpx.Response(401, json={"message": "still unauthorized"})

        adapter._http_client = SimpleNamespace(post=_fake_post, request=_always_401)
        with pytest.raises(RuntimeError, match=r"QQ Bot API error \[401\]"):
            asyncio.run(adapter._api_request("POST", "/v2/users/u1/messages", {"content": "hi"}))

        assert len(auth_headers_sent) == 2
        assert token_refresh_calls["n"] == 1


class TestQQBot10MultiChunkFfmpegAndWavPaths:
    def test_send_retains_reply_to_with_unique_incrementing_msg_seq_across_chunks(self):
        for chat_type, chat_id in (("c2c", "user_openid_1"), ("group", "group_openid_1")):
            adapter = _make_qq_adapter()
            adapter._running = True
            adapter._ws = SimpleNamespace(closed=False)
            adapter._chat_type_map[chat_id] = chat_type
            adapter.MAX_MESSAGE_LENGTH = 40

            posted_bodies = []

            async def _fake_api_request(method, path, body=None, timeout=30.0):
                posted_bodies.append(dict(body or {}))
                return {"id": f"out-{len(posted_bodies)}"}

            adapter._api_request = _fake_api_request  # type: ignore[assignment]

            long_text = " ".join(f"word{i}" for i in range(30))
            res = asyncio.run(adapter.send(chat_id, long_text, reply_to="inbound_msg_42"))

            assert res.success is True
            assert len(posted_bodies) >= 3
            # Every chunk retains msg_id == reply_to!
            assert all(b.get("msg_id") == "inbound_msg_42" for b in posted_bodies)
            seqs = [b["msg_seq"] for b in posted_bodies]
            # Strictly incrementing and unique across all chunks
            assert len(set(seqs)) == len(seqs)
            assert seqs == sorted(seqs)
            assert all(seqs[i] < seqs[i + 1] for i in range(len(seqs) - 1))

    def test_convert_ffmpeg_uses_communicate_and_windows_hide_flags(self, tmp_path):
        adapter = _make_qq_adapter()
        src = tmp_path / "in.amr"
        src.write_bytes(b"fake-amr")
        wav = tmp_path / "out.wav"

        captured_kwargs = {}
        communicate_called = {"n": 0}

        class _FakeProc:
            returncode = 0

            async def communicate(self):
                communicate_called["n"] += 1
                wav.write_bytes(_make_valid_wav_bytes())
                return (b"", b"")

            async def wait(self):
                raise AssertionError("proc.wait() must not be called instead of proc.communicate()")

            def kill(self):
                pass

        async def _fake_exec(*args, **kwargs):
            captured_kwargs.update(kwargs)
            return _FakeProc()

        from hermes_cli._subprocess_compat import windows_hide_flags

        with mock.patch("gateway.platforms.qqbot.adapter.asyncio.create_subprocess_exec", side_effect=_fake_exec):
            out = asyncio.run(adapter._convert_ffmpeg_to_wav(str(src), str(wav)))

        assert out == str(wav)
        assert communicate_called["n"] == 1
        if sys.platform == "win32":
            assert captured_kwargs.get("creationflags") == windows_hide_flags()

    def test_convert_ffmpeg_timeout_kills_and_awaits_process(self, tmp_path):
        adapter = _make_qq_adapter()
        src = tmp_path / "in.amr"
        src.write_bytes(b"fake-amr")
        wav = tmp_path / "out.wav"

        killed = {"n": 0}
        waited = {"n": 0}

        class _HangingProc:
            returncode = None

            async def communicate(self):
                await asyncio.sleep(10)
                return (b"", b"")

            def kill(self):
                killed["n"] += 1
                self.returncode = -9

            async def wait(self):
                waited["n"] += 1
                return self.returncode

        async def _fake_exec(*args, **kwargs):
            return _HangingProc()

        async def _fast_timeout(coro, timeout=None):
            coro.close()
            raise asyncio.TimeoutError()

        with mock.patch("gateway.platforms.qqbot.adapter.asyncio.create_subprocess_exec", side_effect=_fake_exec), \
             mock.patch("gateway.platforms.qqbot.adapter.asyncio.wait_for", side_effect=_fast_timeout):
            out = asyncio.run(adapter._convert_ffmpeg_to_wav(str(src), str(wav)))

        assert out is None
        assert killed["n"] == 1
        assert waited["n"] == 1

    def test_convert_audio_to_wav_file_does_not_self_delete_wav(self):
        adapter = _make_qq_adapter()

        # Case A: valid RIFF .wav payload skips ffmpeg and returns existing file
        wav_bytes = _make_valid_wav_bytes(200)
        ffmpeg_mock = mock.AsyncMock()
        adapter._convert_ffmpeg_to_wav = ffmpeg_mock  # type: ignore[assignment]

        out_path = asyncio.run(adapter._convert_audio_to_wav_file(wav_bytes, "voice.wav"))
        try:
            assert out_path is not None
            assert Path(out_path).exists()
            assert Path(out_path).read_bytes() == wav_bytes
            assert ffmpeg_mock.await_count == 0
        finally:
            if out_path and os.path.exists(out_path):
                os.unlink(out_path)

        # Case B: non-RIFF payload named .wav uses distinct src_path != wav_path
        seen_paths = {}

        async def _fake_ffmpeg(src_path, wav_path):
            seen_paths["src"] = src_path
            seen_paths["wav"] = wav_path
            Path(wav_path).write_bytes(wav_bytes)
            return wav_path

        adapter._convert_silk_to_wav = mock.AsyncMock(return_value=None)  # type: ignore[assignment]
        adapter._convert_ffmpeg_to_wav = _fake_ffmpeg  # type: ignore[assignment]

        out_path2 = asyncio.run(adapter._convert_audio_to_wav_file(b"NONRIFF-DATA", "misnamed.wav"))
        try:
            assert out_path2 is not None
            assert seen_paths["src"] != seen_paths["wav"]
            assert not os.path.exists(seen_paths["src"])  # source cleaned up
            assert Path(out_path2).exists()  # output NOT self-deleted!
            assert Path(out_path2).read_bytes() == wav_bytes
        finally:
            if out_path2 and os.path.exists(out_path2):
                os.unlink(out_path2)

    def test_convert_audio_to_wav_caches_wav_without_self_delete(self):
        adapter = _make_qq_adapter()
        wav_bytes = _make_valid_wav_bytes(200)
        cached = []

        def _fake_cache(data: bytes, filename: str) -> str:
            cached.append((data, filename))
            return f"/cache/{filename}"

        # Case A: valid RIFF .wav URL skips ffmpeg and caches exact bytes
        ffmpeg_mock = mock.AsyncMock()
        adapter._convert_ffmpeg_to_wav = ffmpeg_mock  # type: ignore[assignment]
        with mock.patch("gateway.platforms.qqbot.adapter.cache_document_from_bytes", side_effect=_fake_cache):
            out = asyncio.run(adapter._convert_audio_to_wav(wav_bytes, "https://cdn.qq.com/voice.wav"))

        assert out == "/cache/qq_voice.wav"
        assert ffmpeg_mock.await_count == 0
        assert cached == [(wav_bytes, "qq_voice.wav")]

        # Case B: non-RIFF bytes with .wav URL uses distinct src_path != wav_path
        cached.clear()
        seen_paths = {}

        async def _fake_ffmpeg(src_path, wav_path):
            seen_paths["src"] = src_path
            seen_paths["wav"] = wav_path
            Path(wav_path).write_bytes(wav_bytes)
            return wav_path

        adapter._convert_ffmpeg_to_wav = _fake_ffmpeg  # type: ignore[assignment]
        with mock.patch("gateway.platforms.qqbot.adapter.cache_document_from_bytes", side_effect=_fake_cache):
            out2 = asyncio.run(
                adapter._convert_audio_to_wav(b"NONRIFF-BYTES", "https://cdn.qq.com/voice.wav")
            )

        assert out2 == "/cache/qq_voice.wav"
        assert seen_paths["src"] != seen_paths["wav"]
        assert not os.path.exists(seen_paths["src"])
        assert not os.path.exists(seen_paths["wav"])  # cleaned up after caching
        assert cached == [(wav_bytes, "qq_voice.wav")]
