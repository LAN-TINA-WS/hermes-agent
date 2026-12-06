"""Regression tests for Wave 2 Core Gateway fixes (#210 #1, #4, #5, #14c; #207 A-03)."""

from __future__ import annotations

import asyncio
import json
import re
import signal
import sys
import threading
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from gateway.config import GatewayConfig, Platform, PlatformConfig
from gateway.platforms.base import (
    BasePlatformAdapter,
    MessageEvent,
    MessageType,
    SendResult,
    utf16_len,
)
from gateway.session import SessionSource, SessionStore, build_session_key
from gateway.shutdown_flush import (
    _serialise_value,
    flush_pending_to_file,
    recover_pending_to_db,
)


class _DummyAdapter(BasePlatformAdapter):
    def __init__(self, platform: Platform = Platform.TELEGRAM):
        super().__init__(PlatformConfig(enabled=True, token="test-token"), platform)
        self._busy_text_mode = ""
        self.sent_calls: list[tuple[str, str, str | None, dict | None]] = []
        self.send_results: list[SendResult] = []

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        return True

    async def disconnect(self) -> None:
        pass

    async def send(self, chat_id, content, reply_to=None, metadata=None, **kwargs) -> SendResult:
        self.sent_calls.append((chat_id, content, reply_to, metadata))
        if self.send_results:
            return self.send_results.pop(0)
        return SendResult(success=True, message_id=f"m{len(self.sent_calls)}")

    async def get_chat_info(self, chat_id):
        return {"name": "test", "type": "dm"}


def _make_event(text: str = "hello", chat_id: str = "12345", **kwargs) -> MessageEvent:
    source = SessionSource(
        platform=Platform.TELEGRAM,
        chat_id=chat_id,
        chat_type="dm",
        user_id="user-42",
        user_name="Alice",
    )
    return MessageEvent(text=text, message_type=MessageType.TEXT, source=source, **kwargs)


# ---------------------------------------------------------------------------
# P0 (#210 #1): shutdown_flush real MessageEvent fields + session_id recovery
# ---------------------------------------------------------------------------


class TestShutdownFlushRecovery:
    def test_serialise_real_message_event_preserves_actual_fields(self):
        event = _make_event(
            text="don't lose me",
            message_id="msg-99",
            reply_to_message_id="msg-88",
            media_urls=["/tmp/pic.png"],
            media_types=["image/png"],
            raw_message={"update_id": 777},
        )
        data = _serialise_value(event)
        assert data is not None
        assert data["text"] == "don't lose me"
        assert data["message_id"] == "msg-99"
        assert data["reply_to_message_id"] == "msg-88"
        assert data["media_urls"] == ["/tmp/pic.png"]
        assert data["media_types"] == ["image/png"]
        assert data["raw_message"] == {"update_id": 777}
        assert isinstance(data["source"], dict)
        assert data["source"]["chat_id"] == "12345"
        assert data["source"]["user_id"] == "user-42"
        assert data["platform"] == "telegram"
        assert data["sender_id"] == "user-42"
        assert data["sender_name"] == "Alice"

    def test_flush_with_session_store_resolves_session_id_and_recovers(self, tmp_path, monkeypatch):
        flush_dir = tmp_path / "pending_messages"
        flush_dir.mkdir(parents=True)
        monkeypatch.setattr("gateway.shutdown_flush._get_flush_dir", lambda: flush_dir)

        event = _make_event(text="important pending message", message_id="m-1")
        sk = build_session_key(event.source)

        store = MagicMock()
        store.peek_session_id.return_value = "20261206_170000_real123"

        flushed = flush_pending_to_file({sk: event}, reason="adapter_shutdown", session_store=store)
        assert flushed == 1
        files = list(flush_dir.glob("*.json"))
        assert len(files) == 1
        payload = json.loads(files[0].read_text(encoding="utf-8"))
        assert payload["data"]["session_id"] == "20261206_170000_real123"
        assert payload["data"]["source"]["chat_id"] == "12345"

        mock_db = MagicMock()
        recovered = recover_pending_to_db(session_db=mock_db)
        assert recovered == 1
        mock_db.append_message.assert_called_once()
        kwargs = mock_db.append_message.call_args.kwargs
        assert kwargs["session_id"] == "20261206_170000_real123"
        assert kwargs["role"] == "user"
        assert kwargs["content"] == "important pending message"
        assert list(flush_dir.glob("*.json")) == []

    def test_recover_resolves_missing_session_id_via_session_store(self, tmp_path, monkeypatch):
        flush_dir = tmp_path / "pending_messages"
        flush_dir.mkdir(parents=True)
        monkeypatch.setattr("gateway.shutdown_flush._get_flush_dir", lambda: flush_dir)

        sk = "agent:main:telegram:dm:12345"
        flushed = flush_pending_to_file({sk: "plain runner pending text"}, reason="shutdown")
        assert flushed == 1

        store = MagicMock()
        store.peek_session_id.return_value = "20261206_170001_fromstore"
        mock_db = MagicMock()
        recovered = recover_pending_to_db(session_db=mock_db, session_store=store)
        assert recovered == 1
        assert mock_db.append_message.call_args.kwargs["session_id"] == "20261206_170001_fromstore"
        assert mock_db.append_message.call_args.kwargs["content"] == "plain runner pending text"
        assert list(flush_dir.glob("*.json")) == []

    def test_recover_resolves_missing_session_id_via_db_routing_and_sessions_json(
        self, tmp_path, monkeypatch
    ):
        flush_dir = tmp_path / "pending_messages"
        flush_dir.mkdir(parents=True)
        sessions_dir = tmp_path / "sessions"
        sessions_dir.mkdir(parents=True)
        monkeypatch.setattr("gateway.shutdown_flush._get_flush_dir", lambda: flush_dir)
        monkeypatch.setattr("hermes_constants.get_hermes_home", lambda: tmp_path)

        sk_db = "agent:main:telegram:dm:db-only"
        sk_json = "agent:main:telegram:dm:json-only"
        flush_pending_to_file({sk_db: "from db routing", sk_json: "from sessions.json"})

        (sessions_dir / "sessions.json").write_text(
            json.dumps({sk_json: {"session_id": "20261206_170002_legacyjson"}}),
            encoding="utf-8",
        )
        mock_db = MagicMock()
        mock_db.load_gateway_routing_entries.side_effect = lambda scope="": (
            {sk_db: json.dumps({"session_id": "20261206_170003_dbroute"})}
            if scope == str(sessions_dir.resolve())
            else {}
        )

        recovered = recover_pending_to_db(session_db=mock_db)
        assert recovered == 2
        assert list(flush_dir.glob("*.json")) == []
        seen = {
            call.kwargs["session_id"]: call.kwargs["content"]
            for call in mock_db.append_message.call_args_list
        }
        assert seen == {
            "20261206_170003_dbroute": "from db routing",
            "20261206_170002_legacyjson": "from sessions.json",
        }

    def test_adapter_shutdown_passes_session_store_to_flush(self, tmp_path, monkeypatch):
        flush_dir = tmp_path / "pending_messages"
        flush_dir.mkdir(parents=True)
        monkeypatch.setattr("gateway.shutdown_flush._get_flush_dir", lambda: flush_dir)

        async def _run():
            adapter = _DummyAdapter()
            store = MagicMock()
            store.peek_session_id.return_value = "20261206_170004_adapter"
            adapter.set_session_store(store)
            ev = _make_event(text="queued before shutdown", message_id="m-55")
            sk = build_session_key(ev.source)
            adapter._pending_messages[sk] = ev
            await adapter.cancel_background_tasks()

        asyncio.run(_run())
        files = list(flush_dir.glob("*.json"))
        assert len(files) == 1
        payload = json.loads(files[0].read_text(encoding="utf-8"))
        assert payload["data"]["session_id"] == "20261206_170004_adapter"
        assert payload["data"]["message_id"] == "m-55"


# ---------------------------------------------------------------------------
# P1 (#207 A-03): Windows sample_memory() & Win32 SetConsoleCtrlHandler
# ---------------------------------------------------------------------------


class TestWindowsLifecycleAndMemory:
    @pytest.mark.skipif(sys.platform != "win32", reason="Windows-only check")
    def test_sample_memory_windows_fast_and_populated(self):
        from gateway.lifecycle_ledger import sample_memory

        t0 = time.perf_counter()
        sample = sample_memory()
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert sample.get("rss_kib", 0) > 0
        assert sample.get("mem_total_kib", 0) > 0
        assert sample.get("mem_available_kib", 0) > 0
        assert "swap_used_kib" in sample and sample["swap_used_kib"] >= 0
        # Must not invoke slow psutil.swap_memory() (~225ms on Windows)
        assert elapsed_ms < 100.0, f"sample_memory took {elapsed_ms:.1f}ms"

    @pytest.mark.skipif(sys.platform != "win32", reason="Windows-only check")
    def test_sample_memory_windows_ctypes_fallback_without_psutil(self, monkeypatch):
        import gateway.lifecycle_ledger as ledger

        monkeypatch.setattr(ledger, "_sample_memory_psutil", lambda: {})
        sample = ledger.sample_memory()
        assert sample.get("rss_kib", 0) > 0
        assert sample.get("mem_total_kib", 0) > 0
        assert sample.get("mem_available_kib", 0) > 0
        assert sample.get("swap_used_kib", -1) >= 0

    @pytest.mark.skipif(sys.platform != "win32", reason="Windows-only check")
    def test_win32_console_ctrl_handler_triggers_drain_and_mark_exited(self, tmp_path, monkeypatch):
        import ctypes
        import gateway.run as gateway_run

        registered: list[object] = []
        unregistered: list[object] = []

        class _FakeSetCtrl:
            argtypes = None
            restype = None

            def __call__(self, cb, add):
                if add:
                    registered.append(cb)
                else:
                    unregistered.append(cb)
                return True

        fake_kernel32 = MagicMock()
        fake_kernel32.SetConsoleCtrlHandler = _FakeSetCtrl()

        mark_calls: list[tuple] = []
        monkeypatch.setattr(
            "gateway.lifecycle_ledger.mark_exited",
            lambda code=None, reason="graceful_shutdown", home=None: mark_calls.append((code, reason)),
        )
        monkeypatch.setattr("gateway.status.remove_pid_file", lambda: None)
        monkeypatch.setattr("gateway.status.release_gateway_runtime_lock", lambda: None)
        monkeypatch.setattr(ctypes.windll, "kernel32", fake_kernel32)

        received: list[object] = []

        async def _run():
            loop = asyncio.get_running_loop()
            done_evt = threading.Event()
            cleanup = gateway_run._install_windows_shutdown_handlers(
                loop,
                lambda sig: received.append(sig),
                done_evt,
                is_main_thread=False,
                drain_wait_seconds=0.05,
            )
            assert len(registered) == 1
            cb = registered[0]
            # Simulate OS CTRL_SHUTDOWN_EVENT (6) when drain times out before OS kill
            handled = cb(gateway_run._WIN_CTRL_SHUTDOWN_EVENT)
            assert handled
            await asyncio.sleep(0.02)
            assert received == [signal.SIGTERM]
            assert mark_calls == [(0, "win32_ctrl_shutdown")]
            cleanup()
            assert len(unregistered) == 1

        asyncio.run(_run())

    @pytest.mark.skipif(sys.platform != "win32", reason="Windows-only check")
    def test_win32_ctrl_break_triggers_sigbreak_without_blocking(self, monkeypatch):
        import ctypes
        import gateway.run as gateway_run

        registered: list[object] = []

        class _FakeSetCtrl:
            argtypes = None
            restype = None

            def __call__(self, cb, add):
                if add:
                    registered.append(cb)
                return True

        fake_kernel32 = MagicMock()
        fake_kernel32.SetConsoleCtrlHandler = _FakeSetCtrl()
        monkeypatch.setattr(ctypes.windll, "kernel32", fake_kernel32)

        received: list[object] = []

        async def _run():
            loop = asyncio.get_running_loop()
            done_evt = threading.Event()
            cleanup = gateway_run._install_windows_shutdown_handlers(
                loop,
                lambda sig: received.append(sig),
                done_evt,
                is_main_thread=False,
                drain_wait_seconds=2.0,
            )
            cb = registered[0]
            t0 = time.perf_counter()
            assert cb(gateway_run._WIN_CTRL_BREAK_EVENT)
            assert (time.perf_counter() - t0) < 0.5
            await asyncio.sleep(0.02)
            assert received == [getattr(signal, "SIGBREAK", signal.SIGTERM)]
            cleanup()

        asyncio.run(_run())


# ---------------------------------------------------------------------------
# P1 (#210 #4): command_guard cancellation + concurrent command serialization
# ---------------------------------------------------------------------------


class TestCommandGuardCancellationAndOverlap:
    def test_cancelled_error_releases_command_guard_and_avoids_deadlock(self):
        async def _run():
            adapter = _DummyAdapter()
            sk = build_session_key(_make_event().source)
            old_task_entered = asyncio.Event()

            async def _slow_agent(_ev):
                old_task_entered.set()
                await asyncio.sleep(10)
                return "never"

            # 1) Start an active background session task
            adapter._message_handler = _slow_agent
            await adapter.handle_message(_make_event("initial"))
            await asyncio.wait_for(old_task_entered.wait(), timeout=2.0)

            # Queue a follow-up message to verify it is NOT drained on cancel
            adapter._pending_messages[sk] = _make_event("queued-during-run")

            # 2) Dispatch /stop and cancel it while inside cancel_session_processing
            cancel_entered = asyncio.Event()
            orig_cancel = adapter.cancel_session_processing

            async def _stalled_cancel(session_key, **kwargs):
                await orig_cancel(session_key, **kwargs)
                cancel_entered.set()
                await asyncio.sleep(10)

            adapter.cancel_session_processing = _stalled_cancel  # type: ignore[method-assign]
            adapter._message_handler = AsyncMock(return_value="Stopping...")

            stop_task = asyncio.create_task(
                adapter._dispatch_active_session_command(_make_event("/stop"), sk, "stop")
            )
            await asyncio.wait_for(cancel_entered.wait(), timeout=2.0)
            # _session_tasks[sk] has already been popped by cancel_session_processing
            assert sk not in adapter._session_tasks
            assert sk in adapter._active_sessions

            stop_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await stop_task

            # Guard MUST be released (no permanent deadlock!) and pending NOT drained
            assert sk not in adapter._active_sessions
            assert sk in adapter._pending_messages

            # A subsequent user message must dispatch normally without deadlocking
            adapter.cancel_session_processing = orig_cancel  # type: ignore[method-assign]
            processed: list[str] = []

            async def _next_handler(ev):
                processed.append(ev.text)
                return "ok"

            adapter._message_handler = _next_handler
            adapter._pending_messages.clear()
            await adapter.handle_message(_make_event("after-cancel"))
            for _ in range(100):
                if "after-cancel" in processed and sk not in adapter._active_sessions:
                    break
                await asyncio.sleep(0.01)
            assert processed == ["after-cancel"]
            await adapter.cancel_background_tasks()

        asyncio.run(_run())

    def test_overlapping_session_commands_serialize_without_clobbering_guard(self):
        async def _run():
            adapter = _DummyAdapter()
            sk = build_session_key(_make_event().source)
            adapter._active_sessions[sk] = asyncio.Event()

            first_entered = asyncio.Event()
            release_first = asyncio.Event()
            order: list[str] = []
            guards_seen: list[asyncio.Event | None] = []

            async def _handler(ev):
                cmd = ev.get_command()
                order.append(f"start:{cmd}")
                guards_seen.append(adapter._active_sessions.get(sk))
                if cmd == "stop":
                    first_entered.set()
                    await release_first.wait()
                order.append(f"end:{cmd}")
                return f"done:{cmd}"

            adapter._message_handler = _handler
            adapter._pending_messages[sk] = _make_event("follow-up")

            t1 = asyncio.create_task(adapter.handle_message(_make_event("/stop")))
            await asyncio.wait_for(first_entered.wait(), timeout=2.0)
            guard1 = adapter._active_sessions.get(sk)
            assert guard1 is not None

            # Launch overlapping /new while /stop is still running
            t2 = asyncio.create_task(adapter.handle_message(_make_event("/new")))
            await asyncio.sleep(0.02)

            # /new must wait for /stop and MUST NOT clobber /stop's command_guard
            assert adapter._active_sessions.get(sk) is guard1
            assert order == ["start:stop"]

            release_first.set()
            await asyncio.gather(t1, t2)

            # Strict sequential order: /stop finished completely before /new began
            assert order[:4] == ["start:stop", "end:stop", "start:new", "end:new"]
            assert guards_seen[0] is not guards_seen[1]

            # Wait for pending follow-up to drain after /new
            for _ in range(100):
                if sk not in adapter._active_sessions and sk not in adapter._pending_messages:
                    break
                await asyncio.sleep(0.01)
            assert sk not in adapter._active_sessions
            await adapter.cancel_background_tasks()

        asyncio.run(_run())


# ---------------------------------------------------------------------------
# P1 (#210 #5): truncate_message overflow + indentation + retry fallback
# ---------------------------------------------------------------------------


class TestTruncateMessageAndRetryFallback:
    def test_final_code_block_chunk_never_exceeds_limit_raw_or_markdownv2(self):
        from plugins.platforms.telegram.adapter import _separate_chunk_indicator_from_fence

        # Repro boundary where old code produced 4098 raw / 4100 MarkdownV2 (> 4096)
        for max_len in (200, 4096):
            for total_chunks_hint in (2, 11):
                line = "x" * 79 + "\n"
                content = "```python\n" + (line * ((max_len * total_chunks_hint) // 80 + 3))
                chunks = BasePlatformAdapter.truncate_message(content, max_len, len_fn=utf16_len)
                assert len(chunks) >= 2
                for idx, chunk in enumerate(chunks):
                    assert utf16_len(chunk) <= max_len, (
                        f"raw chunk {idx + 1}/{len(chunks)} overflowed {max_len}: {utf16_len(chunk)}"
                    )
                    mdv2 = _separate_chunk_indicator_from_fence(
                        re.sub(r" \((\d+)/(\d+)\)$", r" \\(\1/\2\\)", chunk)
                    )
                    assert utf16_len(mdv2) <= max_len, (
                        f"MarkdownV2 chunk {idx + 1}/{len(chunks)} overflowed {max_len}: {utf16_len(mdv2)}"
                    )

        # Exact edge-case sweep around the old final-chunk threshold
        for pad in range(0, 40):
            content = "```python\n" + ("a" * 4080) + "\n" + ("b" * (4060 + pad))
            chunks = BasePlatformAdapter.truncate_message(content, 4096, len_fn=utf16_len)
            for chunk in chunks:
                mdv2 = _separate_chunk_indicator_from_fence(
                    re.sub(r" \((\d+)/(\d+)\)$", r" \\(\1/\2\\)", chunk)
                )
                assert utf16_len(chunk) <= 4096
                assert utf16_len(mdv2) <= 4096

    def test_code_block_continuation_preserves_leading_indentation(self):
        indented_lines = [
            "def compute(items):",
            "    total = 0",
            "    for item in items:",
            "        if item > 0:",
            "            total += item",
            "    return total",
        ]
        body = "\n".join(indented_lines * 8)
        content = f"```python\n{body}\n```"
        chunks = BasePlatformAdapter.truncate_message(content, max_length=120)
        assert len(chunks) >= 3

        # Reassemble all code lines (stripping fences and (i/n) indicators)
        reassembled_lines: list[str] = []
        for chunk in chunks:
            cleaned = re.sub(r" \(\d+/\d+\)$", "", chunk)
            lines = cleaned.split("\n")
            assert lines[0] == "```python"
            assert lines[-1] == "```"
            reassembled_lines.extend(lines[1:-1])

        assert reassembled_lines == indented_lines * 8

    def test_send_with_retry_fallback_preserves_full_long_content_without_3500_truncation(self):
        async def _run():
            adapter = _DummyAdapter()
            long_tail = "TAIL_MARKER_AT_END_OF_9000_CHAR_RESPONSE"
            long_content = ("A" * 4500) + "\n" + ("B" * 4500) + "\n" + long_tail
            adapter.send_results = [
                SendResult(success=False, error="Bad Request: can't parse entities"),
            ]
            res = await adapter._send_with_retry("chat-1", long_content, reply_to="r-1")
            assert res.success
            # Initial failed attempt + multiple plain-text chunks
            assert len(adapter.sent_calls) >= 4
            fallback_calls = adapter.sent_calls[1:]
            combined = "\n".join(c[1] for c in fallback_calls)
            assert "plain text" in fallback_calls[0][1].lower()
            assert long_tail in combined
            assert all((c[3] or {}).get("plain_text") is True for c in fallback_calls)
            assert fallback_calls[0][2] == "r-1"
            assert all(c[2] is None for c in fallback_calls[1:])

        asyncio.run(_run())

    def test_telegram_plain_text_metadata_skips_markdownv2(self):
        from plugins.platforms.telegram.adapter import TelegramAdapter

        async def _run():
            adapter = TelegramAdapter.__new__(TelegramAdapter)
            adapter.platform = Platform.TELEGRAM
            adapter._reply_to_mode = "first"
            adapter._bot = MagicMock()
            sent_msg = MagicMock()
            sent_msg.message_id = 42
            adapter._bot.send_message = AsyncMock(return_value=sent_msg)
            adapter._should_attempt_rich = MagicMock(return_value=True)
            adapter.format_message = MagicMock(side_effect=AssertionError("format_message should be skipped"))
            adapter._metadata_thread_id = lambda _m: None
            adapter._message_thread_id_for_send = lambda _t: None
            adapter._metadata_reply_to_message_id = lambda _m: None
            adapter._is_private_dm_topic_send = lambda *a, **k: False
            adapter._should_thread_reply = lambda *a, **k: False
            adapter._thread_kwargs_for_send = lambda *a, **k: {}
            adapter._link_preview_kwargs = lambda: {}
            adapter._notification_kwargs = lambda _m: {}
            adapter.send_typing = AsyncMock()

            res = await adapter.send("12345", "raw _unclosed *md*", metadata={"plain_text": True})
            assert res.success
            adapter._should_attempt_rich.assert_not_called()
            adapter._bot.send_message.assert_awaited_once()
            call_kw = adapter._bot.send_message.call_args.kwargs
            assert call_kw["parse_mode"] is None
            assert call_kw["text"] == "raw _unclosed *md*"

        asyncio.run(_run())


# ---------------------------------------------------------------------------
# P2 (#210 #14c): gateway/run.py quick_commands exec orphan kill & decode
# ---------------------------------------------------------------------------


class TestQuickCommandExecHardening:
    def _make_runner_with_qcmd(self, cmd_str: str):
        from gateway.run import GatewayRunner

        runner = object.__new__(GatewayRunner)
        runner.config = GatewayConfig(
            platforms={Platform.TELEGRAM: PlatformConfig(enabled=True, token="***")}
        )
        runner.config.quick_commands = {"qtest": {"type": "exec", "command": cmd_str}}
        runner.adapters = {Platform.TELEGRAM: _DummyAdapter()}
        runner._running_agents = {}
        runner._running_agents_ts = {}
        runner._session_run_generation = {}
        runner._pending_messages = {}
        runner._pending_approvals = {}
        runner._voice_mode = {}
        runner._background_tasks = set()
        runner._draining = False
        runner._is_user_authorized = lambda _source: True
        runner._check_slash_access = lambda _src, _cmd: None
        runner.hooks = MagicMock()
        runner.hooks.emit = AsyncMock()
        runner.session_store = MagicMock()
        runner.delivery_router = MagicMock()
        return runner

    def test_quick_command_timeout_kills_orphan_process(self):
        async def _run():
            runner = self._make_runner_with_qcmd("sleep 99")
            fake_proc = MagicMock()
            fake_proc.returncode = None
            fake_proc.communicate = AsyncMock(side_effect=asyncio.TimeoutError)
            fake_proc.kill = MagicMock()
            fake_proc.wait = AsyncMock(return_value=-9)

            with patch("asyncio.create_subprocess_shell", new=AsyncMock(return_value=fake_proc)) as mock_spawn:
                ev = _make_event("/qtest")
                out = await runner._handle_message(ev)

            assert out == "Quick command timed out (30s)."
            fake_proc.kill.assert_called_once()
            fake_proc.wait.assert_awaited_once()
            if sys.platform == "win32":
                assert "creationflags" in mock_spawn.call_args.kwargs

        asyncio.run(_run())

    def test_quick_command_non_utf8_bytes_decoded_with_replace(self):
        async def _run():
            runner = self._make_runner_with_qcmd("echo gbk")
            # GBK/CP936 bytes (not valid UTF-8)
            gbk_bytes = "中文输出".encode("gbk")
            fake_proc = MagicMock()
            fake_proc.returncode = 0
            fake_proc.communicate = AsyncMock(return_value=(gbk_bytes, b""))

            with patch("asyncio.create_subprocess_shell", new=AsyncMock(return_value=fake_proc)):
                ev = _make_event("/qtest")
                out = await runner._handle_message(ev)

            assert out and "Quick command error" not in out
            assert "\ufffd" in out

        asyncio.run(_run())
