"""M2.3 regression tests for cron/scheduler.py (T2-P0-5, T2-P0-6, T2-P2-2)."""

from __future__ import annotations

import os
import threading
import time
from concurrent.futures import Future
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest


def _seed_due_interval_job(tmp_path, job_id="due-job", next_run_at=None):
    import cron.jobs as jobs

    cron_dir = tmp_path / "cron"
    cron_dir.mkdir(parents=True, exist_ok=True)
    due_iso = next_run_at or (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    jobs.save_jobs([
        {
            "id": job_id,
            "name": job_id,
            "prompt": "run me",
            "schedule": {"kind": "interval", "minutes": 5},
            "next_run_at": due_iso,
            "enabled": True,
            "state": "scheduled",
        }
    ])
    return due_iso


class TestTickShutdownAndSubmitRollback:
    """T2-P2-2: shutdown and dispatch failures must not advance next_run_at or wedge run_claim."""

    def test_shutdown_before_get_due_jobs_skips_store_scan(self, tmp_path, monkeypatch):
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        get_due = MagicMock()
        advance = MagicMock()
        with patch.object(sched, "_interpreter_shutting_down", return_value=True), \
             patch.object(sched, "get_due_jobs", get_due), \
             patch.object(sched, "advance_next_runs", advance):
            assert sched.tick(verbose=False, sync=True) == 0

        get_due.assert_not_called()
        advance.assert_not_called()

    def test_shutdown_before_advance_releases_claims_without_advancing(self, tmp_path, monkeypatch):
        import cron.jobs as jobs
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        with jobs.use_cron_store(tmp_path):
            old_next = _seed_due_interval_job(tmp_path, "shut-mid")
            checks = [0]

            def shutdown_after_scan(exc=None):
                checks[0] += 1
                # Calls 1 & 2 (pre-lock + post-lock before get_due_jobs) return False;
                # Call 3 (before advance_next_runs) returns True.
                return checks[0] >= 3

            with patch.object(sched, "_interpreter_shutting_down", side_effect=shutdown_after_scan), \
                 patch.object(sched, "advance_next_runs") as mock_adv:
                assert sched.tick(verbose=False, sync=True) == 0

            mock_adv.assert_not_called()
            reloaded = jobs.get_job("shut-mid")
            assert reloaded["next_run_at"] == old_next
            assert reloaded.get("run_claim") is None

    def test_submit_failure_rolls_back_next_run_at_and_run_claim(self, tmp_path, monkeypatch):
        import cron.jobs as jobs
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)

        class BrokenPool:
            def submit(self, _fn):
                raise RuntimeError("pool broken")

        with jobs.use_cron_store(tmp_path):
            old_next = _seed_due_interval_job(tmp_path, "sub-fail")
            with patch.object(sched, "create_execution", return_value={"id": "exec-1"}), \
                 patch.object(sched, "finish_execution") as mock_finish, \
                 patch.object(sched, "_get_parallel_pool", return_value=BrokenPool()):
                assert sched.tick(verbose=False, sync=False) == 0

            mock_finish.assert_called_once()
            reloaded = jobs.get_job("sub-fail")
            assert reloaded["next_run_at"] == old_next
            assert reloaded.get("run_claim") is None
            assert "sub-fail" not in sched.get_running_job_ids()

    def test_create_execution_failure_rolls_back_next_run_at_and_run_claim(self, tmp_path, monkeypatch):
        import cron.jobs as jobs
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        with jobs.use_cron_store(tmp_path):
            old_next = _seed_due_interval_job(tmp_path, "exec-fail")
            with patch.object(sched, "create_execution", side_effect=OSError("db locked")), \
                 patch.object(sched, "finish_execution") as mock_finish:
                assert sched.tick(verbose=False, sync=False) == 0

            mock_finish.assert_not_called()
            reloaded = jobs.get_job("exec-fail")
            assert reloaded["next_run_at"] == old_next
            assert reloaded.get("run_claim") is None
            assert "exec-fail" not in sched.get_running_job_ids()

    def test_already_running_job_rolls_back_fresh_tick_claim(self, tmp_path, monkeypatch):
        import cron.jobs as jobs
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        with jobs.use_cron_store(tmp_path):
            old_next = _seed_due_interval_job(tmp_path, "already-live")
            sched._running_job_ids.add("already-live")
            try:
                assert sched.tick(verbose=False, sync=False) == 0
                reloaded = jobs.get_job("already-live")
                # This tick minted a fresh run_claim and advanced next_run_at,
                # then skipped dispatch because the job was still in
                # _running_job_ids (e.g. overlapping mark_job_run() -> finally:
                # discard()). Rolling back prevents a 30-min orphaned claim wedge.
                assert reloaded["next_run_at"] == old_next
                assert reloaded.get("run_claim") is None
            finally:
                sched._running_job_ids.discard("already-live")


class TestLlmPrerunWorkdirAndAsyncSweep:
    """T2-P2-2: LLM pre-run script workdir and async _remaining lock."""

    def test_llm_prerun_script_receives_validated_workdir(self, tmp_path, monkeypatch):
        import cron.scheduler as sched

        workdir = tmp_path / "project"
        workdir.mkdir()
        seen_workdirs = []

        def fake_script(job, script_path, workdir=None):
            seen_workdirs.append(workdir)
            return True, '{"wakeAgent": false}'

        job = {
            "id": "llm-workdir",
            "name": "llm-workdir",
            "prompt": "check",
            "script": "check.sh",
            "workdir": str(workdir),
        }
        with patch.object(sched, "_hermes_home", tmp_path), \
             patch.object(sched, "_run_job_script_with_claim_heartbeat", side_effect=fake_script):
            ok, _doc, resp, err = sched.run_job(job)

        assert ok is True and err is None and "[SILENT]" in resp
        assert seen_workdirs == [str(workdir)]

    def test_async_tick_sweeps_mcp_orphans_exactly_once_under_concurrency(self, tmp_path, monkeypatch):
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        n_jobs = 8
        jobs_list = [{"id": f"async-{i}", "name": f"async-{i}"} for i in range(n_jobs)]
        sweep_calls = []
        sweep_done = threading.Event()

        def fake_sweep():
            sweep_calls.append(threading.get_ident())
            if len(sweep_calls) >= 1:
                sweep_done.set()

        class ImmediateMultiPool:
            def submit(self, fn):
                f = Future()
                # Complete via worker threads concurrently after callback attachment.
                threading.Thread(
                    target=lambda: (time.sleep(0.01), f.set_result(True)),
                    daemon=True,
                ).start()
                return f

        with patch.object(sched, "get_due_jobs", return_value=jobs_list), \
             patch.object(sched, "advance_next_runs"), \
             patch.object(sched, "create_execution", side_effect=lambda jid, **kw: {"id": f"e-{jid}"}), \
             patch.object(sched, "_get_parallel_pool", return_value=ImmediateMultiPool()), \
             patch("tools.mcp_tool._kill_orphaned_mcp_children", side_effect=fake_sweep):
            res = sched.tick(verbose=False, sync=False)
            assert res == n_jobs
            assert sweep_done.wait(timeout=5)
            time.sleep(0.05)

        assert len(sweep_calls) == 1, f"expected 1 MCP sweep, got {len(sweep_calls)}"


class TestYieldToLiveGatewayAndLlmRecurringHeartbeat:
    """T2-P0-5: _is_live_gateway_active_for_home, tick(yield_to_live_gateway=True), and LLM heartbeat."""

    def test_tick_yields_when_external_gateway_active(self, tmp_path, monkeypatch):
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        get_due = MagicMock()
        with patch.object(sched, "_is_live_gateway_active_for_home", return_value=True), \
             patch.object(sched, "get_due_jobs", get_due):
            assert sched.tick(verbose=False, sync=True, yield_to_live_gateway=True) == 0

        get_due.assert_not_called()

    def test_is_live_gateway_active_ignores_self_pid_checks_served_profiles_and_fails_open(
        self, tmp_path, monkeypatch
    ):
        import cron.scheduler as sched
        import gateway.status as status_mod

        root_home = tmp_path / "hermes"
        prof_home = root_home / "profiles" / "coder"
        prof_home.mkdir(parents=True)

        # 1) Own PID is never treated as a competing gateway.
        monkeypatch.setattr(
            status_mod,
            "resolve_gateway_liveness",
            lambda **kw: SimpleNamespace(running=True, pid=os.getpid(), probe_error=False),
        )
        assert sched._is_live_gateway_active_for_home(prof_home) is False

        # 2) probe_error fails open (False) so cron is never starved.
        monkeypatch.setattr(
            status_mod,
            "resolve_gateway_liveness",
            lambda **kw: SimpleNamespace(running=False, pid=None, probe_error=True),
        )
        assert sched._is_live_gateway_active_for_home(prof_home) is False

        # 3) Multiplex fallback: root gateway live with different PID + profile in served_profiles -> True.
        def multiplex_probe(*, profile_dir=None, **_kw):
            if Path(profile_dir) == root_home.resolve():
                return SimpleNamespace(running=True, pid=os.getpid() + 1000, probe_error=False)
            return SimpleNamespace(running=False, pid=None, probe_error=False)

        monkeypatch.setattr(status_mod, "resolve_gateway_liveness", multiplex_probe)
        monkeypatch.setattr(
            status_mod,
            "read_runtime_status",
            lambda _path=None: {"served_profiles": ["default", "coder"]},
        )
        assert sched._is_live_gateway_active_for_home(prof_home) is True

    def test_run_job_llm_heartbeats_recurring_claim_when_timeout_zero(self, tmp_path, monkeypatch):
        import cron.scheduler as sched

        monkeypatch.setenv("HERMES_CRON_TIMEOUT", "0")
        monkeypatch.setenv("HERMES_CRON_SESSION_DB_TIMEOUT", "0")
        monkeypatch.setattr(sched, "_RUN_CLAIM_HEARTBEAT_SECONDS", 0.01)

        hb_calls = []
        hb_seen = threading.Event()

        def fake_hb(job_id, *, expected_owner):
            hb_calls.append((job_id, expected_owner))
            hb_seen.set()
            return True

        class SlowFakeAgent:
            def __init__(self, *args, **kwargs):
                pass

            def run_conversation(self, prompt):
                assert hb_seen.wait(timeout=2), "LLM recurring job did not heartbeat claim"
                return {"final_response": "done"}

            def close(self):
                pass

        job = {
            "id": "llm-rec-hb",
            "name": "llm-rec-hb",
            "prompt": "hello",
            "schedule": {"kind": "interval", "minutes": 5},
            "run_claim": {"at": "2026-01-01T00:00:00+00:00", "by": "rec-owner"},
        }
        runtime = {
            "api_key": "k",
            "base_url": "https://example.invalid/v1",
            "provider": "openrouter",
            "api_mode": "chat_completions",
        }
        with patch.object(sched, "_hermes_home", tmp_path), \
             patch.object(sched, "_resolve_origin", return_value=None), \
             patch.object(sched, "heartbeat_run_claim", side_effect=fake_hb), \
             patch("hermes_cli.env_loader.load_hermes_dotenv"), \
             patch("hermes_cli.env_loader.reset_secret_source_cache"), \
             patch("hermes_state.SessionDB", return_value=MagicMock()), \
             patch("hermes_cli.runtime_provider.resolve_runtime_provider", return_value=runtime), \
             patch("run_agent.AIAgent", SlowFakeAgent):
            ok, _doc, final, err = sched.run_job(job)

        assert ok is True and err is None and final == "done"
        assert ("llm-rec-hb", "rec-owner") in hb_calls
