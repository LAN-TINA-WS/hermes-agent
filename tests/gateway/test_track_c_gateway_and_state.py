"""Regression tests for Track C gateway alternation and SessionDB tip-token / mixed-cost fixes (7b-7d)."""

from __future__ import annotations

import time
from types import SimpleNamespace

import pytest

from agent.agent_runtime_helpers import repair_message_sequence
from gateway.run import _build_gateway_agent_history
from hermes_state import SessionDB


# ---------------------------------------------------------------------------
# 7b. Gateway empty user("") auto-continue alternation normalization
# ---------------------------------------------------------------------------


def test_build_gateway_agent_history_normalizes_after_skipped_empty_user():
    history = [
        {"role": "user", "content": "turn 1"},
        {"role": "assistant", "content": "reply 1"},
        {"role": "user", "content": ""},
        {"role": "assistant", "content": "auto-resume reply"},
        {"role": "user", "content": "turn 2"},
        {"role": "assistant", "content": "reply 2"},
    ]

    agent_history, _obs = _build_gateway_agent_history(history)
    roles = [m["role"] for m in agent_history]
    # No adjacent assistant -> assistant pair remains!
    for prev, curr in zip(roles, roles[1:]):
        assert not (prev == "assistant" and curr == "assistant"), f"Adjacent assistants in {roles}"
    assert repair_message_sequence(None, list(agent_history)) == 0
    assert "reply 1" in agent_history[1]["content"]
    assert "auto-resume reply" in agent_history[1]["content"]


def test_build_gateway_agent_history_normalizes_after_stripped_auto_continue_noise():
    history = [
        {"role": "user", "content": "turn 1"},
        {"role": "assistant", "content": "reply 1"},
        {"role": "user", "content": "[System note: Your previous turn was interrupted]"},
        {"role": "assistant", "content": "continued reply"},
    ]

    agent_history, _obs = _build_gateway_agent_history(history)
    assert [m["role"] for m in agent_history] == ["user", "assistant"]
    assert repair_message_sequence(None, list(agent_history)) == 0


# ---------------------------------------------------------------------------
# 7c. list_sessions_rich copies tip token counters for compression chains
# ---------------------------------------------------------------------------


def test_list_sessions_rich_copies_tip_tokens_for_compression_chain(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        t0 = time.time() - 3600
        db.create_session("root_tok", source="desktop", model="gemini-2.5-pro")
        db._conn.execute("UPDATE sessions SET started_at=? WHERE id=?", (t0, "root_tok"))
        db.append_message("root_tok", "user", "initial message")
        db.update_token_counts(
            "root_tok",
            input_tokens=100,
            output_tokens=20,
            cache_read_tokens=10,
            cache_write_tokens=5,
            reasoning_tokens=3,
            api_call_count=1,
            model="gemini-2.5-pro",
        )
        db._conn.execute(
            "UPDATE sessions SET ended_at=?, end_reason=? WHERE id=?",
            (t0 + 60, "compression", "root_tok"),
        )

        db.create_session("tip_tok", source="desktop", model="gemini-2.5-pro", parent_session_id="root_tok")
        db._conn.execute("UPDATE sessions SET started_at=? WHERE id=?", (t0 + 61, "tip_tok"))
        db.append_message("tip_tok", "user", "post-compression message")
        db.update_token_counts(
            "tip_tok",
            input_tokens=5000,
            output_tokens=1200,
            cache_read_tokens=4000,
            cache_write_tokens=300,
            reasoning_tokens=250,
            api_call_count=9,
            model="gemini-2.5-pro",
        )
        db._conn.commit()

        rows = db.list_sessions_rich(source="desktop", limit=10, project_compression_tips=True)
        tip = next(r for r in rows if r["id"] == "tip_tok")
        assert tip["_lineage_root_id"] == "root_tok"
        assert tip["input_tokens"] == 5000
        assert tip["output_tokens"] == 1200
        assert tip["cache_read_tokens"] == 4000
        assert tip["cache_write_tokens"] == 300
        assert tip["reasoning_tokens"] == 250
        assert tip["api_call_count"] == 9
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 7d. Mixed-provider cost accounting (estimated + actual never clobbers)
# ---------------------------------------------------------------------------


def test_mixed_provider_cost_marks_mixed_and_preserves_total_in_cost_filters(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        # Session 1: Gemini estimated $1.00, then OpenRouter actual $0.05
        db.create_session("s_mixed_1", source="cli", model="gemini-2.5-pro")
        db.update_token_counts(
            "s_mixed_1",
            input_tokens=500_000,
            output_tokens=20_000,
            estimated_cost_usd=1.00,
            actual_cost_usd=None,
            cost_status="estimated",
            cost_source="catalog",
            billing_provider="gemini",
            model="gemini-2.5-pro",
            api_call_count=1,
        )
        db.update_token_counts(
            "s_mixed_1",
            input_tokens=10_000,
            output_tokens=1_000,
            estimated_cost_usd=0.04,
            actual_cost_usd=0.05,
            cost_status="actual",
            cost_source="provider_cost_api",
            billing_provider="openrouter",
            model="openai/gpt-4o",
            api_call_count=1,
        )
        db.end_session("s_mixed_1", end_reason="completed")

        # Session 2: Reverse order (OpenRouter actual $0.05 first, then Gemini estimated $1.00)
        db.create_session("s_mixed_2", source="cli", model="openai/gpt-4o")
        db.update_token_counts(
            "s_mixed_2",
            input_tokens=10_000,
            output_tokens=1_000,
            estimated_cost_usd=None,  # unknown in local catalog; only actual cost known
            actual_cost_usd=0.05,
            cost_status="actual",
            cost_source="provider_cost_api",
            billing_provider="openrouter",
            model="openai/gpt-4o",
            api_call_count=1,
        )
        db.update_token_counts(
            "s_mixed_2",
            input_tokens=500_000,
            output_tokens=20_000,
            estimated_cost_usd=1.00,
            actual_cost_usd=None,
            cost_status="estimated",
            cost_source="catalog",
            billing_provider="gemini",
            model="gemini-2.5-pro",
            api_call_count=1,
        )
        db.end_session("s_mixed_2", end_reason="completed")

        # Session 3: Pure actual OpenRouter ($0.05 only)
        db.create_session("s_actual_only", source="cli", model="openai/gpt-4o")
        db.update_token_counts(
            "s_actual_only",
            input_tokens=10_000,
            output_tokens=1_000,
            estimated_cost_usd=0.04,
            actual_cost_usd=0.05,
            cost_status="actual",
            cost_source="provider_cost_api",
            billing_provider="openrouter",
            model="openai/gpt-4o",
            api_call_count=1,
        )
        db.end_session("s_actual_only", end_reason="completed")

        row1 = db.get_session("s_mixed_1")
        row2 = db.get_session("s_mixed_2")
        row3 = db.get_session("s_actual_only")
        assert row1["cost_status"] == "mixed"
        assert row2["cost_status"] == "mixed"
        assert row3["cost_status"] == "actual"

        # Query using _prune_filter_where with min_cost=0.50:
        # Both mixed sessions have effective cost $1.05 >= $0.50 (NOT clobbered to $0.05!),
        # whereas the pure actual $0.05 session is excluded.
        where_sql, params = db._prune_filter_where(min_cost=0.50)
        matched_ids = {
            r["id"]
            for r in db._conn.execute(f"SELECT s.id FROM sessions s WHERE {where_sql}", params).fetchall()
        }
        assert "s_mixed_1" in matched_ids
        assert "s_mixed_2" in matched_ids
        assert "s_actual_only" not in matched_ids

        # Upper bound check: max_cost=0.50 includes only s_actual_only, NOT the $1.05 mixed sessions
        where_sql_max, params_max = db._prune_filter_where(max_cost=0.50)
        matched_max_ids = {
            r["id"]
            for r in db._conn.execute(f"SELECT s.id FROM sessions s WHERE {where_sql_max}", params_max).fetchall()
        }
        assert "s_actual_only" in matched_max_ids
        assert "s_mixed_1" not in matched_max_ids
        assert "s_mixed_2" not in matched_max_ids
    finally:
        db.close()
