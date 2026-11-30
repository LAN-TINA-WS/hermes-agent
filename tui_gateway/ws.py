"""WebSocket transport for the tui_gateway JSON-RPC server.

Reuses :func:`tui_gateway.server.dispatch` verbatim so every RPC method, every
slash command, every approval/clarify/sudo flow, and every agent event flows
through the same handlers whether the client is Ink over stdio or an iOS /
web client over WebSocket.

Wire protocol
-------------
Identical to stdio: newline-delimited JSON-RPC in both directions. The server
emits a ``gateway.ready`` event immediately after connection accept, then
echoes responses/events for inbound requests. No framing differences.

Mounting
--------
    from fastapi import WebSocket
    from tui_gateway.ws import handle_ws

    @app.websocket("/api/ws")
    async def ws(ws: WebSocket):
        await handle_ws(ws)
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import ipaddress
import json
import logging
import socket
import threading
from typing import Any

from tui_gateway import server

_log = logging.getLogger(__name__)

# Max seconds a pool-dispatched handler will block waiting for the event loop
# to flush a WS frame before we mark the transport dead. Protects handler
# threads from a wedged socket.
_WS_WRITE_TIMEOUT_S = 10.0
# Per-frame socket write timeout inside _safe_send_many so a half-open / stalled
# remote TCP peer cannot wedge _send_lock forever.
_WS_SEND_TIMEOUT_S = 10.0
# Loopback peers (local Desktop WebSocket on 127.0.0.1 / ::1 / localhost) use a
# much wider per-frame send timeout so routine 10-60s Windows GIL stalls never
# kill a healthy local connection mid-turn.
_WS_LOOPBACK_SEND_TIMEOUT_S = 120.0
# Max in-flight send tasks allowed to queue behind _send_lock before we drop and
# close a severely backpressured connection instead of leaking unbounded tasks.
_WS_MAX_PENDING_SEND_TASKS = 64
# Upper bound on a single coalesced text/chunk payload so a firehose still
# flushes in bounded WebSocket frames.
_MAX_COALESCED_TEXT_CHARS = 65536
_WS_LOG_PAYLOAD_PREVIEW = 240

# Per-token streaming frames are coalesced: buffered, merged by adjacent key,
# and flushed as a batch on a short timer instead of waking the event loop once
# per token. A model reply emits hundreds of these in a burst, and each one is
# a loop wakeup competing with the agent turn for the GIL — coalescing cuts
# that churn (CF-2) and collapsing adjacent payloads avoids emitting N tiny
# JSON frames under TCP_NODELAY=1. Keep this set to genuinely high-frequency,
# display-only events — anything a client must see promptly
# (tool/approval/status/completion frames) is non-streaming and flushes the
# buffer ahead of itself, so ordering is preserved.
_TEXT_DELTA_EVENT_TYPES = frozenset({
    "message.delta",
    "reasoning.delta",
    "thinking.delta",
})
_STREAMING_EVENT_TYPES = _TEXT_DELTA_EVENT_TYPES | frozenset({
    "agent.terminal.output",
})
# Max time a streamed token waits in the buffer before flush (~30 fps). Short
# enough to stay imperceptible to the live token cadence.
_TOKEN_COALESCE_S = 0.033

# Keep starlette optional at import time; handle_ws uses the real class when
# it's available and falls back to a generic Exception sentinel otherwise.
try:
    from starlette.websockets import WebSocketDisconnect as _WebSocketDisconnect
except ImportError:  # pragma: no cover - starlette is a required install path
    _WebSocketDisconnect = Exception  # type: ignore[assignment]


class WSTransport:
    """Per-connection WS transport.

    ``write`` is safe to call from any thread *other than* the event loop
    thread that owns the socket. Pool workers (the only real caller) run in
    their own threads, so marshalling onto the loop via
    :func:`asyncio.run_coroutine_threadsafe` + ``future.result()`` is correct
    and deadlock-free there.

    When called from the loop thread itself (e.g. by ``handle_ws`` for an
    inline response) the same call would deadlock: we'd schedule work onto
    the loop we're currently blocking. We detect that case and fire-and-
    forget instead. Callers that need to know when the bytes are on the wire
    should use :meth:`write_async` from the loop thread.
    """

    def __init__(
        self,
        ws: Any,
        loop: asyncio.AbstractEventLoop,
        *,
        peer: str = "unknown",
    ) -> None:
        self._ws = ws
        self._loop = loop
        self._peer = peer
        self._closed = False
        # Token-coalescing buffer (CF-2). Streamed token frames land here as
        # shallow-copied dicts so adjacent deltas can be merged into a single
        # JSON frame before serialization; non-streaming frames drain and
        # flush ahead of themselves. The lock guards the buffer, armed flag,
        # and pending send-task counter against worker threads.
        self._token_lock = threading.Lock()
        self._pending_tokens: list[dict | str] = []
        self._token_flush_handle: asyncio.TimerHandle | None = None
        self._token_flush_armed = False
        self._pending_send_tasks = 0
        # Buffer mutation is protected by the thread lock above; actual socket
        # writes need an async boundary because several batches can be queued on
        # the owning loop while it recovers from a stall.
        self._send_lock = asyncio.Lock()

    @staticmethod
    def _is_streaming_frame(obj: dict) -> bool:
        """True for high-frequency per-token / terminal-chunk frames eligible for coalescing."""
        params = obj.get("params") if isinstance(obj, dict) else None
        if not isinstance(params, dict):
            return False
        return params.get("type") in _STREAMING_EVENT_TYPES

    @staticmethod
    def _copy_streaming_frame(obj: dict) -> dict:
        """Shallow-copy a streaming frame so in-place payload merging never mutates caller dicts."""
        params = obj.get("params")
        payload = params.get("payload") if isinstance(params, dict) else None
        copied_params = dict(params) if isinstance(params, dict) else {}
        if isinstance(payload, dict):
            copied_params["payload"] = dict(payload)
        copied = dict(obj)
        copied["params"] = copied_params
        return copied

    @staticmethod
    def _try_merge_streaming(prev: dict, incoming: dict) -> bool:
        """Merge ``incoming`` into ``prev`` in place if they are adjacent compatible stream frames."""
        if (
            prev.get("jsonrpc") != incoming.get("jsonrpc")
            or prev.get("method") != incoming.get("method")
            or prev.keys() != incoming.keys()
        ):
            return False
        prev_params = prev.get("params")
        inc_params = incoming.get("params")
        if not isinstance(prev_params, dict) or not isinstance(inc_params, dict):
            return False
        event_type = prev_params.get("type")
        if event_type != inc_params.get("type"):
            return False
        if prev_params.get("session_id") != inc_params.get("session_id"):
            return False
        # Require any non-payload param keys (if any) to match identically.
        if prev_params.keys() != inc_params.keys():
            return False
        for k in prev_params:
            if k != "payload" and prev_params[k] != inc_params[k]:
                return False

        prev_payload = prev_params.get("payload")
        inc_payload = inc_params.get("payload")
        if not isinstance(prev_payload, dict) or not isinstance(inc_payload, dict):
            return False

        if event_type in _TEXT_DELTA_EVENT_TYPES:
            prev_text = prev_payload.get("text")
            inc_text = inc_payload.get("text")
            if not isinstance(prev_text, str) or not isinstance(inc_text, str):
                return False
            if len(prev_text) + len(inc_text) > _MAX_COALESCED_TEXT_CHARS:
                return False
            if prev_payload.keys() != inc_payload.keys():
                return False
            # Ensure all non-text metadata keys match (e.g. `verbose` on
            # reasoning.delta). If both frames carry a string `rendered`
            # stream chunk, concatenate that too.
            has_rendered = "rendered" in prev_payload
            for k in prev_payload:
                if k == "text":
                    continue
                if k == "rendered" and isinstance(prev_payload[k], str) and isinstance(inc_payload[k], str):
                    continue
                if prev_payload[k] != inc_payload[k]:
                    return False
            prev_payload["text"] = prev_text + inc_text
            if has_rendered and isinstance(prev_payload.get("rendered"), str) and isinstance(inc_payload.get("rendered"), str):
                prev_payload["rendered"] = prev_payload["rendered"] + inc_payload["rendered"]
            return True

        if event_type == "agent.terminal.output":
            proc_id = prev_payload.get("process_id")
            if not proc_id or proc_id != inc_payload.get("process_id"):
                return False
            prev_chunk = prev_payload.get("chunk")
            inc_chunk = inc_payload.get("chunk")
            if not isinstance(prev_chunk, str) or not isinstance(inc_chunk, str):
                return False
            if len(prev_chunk) + len(inc_chunk) > _MAX_COALESCED_TEXT_CHARS:
                return False
            if prev_payload.keys() != inc_payload.keys():
                return False
            for k in prev_payload:
                if k not in ("chunk", "process_id") and prev_payload[k] != inc_payload[k]:
                    return False
            prev_payload["chunk"] = prev_chunk + inc_chunk
            return True

        return False

    @staticmethod
    def _serialize_pending(items: list[dict | str]) -> list[str]:
        return [
            item if isinstance(item, str) else json.dumps(item, ensure_ascii=False)
            for item in items
        ]

    def _buffer_streaming_locked(self, obj: dict) -> None:
        if self._pending_tokens and isinstance(self._pending_tokens[-1], dict):
            if self._try_merge_streaming(self._pending_tokens[-1], obj):
                return
        self._pending_tokens.append(self._copy_streaming_frame(obj))

    def _abort_backpressured_locked(self, *, on_loop: bool) -> None:
        """Close a severely stalled connection instead of piling up unbounded send tasks."""
        self._closed = True
        self._token_flush_armed = False
        self._pending_tokens.clear()
        _log.warning(
            "ws send backpressure limit exceeded (%d pending tasks) peer=%s — closing stalled transport",
            self._pending_send_tasks,
            self._peer,
        )
        if on_loop:
            handle = self._token_flush_handle
            if handle is not None:
                handle.cancel()
                self._token_flush_handle = None
            try:
                self._loop.create_task(self._close_ws_best_effort())
            except RuntimeError:
                pass
        else:
            try:
                self._loop.call_soon_threadsafe(self._schedule_close_ws)
            except RuntimeError:
                pass

    def _schedule_close_ws(self) -> None:
        handle = self._token_flush_handle
        if handle is not None:
            handle.cancel()
            self._token_flush_handle = None
        try:
            self._loop.create_task(self._close_ws_best_effort())
        except RuntimeError:
            pass

    async def _close_ws_best_effort(self) -> None:
        close_fn = getattr(self._ws, "close", None)
        if not callable(close_fn):
            return
        try:
            await asyncio.wait_for(close_fn(), timeout=2.0)
        except Exception:
            pass

    async def _run_tracked_send_many(self, lines: list[str]) -> None:
        try:
            await self._safe_send_many(lines)
        finally:
            with self._token_lock:
                if self._pending_send_tasks > 0:
                    self._pending_send_tasks -= 1

    def write(self, obj: dict) -> bool:
        if self._closed:
            return False

        try:
            on_loop = asyncio.get_running_loop() is self._loop
        except RuntimeError:
            on_loop = False

        # Coalesce streamed token / terminal frames: merge adjacent compatible
        # payloads and arm a short flush timer instead of waking the loop per
        # token. Cheap and non-blocking — the worker returns immediately.
        # Ordering is preserved because every non-streaming frame (below)
        # drains the buffer ahead of itself.
        if self._is_streaming_frame(obj):
            with self._token_lock:
                if self._closed:
                    return False
                if self._pending_send_tasks >= _WS_MAX_PENDING_SEND_TASKS:
                    self._abort_backpressured_locked(on_loop=on_loop)
                    return False
                self._buffer_streaming_locked(obj)
                if not self._token_flush_armed:
                    self._token_flush_armed = True
                    # call_soon_threadsafe arms the call_later timer on the loop
                    # thread and is safe to call from a worker or the loop.
                    try:
                        self._loop.call_soon_threadsafe(self._arm_token_flush)
                    except RuntimeError:
                        # Event loop is closed during shutdown: latch _closed
                        # and drop buffered tokens instead of crashing worker
                        # callbacks.
                        self._token_flush_armed = False
                        self._pending_tokens.clear()
                        self._closed = True
                        return False
            return not self._closed

        line = json.dumps(obj, ensure_ascii=False)

        # Non-streaming frame (RPC response, control frame, non-token event):
        # append it behind any buffered tokens and flush the whole batch NOW so
        # it can never overtake the tokens that preceded it. The send is
        # scheduled INSIDE the lock so the on-the-wire order matches the buffer
        # order even if the coalesce timer fires on the loop at the same moment.
        from agent.async_utils import safe_schedule_threadsafe
        with self._token_lock:
            if self._closed:
                return False
            if self._pending_send_tasks >= _WS_MAX_PENDING_SEND_TASKS:
                self._abort_backpressured_locked(on_loop=on_loop)
                return False
            batch = self._serialize_pending(self._pending_tokens)
            self._pending_tokens = []
            batch.append(line)
            self._pending_send_tasks += 1
            if on_loop:
                # Fire-and-forget — don't block the loop waiting on itself.
                try:
                    self._loop.create_task(self._run_tracked_send_many(batch))
                except RuntimeError:
                    self._pending_send_tasks -= 1
                    self._closed = True
                    return False
                return True
            fut = safe_schedule_threadsafe(
                self._run_tracked_send_many(batch), self._loop
            )
            if fut is None:
                self._pending_send_tasks -= 1
                self._closed = True
                return False

        try:
            fut.result(timeout=_WS_WRITE_TIMEOUT_S)
            return not self._closed
        except concurrent.futures.TimeoutError:  # builtin TimeoutError on 3.11+
            # The event loop is stalled (GIL-heavy agent turn, delegation
            # running N children), NOT the socket dead. The send coroutine is
            # already scheduled and will flush once the loop breathes — latching
            # _closed here permanently silenced live windows after one slow
            # write (the "subagent window shows zero streaming" bug). Unblock
            # the worker thread and keep the transport alive; _safe_send_many
            # latches on a real socket error or per-send timeout when the frame
            # actually fails.
            _log.warning(
                "ws write slow (loop stalled >%ss) peer=%s — frame left in flight",
                _WS_WRITE_TIMEOUT_S, self._peer,
            )
            return not self._closed
        except Exception as exc:
            self._closed = True
            _log.warning(
                "ws write failed peer=%s error_type=%s error=%s",
                self._peer, type(exc).__name__, exc,
            )
            return False

    def _arm_token_flush(self) -> None:
        """Arm the coalesce timer. Runs on the loop thread (call_soon_threadsafe)."""
        if self._closed:
            return
        self._token_flush_handle = self._loop.call_later(
            _TOKEN_COALESCE_S, self._flush_tokens
        )

    def _flush_tokens(self) -> None:
        """Send buffered tokens as one batch. Runs on the loop thread (timer).

        The send is scheduled under the lock so its wire order is fixed relative
        to a concurrent non-streaming flush in :meth:`write`.
        """
        with self._token_lock:
            self._token_flush_handle = None
            self._token_flush_armed = False
            if not self._pending_tokens or self._closed:
                self._pending_tokens = []
                return
            if self._pending_send_tasks >= _WS_MAX_PENDING_SEND_TASKS:
                self._abort_backpressured_locked(on_loop=True)
                return
            batch = self._serialize_pending(self._pending_tokens)
            self._pending_tokens = []
            self._pending_send_tasks += 1
            try:
                self._loop.create_task(self._run_tracked_send_many(batch))
            except RuntimeError:
                self._pending_send_tasks -= 1
                self._closed = True

    async def write_async(self, obj: dict) -> bool:
        """Send from the owning event loop. Awaits until the frame is on the wire."""
        if self._closed:
            return False
        # Flush any buffered streamed tokens ahead of this frame (RPC response /
        # control frame) as ONE serialized batch. Sending them in two lock
        # acquisitions would let a later batch slip between the pending tokens
        # and the frame that drained them.
        with self._token_lock:
            if self._closed:
                return False
            if self._pending_send_tasks >= _WS_MAX_PENDING_SEND_TASKS:
                self._abort_backpressured_locked(on_loop=True)
                return False
            batch = self._serialize_pending(self._pending_tokens)
            self._pending_tokens = []
            batch.append(json.dumps(obj, ensure_ascii=False))
        await self._safe_send_many(batch)
        return not self._closed

    def _effective_send_timeout(self) -> float:
        return (
            _WS_LOOPBACK_SEND_TIMEOUT_S
            if _is_loopback_peer(self._peer)
            else _WS_SEND_TIMEOUT_S
        )

    async def _safe_send_many(self, lines: list[str]) -> None:
        """Send one indivisible batch of pre-serialized frames in wire order."""
        send_timeout = self._effective_send_timeout()
        async with self._send_lock:
            if self._closed:
                return
            try:
                for line in lines:
                    if self._closed:
                        return
                    await asyncio.wait_for(
                        self._ws.send_text(line),
                        timeout=send_timeout,
                    )
            except asyncio.TimeoutError:
                self._closed = True
                _log.warning(
                    "ws send timed out after %.1fs peer=%s — closing stalled transport",
                    send_timeout,
                    self._peer,
                )
                await self._close_ws_best_effort()
            except Exception as exc:
                # Latch while still holding the writer lock so queued batches
                # observe the failure before they get a chance to touch the
                # socket.
                self._closed = True
                _log.warning(
                    "ws send failed peer=%s error_type=%s error=%s",
                    self._peer, type(exc).__name__, exc,
                )

    def close(self) -> None:
        self._closed = True
        with self._token_lock:
            self._pending_tokens.clear()
            self._token_flush_armed = False
        # Cancel any pending coalesce flush. close() runs on the loop thread
        # (the handle_ws finally), so touching the TimerHandle here is safe.
        handle = self._token_flush_handle
        if handle is not None:
            handle.cancel()
            self._token_flush_handle = None


def _is_loopback_peer(peer: str | None) -> bool:
    """Return True when ``peer`` (``host:port`` or bare host) is a loopback address."""
    raw = str(peer or "").strip().lower()
    if not raw or raw == "unknown":
        return False
    host = raw
    if raw.startswith("["):
        end = raw.find("]")
        if end > 1:
            host = raw[1:end]
    elif raw.count(":") == 1:
        host = raw.rsplit(":", 1)[0]
    elif raw.count(":") > 1:
        try:
            ipaddress.ip_address(raw)
            host = raw
        except ValueError:
            cand, _, port_part = raw.rpartition(":")
            if port_part.isdigit():
                host = cand
    if "%" in host:
        host = host.split("%", 1)[0]
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        addr = ipaddress.ip_address(host)
        if getattr(addr, "ipv4_mapped", None) is not None:
            addr = addr.ipv4_mapped
        return bool(addr.is_loopback)
    except ValueError:
        return False


def _ws_peer_label(ws: Any) -> str:
    """Return ``host:port`` when available, else a stable placeholder."""
    client = getattr(ws, "client", None)
    if client is None:
        return "unknown"
    host = getattr(client, "host", None) or "unknown"
    port = getattr(client, "port", None)
    return f"{host}:{port}" if port is not None else host


def _disable_nagle(ws: Any) -> None:
    """Disable Nagle so streamed JSON-RPC frames go out individually.

    Without it the kernel coalesces the small per-token frames, so a burst after
    the model's think-pause lands on the client in one tick and no client-side
    smoothing can recover the cadence. GUI/WS only; chat platforms don't hit
    this path. Best-effort — skip silently if the socket isn't reachable.
    """
    try:
        scope = getattr(ws, "scope", None) or {}
        transport = (scope.get("extensions") or {}).get("transport") or getattr(ws, "transport", None)
        sock = transport.get_extra_info("socket") if transport is not None else None
        if sock is not None:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    except Exception as exc:  # pragma: no cover - best-effort tuning
        _log.debug("ws TCP_NODELAY skip: %s", exc)


async def handle_ws(ws: Any) -> None:
    """Run one WebSocket session. Wire-compatible with ``tui_gateway.entry``."""
    peer = _ws_peer_label(ws)
    transport: WSTransport | None = None
    messages = 0
    parse_errors = 0
    dispatch_crashes = 0
    send_failures = 0
    disconnect_reason = "not_connected"

    try:
        await ws.accept()
        disconnect_reason = "connected"
        # Push small streamed frames out immediately instead of letting Nagle
        # batch them — keeps the live token cadence intact for GUI clients.
        _disable_nagle(ws)
        _log.info("ws accepted peer=%s", peer)

        transport = WSTransport(ws, asyncio.get_running_loop(), peer=peer)

        # resolve_skin() reads config + initializes the skin engine —
        # synchronous I/O + CPU work that should not block the event loop
        # during the cold-start window. Run it in the thread pool so the
        # WS read loop stays free to drain the frontend's initial RPC
        # burst (setup.status, session.list, ...) without a stall
        # (#60800). The skin payload is small (a dict of strings/arrays),
        # so the to_thread overhead is negligible.
        skin_payload = await asyncio.to_thread(server.resolve_skin)
        ready_ok = await transport.write_async(
            {
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "gateway.ready",
                    # change_events: this backend broadcasts pet.changed /
                    # cron.changed / sessions.changed, so clients can demote
                    # their legacy polls to slow backstops.
                    "payload": {"skin": skin_payload, "change_events": True},
                },
            }
        )
        if ready_ok:
            # Live-apply skins Hermes activates mid-conversation.
            server._ensure_skin_watcher()
            # Track this peer for session-less global broadcasts (skin.changed
            # from the background watcher) — write_json can't route those.
            server.register_live_transport(transport)
        if not ready_ok:
            disconnect_reason = "ready_send_failed"
            send_failures += 1
            _log.error("ws ready frame send failed peer=%s", peer)
            return

        while True:
            try:
                raw = await ws.receive_text()
            except _WebSocketDisconnect as exc:
                disconnect_reason = (
                    "client_disconnect("
                    f"code={getattr(exc, 'code', None)},"
                    f"reason={getattr(exc, 'reason', None)})"
                )
                break
            except Exception:
                disconnect_reason = "receive_failed"
                _log.exception("ws receive failed peer=%s", peer)
                break

            line = raw.strip()
            if not line:
                continue
            messages += 1

            try:
                req = json.loads(line)
            except json.JSONDecodeError as exc:
                parse_errors += 1
                _log.warning(
                    "ws parse error peer=%s index=%d error=%s payload=%r",
                    peer,
                    messages,
                    exc,
                    line[:_WS_LOG_PAYLOAD_PREVIEW],
                )
                ok = await transport.write_async(
                    {
                        "jsonrpc": "2.0",
                        "error": {"code": -32700, "message": "parse error"},
                        "id": None,
                    }
                )
                if not ok:
                    disconnect_reason = "send_failed_after_parse_error"
                    send_failures += 1
                    _log.warning("ws parse-error reply send failed peer=%s", peer)
                    break
                continue

            # dispatch() may schedule long handlers on the pool; it returns
            # None in that case and the worker writes the response itself via
            # the transport we pass in (a separate thread, so transport.write
            # is the safe path there). For inline handlers it returns the
            # response dict, which we write here from the loop.
            req_id = req.get("id") if isinstance(req, dict) else None
            req_method = req.get("method") if isinstance(req, dict) else None
            try:
                resp = await asyncio.to_thread(server.dispatch, req, transport)
            except Exception:
                dispatch_crashes += 1
                _log.exception(
                    "ws dispatch crash peer=%s id=%s method=%s",
                    peer,
                    req_id,
                    req_method,
                )
                ok = await transport.write_async(
                    {
                        "jsonrpc": "2.0",
                        "error": {"code": -32603, "message": "internal error"},
                        "id": req_id if req_id is not None else None,
                    }
                )
                if not ok:
                    disconnect_reason = "send_failed_after_dispatch_crash"
                    send_failures += 1
                    _log.warning(
                        "ws dispatch-crash reply send failed peer=%s id=%s method=%s",
                        peer,
                        req_id,
                        req_method,
                    )
                    break
                continue
            if resp is not None and not await transport.write_async(resp):
                disconnect_reason = "send_failed_after_response"
                send_failures += 1
                _log.warning(
                    "ws response send failed peer=%s id=%s method=%s",
                    peer,
                    req_id,
                    req_method,
                )
                break
    finally:
        reaped_sessions = 0
        detached_sessions = 0
        if transport is not None:
            server.unregister_live_transport(transport)
            transport.close()

            try:
                await asyncio.to_thread(server._release_wake_for_transport, transport)
            except Exception:
                _log.exception("ws wake-word teardown failed peer=%s", peer)

            # Reap sessions this transport owned (close_on_disconnect sidecar
            # sessions) or detach the rest to the drop sentinel so later emits
            # don't crash into a closed socket or fall through to desktop stdout
            # logs. Detached sessions are handed to the grace-windowed WS-orphan
            # reaper inside _close_sessions_for_transport (a quick reconnect /
            # session.resume cancels it). This is the single WS-disconnect
            # teardown path.
            #
            # Offloaded: _close_session_by_id does a blocking worker.close()
            # (terminate + waits) plus a synchronous DB write — inline that
            # would freeze the uvicorn event loop for every other live
            # connection.
            try:
                reaped_sessions, detached_sessions = await asyncio.to_thread(
                    server._close_sessions_for_transport,
                    transport,
                    end_reason="ws_disconnect",
                )
            except Exception:
                _log.exception("ws transport teardown failed peer=%s", peer)
        try:
            await ws.close()
        except Exception as exc:
            _log.debug("ws close failed peer=%s error=%s", peer, exc)
        _log.info(
            "ws closed peer=%s reason=%s messages=%d parse_errors=%d "
            "dispatch_crashes=%d send_failures=%d reaped_sessions=%d detached_sessions=%d",
            peer,
            disconnect_reason,
            messages,
            parse_errors,
            dispatch_crashes,
            send_failures,
            reaped_sessions,
            detached_sessions,
        )
