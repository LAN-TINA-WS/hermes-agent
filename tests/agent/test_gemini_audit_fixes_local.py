"""Focused local regression tests for Hermes x Gemini audit fixes."""

from __future__ import annotations

import json
import sqlite3
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest


def test_gemini_http_error_unwraps_array_body_and_preserves_retry_info():
    from agent.gemini_native_adapter import gemini_http_error

    payload = [
        {
            "error": {
                "code": 429,
                "message": "Resource exhausted.",
                "status": "RESOURCE_EXHAUSTED",
                "details": [
                    {
                        "@type": "type.googleapis.com/google.rpc.RetryInfo",
                        "retryDelay": "17s",
                    },
                    {
                        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                        "reason": "RATE_LIMIT_EXCEEDED",
                    },
                ],
            }
        }
    ]
    req = httpx.Request("POST", "https://aiplatform.eu.rep.googleapis.com/v1/test")
    resp = httpx.Response(
        429,
        request=req,
        headers={"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"},
        content=json.dumps(payload).encode("utf-8"),
    )
    err = gemini_http_error(resp)
    assert err.status_code == 429
    assert isinstance(err.body, dict)
    assert err.body["error"]["status"] == "RESOURCE_EXHAUSTED"
    assert err.retry_after == 17.0


def test_error_classifier_handles_gemini_stream_error_payload_billing_404_499_auth():
    from agent.error_classifier import FailoverReason, classify_api_error
    from agent.gemini_native_adapter import GeminiAPIError

    # 1. Wrapped transport error inside GeminiAPIError(code="gemini_stream_error")
    cause = httpx.RemoteProtocolError("peer closed connection")
    stream_err = GeminiAPIError("Gemini streaming request failed: peer closed", code="gemini_stream_error")
    stream_err.__cause__ = cause
    c_stream = classify_api_error(stream_err)
    assert c_stream.retryable is True
    assert c_stream.reason in (FailoverReason.timeout, FailoverReason.server_error)

    # 2. 400 payload size limit -> payload_too_large (NOT context_overflow)
    payload_err = GeminiAPIError(
        "Request payload size exceeds the limit: 20971520 bytes.",
        code="INVALID_ARGUMENT",
        status_code=400,
        body={"error": {"code": 400, "message": "Request payload size exceeds the limit: 20971520 bytes."}},
    )
    c_payload = classify_api_error(payload_err)
    assert c_payload.reason == FailoverReason.payload_too_large

    # 3. 403 BILLING_DISABLED -> billing (NOT auth)
    billing_err = GeminiAPIError(
        "Billing disabled",
        code="PERMISSION_DENIED",
        status_code=403,
        body={
            "error": {
                "code": 403,
                "message": "This API method requires billing to be enabled.",
                "details": [{"reason": "BILLING_DISABLED"}],
            }
        },
    )
    assert classify_api_error(billing_err).reason == FailoverReason.billing

    # 4. 404 Publisher Model not found -> model_not_found (non-retryable)
    nf_err = GeminiAPIError(
        "Publisher Model `projects/p/locations/eu/publishers/google/models/foo` was not found",
        code="NOT_FOUND",
        status_code=404,
    )
    c_nf = classify_api_error(nf_err)
    assert c_nf.reason == FailoverReason.model_not_found
    assert c_nf.retryable is False

    # 5. 499 CANCELLED -> retryable timeout
    c_499 = classify_api_error(GeminiAPIError("Client closed request", code="CANCELLED", status_code=499))
    assert c_499.reason == FailoverReason.timeout
    assert c_499.retryable is True

    # 6. Chinese Vertex auth refresh failure -> auth (non-retryable)
    c_auth = classify_api_error(RuntimeError("Vertex 认证刷新失败，请重新登录"))
    assert c_auth.reason == FailoverReason.auth
    assert c_auth.retryable is False


def test_auxiliary_client_does_not_treat_vertex_429_as_payment_error():
    from agent.auxiliary_client import _is_payment_error
    from agent.gemini_native_adapter import GeminiAPIError

    err = GeminiAPIError(
        "Gemini HTTP 429 (RESOURCE_EXHAUSTED): Resource exhausted. Please try again later.",
        code="RESOURCE_EXHAUSTED",
        status_code=429,
    )
    assert _is_payment_error(err) is False


def test_gemini_request_clamps_max_output_tokens_and_omits_empty_tool_config():
    from agent.gemini_native_adapter import GEMINI_DEFAULT_MAX_OUTPUT_TOKENS, build_gemini_request

    req = build_gemini_request(
        model="gemini-4-hydrogen",
        messages=[{"role": "user", "content": "hi"}],
        tools=[],
        tool_choice="required",
        max_tokens=131072,
    )
    assert req["generationConfig"]["maxOutputTokens"] <= GEMINI_DEFAULT_MAX_OUTPUT_TOKENS
    assert "toolConfig" not in req


def test_usage_pricing_covers_gemini4_and_skips_models_probe_for_vertex():
    from agent.usage_pricing import get_pricing_entry

    with patch("agent.usage_pricing.fetch_endpoint_model_metadata") as mock_fetch:
        for mid in ("gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon", "gemini-3.8-flash", "gemini-3.6-flash"):
            entry = get_pricing_entry(
                mid,
                provider="vertex",
                base_url="https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/eu/publishers/google",
            )
            assert entry is not None, mid
            assert entry.input_cost_per_million is not None
            assert entry.cache_read_cost_per_million is not None
        mock_fetch.assert_not_called()


def test_model_metadata_infers_vertex_rep_host_and_parses_gemini_limits():
    from agent.model_metadata import _infer_provider_from_url, is_output_cap_error, parse_context_limit_from_error

    assert _infer_provider_from_url("https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/eu/publishers/google") == "vertex"
    assert parse_context_limit_from_error("The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).") == 1048576
    assert is_output_cap_error("maxOutputTokens must be <= 65536") is True


def test_mcp_loopback_helper_bypasses_proxy():
    from tools.mcp_tool import _is_loopback_http_url

    assert _is_loopback_http_url("http://127.0.0.1:3000/mcp") is True
    assert _is_loopback_http_url("http://localhost:8080/sse") is True
    assert _is_loopback_http_url("http://[::1]:3000/mcp") is True
    assert _is_loopback_http_url("https://mcp.exa.ai/mcp") is False


def test_estimate_request_context_tokens_ignores_base64_bloat():
    from agent.chat_completion_helpers import estimate_request_context_tokens

    big_b64 = "A" * 4_000_000
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "describe this screenshot"},
                {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{big_b64}"}},
            ],
        }
    ]
    est = estimate_request_context_tokens(messages)
    assert est < 50_000, f"Base64 image should not inflate token estimate to {est}"


def test_fts5_strips_base64_payloads_while_keeping_caption_searchable(tmp_path):
    from hermes_state import SessionDB

    db_path = tmp_path / "b64_fts.db"
    db = SessionDB(db_path=db_path)
    try:
        db.create_session("s1", source="cli")
        giant_b64 = "iVBORw0KGgo" + ("ZXCVBNMASDFGHJKL1234567890" * 4000)
        db.append_message(
            "s1",
            role="user",
            content=[
                {"type": "text", "text": "inspect unicorn_alpha_marker screenshot"},
                {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{giant_b64}"}},
            ],
        )
        # Caption text stays searchable in FTS5
        hits = db.search_messages("unicorn_alpha_marker")
        assert len(hits) == 1
        # Base64 payload was NOT indexed into FTS5
        b64_hits = db.search_messages("ZXCVBNMASDFGHJKL1234567890")
        assert b64_hits == []
        # M2 T7-P0-8: inline base64 payloads are stripped at storage time so state.db
        # never bloats, replaced with a compact attachment placeholder while caption stays intact.
        msgs = db.get_messages("s1")
        assert len(msgs) == 1
        assert isinstance(msgs[0]["content"], list)
        assert msgs[0]["content"][0] == {"type": "text", "text": "inspect unicorn_alpha_marker screenshot"}
        placeholder = msgs[0]["content"][1]
        assert placeholder["type"] == "text"
        assert placeholder["text"].startswith("[image/png attached, ")
        assert placeholder["text"].endswith("]")
        assert "ZXCVBNMASDFGHJKL1234567890" not in placeholder["text"]

        # Verify raw SQLite rows in messages and messages_fts contain no base64 payload
        raw_row = db._conn.execute("SELECT id, content FROM messages WHERE session_id = 's1'").fetchone()
        assert raw_row is not None
        msg_id, raw_content = raw_row[0], raw_row[1]
        assert "base64," not in raw_content
        assert "ZXCVBNMASDFGHJKL1234567890" not in raw_content
        fts_row = db._conn.execute("SELECT content FROM messages_fts WHERE rowid = ?", (msg_id,)).fetchone()
        assert fts_row is not None
        assert "unicorn_alpha_marker" in fts_row[0]
        assert "ZXCVBNMASDFGHJKL1234567890" not in fts_row[0]
        assert db._conn.execute("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'ZXCVBNMASDFGHJKL1234567890'").fetchall() == []
    finally:
        db.close()


def test_reconcile_display_with_live_does_not_duplicate_history_on_merged_user_tail():
    from tui_gateway import server

    # Reproduce session 20261022_124650_12f760: earlier "继续" in history,
    # then 3 stacked user rows in DB merged into 1 in-memory user message.
    db_display = [
        {"role": "user", "content": "继续", "_row_id": 100},
        {"role": "assistant", "content": "old reply", "_row_id": 101},
        {"role": "user", "content": "很不错！接下来就是日常啦！", "_row_id": 200},
        {"role": "user", "content": "继续", "_row_id": 201},
        {"role": "user", "content": "继续", "_row_id": 202},
    ]
    in_memory = [
        {"role": "user", "content": "继续", "_row_id": 100},
        {"role": "assistant", "content": "old reply", "_row_id": 101},
        {"role": "user", "content": "很不错！接下来就是日常啦！\n\n继续\n\n继续", "_row_id": 200},
    ]
    reconciled = server._reconcile_display_with_live(db_display, in_memory)
    assert reconciled == db_display

    # Same scenario WITHOUT _row_id must also refuse to match the stale "继续".
    db_no_id = [{k: v for k, v in m.items() if k != "_row_id"} for m in db_display]
    mem_no_id = [{k: v for k, v in m.items() if k != "_row_id"} for m in in_memory]
    assert server._reconcile_display_with_live(db_no_id, mem_no_id) == db_no_id

