"""Wave 2 regression tests for WhatsApp, API Server SSE, Relay WS, Webhook & WhatsApp Cloud.

Covers:
  - #6  plugins/platforms/whatsapp/adapter.py: non-blocking npm install and
        stale-bridge kill via asyncio.to_thread + windows_hide_flags(), and
        clean termination/reap of _bridge_process on HTTP-ready timeout or
        connect failure (no orphan Node.js bridge).
  - #12 gateway/platforms/api_server.py: SSE stream survives client disconnect
        (reconnecting client does not get 404), concurrent subscribers each get
        their own queue (no alternating event theft), and stream cleans up on
        completion + TTL sweep.
  - #13 gateway/relay/ws_transport.py: _read_loop finally clears _ws and fails
        _pending futures immediately (no 30s hang), incremental UTF-8 decoder
        handles split multi-byte UTF-8 and invalid bytes without crashing, and
        _dial_and_start tears down _ws + _reader cleanly if hello send fails.
  - #14a gateway/platforms/webhook.py: _deliver_github_comment uses async
        create_subprocess_exec + timeout kill/wait + windows_hide_flags().
  - #14b gateway/platforms/whatsapp_cloud.py: _convert_to_opus bounds ffmpeg
        communicate() with wait_for + kill/wait + windows_hide_flags().

All async tests use asyncio.run(...) directly so they pass without pytest-asyncio.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import threading
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


class _AsyncCM:
    def __init__(self, value):
        self.value = value

    async def __aenter__(self):
        return self.value

    async def __aexit__(self, *exc):
        return False


def _make_whatsapp_adapter(bridge_script: Path, session_path: Path):
    from gateway.config import Platform
    from plugins.platforms.whatsapp.adapter import WhatsAppAdapter

    adapter = WhatsAppAdapter.__new__(WhatsAppAdapter)
    adapter.platform = Platform.WHATSAPP
    adapter.config = MagicMock()
    adapter.config.extra = {}
    adapter._bridge_port = 19899
    adapter._bridge_script = str(bridge_script)
    adapter._session_path = session_path
    adapter._bridge_log_fh = None
    adapter._bridge_log = None
    adapter._bridge_process = None
    adapter._reply_prefix = None
    adapter._send_read_receipts = False
    adapter._running = False
    adapter._shutting_down = False
    adapter._message_handler = None
    adapter._fatal_error_code = None
    adapter._fatal_error_message = None
    adapter._fatal_error_retryable = True
    adapter._fatal_error_handler = None
    adapter._active_sessions = {}
    adapter._pending_messages = {}
    adapter._background_tasks = set()
    adapter._auto_tts_disabled_chats = set()
    adapter._message_queue = asyncio.Queue()
    adapter._http_session = None
    adapter._poll_task = None
    adapter._platform_lock_identity = None
    return adapter


def _prepare_bridge_files(tmp_path: Path, *, with_node_modules: bool = False):
    bridge_dir = tmp_path / "bridge"
    bridge_dir.mkdir(parents=True, exist_ok=True)
    bridge_js = bridge_dir / "bridge.js"
    bridge_js.write_text("// stub bridge\n", encoding="utf-8")
    (bridge_dir / "package.json").write_text('{"name":"wa-bridge"}\n', encoding="utf-8")
    if with_node_modules:
        from plugins.platforms.whatsapp.adapter import _file_content_hash

        nm = bridge_dir / "node_modules"
        nm.mkdir(exist_ok=True)
        (nm / ".hermes-pkg-hash").write_text(
            _file_content_hash(bridge_dir / "package.json"), encoding="utf-8"
        )
    session_dir = tmp_path / "session"
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / "creds.json").write_text("{}", encoding="utf-8")
    return bridge_js, session_dir


# ---------------------------------------------------------------------------
# #6: WhatsApp adapter — non-blocking npm/kill + no orphan bridge on failure
# ---------------------------------------------------------------------------


class TestWhatsAppConnectHardening:
    def test_npm_install_does_not_block_event_loop_and_uses_hide_flags(self, tmp_path):
        from hermes_cli._subprocess_compat import windows_hide_flags

        bridge_js, session_dir = _prepare_bridge_files(tmp_path, with_node_modules=False)
        adapter = _make_whatsapp_adapter(bridge_js, session_dir)

        captured_kwargs = {}
        heartbeat_ticks = 0

        def slow_npm_run(cmd, **kwargs):
            captured_kwargs.update(kwargs)
            time.sleep(0.18)
            return MagicMock(returncode=1, stderr="simulated npm failure")

        async def _run():
            nonlocal heartbeat_ticks
            stop = asyncio.Event()

            async def ticker():
                nonlocal heartbeat_ticks
                while not stop.is_set():
                    heartbeat_ticks += 1
                    await asyncio.sleep(0.02)

            tick_task = asyncio.create_task(ticker())
            try:
                with patch("plugins.platforms.whatsapp.adapter.check_whatsapp_requirements", return_value=True), \
                     patch.object(adapter, "_acquire_platform_lock", return_value=True), \
                     patch.object(adapter, "_release_platform_lock"), \
                     patch("plugins.platforms.whatsapp.adapter.subprocess.run", side_effect=slow_npm_run):
                    ok = await adapter.connect()
            finally:
                stop.set()
                await tick_task
            return ok

        result = asyncio.run(_run())
        assert result is False
        # Event loop stayed responsive while npm install slept in worker thread.
        assert heartbeat_ticks >= 3
        assert captured_kwargs.get("creationflags") == windows_hide_flags()

    def test_stale_bridge_kill_runs_off_event_loop(self, tmp_path):
        bridge_js, session_dir = _prepare_bridge_files(tmp_path, with_node_modules=True)
        adapter = _make_whatsapp_adapter(bridge_js, session_dir)

        heartbeat_ticks = 0
        caller_threads = []

        def slow_kill_pidfile(_path):
            caller_threads.append(threading.current_thread().ident)
            time.sleep(0.15)

        mock_proc = MagicMock()
        mock_proc.pid = 42424
        mock_proc.poll.return_value = 1
        mock_proc.returncode = 1

        mock_resp = MagicMock(status=503)
        mock_session = MagicMock()
        mock_session.get = MagicMock(return_value=_AsyncCM(mock_resp))
        mock_client_cls = MagicMock(return_value=_AsyncCM(mock_session))

        async def _run():
            nonlocal heartbeat_ticks
            main_tid = threading.current_thread().ident
            stop = asyncio.Event()

            async def ticker():
                nonlocal heartbeat_ticks
                while not stop.is_set():
                    heartbeat_ticks += 1
                    await asyncio.sleep(0.02)

            tick_task = asyncio.create_task(ticker())
            try:
                with patch("plugins.platforms.whatsapp.adapter.check_whatsapp_requirements", return_value=True), \
                     patch.object(adapter, "_acquire_platform_lock", return_value=True), \
                     patch.object(adapter, "_release_platform_lock"), \
                     patch("aiohttp.ClientSession", mock_client_cls), \
                     patch("plugins.platforms.whatsapp.adapter._kill_stale_bridge_by_pidfile", side_effect=slow_kill_pidfile), \
                     patch("plugins.platforms.whatsapp.adapter._kill_port_process"), \
                     patch("plugins.platforms.whatsapp.adapter.subprocess.Popen", return_value=mock_proc), \
                     patch("plugins.platforms.whatsapp.adapter._write_bridge_pidfile"):
                    ok = await adapter.connect()
            finally:
                stop.set()
                await tick_task
            return ok, main_tid

        ok, main_tid = asyncio.run(_run())
        assert ok is False
        assert caller_threads and caller_threads[0] != main_tid
        assert heartbeat_ticks >= 3

    def test_http_ready_timeout_terminates_and_reaps_bridge_process(self, tmp_path):
        bridge_js, session_dir = _prepare_bridge_files(tmp_path, with_node_modules=True)
        adapter = _make_whatsapp_adapter(bridge_js, session_dir)
        pid_file = session_dir / "bridge.pid"
        pid_file.write_text("55555", encoding="utf-8")

        mock_proc = MagicMock()
        mock_proc.pid = 55555
        mock_proc.poll.return_value = None  # stays alive past 15s HTTP-ready loop
        mock_proc.wait.side_effect = [subprocess.TimeoutExpired("node", 2), 0]

        mock_session = MagicMock()
        mock_session.get = MagicMock(side_effect=OSError("connection refused"))
        mock_client_cls = MagicMock(return_value=_AsyncCM(mock_session))

        terminate_calls = []

        def fake_terminate(proc, *, force=False):
            terminate_calls.append((proc.pid, force))

        async def _run():
            with patch("plugins.platforms.whatsapp.adapter.check_whatsapp_requirements", return_value=True), \
                 patch.object(adapter, "_acquire_platform_lock", return_value=True), \
                 patch.object(adapter, "_release_platform_lock"), \
                 patch("aiohttp.ClientSession", mock_client_cls), \
                 patch("plugins.platforms.whatsapp.adapter._kill_stale_bridge_by_pidfile"), \
                 patch("plugins.platforms.whatsapp.adapter._kill_port_process"), \
                 patch("plugins.platforms.whatsapp.adapter.subprocess.Popen", return_value=mock_proc), \
                 patch("plugins.platforms.whatsapp.adapter._write_bridge_pidfile"), \
                 patch("plugins.platforms.whatsapp.adapter._terminate_bridge_process", side_effect=fake_terminate), \
                 patch("plugins.platforms.whatsapp.adapter.asyncio.sleep", new_callable=AsyncMock):
                return await adapter.connect()

        ok = asyncio.run(_run())
        assert ok is False
        # Graceful terminate attempted, then escalated to force=True on wait timeout.
        assert terminate_calls == [(55555, False), (55555, True)]
        assert mock_proc.wait.call_count == 2
        assert adapter._bridge_process is None
        assert adapter._bridge_log_fh is None
        assert not pid_file.exists()

    def test_check_whatsapp_requirements_passes_windows_hide_flags(self):
        from hermes_cli._subprocess_compat import windows_hide_flags
        from plugins.platforms.whatsapp.adapter import check_whatsapp_requirements

        with patch("plugins.platforms.whatsapp.adapter.find_node_executable", return_value="node"), \
             patch(
                 "plugins.platforms.whatsapp.adapter.subprocess.run",
                 return_value=MagicMock(returncode=0),
             ) as mock_run:
            assert check_whatsapp_requirements() is True

        assert mock_run.call_args.kwargs.get("creationflags") == windows_hide_flags()


# ---------------------------------------------------------------------------
# #12: API Server SSE — disconnect survival, concurrent fan-out, TTL sweep
# ---------------------------------------------------------------------------


class TestAPIServerRunEventStream:
    def _make_api_adapter(self):
        from gateway.config import PlatformConfig
        from gateway.platforms.api_server import APIServerAdapter

        return APIServerAdapter(PlatformConfig(enabled=True, extra={}))

    def test_client_disconnect_does_not_destroy_active_stream_and_allows_reconnect(self):
        from aiohttp import web
        from aiohttp.test_utils import TestClient, TestServer

        adapter = self._make_api_adapter()

        async def _run():
            from gateway.platforms.api_server import _RunEventStream

            app = web.Application()
            app.router.add_get("/v1/runs/{run_id}/events", adapter._handle_run_events)

            run_id = "run_reconnect_test"
            stream = _RunEventStream()
            adapter._run_streams[run_id] = stream
            adapter._run_streams_created[run_id] = time.time()

            # Emit an early event before client 1 connects.
            adapter._publish_run_event(run_id, {"event": "tool.started", "run_id": run_id, "tool": "t1"})

            async with TestClient(TestServer(app)) as cli:
                # Client 1 connects, reads first event, then abruptly disconnects mid-run.
                resp1 = await cli.get(f"/v1/runs/{run_id}/events")
                assert resp1.status == 200
                chunk1 = await asyncio.wait_for(resp1.content.readany(), timeout=2.0)
                assert b"tool.started" in chunk1
                resp1.close()
                await asyncio.sleep(0.05)

                # Stream MUST still be alive (not popped in _handle_run_events finally!).
                assert run_id in adapter._run_streams
                assert run_id in adapter._run_streams_created
                assert run_id not in adapter._run_stream_subscribers

                # Producer emits while disconnected, then finishes after client 2 connects.
                adapter._publish_run_event(
                    run_id, {"event": "message.delta", "run_id": run_id, "delta": "still alive"}
                )

                async def finish_soon():
                    await asyncio.sleep(0.05)
                    adapter._publish_run_event(
                        run_id, {"event": "run.completed", "run_id": run_id, "output": "done"}
                    )
                    adapter._publish_run_event(run_id, None)

                finisher = asyncio.create_task(finish_soon())
                resp2 = await cli.get(f"/v1/runs/{run_id}/events")
                assert resp2.status == 200
                body2 = await asyncio.wait_for(resp2.text(), timeout=3.0)
                await finisher

                assert "message.delta" in body2
                assert "still alive" in body2
                assert "run.completed" in body2
                assert ": stream closed" in body2

            # After all clients disconnect and TTL expires, sweeper cleans up cleanly.
            assert run_id not in adapter._run_stream_subscribers
            adapter._run_streams_created[run_id] -= adapter._RUN_STREAM_TTL + 1
            adapter._sweep_orphaned_runs_once(time.time())
            assert run_id not in adapter._run_streams
            assert run_id not in adapter._run_streams_created

        asyncio.run(_run())

    def test_concurrent_subscribers_receive_all_events_without_theft(self):
        from aiohttp import web
        from aiohttp.test_utils import TestClient, TestServer

        adapter = self._make_api_adapter()

        async def _run():
            from gateway.platforms.api_server import _RunEventStream

            app = web.Application()
            app.router.add_get("/v1/runs/{run_id}/events", adapter._handle_run_events)

            run_id = "run_fanout_test"
            stream = _RunEventStream()
            adapter._run_streams[run_id] = stream
            adapter._run_streams_created[run_id] = time.time()

            async with TestClient(TestServer(app)) as cli:
                async def consume():
                    resp = await cli.get(f"/v1/runs/{run_id}/events")
                    assert resp.status == 200
                    return await asyncio.wait_for(resp.text(), timeout=3.0)

                sub1 = asyncio.create_task(consume())
                sub2 = asyncio.create_task(consume())

                # Wait until both subscribers are registered.
                for _ in range(50):
                    if stream.subscriber_count == 2:
                        break
                    await asyncio.sleep(0.02)
                assert stream.subscriber_count == 2
                assert run_id in adapter._run_stream_subscribers

                for idx in range(5):
                    adapter._publish_run_event(
                        run_id,
                        {"event": "message.delta", "run_id": run_id, "delta": f"chunk-{idx}"},
                    )
                adapter._publish_run_event(
                    run_id, {"event": "run.completed", "run_id": run_id, "output": "ok"}
                )
                adapter._publish_run_event(run_id, None)

                body1, body2 = await asyncio.gather(sub1, sub2)

            for idx in range(5):
                assert f"chunk-{idx}" in body1
                assert f"chunk-{idx}" in body2
            assert "run.completed" in body1
            assert "run.completed" in body2
            assert stream.subscriber_count == 0
            assert run_id not in adapter._run_stream_subscribers

        asyncio.run(_run())

    def test_legacy_raw_queue_still_supported_by_event_callback(self):
        adapter = self._make_api_adapter()

        async def _run():
            run_id = "run_legacy_queue"
            q = asyncio.Queue()
            adapter._run_streams[run_id] = q
            cb = adapter._make_run_event_callback(run_id, asyncio.get_running_loop())
            cb("tool.started", tool_name="terminal", preview="echo hi")
            ev = await asyncio.wait_for(q.get(), timeout=1.0)
            assert ev["event"] == "tool.started"
            assert ev["tool"] == "terminal"

        asyncio.run(_run())


# ---------------------------------------------------------------------------
# #13: Gateway Relay WS — unclean close, split/invalid UTF-8, dial leak
# ---------------------------------------------------------------------------


class TestWebSocketRelayTransportHardening:
    def test_unclean_close_clears_ws_and_fails_pending_immediately(self):
        from gateway.relay.ws_transport import WebSocketRelayTransport

        class _DroppingWS:
            def __init__(self):
                self.sent = []
                self.release_close = asyncio.Event()
                self.closed = False

            async def send(self, payload):
                self.sent.append(payload)

            async def close(self):
                self.closed = True

            def __aiter__(self):
                return self

            async def __anext__(self):
                await self.release_close.wait()
                raise ConnectionError("peer reset socket")

        async def _run():
            ws = _DroppingWS()
            t = WebSocketRelayTransport(
                "ws://127.0.0.1:9999/relay",
                "discord",
                "bot1",
                outbound_timeout_s=30.0,
            )
            t._ws = ws
            reader = asyncio.create_task(t._read_loop())
            t._reader = reader

            # Start an outbound request (would hang 30s without the fix).
            req_task = asyncio.create_task(t.send_outbound({"op": "send", "content": "hi"}))
            await asyncio.sleep(0.02)
            assert len(t._pending) == 1

            # Drop the socket unexpectedly.
            start = time.monotonic()
            ws.release_close.set()
            result = await asyncio.wait_for(req_task, timeout=2.0)
            elapsed = time.monotonic() - start
            await asyncio.wait_for(reader, timeout=2.0)

            assert elapsed < 1.5
            assert result["success"] is False
            assert "closed" in result["error"].lower() or "reset" in result["error"].lower()
            assert t._ws is None
            assert t._pending == {}

        asyncio.run(_run())

    def test_read_loop_does_not_clobber_newer_ws_on_exit(self):
        from gateway.relay.ws_transport import WebSocketRelayTransport

        async def _run():
            new_ws = MagicMock()
            t = WebSocketRelayTransport("ws://127.0.0.1:9999/relay", "discord", "bot1")

            class _SwappingWS:
                def __aiter__(self):
                    return self

                async def __anext__(self):
                    # Simulate a reconnect replacing t._ws before old reader exits.
                    t._ws = new_ws
                    raise StopAsyncIteration

            t._ws = _SwappingWS()
            await t._read_loop()
            assert t._ws is new_ws

        asyncio.run(_run())

    def test_incremental_utf8_handles_split_multibyte_and_invalid_bytes(self):
        from gateway.relay.ws_transport import WebSocketRelayTransport

        msg1 = json.dumps({
            "type": "inbound",
            "event": {
                "text": "你好世界🚀",
                "message_type": "text",
                "source": {"platform": "discord", "chat_id": "c1", "chat_type": "dm"},
            },
        }, ensure_ascii=False).encode("utf-8") + b"\n"
        # Split right in the middle of a multi-byte UTF-8 sequence.
        split_idx = msg1.index("世".encode("utf-8")) + 1
        chunk1 = msg1[:split_idx]
        chunk2 = msg1[split_idx:]

        # Second frame contains raw invalid UTF-8 bytes inside JSON string value.
        bad_bytes_frame = (
            b'{"type":"inbound","event":{"text":"ok-'
            + b"\xff\xfe"
            + b'-after","message_type":"text","source":{"platform":"discord","chat_id":"c1","chat_type":"dm"}}}\n'
        )

        # Third valid frame after invalid bytes proves _read_loop stayed alive.
        msg3 = json.dumps({
            "type": "inbound",
            "event": {
                "text": "recovered",
                "message_type": "text",
                "source": {"platform": "discord", "chat_id": "c1", "chat_type": "dm"},
            },
        }).encode("utf-8") + b"\n"

        class _ChunkedWS:
            def __init__(self, chunks):
                self._chunks = list(chunks)

            def __aiter__(self):
                return self

            async def __anext__(self):
                if not self._chunks:
                    raise StopAsyncIteration
                return self._chunks.pop(0)

        async def _run():
            received = []
            t = WebSocketRelayTransport("ws://127.0.0.1:9999/relay", "discord", "bot1")

            async def on_inbound(ev):
                received.append(ev.text)

            t.set_inbound_handler(on_inbound)
            t._ws = _ChunkedWS([chunk1, chunk2, bad_bytes_frame, msg3])
            await t._read_loop()
            return received

        texts = asyncio.run(_run())
        assert texts[0] == "你好世界🚀"
        assert "\ufffd" in texts[1]
        assert texts[1].startswith("ok-") and texts[1].endswith("-after")
        assert texts[2] == "recovered"

    def test_dial_and_start_cleans_up_ws_and_reader_on_hello_failure(self):
        from gateway.relay import ws_transport as ws_mod
        from gateway.relay.ws_transport import WebSocketRelayTransport

        class _FailHelloWS:
            def __init__(self):
                self.close_called = False
                self._hang = asyncio.Event()

            async def send(self, _payload):
                raise ConnectionError("hello write failed")

            async def close(self):
                self.close_called = True

            def __aiter__(self):
                return self

            async def __anext__(self):
                await self._hang.wait()
                raise StopAsyncIteration

        async def _run():
            fake_ws = _FailHelloWS()
            t = WebSocketRelayTransport(
                "ws://127.0.0.1:9999/relay", "discord", "bot1", reconnect=True
            )
            with patch.object(ws_mod.websockets, "connect", new=AsyncMock(return_value=fake_ws)):
                with pytest.raises(ConnectionError, match="hello write failed"):
                    await t._dial_and_start()

            assert fake_ws.close_called is True
            assert t._ws is None
            assert t._reader is None
            assert t._supervisor is None

        asyncio.run(_run())


# ---------------------------------------------------------------------------
# #14a: Webhook _deliver_github_comment — async subprocess + timeout + hide flags
# ---------------------------------------------------------------------------


class TestWebhookGitHubCommentAsync:
    def _make_webhook_adapter(self):
        from gateway.config import PlatformConfig
        from gateway.platforms.webhook import WebhookAdapter

        return WebhookAdapter(PlatformConfig(enabled=True, extra={}))

    def test_deliver_github_comment_uses_async_subprocess_and_hide_flags(self):
        from hermes_cli._subprocess_compat import windows_hide_flags

        adapter = self._make_webhook_adapter()

        fake_proc = MagicMock()
        fake_proc.returncode = 0
        fake_proc.communicate = AsyncMock(return_value=(b"ok", b""))

        captured = {}

        async def fake_create(*args, **kwargs):
            captured["args"] = args
            captured["kwargs"] = kwargs
            return fake_proc

        async def _run():
            with patch("gateway.platforms.webhook.asyncio.create_subprocess_exec", side_effect=fake_create), \
                 patch("gateway.platforms.webhook.subprocess.run", side_effect=AssertionError("sync subprocess.run forbidden")):
                return await adapter._deliver_github_comment(
                    "LGTM",
                    {"deliver_extra": {"repo": "owner/repo", "pr_number": 42}},
                )

        res = asyncio.run(_run())
        assert res.success is True
        assert captured["args"] == ("gh", "pr", "comment", "42", "--repo", "owner/repo", "--body", "LGTM")
        if windows_hide_flags():
            assert captured["kwargs"].get("creationflags") == windows_hide_flags()

    def test_deliver_github_comment_kills_and_reaps_on_timeout(self):
        adapter = self._make_webhook_adapter()

        fake_proc = MagicMock()
        fake_proc.kill = MagicMock()
        fake_proc.wait = AsyncMock(return_value=-9)

        async def hang_communicate():
            await asyncio.sleep(10)
            return b"", b""

        fake_proc.communicate = hang_communicate

        async def _run():
            async def fast_wait_for(coro, timeout=None):
                coro.close()
                raise asyncio.TimeoutError()

            with patch("gateway.platforms.webhook.asyncio.create_subprocess_exec", new=AsyncMock(return_value=fake_proc)), \
                 patch("gateway.platforms.webhook.asyncio.wait_for", side_effect=fast_wait_for):
                return await adapter._deliver_github_comment(
                    "body",
                    {"deliver_extra": {"repo": "owner/repo", "pr_number": 7}},
                )

        res = asyncio.run(_run())
        assert res.success is False
        assert "timed out" in (res.error or "").lower()
        fake_proc.kill.assert_called_once()
        fake_proc.wait.assert_awaited_once()


# ---------------------------------------------------------------------------
# #14b: WhatsApp Cloud _convert_to_opus — bounded timeout + kill/wait + hide flags
# ---------------------------------------------------------------------------


class TestWhatsAppCloudFfmpegTimeout:
    def _make_cloud_adapter(self):
        from gateway.config import PlatformConfig
        from gateway.platforms.whatsapp_cloud import WhatsAppCloudAdapter

        return WhatsAppCloudAdapter(PlatformConfig(enabled=True, extra={}))

    def test_convert_to_opus_passes_hide_flags_and_bounds_timeout(self, tmp_path):
        from gateway.platforms import whatsapp_cloud as wc
        from hermes_cli._subprocess_compat import windows_hide_flags

        adapter = self._make_cloud_adapter()
        mp3 = tmp_path / "voice.mp3"
        mp3.write_bytes(b"fake-mp3")
        ogg = tmp_path / "voice.ogg"

        fake_proc = MagicMock()
        fake_proc.returncode = 0

        async def fake_comm():
            ogg.write_bytes(b"fake-ogg")
            return None, b""

        fake_proc.communicate = fake_comm
        captured = {}

        async def fake_create(*args, **kwargs):
            captured["args"] = args
            captured["kwargs"] = kwargs
            return fake_proc

        async def _run():
            with patch.object(wc, "_FFMPEG_PATH", "ffmpeg"), \
                 patch("gateway.platforms.whatsapp_cloud.asyncio.create_subprocess_exec", side_effect=fake_create):
                return await adapter._convert_to_opus(str(mp3))

        out = asyncio.run(_run())
        assert out == str(ogg)
        if windows_hide_flags():
            assert captured["kwargs"].get("creationflags") == windows_hide_flags()

    def test_convert_to_opus_kills_reaps_and_cleans_partial_on_timeout(self, tmp_path):
        from gateway.platforms import whatsapp_cloud as wc

        adapter = self._make_cloud_adapter()
        mp3 = tmp_path / "slow.mp3"
        mp3.write_bytes(b"fake-mp3")
        partial_ogg = tmp_path / "slow.ogg"
        partial_ogg.write_bytes(b"partial")

        fake_proc = MagicMock()
        fake_proc.kill = MagicMock()
        fake_proc.wait = AsyncMock(return_value=-9)

        async def hang_comm():
            await asyncio.sleep(10)
            return None, b""

        fake_proc.communicate = hang_comm

        async def _run():
            with patch.object(wc, "_FFMPEG_PATH", "ffmpeg"), \
                 patch.object(wc, "_FFMPEG_OPUS_TIMEOUT_SECONDS", 0.05), \
                 patch("gateway.platforms.whatsapp_cloud.asyncio.create_subprocess_exec", new=AsyncMock(return_value=fake_proc)):
                return await adapter._convert_to_opus(str(mp3))

        out = asyncio.run(_run())
        assert out is None
        fake_proc.kill.assert_called_once()
        fake_proc.wait.assert_awaited_once()
        assert not partial_ogg.exists()
