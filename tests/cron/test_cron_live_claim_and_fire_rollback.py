"""Regression tests for M4 Cron live claim preservation & fire_due rollback (GWC-04, GWC-10a).

Covers:
  - GWC-04: tick() skips issuing a fresh claim / advancing next_run_at for jobs
    already in _running_job_ids, refreshes an existing expired live run_claim
    instead of clearing it to None or rewinding next_run_at, and preserves the
    existing teardown-window contract when run_claim is already None.
  - GWC-10a: Built-in CronScheduler.fire_due() releases the on-disk fire_claim /
    run_claim if create_execution() or run_one_job() fails (or get_job returns
    None), preventing a 300s stale-claim wedge.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import pytest


@pytest.fixture(autouse=True)
def _clean_scheduler_globals():
    import cron.scheduler as sched

    sched._running_job_ids.clear()
    sched._running_job_profiles.clear()
    sched._interrupted_job_ids.clear()
    yield
    sched._running_job_ids.clear()
    sched._running_job_profiles.clear()
    sched._interrupted_job_ids.clear()


def _seed_interval_job(
    home: Path,
    job_id: str,
    *,
    next_run_at: str,
    run_claim: dict | None = None,
) -> None:
    import cron.jobs as jobs

    cron_dir = home / "cron"
    cron_dir.mkdir(parents=True, exist_ok=True)
    record = {
        "id": job_id,
        "name": job_id,
        "prompt": "heartbeat check",
        "schedule": {"kind": "interval", "minutes": 5},
        "next_run_at": next_run_at,
        "enabled": True,
        "state": "active",
    }
    if run_claim is not None:
        record["run_claim"] = run_claim
    with jobs.use_cron_store(home):
        jobs.save_jobs([record])


class TestGWC04LiveClaimPreservation:
    """GWC-04: tick() must not wipe an active running job's expired run_claim."""

    def test_tick_refreshes_expired_claim_for_live_running_job_and_blocks_peer_claim(
        self, tmp_path, monkeypatch
    ):
        import cron.jobs as jobs
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        now = datetime.now(timezone.utc)
        stale_claim_ts = (now - timedelta(hours=3)).isoformat()
        past_next_run = (now - timedelta(minutes=10)).isoformat()
        future_next_run = (now + timedelta(minutes=10)).isoformat()

        # Simulate a job currently running in-process whose disk run_claim aged past TTL
        owner = jobs._machine_id()
        _seed_interval_job(
            tmp_path,
            "live-long-job",
            next_run_at=past_next_run,
            run_claim={"at": stale_claim_ts, "by": owner},
        )
        with jobs.use_cron_store(tmp_path):
            # Advance next_run_at as the initial dispatch did, leaving stale run_claim
            all_jobs = jobs.load_jobs()
            all_jobs[0]["next_run_at"] = future_next_run
            jobs.save_jobs(all_jobs)

            sched._running_job_ids.add("live-long-job")
            try:
                assert sched.tick(verbose=False, sync=False) == 0
                reloaded = jobs.get_job("live-long-job")
                assert reloaded is not None
                claim = reloaded.get("run_claim")
                assert isinstance(claim, dict), "live running job's run_claim must not be cleared"
                assert claim.get("by") == owner
                # Claim timestamp should be refreshed (newer than stale_claim_ts)
                assert datetime.fromisoformat(claim["at"]) > datetime.fromisoformat(stale_claim_ts)
                # next_run_at must not be rewound into the past
                assert reloaded["next_run_at"] == future_next_run

                # A competing process checking due jobs or fire_claim cannot double-fire
                assert jobs.get_due_jobs() == []
                assert jobs.claim_job_for_fire("live-long-job") is False
            finally:
                sched._running_job_ids.discard("live-long-job")

    def test_tick_preserves_none_claim_in_teardown_race_window(self, tmp_path, monkeypatch):
        """Compatibility check with existing teardown-window tests."""
        import cron.jobs as jobs
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        due_next = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
        _seed_interval_job(tmp_path, "teardown-job", next_run_at=due_next, run_claim=None)

        with jobs.use_cron_store(tmp_path):
            sched._running_job_ids.add("teardown-job")
            try:
                assert sched.tick(verbose=False, sync=False) == 0
                reloaded = jobs.get_job("teardown-job")
                assert reloaded is not None
                assert reloaded.get("run_claim") is None
                assert reloaded["next_run_at"] == due_next
            finally:
                sched._running_job_ids.discard("teardown-job")


class TestGWC10aFireDueClaimRollback:
    """GWC-10a: CronScheduler.fire_due() releases disk claim on pre-completion errors."""

    def test_fire_due_releases_claim_when_create_execution_or_run_fails(
        self, tmp_path, monkeypatch
    ):
        import cron.jobs as jobs
        import cron.executions as executions
        import cron.scheduler as sched
        from cron.scheduler_provider import InProcessCronScheduler

        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        monkeypatch.setattr(sched, "_hermes_home", tmp_path)

        with jobs.use_cron_store(tmp_path):
            job = jobs.create_job(prompt="ping", schedule="every 5m", name="fire-fail")
            jid = job["id"]

            provider = InProcessCronScheduler()
            with patch.object(
                executions, "create_execution", side_effect=RuntimeError("exec db boom")
            ):
                with pytest.raises(RuntimeError, match="exec db boom"):
                    provider.fire_due(jid)

            reloaded = jobs.get_job(jid)
            assert reloaded is not None
            assert reloaded.get("fire_claim") is None
            assert reloaded.get("run_claim") is None
            # Job must be immediately claimable again (not wedged for 300s)
            assert jobs.claim_job_for_fire(jid) is True
            # Clean up the test claim via mark_job_run
            jobs.mark_job_run(jid, success=True)

            # Also verify release when run_one_job raises
            with patch.object(
                executions, "create_execution", return_value={"id": "exec-1"}
            ), patch.object(
                sched, "run_one_job", side_effect=RuntimeError("runner boom")
            ):
                with pytest.raises(RuntimeError, match="runner boom"):
                    provider.fire_due(jid)

            reloaded2 = jobs.get_job(jid)
            assert reloaded2 is not None
            assert reloaded2.get("fire_claim") is None
            assert reloaded2.get("run_claim") is None
            assert jobs.claim_job_for_fire(jid) is True
