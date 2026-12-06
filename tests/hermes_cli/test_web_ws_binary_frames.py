"""Regression tests for M3 WebSocket binary frame handling (WEB-01).

Covers:
  - WEB-01: /api/events and /api/pub WebSocket endpoints handle binary frames
    via ws.receive() without crashing with uncaught KeyError: 'text', and
    clean up channel subscriptions cleanly on disconnect.
"""

from __future__ import annotations

from urllib.parse import urlencode

import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from hermes_cli import web_server


@pytest.fixture
def ws_client(monkeypatch, _isolate_hermes_home):
    prev_auth = getattr(web_server.app.state, "auth_required", None)
    prev_host = getattr(web_server.app.state, "bound_host", None)
    web_server.app.state.auth_required = False
    web_server.app.state.bound_host = None
    monkeypatch.setattr(web_server, "_DASHBOARD_EMBEDDED_CHAT_ENABLED", True)

    client = TestClient(web_server.app)
    try:
        yield client
    finally:
        close = getattr(client, "close", None)
        if close is not None:
            close()
        if prev_auth is None:
            if hasattr(web_server.app.state, "auth_required"):
                delattr(web_server.app.state, "auth_required")
        else:
            web_server.app.state.auth_required = prev_auth
        if prev_host is None:
            if hasattr(web_server.app.state, "bound_host"):
                delattr(web_server.app.state, "bound_host")
        else:
            web_server.app.state.bound_host = prev_host


def _ws_url(path: str, channel: str) -> str:
    qs = urlencode({"token": web_server._SESSION_TOKEN, "channel": channel})
    return f"{path}?{qs}"


class TestWEB01WebSocketBinaryFrames:
    """WEB-01: binary frames on /api/events and /api/pub must not crash ASGI."""

    def test_events_ws_handles_binary_frame_without_keyerror_and_cleans_up(self, ws_client):
        channel = "web01-events-bin"
        with ws_client.websocket_connect(_ws_url("/api/events", channel)) as sub_ws:
            sub_ws.send_bytes(b"\x00\x01\x02\x03")
            # Endpoint may either ignore binary frames and stay open, or close
            # cleanly with 1003; it must never crash with an unhandled KeyError.
            try:
                with ws_client.websocket_connect(_ws_url("/api/pub", channel)) as pub_ws:
                    pub_ws.send_text('{"type":"ping"}')
                msg = sub_ws.receive_text()
                assert "ping" in msg
            except WebSocketDisconnect as exc:
                assert exc.code in (1000, 1003)

        event_channels, _ = web_server._get_event_state(web_server.app)
        assert channel not in event_channels

    def test_pub_ws_handles_binary_frame_without_keyerror(self, ws_client):
        channel = "web01-pub-bin"
        with ws_client.websocket_connect(_ws_url("/api/events", channel)) as sub_ws:
            with ws_client.websocket_connect(_ws_url("/api/pub", channel)) as pub_ws:
                pub_ws.send_bytes(b"\xff\xfe\x00\x01")
                try:
                    pub_ws.send_text('{"type":"after-bin"}')
                    received = sub_ws.receive_text()
                    assert "after-bin" in received
                except WebSocketDisconnect as exc:
                    assert exc.code in (1000, 1003)

        event_channels, _ = web_server._get_event_state(web_server.app)
        assert channel not in event_channels
