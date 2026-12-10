"""Tests for OpenRouter usage.cost -> actual_cost_usd and R2-06 mixed actual+estimated effective_cost_usd."""

from __future__ import annotations

from collections import deque
from decimal import Decimal
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from agent.turn_finalizer import _resolve_session_effective_cost_usd
from agent.turn_usage import record_response_usage
from agent.usage_pricing import (
    CanonicalUsage,
    CostResult,
    compute_effective_cost,
    get_pricing_entry,
    merge_session_cost_status,
    normalize_usage,
)


def _make_stub_agent(model: str = "google/gemini-4-hydrogen", provider: str = "openrouter") -> SimpleNamespace:
    compressor = SimpleNamespace(
        threshold_tokens=100_000,
        context_length=200_000,
        last_prompt_tokens=0,
        last_real_prompt_tokens=0,
        _verify_compaction_cleared_threshold=False,
        _context_probed=False,
        _context_probe_persistable=False,
        update_from_response=lambda _u: None,
    )
    return SimpleNamespace(
        model=model,
        provider=provider,
        base_url="https://openrouter.ai/api/v1",
        api_mode="chat_completions",
        api_key="test-key",
        session_id="sess-r206",
        platform="cli",
        quiet_mode=True,
        verbose_logging=False,
        log_prefix="",
        client=None,
        context_compressor=compressor,
        _session_db=MagicMock(),
        _session_db_created=True,
        persistence=None,
        _session_totals_lock=threading.Lock(),
        session_api_calls=0,
        session_prompt_tokens=0,
        session_completion_tokens=0,
        session_total_tokens=0,
        session_input_tokens=0,
        session_output_tokens=0,
        session_cache_read_tokens=0,
        session_cache_write_tokens=0,
        session_reasoning_tokens=0,
        session_estimated_cost_usd=0.0,
        session_actual_cost_usd=0.0,
        session_effective_cost_usd=None,
        session_cost_status="unknown",
        session_cost_source="none",
        _api_latency_history=deque(maxlen=10),
        _api_output_history=deque(maxlen=10),
        _last_turn_usage=None,
        _last_prompt_size_tokens=0,
        _turn_route_task="",
        _vprint=lambda *_a, **_k: None,
        _safe_print=lambda *_a, **_k: None,
    )


class TestOpenRouterActualCostNormalization:
    def test_extracts_cost_from_dict_attr_and_model_extra(self):
        c_dict = normalize_usage(
            {"prompt_tokens": 1000, "completion_tokens": 200, "cost": 0.0045},
            provider="openrouter",
            api_mode="chat_completions",
        )
        assert c_dict.actual_cost_usd == pytest.approx(0.0045)

        u_attr = SimpleNamespace(prompt_tokens=1000, completion_tokens=200, cost="0.0075")
        assert normalize_usage(u_attr, provider="openrouter").actual_cost_usd == pytest.approx(0.0075)

        u_extra = SimpleNamespace(prompt_tokens=500, completion_tokens=100, model_extra={"cost": 0.0012})
        assert normalize_usage(u_extra, provider="openrouter").actual_cost_usd == pytest.approx(0.0012)

    def test_rejects_invalid_or_negative_or_bool_cost(self):
        for bad in (-0.01, float("nan"), float("inf"), True, False, "not-a-number", None):
            u = {"prompt_tokens": 100, "completion_tokens": 20, "cost": bad}
            assert normalize_usage(u, provider="openrouter").actual_cost_usd is None

    def test_preserves_zero_actual_cost(self):
        u = {"prompt_tokens": 100, "completion_tokens": 20, "cost": 0.0}
        assert normalize_usage(u, provider="openrouter").actual_cost_usd == 0.0

    def test_canonical_usage_addition_merges_actual_cost(self):
        a = CanonicalUsage(input_tokens=10, actual_cost_usd=None)
        b = CanonicalUsage(input_tokens=20, actual_cost_usd=None)
        assert (a + b).actual_cost_usd is None

        c = CanonicalUsage(input_tokens=10, actual_cost_usd=0.01)
        d = CanonicalUsage(input_tokens=20, actual_cost_usd=0.025)
        assert (c + d).actual_cost_usd == pytest.approx(0.035)
        assert (a + c).actual_cost_usd == pytest.approx(0.01)

    def test_anthropic_over_chat_completions_reads_openai_shape(self):
        u = {"prompt_tokens": 1000, "completion_tokens": 250, "prompt_tokens_details": {"cached_tokens": 400}}
        c = normalize_usage(u, provider="anthropic", api_mode="chat_completions")
        assert c.input_tokens == 600
        assert c.cache_read_tokens == 400
        assert c.output_tokens == 250

    def test_openrouter_variant_suffix_and_zero_cache_rate_h10(self, monkeypatch):
        fake_meta = {
            "google/gemini-4-hydrogen": {
                "pricing": {
                    "prompt": "0.0000015",
                    "completion": "0.0000075",
                    "cache_read": 0,
                    "cache_write": 0.0,
                }
            }
        }
        monkeypatch.setattr("agent.usage_pricing.fetch_model_metadata", lambda: fake_meta)
        entry = get_pricing_entry("google/gemini-4-hydrogen:nitro", provider="openrouter")
        assert entry is not None
        assert entry.input_cost_per_million == Decimal("1.5")
        assert entry.output_cost_per_million == Decimal("7.5")
        assert entry.cache_read_cost_per_million == Decimal(0)
        assert entry.cache_write_cost_per_million == Decimal("0.0")


class TestMixedEffectiveCostR206:
    def test_compute_effective_cost_prefers_actual_including_zero(self):
        assert compute_effective_cost(0.05, 0.01) == pytest.approx(0.01)
        assert compute_effective_cost(0.05, 0.0) == 0.0
        assert compute_effective_cost(0.05, None) == pytest.approx(0.05)
        assert compute_effective_cost(None, None) is None

    def test_merge_session_cost_status_transitions(self):
        assert merge_session_cost_status("unknown", "actual", prev_api_calls=0) == "actual"
        assert merge_session_cost_status("actual", "estimated", prev_api_calls=1) == "mixed"
        assert merge_session_cost_status("estimated", "actual", prev_api_calls=1) == "mixed"
        assert merge_session_cost_status("mixed", "actual", prev_api_calls=2) == "mixed"
        assert merge_session_cost_status("mixed", "estimated", prev_api_calls=2) == "mixed"
        assert merge_session_cost_status("unknown", "actual", prev_api_calls=1) == "mixed"

    def test_record_response_usage_tracks_mixed_actual_and_estimated_calls(self):
        agent = _make_stub_agent()
        est_call1 = CostResult(amount_usd=Decimal("0.015"), status="estimated", source="provider_models_api", label="~$0.02")
        est_call2 = CostResult(amount_usd=Decimal("0.020"), status="estimated", source="provider_models_api", label="~$0.02")

        resp1 = SimpleNamespace(
            id="gen-1",
            usage=SimpleNamespace(prompt_tokens=1000, completion_tokens=200, cost=0.01234),
        )
        resp2 = SimpleNamespace(
            id="gen-2",
            usage=SimpleNamespace(prompt_tokens=2000, completion_tokens=300),
        )

        with patch("agent.turn_usage.estimate_usage_cost", side_effect=[est_call1, est_call2]), \
                patch("agent.turn_usage.calibrate_from_usage"), \
                patch("agent.turn_usage.capture_usage_anchor", return_value=None), \
                patch("agent.prompt_cache_clock.record_cache_response", return_value=None), \
                patch("agent.prompt_cache_lifecycle.warmer.fold_reply", side_effect=lambda _a, fn: fn()):
            record_response_usage(
                agent, resp1, messages=[], api_call_count=1, api_duration=0.4,
                compression_attempts=0, max_compression_attempts=3,
            )
            assert agent.session_actual_cost_usd == pytest.approx(0.01234)
            assert agent.session_estimated_cost_usd == pytest.approx(0.015)
            assert agent.session_effective_cost_usd == pytest.approx(0.01234)
            assert agent.session_cost_status == "actual"
            assert agent.session_cost_source == "provider_cost_api"
            _, q1 = agent._session_db.queue_token_counts.call_args
            assert q1["actual_cost_usd"] == pytest.approx(0.01234)
            assert q1["cost_status"] == "actual"
            assert q1["cost_source"] == "provider_cost_api"

            record_response_usage(
                agent, resp2, messages=[], api_call_count=2, api_duration=0.5,
                compression_attempts=0, max_compression_attempts=3,
            )
            assert agent.session_actual_cost_usd == pytest.approx(0.01234)
            assert agent.session_estimated_cost_usd == pytest.approx(0.035)
            # R2-06: mixed effective spend = call1 actual (0.01234) + call2 estimated (0.020)
            assert agent.session_effective_cost_usd == pytest.approx(0.03234)
            assert agent.session_cost_status == "mixed"
            assert _resolve_session_effective_cost_usd(agent) == pytest.approx(0.03234)

    def test_turn_finalizer_effective_cost_fallback_for_legacy_stubs(self):
        legacy = SimpleNamespace(session_estimated_cost_usd=0.042, session_cost_status="estimated")
        assert _resolve_session_effective_cost_usd(legacy) == pytest.approx(0.042)

        actual_only = SimpleNamespace(
            session_estimated_cost_usd=0.05,
            session_actual_cost_usd=0.03,
            session_cost_status="actual",
        )
        assert _resolve_session_effective_cost_usd(actual_only) == pytest.approx(0.03)
