"""Regression tests for staged Vertex failover, anti-amplification cooldown, and live hot-switch."""

import types
from unittest.mock import Mock

import httpx
import pytest

import agent.vertex_adapter as va
from agent.gemini_native_adapter import GeminiAPIError, GeminiNativeClient


def test_staged_failover_keeps_first_two_attempts_pinned_then_rescues_on_attempt_3(monkeypatch):
    va.clear_vertex_region_throttles()
    monkeypatch.delenv("VERTEX_AUTO_REGION_FAILOVER", raising=False)
    eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"

    seen_urls: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen_urls.append(str(req.url))
        if "locations/eu/" in str(req.url):
            return httpx.Response(
                429,
                json={"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Resource exhausted."}},
            )
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": "rescued on backup"}]}, "finishReason": "STOP"}]},
        )

    try:
        with GeminiNativeClient(
            api_key="tok",
            base_url=eu_base,
            auto_region_failover="staged",
            http_client=httpx.Client(transport=httpx.MockTransport(handler)),
        ) as client:
            # Attempt 0: pinned to eu only; does NOT mark eu throttled on first blip.
            client._vertex_retry_attempt = 0
            with pytest.raises(GeminiAPIError):
                client.chat.completions.create(
                    model="google/gemini-4-hydrogen",
                    messages=[{"role": "user", "content": "hi"}],
                    stream=False,
                )
            assert len(seen_urls) == 1 and "locations/eu/" in seen_urls[0]
            assert ("eu", "gemini-4-hydrogen") not in va._region_429_until

            # Attempt 1: still pinned to eu (protects 95-97% implicit cache on brief blip),
            # but marks eu throttled after second consecutive 429.
            client._vertex_retry_attempt = 1
            with pytest.raises(GeminiAPIError):
                client.chat.completions.create(
                    model="google/gemini-4-hydrogen",
                    messages=[{"role": "user", "content": "hi"}],
                    stream=False,
                )
            assert len(seen_urls) == 2 and "locations/eu/" in seen_urls[1]
            assert ("eu", "gemini-4-hydrogen") in va._region_429_until

            # Attempt 2: skips throttled eu immediately and rescues on healthy backup region!
            client._vertex_retry_attempt = 2
            resp = client.chat.completions.create(
                model="google/gemini-4-hydrogen",
                messages=[{"role": "user", "content": "hi"}],
                stream=False,
            )
            assert resp.choices[0].message.content == "rescued on backup"
            assert len(seen_urls) == 3
            assert "locations/eu/" not in seen_urls[2]
    finally:
        va.clear_vertex_region_throttles()


def test_ordered_vertex_regions_skips_throttled_and_caps_all_throttled_to_one():
    va.clear_vertex_region_throttles()
    eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
    try:
        # On outer retries (retry_attempt >= 1), skip regions in cooldown when healthy regions exist.
        va.mark_vertex_region_throttled("eu", "google/gemini-4-hydrogen", cooldown_sec=90.0)
        va.mark_vertex_region_throttled("us", "google/gemini-4-hydrogen", cooldown_sec=90.0)
        cands = va.ordered_vertex_base_urls_for_model(
            eu_base, "google/gemini-4-hydrogen", allow_failover="immediate", retry_attempt=1
        )
        assert [r for r, _ in cands] == ["global"]

        # When ALL 3 regions are throttled on outer retries, return ONLY the single
        # earliest-expiring region (prevents 3x-5x amplification storms across retries).
        va.mark_vertex_region_throttled("global", "google/gemini-4-hydrogen", cooldown_sec=120.0)
        va.mark_vertex_region_throttled("us", "google/gemini-4-hydrogen", cooldown_sec=30.0)
        cands_all = va.ordered_vertex_base_urls_for_model(
            eu_base, "google/gemini-4-hydrogen", allow_failover="immediate", retry_attempt=2
        )
        assert [r for r, _ in cands_all] == ["us"]
    finally:
        va.clear_vertex_region_throttles()


def test_vertex_hotswitch_updates_client_kwargs_and_evicts_request_client_cache(monkeypatch):
    from tui_gateway import server

    written: list[tuple[str, object]] = []
    monkeypatch.setattr(server, "_write_config_key", lambda k, v: written.append((k, v)))
    monkeypatch.setattr(server, "_emit", lambda *a, **kw: None)
    monkeypatch.delenv("VERTEX_REGION", raising=False)
    monkeypatch.setenv("GOOGLE_CLOUD_LOCATION", "us")
    monkeypatch.delenv("VERTEX_AUTO_REGION_FAILOVER", raising=False)

    old_base = "https://aiplatform.us.rep.googleapis.com/v1beta1/projects/demo-proj/locations/us/publishers/google"
    primary_client = types.SimpleNamespace(base_url=old_base, _auto_region_failover=False)
    cached_req_client = types.SimpleNamespace(
        base_url=old_base, _auto_region_failover=False, close=Mock()
    )
    agent = types.SimpleNamespace(
        model="google/gemini-4-hydrogen",
        base_url=old_base,
        _base_url_lower=old_base.lower(),
        client=primary_client,
        _client_kwargs={"base_url": old_base, "api_key": "tok"},
        _primary_runtime={"base_url": old_base},
        _request_client_cache={
            "client": cached_req_client,
            "kwargs": {"base_url": old_base},
            "in_use": False,
            "poisoned": False,
        },
        provider="vertex",
        session_api_calls=0,
        session_prompt_tokens=0,
        session_completion_tokens=0,
        session_total_tokens=0,
    )
    sess = {
        "agent": agent,
        "history": [],
        "busy": False,
        "session_id": "rt-hot-1",
    }
    monkeypatch.setitem(server._sessions, "rt-hot-1", sess)

    # 1. Switch region us -> eu must sync _client_kwargs, _primary_runtime, env, and evict cached client!
    res = server._methods["config.set"]("r1", {"key": "vertex.region", "value": "eu", "session_id": "rt-hot-1"})
    assert res["result"]["region"] == "eu"
    assert "/locations/eu/" in agent._client_kwargs["base_url"]
    assert "/locations/eu/" in agent._primary_runtime["base_url"]
    assert agent._request_client_cache["client"] is None
    cached_req_client.close.assert_called_once()
    assert __import__("os").environ.get("GOOGLE_CLOUD_LOCATION") == "eu"

    # 2. Switch auto_region_failover -> "staged" must sync _client_kwargs and active cached client!
    cached_req_client_2 = types.SimpleNamespace(
        base_url=agent.base_url, _auto_region_failover=False, close=Mock()
    )
    agent._request_client_cache = {
        "client": cached_req_client_2,
        "kwargs": {"base_url": agent.base_url, "auto_region_failover": False},
        "in_use": False,
        "poisoned": False,
    }
    res2 = server._methods["config.set"](
        "r2", {"key": "vertex.auto_region_failover", "value": "staged", "session_id": "rt-hot-1"}
    )
    assert res2["result"]["mode"] == "staged"
    assert res2["result"]["failover"] is True
    assert ("vertex.auto_region_failover", "staged") in written
    assert agent._client_kwargs["auto_region_failover"] == "staged"
    assert primary_client._auto_region_failover == "staged"
    assert cached_req_client_2._auto_region_failover == "staged"
    assert agent._request_client_cache["kwargs"]["auto_region_failover"] == "staged"
