"""M2.3 regression tests for hermes_cli/goals.py and gateway offload (T2-P1-7)."""

from __future__ import annotations

import asyncio
import os
import threading
import time
from datetime import datetime
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest


@pytest.fixture()
def isolated_goals_home(tmp_path, monkeypatch):
    from hermes_cli import goals

    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("HERMES_HOME", str(home))
    goals.close_cached_dbs()
    yield home
    goals.close_cached_dbs()


class TestDBCacheThreadSafetyAndCleanup:
    def test_concurrent_get_session_db_returns_single_instance_and_closes_duplicates(
        self, isolated_goals_home, monkeypatch
    ):
        from hermes_cli import goals

        created = []
        closed = []
        barrier = threading.Barrier(4)

        class FakeDB:
            def __init__(self):
                self._conn = object()
                created.append(self)

            def close(self):
                self._conn = None
                closed.append(self)

        monkeypatch.setattr("hermes_state.SessionDB", FakeDB)

        results = []

        def worker():
            barrier.wait(timeout=5)
            results.append(goals._get_session_db())

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5)

        assert len(results) == 4
        assert len({id(r) for r in results}) == 1
        # Any extra FakeDB created during the race must have been closed.
        assert len(closed) == len(created) - 1

        # Externally closed DB (_conn is None) is evicted and reopened on next call.
        results[0].close()
        reopened = goals._get_session_db()
        assert reopened is not results[0]

        goals.close_cached_dbs()
        assert goals._DB_CACHE == {}
        assert reopened._conn is None


class TestBudgetAndWaitBarrierValidation:
    def test_final_turn_wait_pauses_for_budget_instead_of_parking(self, isolated_goals_home):
        from hermes_cli import goals
        from hermes_cli.goals import GoalManager

        mgr = GoalManager(session_id="final-wait")
        mgr.set("finish work", max_turns=1)

        with patch.object(
            goals,
            "judge_goal",
            return_value=("wait", "still building", False, {"seconds": 60}, False),
        ):
            decision = mgr.evaluate_after_turn("started build")

        assert decision["status"] == "paused"
        assert decision["should_continue"] is False
        assert mgr.state.waiting_on_pid is None
        assert mgr.state.waiting_on_session is None
        assert mgr.state.waiting_until == 0.0

    def test_final_turn_done_still_marks_done(self, isolated_goals_home):
        from hermes_cli import goals
        from hermes_cli.goals import GoalManager

        mgr = GoalManager(session_id="final-done")
        mgr.set("finish work", max_turns=1)

        with patch.object(
            goals,
            "judge_goal",
            return_value=("done", "verified", False, None, False),
        ):
            decision = mgr.evaluate_after_turn("done")

        assert decision["status"] == "done"
        assert decision["verdict"] == "done"

    def test_invalid_judge_wait_pid_and_session_downgrade_to_continue(self, isolated_goals_home):
        from hermes_cli import goals
        from hermes_cli.goals import GoalManager

        mgr = GoalManager(session_id="wait-validate", default_max_turns=10)
        mgr.set("ship it")

        # 1) Unknown / self / exited PIDs or missing background_processes downgrade to continue.
        bad_cases = [
            ({"pid": 1}, []),
            ({"pid": os.getpid()}, [{"pid": os.getpid(), "status": "running"}]),
            ({"pid": 999999}, None),
            ({"pid": 4242}, [{"pid": 4242, "status": "exited"}]),
            ({"session_id": "missing-sess"}, [{"session_id": "other", "pid": 4242, "status": "running"}]),
        ]
        for directive, bg in bad_cases:
            with patch.object(
                goals,
                "judge_goal",
                return_value=("wait", "waiting", False, directive, False),
            ):
                d = mgr.evaluate_after_turn("working", background_processes=bg)
            assert d["verdict"] == "continue"
            assert d["should_continue"] is True
            assert mgr.state.waiting_on_pid is None
            assert mgr.state.waiting_on_session is None

        # 2) Valid running session_id is accepted.
        with patch.object(
            goals,
            "judge_goal",
            return_value=("wait", "watching", False, {"session_id": "bg-1"}, False),
        ):
            d_ok = mgr.evaluate_after_turn(
                "started bg",
                background_processes=[{"session_id": "bg-1", "pid": os.getpid() + 500, "status": "running"}],
            )
        assert d_ok["verdict"] == "wait"
        assert mgr.state.waiting_on_session == "bg-1"

    def test_wait_for_seconds_rejects_bool_and_clamps_to_max(self, isolated_goals_home):
        from hermes_cli.goals import GoalManager, MAX_WAIT_FOR_SECONDS, _parse_judge_response

        # Parser rejects bools in _first_int and clamps wait_for_seconds.
        v_bool, _r, _pf, wd_bool = _parse_judge_response(
            '{"verdict": "wait", "wait_on_pid": true, "wait_for_seconds": true, "reason": "r"}'
        )
        assert v_bool == "continue"
        assert wd_bool is None

        v_big, _r, _pf, wd_big = _parse_judge_response(
            '{"verdict": "wait", "wait_for_seconds": 100000000, "reason": "cooldown"}'
        )
        assert v_big == "wait"
        assert wd_big == {"seconds": MAX_WAIT_FOR_SECONDS}

        mgr = GoalManager(session_id="clamp-secs")
        mgr.set("g")
        with pytest.raises(ValueError):
            mgr.wait_for_seconds(True)
        with pytest.raises(ValueError):
            mgr.wait_for_seconds(0)

        before = time.time()
        state = mgr.wait_for_seconds(10**8, reason="huge")
        assert before + MAX_WAIT_FOR_SECONDS - 5 <= state.waiting_until <= time.time() + MAX_WAIT_FOR_SECONDS + 5


class TestMaxTurnsAndResumeValidation:
    def test_set_rejects_invalid_max_turns_and_init_and_from_json_sanitize(self, isolated_goals_home):
        from hermes_cli.goals import DEFAULT_MAX_TURNS, GoalManager, GoalState

        mgr = GoalManager(session_id="mt-val", default_max_turns=-3)
        assert mgr.default_max_turns == DEFAULT_MAX_TURNS

        for bad in (-1, 0, True, False, "not-an-int"):
            with pytest.raises(ValueError):
                mgr.set("goal", max_turns=bad)

        st = GoalState.from_json('{"goal": "legacy", "max_turns": -5}')
        assert st.max_turns == 1

    def test_resume_resets_parse_and_transport_failure_streaks(self, isolated_goals_home):
        from hermes_cli import goals
        from hermes_cli.goals import (
            DEFAULT_MAX_CONSECUTIVE_PARSE_FAILURES,
            GoalManager,
            save_goal,
        )

        mgr = GoalManager(session_id="resume-reset")
        state = mgr.set("do work", max_turns=10)
        state.consecutive_parse_failures = DEFAULT_MAX_CONSECUTIVE_PARSE_FAILURES
        state.consecutive_transport_failures = 5
        state.status = "paused"
        save_goal("resume-reset", state)

        resumed = mgr.resume()
        assert resumed is not None
        assert resumed.consecutive_parse_failures == 0
        assert resumed.consecutive_transport_failures == 0

        # A single transient failure after resume must NOT immediately re-pause.
        with patch.object(
            goals,
            "judge_goal",
            return_value=("continue", "glitch", True, None, True),
        ):
            d = mgr.evaluate_after_turn("step")
        assert d["status"] == "active"
        assert d["should_continue"] is True


class TestKanbanGoalLoopFailureCaps:
    @pytest.mark.parametrize(
        ("parse_failed", "transport_failed", "expected_cap"),
        [
            (True, False, 3),
            (False, True, 5),
        ],
        ids=("parse-cap", "transport-cap"),
    )
    def test_run_kanban_goal_loop_stops_and_blocks_on_consecutive_judge_failures(
        self, monkeypatch, parse_failed, transport_failed, expected_cap
    ):
        from hermes_cli import goals

        blocked_reasons = []
        turns_ran = []

        monkeypatch.setattr(
            goals,
            "judge_goal",
            lambda _g, _r, **_kw: ("continue", "judge failed", parse_failed, None, transport_failed),
        )

        res = goals.run_kanban_goal_loop(
            task_id="kb-1",
            goal_text="ship card",
            run_turn=lambda p: turns_ran.append(p) or "reply",
            task_status_fn=lambda: "running",
            block_fn=lambda reason: blocked_reasons.append(reason),
            max_turns=20,
            first_response="initial",
        )

        assert res["outcome"] == "stopped"
        assert res["turns_used"] == expected_cap
        assert len(turns_ran) == expected_cap - 1
        assert len(blocked_reasons) == 1


class TestGatewayPostTurnGoalContinuationOffload:
    def test_post_turn_goal_continuation_runs_off_event_loop(self, isolated_goals_home):
        """T2-P1-7: gateway _post_turn_goal_continuation offloads blocking GoalManager work via asyncio.to_thread."""
        from gateway.config import GatewayConfig, Platform, PlatformConfig
        from gateway.run import GatewayRunner
        from gateway.session import SessionEntry, SessionSource, build_session_key
        from hermes_cli import goals
        from hermes_cli.goals import GoalManager

        src = SessionSource(
            platform=Platform.TELEGRAM,
            user_id="u1",
            chat_id="c1",
            user_name="tester",
            chat_type="dm",
        )
        runner = object.__new__(GatewayRunner)
        runner.config = GatewayConfig(
            platforms={Platform.TELEGRAM: PlatformConfig(enabled=True, token="***")},
        )
        runner.adapters = {}
        runner._queued_events = {}
        entry = SessionEntry(
            session_key=build_session_key(src),
            session_id="gw-offload-sid",
            created_at=datetime.now(),
            updated_at=datetime.now(),
            platform=Platform.TELEGRAM,
            chat_type="dm",
        )
        GoalManager(entry.session_id).set("offload test")

        async def _scenario():
            loop_thread_id = threading.get_ident()
            judge_threads = []
            heartbeat_ticks = 0
            done_flag = False

            def slow_judge(*args, **kwargs):
                judge_threads.append(threading.get_ident())
                time.sleep(0.08)
                return ("done", "all set", False, None, False)

            async def ticker():
                nonlocal heartbeat_ticks
                while not done_flag:
                    heartbeat_ticks += 1
                    await asyncio.sleep(0.01)

            with patch.object(goals, "judge_goal", side_effect=slow_judge):
                task = asyncio.create_task(ticker())
                try:
                    await runner._post_turn_goal_continuation(
                        session_entry=entry,
                        source=src,
                        final_response="finished",
                    )
                finally:
                    done_flag = True
                    await task

            assert len(judge_threads) == 1
            assert judge_threads[0] != loop_thread_id, "evaluate_after_turn ran on the event loop thread"
            assert heartbeat_ticks >= 3, f"event loop appeared stalled (ticks={heartbeat_ticks})"

        asyncio.run(_scenario())
