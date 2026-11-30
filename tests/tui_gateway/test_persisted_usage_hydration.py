"""Tests for persisting last-turn metrics and hydrating usage across restarts."""

from __future__ import annotations

import json
from types import SimpleNamespace

from hermes_state import SessionDB
from tui_gateway import server as gw


def test_persisted_usage_cold_resume_and_live_accumulation(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        sid = "sess_persist_cache_1"
        db.create_session(sid, source="desktop", model="google/gemini-4-hydrogen")
        db.update_token_counts(
            sid,
            input_tokens=1_476_612,
            output_tokens=167_212,
            cache_read_tokens=58_606_976,
            cache_write_tokens=0,
            api_call_count=373,
            model="google/gemini-4-hydrogen",
        )
        db.patch_session_model_config(
            sid,
            {
                "_branched_from": "parent_abc",
                "last_turn_metrics": {
                    "prompt_tokens": 436_000,
                    "cache_read_tokens": 410_000,
                    "cache_hit_percent": 94,
                    "output_tokens": 1_200,
                    "latency_s": 24.9,
                    "tps": 48.2,
                },
            },
        )

        row = db.get_session(sid)
        assert row is not None
        mc = json.loads(row["model_config"])
        assert mc["_branched_from"] == "parent_abc"
        assert mc["last_turn_metrics"]["tps"] == 48.2

        baseline = gw._persisted_usage_from_session_row(row)
        assert baseline is not None
        assert baseline["cache_read"] == 58_606_976
        assert baseline["calls"] == 373

        # 1. Cold deferred resume (agent is None): both last-turn and session cumulative appear.
        cold_session = {
            "agent": None,
            "persisted_usage_baseline": baseline,
        }
        cold_usage = gw._session_usage_snapshot(cold_session)
        assert cold_usage["cache_hit_percent"] == 94
        assert cold_usage["last_prompt_tokens"] == 436_000
        assert cold_usage["last_cache_read"] == 410_000
        assert cold_usage["last_tps"] == 48.2
        assert cold_usage["last_output_tokens"] == 1_200
        assert cold_usage["last_latency_s"] == 24.9
        assert cold_usage["session_cache_hit_percent"] == 98
        assert cold_usage["cache_read"] == 58_606_976
        assert cold_usage["input"] == 1_476_612
        assert cold_usage["output"] == 167_212
        assert cold_usage["calls"] == 373

        # 2. Agent built eagerly/lazily before any live turn: persisted telemetry still survives.
        idle_agent = SimpleNamespace(
            model="google/gemini-4-hydrogen",
            session_input_tokens=0,
            session_output_tokens=0,
            session_reasoning_tokens=0,
            session_prompt_tokens=0,
            session_completion_tokens=0,
            session_total_tokens=0,
            session_api_calls=0,
            session_cache_read_tokens=0,
            session_cache_write_tokens=0,
            _last_completed_turn_metrics={},
            _last_turn_usage=None,
            context_compressor=None,
        )
        built_usage = gw._session_usage_snapshot(
            {"agent": idle_agent, "persisted_usage_baseline": baseline}
        )
        assert built_usage["cache_hit_percent"] == 94
        assert built_usage["last_tps"] == 48.2
        assert built_usage["session_cache_hit_percent"] == 98
        assert built_usage["calls"] == 373

        # 3. After a live turn executes post-resume: live turn metrics take over for last-turn,
        # while cumulative totals sum baseline + live deltas cleanly (zero double-counting).
        live_agent = SimpleNamespace(
            model="google/gemini-4-hydrogen",
            session_input_tokens=400_000,
            session_output_tokens=1_000,
            session_reasoning_tokens=0,
            session_prompt_tokens=400_000,
            session_completion_tokens=1_000,
            session_total_tokens=401_000,
            session_api_calls=1,
            session_cache_read_tokens=0,
            session_cache_write_tokens=0,
            _last_completed_turn_metrics={
                "prompt_tokens": 400_000,
                "cache_read_tokens": 0,
                "cache_hit_percent": 0,
                "output_tokens": 1_000,
                "latency_s": 20.0,
                "tps": 50.0,
            },
            _last_turn_usage=None,
            context_compressor=None,
        )
        live_usage = gw._session_usage_snapshot(
            {"agent": live_agent, "persisted_usage_baseline": baseline}
        )
        assert live_usage["cache_hit_percent"] == 0
        assert live_usage["last_prompt_tokens"] == 400_000
        assert live_usage["last_cache_read"] == 0
        assert live_usage["last_tps"] == 50.0
        assert live_usage["calls"] == 374
        assert live_usage["input"] == 1_476_612 + 400_000
        assert live_usage["cache_read"] == 58_606_976
        # 58,606,976 / (1,876,612 + 58,606,976) = 96.90% -> 97%
        assert live_usage["session_cache_hit_percent"] == 97
    finally:
        db.close()


def test_persisted_usage_fallback_for_pre_patch_sessions_without_last_turn_metrics(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        sid = "sess_legacy_no_metrics"
        db.create_session(sid, source="desktop", model="google/gemini-4-hydrogen")
        db.update_token_counts(
            sid,
            input_tokens=155_453,
            output_tokens=12_000,
            cache_read_tokens=6_461_645,
            api_call_count=58,
            model="google/gemini-4-hydrogen",
        )
        row = db.get_session(sid)
        baseline = gw._persisted_usage_from_session_row(row)
        assert baseline is not None
        assert baseline["last_turn_metrics"] is None

        usage = gw._session_usage_snapshot({"agent": None, "persisted_usage_baseline": baseline})
        # 6,461,645 / (155,453 + 6,461,645) = 97.65% -> 98%
        assert usage["session_cache_hit_percent"] == 98
        assert usage["cache_hit_percent"] == 98
        assert usage.get("last_prompt_tokens") is None
        assert usage.get("last_tps") is None
    finally:
        db.close()
