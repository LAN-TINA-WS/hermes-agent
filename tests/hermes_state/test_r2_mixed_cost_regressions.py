"""Regression tests for R2-06 (mixed actual + estimated session cost accounting).

Covers:
  - Same-session, same-route mixed actual + estimated calls (A: actual=$10, est=$3;
    B: actual=None, est=$5) -> effective_cost_usd=$15 (not MAX($10, $8)=$10),
    min_cost=12 matches, max_cost=12 excludes.
  - Reverse order (B then A), actual < estimated (A: actual=$3, est=$10; B: est=$5 -> $8),
    zero-cost actual ($0 actual + $5 est -> $5), actual-only, estimated-only, multi-route.
  - Async queue_token_counts coalescing guard (never merges actual with estimated-only
    even when cost_status is omitted) and automatic flush in list_prune_candidates.
  - Legacy pre-migration DB compatibility: read-only open without effective_cost_usd
    column falls back without error; writable open idempotently adds the column and
    seeds prior cost accurately when new calls arrive on an existing session.
  - CLI sessions export/prune --dry-run --min-cost / --max-cost via sessions_cmd.
  - End-to-end conversation_loop multi-turn mixed actual + estimated cost recording.
"""

from __future__ import annotations

import argparse
import sqlite3
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from agent.usage_pricing import CostResult
from hermes_state import SCHEMA_VERSION, SessionDB


def _make_db(tmp_path: Path, name: str = "state.db") -> SessionDB:
    return SessionDB(db_path=tmp_path / name)


class TestR206MixedActualAndEstimatedCost:
    """R2-06: per-call effective cost (actual if reported else estimated)."""

    def test_same_route_mixed_actual_and_estimated_repro(self, tmp_path):
        """Exact R2-06 repro: Turn A ($10 actual, $3 est) + Turn B (None, $5 est) = $15."""
        db = _make_db(tmp_path)
        try:
            db.create_session("s_r206", source="cli", model="openai/gpt-4o")
            # Call A: actual=$10, estimated=$3
            db.update_token_counts(
                "s_r206",
                input_tokens=100_000,
                output_tokens=10_000,
                estimated_cost_usd=3.0,
                actual_cost_usd=10.0,
                cost_status="actual",
                cost_source="provider_cost_api",
                billing_provider="openrouter",
                model="openai/gpt-4o",
                api_call_count=1,
            )
            # Call B: same route, estimated-only=$5
            db.update_token_counts(
                "s_r206",
                input_tokens=150_000,
                output_tokens=15_000,
                estimated_cost_usd=5.0,
                actual_cost_usd=None,
                cost_status="estimated",
                cost_source="catalog",
                billing_provider="openrouter",
                model="openai/gpt-4o",
                api_call_count=1,
            )
            db.end_session("s_r206", end_reason="completed")

            sess = db.get_session("s_r206")
            assert sess["actual_cost_usd"] == pytest.approx(10.0)
            assert sess["estimated_cost_usd"] == pytest.approx(8.0)
            assert sess["effective_cost_usd"] == pytest.approx(15.0)
            assert sess["cost_status"] == "mixed"

            with db._lock:
                smu = db._conn.execute(
                    "SELECT estimated_cost_usd, actual_cost_usd, effective_cost_usd, cost_status "
                    "FROM session_model_usage WHERE session_id = ? AND task = ''",
                    ("s_r206",),
                ).fetchone()
            assert smu is not None
            assert float(smu["actual_cost_usd"]) == pytest.approx(10.0)
            assert float(smu["estimated_cost_usd"]) == pytest.approx(8.0)
            assert float(smu["effective_cost_usd"]) == pytest.approx(15.0)
            assert smu["cost_status"] == "mixed"

            # min_cost=12 MUST include ($15 >= $12); max_cost=12 MUST exclude ($15 > $12)
            assert [r["id"] for r in db.list_prune_candidates(min_cost=12.0)] == ["s_r206"]
            assert [r["id"] for r in db.list_prune_candidates(max_cost=12.0)] == []
            # Tight boundaries around $15.00
            assert [r["id"] for r in db.list_prune_candidates(min_cost=15.0)] == ["s_r206"]
            assert [r["id"] for r in db.list_prune_candidates(min_cost=15.01)] == []
            assert [r["id"] for r in db.list_prune_candidates(max_cost=15.0)] == ["s_r206"]
            assert [r["id"] for r in db.list_prune_candidates(max_cost=14.99)] == []
        finally:
            db.close()

    def test_mixed_cost_order_independence_overcount_and_zero_actual(self, tmp_path):
        """Reverse order, actual < estimated, zero-cost actual, and pure sessions."""
        db = _make_db(tmp_path)
        try:
            # Reverse order (estimated $5 first, then actual $10 / est $3) -> $15
            db.create_session("s_rev", source="cli", model="m1")
            db.update_token_counts(
                "s_rev",
                input_tokens=100,
                estimated_cost_usd=5.0,
                actual_cost_usd=None,
                cost_status="estimated",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.update_token_counts(
                "s_rev",
                input_tokens=100,
                estimated_cost_usd=3.0,
                actual_cost_usd=10.0,
                cost_status="actual",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.end_session("s_rev", end_reason="completed")

            # Actual < estimated on Call A ($3 actual, $10 est) + Call B ($5 est) -> $8
            # (Legacy MAX(15, 3) wrongly overcounted this as $15!)
            db.create_session("s_act_lower", source="cli", model="m1")
            db.update_token_counts(
                "s_act_lower",
                input_tokens=100,
                estimated_cost_usd=10.0,
                actual_cost_usd=3.0,
                cost_status="actual",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.update_token_counts(
                "s_act_lower",
                input_tokens=100,
                estimated_cost_usd=5.0,
                actual_cost_usd=None,
                cost_status="estimated",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.end_session("s_act_lower", end_reason="completed")

            # Zero-billed actual call ($0 actual, $4 est) + estimated $5 -> $5
            db.create_session("s_zero_act_mixed", source="cli", model="m1")
            db.update_token_counts(
                "s_zero_act_mixed",
                input_tokens=100,
                estimated_cost_usd=4.0,
                actual_cost_usd=0.0,
                cost_status="actual",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.update_token_counts(
                "s_zero_act_mixed",
                input_tokens=100,
                estimated_cost_usd=5.0,
                actual_cost_usd=None,
                cost_status="estimated",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.end_session("s_zero_act_mixed", end_reason="completed")

            # Pure zero-billed actual ($0 actual, $4 est) -> $0
            db.create_session("s_zero_act_only", source="cli", model="m1")
            db.update_token_counts(
                "s_zero_act_only",
                input_tokens=100,
                estimated_cost_usd=4.0,
                actual_cost_usd=0.0,
                cost_status="actual",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.end_session("s_zero_act_only", end_reason="completed")

            # Pure actual ($10 actual, $3 est) -> $10
            db.create_session("s_act_only", source="cli", model="m1")
            db.update_token_counts(
                "s_act_only",
                input_tokens=100,
                estimated_cost_usd=3.0,
                actual_cost_usd=10.0,
                cost_status="actual",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.end_session("s_act_only", end_reason="completed")

            # Pure estimated ($6 est) -> $6
            db.create_session("s_est_only", source="cli", model="m1")
            db.update_token_counts(
                "s_est_only",
                input_tokens=100,
                estimated_cost_usd=6.0,
                actual_cost_usd=None,
                cost_status="estimated",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            db.end_session("s_est_only", end_reason="completed")

            assert db.get_session("s_rev")["effective_cost_usd"] == pytest.approx(15.0)
            assert db.get_session("s_act_lower")["effective_cost_usd"] == pytest.approx(8.0)
            assert db.get_session("s_zero_act_mixed")["effective_cost_usd"] == pytest.approx(5.0)
            assert db.get_session("s_zero_act_only")["effective_cost_usd"] == pytest.approx(0.0)
            assert db.get_session("s_act_only")["effective_cost_usd"] == pytest.approx(10.0)
            assert db.get_session("s_est_only")["effective_cost_usd"] == pytest.approx(6.0)

            assert {r["id"] for r in db.list_prune_candidates(min_cost=12.0)} == {"s_rev"}
            assert {r["id"] for r in db.list_prune_candidates(min_cost=9.0)} == {
                "s_rev", "s_act_only"
            }
            assert {r["id"] for r in db.list_prune_candidates(min_cost=7.0, max_cost=9.0)} == {
                "s_act_lower"
            }
            assert {r["id"] for r in db.list_prune_candidates(max_cost=1.0)} == {
                "s_zero_act_only"
            }
            assert {r["id"] for r in db.list_prune_candidates(max_cost=5.5)} == {
                "s_zero_act_only", "s_zero_act_mixed"
            }
        finally:
            db.close()

    def test_async_queue_coalescing_preserves_mixed_actual_and_estimated(self, tmp_path):
        """Backlog coalescing must never collapse actual + estimated-only deltas."""
        db = _make_db(tmp_path)
        try:
            # Verify _coalesce_token_deltas directly even when cost_status is omitted
            batch = [
                (
                    "s_q",
                    {
                        "input_tokens": 100,
                        "estimated_cost_usd": 3.0,
                        "actual_cost_usd": 10.0,
                        "model": "m1",
                        "billing_provider": "openrouter",
                        "api_call_count": 1,
                    },
                ),
                (
                    "s_q",
                    {
                        "input_tokens": 200,
                        "estimated_cost_usd": 5.0,
                        "actual_cost_usd": None,
                        "model": "m1",
                        "billing_provider": "openrouter",
                        "api_call_count": 1,
                    },
                ),
            ]
            coalesced = db._coalesce_token_deltas(batch)
            assert len(coalesced) == 2

            db.create_session("s_q", source="cli", model="m1")
            db.queue_token_counts("s_q", **batch[0][1])
            db.queue_token_counts("s_q", **batch[1][1])
            db.end_session("s_q", end_reason="completed")

            # list_prune_candidates flushes queued deltas before evaluating cost
            assert [r["id"] for r in db.list_prune_candidates(min_cost=12.0)] == ["s_q"]
            assert [r["id"] for r in db.list_prune_candidates(max_cost=12.0)] == []
            row = db.get_session("s_q")
            assert row["effective_cost_usd"] == pytest.approx(15.0)
            assert row["cost_status"] == "mixed"
        finally:
            db.close()

    def test_legacy_db_without_effective_cost_column_readonly_and_upgrade(self, tmp_path):
        """Pre-migration DB works read-only and upgrades idempotently on writable open."""
        db_path = tmp_path / "legacy.db"
        db = SessionDB(db_path=db_path)
        db.create_session("s_leg_actual", source="cli", model="m1")
        db.update_token_counts(
            "s_leg_actual",
            input_tokens=100,
            estimated_cost_usd=3.0,
            actual_cost_usd=10.0,
            cost_status="actual",
            billing_provider="openrouter",
            model="m1",
            api_call_count=1,
        )
        db.end_session("s_leg_actual", end_reason="completed")
        db.create_session("s_leg_mixed", source="cli", model="m1")
        db.update_token_counts(
            "s_leg_mixed",
            input_tokens=100,
            estimated_cost_usd=1.0,
            actual_cost_usd=None,
            cost_status="estimated",
            billing_provider="gemini",
            model="g1",
            api_call_count=1,
        )
        db.update_token_counts(
            "s_leg_mixed",
            input_tokens=100,
            estimated_cost_usd=0.04,
            actual_cost_usd=0.05,
            cost_status="actual",
            billing_provider="openrouter",
            model="m1",
            api_call_count=1,
        )
        db.end_session("s_leg_mixed", end_reason="completed")
        db.close()

        # Simulate a pre-fix database by dropping effective_cost_usd from both tables
        raw = sqlite3.connect(db_path)
        raw.execute("ALTER TABLE sessions DROP COLUMN effective_cost_usd")
        raw.execute("ALTER TABLE session_model_usage DROP COLUMN effective_cost_usd")
        raw.commit()
        raw.close()

        # 1) Read-only open on legacy DB must not raise OperationalError
        ro = SessionDB(db_path=db_path, read_only=True)
        try:
            assert [r["id"] for r in ro.list_prune_candidates(min_cost=5.0)] == ["s_leg_actual"]
            assert [r["id"] for r in ro.list_prune_candidates(min_cost=1.04, max_cost=1.06)] == [
                "s_leg_mixed"
            ]
        finally:
            ro.close()

        # 2) Writable open adds effective_cost_usd idempotently and keeps SCHEMA_VERSION
        rw = SessionDB(db_path=db_path)
        try:
            ver = rw._conn.execute("SELECT version FROM schema_version").fetchone()[0]
            assert ver == SCHEMA_VERSION
            # Legacy rows start with effective_cost_usd IS NULL and still match filters
            assert rw.get_session("s_leg_actual")["effective_cost_usd"] is None
            assert [r["id"] for r in rw.list_prune_candidates(min_cost=5.0)] == ["s_leg_actual"]
            # Adding a new $5 estimated-only call to legacy $10-actual session seeds $10 -> $15!
            rw.update_token_counts(
                "s_leg_actual",
                input_tokens=100,
                estimated_cost_usd=5.0,
                actual_cost_usd=None,
                cost_status="estimated",
                billing_provider="openrouter",
                model="m1",
                api_call_count=1,
            )
            assert rw.get_session("s_leg_actual")["effective_cost_usd"] == pytest.approx(15.0)
            assert [r["id"] for r in rw.list_prune_candidates(min_cost=12.0)] == ["s_leg_actual"]
            assert [r["id"] for r in rw.list_prune_candidates(max_cost=12.0)] == ["s_leg_mixed"]
        finally:
            rw.close()

    def test_sessions_cmd_cost_filters_agree_on_effective_cost(
        self, tmp_path, monkeypatch, capsys
    ):
        """CLI sessions prune/export --dry-run --min-cost/--max-cost agree on $15."""
        import hermes_state
        from hermes_cli.sessions_cmd import cmd_sessions

        db_path = tmp_path / "cli_cost.db"
        db = SessionDB(db_path=db_path)
        try:
            db.create_session("s_cli_15", source="cli", model="openai/gpt-4o")
            db.update_token_counts(
                "s_cli_15",
                input_tokens=500,
                output_tokens=100,
                estimated_cost_usd=3.0,
                actual_cost_usd=10.0,
                cost_status="actual",
                cost_source="provider_cost_api",
                billing_provider="openrouter",
                model="openai/gpt-4o",
                api_call_count=1,
            )
            db.update_token_counts(
                "s_cli_15",
                input_tokens=500,
                output_tokens=100,
                estimated_cost_usd=5.0,
                actual_cost_usd=None,
                cost_status="estimated",
                cost_source="catalog",
                billing_provider="openrouter",
                model="openai/gpt-4o",
                api_call_count=1,
            )
            db.end_session("s_cli_15", end_reason="completed")
        finally:
            db.close()

        monkeypatch.setattr(
            hermes_state, "SessionDB", lambda *a, **kw: SessionDB(db_path=db_path)
        )

        def _base_args(**overrides):
            defaults = dict(
                sessions_action="prune",
                older_than=None,
                newer_than=None,
                before=None,
                after=None,
                source=None,
                title=None,
                end_reason=None,
                cwd=None,
                min_messages=None,
                max_messages=None,
                model=None,
                provider=None,
                user=None,
                chat_id=None,
                chat_type=None,
                branch=None,
                min_tokens=None,
                max_tokens=None,
                min_cost=None,
                max_cost=None,
                min_tool_calls=None,
                max_tool_calls=None,
                include_archived=False,
                dry_run=True,
                yes=False,
                session_id=None,
                format="jsonl",
                output="-",
                redact=False,
                only=None,
            )
            defaults.update(overrides)
            return argparse.Namespace(**defaults)

        # Prune --min-cost 12 selects s_cli_15; --max-cost 12 selects nothing
        cmd_sessions(_base_args(sessions_action="prune", min_cost=12.0))
        out = capsys.readouterr().out
        assert "1 session(s) match" in out
        assert "s_cli_15" in out

        cmd_sessions(_base_args(sessions_action="prune", max_cost=12.0))
        out = capsys.readouterr().out
        assert "No sessions match" in out

        # Export --dry-run --min-cost 12 selects s_cli_15; --max-cost 12 selects 0
        cmd_sessions(_base_args(sessions_action="export", min_cost=12.0))
        out = capsys.readouterr().out
        assert "Would export 1 session(s)" in out
        assert "s_cli_15" in out

        cmd_sessions(_base_args(sessions_action="export", max_cost=12.0))
        out = capsys.readouterr().out
        assert "Would export 0 session(s)" in out

    def test_conversation_loop_records_mixed_effective_cost_across_turns(self, tmp_path):
        """End-to-end conversation_loop: Turn A ($10 actual/$3 est) + Turn B (None/$5 est) = $15."""
        from agent.conversation_loop import run_conversation
        from tests.agent.test_media_413_and_usage_fixes import (
            _chat_resp,
            _make_minimal_loop_agent,
        )

        usage_a = SimpleNamespace(
            prompt_tokens=1000,
            completion_tokens=200,
            total_tokens=1200,
            cost=10.0,
        )
        usage_b = SimpleNamespace(
            prompt_tokens=2000,
            completion_tokens=400,
            total_tokens=2400,
        )
        agent, db = _make_minimal_loop_agent(
            tmp_path,
            base_url="https://openrouter.ai/api/v1",
            responses=[
                _chat_resp("turn A done", usage=usage_a),
                _chat_resp("turn B done", usage=usage_b),
            ],
        )
        estimates = iter(
            [
                CostResult(
                    amount_usd=Decimal("3.0"), status="estimated", source="catalog", label="est"
                ),
                CostResult(
                    amount_usd=Decimal("5.0"), status="estimated", source="catalog", label="est"
                ),
            ]
        )

        def _fake_build_turn_context(ag, user_message, *_a, **_kw):
            return SimpleNamespace(
                user_message=user_message,
                original_user_message=user_message,
                messages=[{"role": "user", "content": user_message}],
                conversation_history=[],
                active_system_prompt="sys",
                effective_task_id="t1",
                turn_id="turn1",
                current_turn_user_idx=0,
                should_review_memory=False,
                plugin_user_context=None,
                ext_prefetch_cache=None,
                preflight_compression_blocked=False,
            )

        try:
            with patch(
                "agent.conversation_loop.build_turn_context",
                side_effect=_fake_build_turn_context,
            ), patch(
                "agent.conversation_loop.estimate_usage_cost",
                side_effect=lambda *_a, **_kw: next(estimates),
            ), patch(
                "agent.agent_runtime_helpers.repair_message_sequence_with_cursor",
                return_value=0,
            ), patch(
                "agent.turn_finalizer.finalize_turn",
                side_effect=lambda ag, **kw: {
                    "final_response": kw["final_response"],
                    "completed": True,
                },
            ):
                run_conversation(agent, "turn A")
                run_conversation(agent, "turn B")

            assert agent.session_actual_cost_usd == pytest.approx(10.0)
            assert agent.session_estimated_cost_usd == pytest.approx(8.0)
            assert agent.session_effective_cost_usd == pytest.approx(15.0)
            assert agent.session_cost_status == "mixed"

            db.flush_token_counts()
            db.end_session(agent.session_id, end_reason="completed")
            row = db.get_session(agent.session_id)
            assert row is not None
            assert row["actual_cost_usd"] == pytest.approx(10.0)
            assert row["estimated_cost_usd"] == pytest.approx(8.0)
            assert row["effective_cost_usd"] == pytest.approx(15.0)
            assert row["cost_status"] == "mixed"

            assert [r["id"] for r in db.list_prune_candidates(min_cost=12.0)] == [
                agent.session_id
            ]
            assert [r["id"] for r in db.list_prune_candidates(max_cost=12.0)] == []
        finally:
            db.close()
