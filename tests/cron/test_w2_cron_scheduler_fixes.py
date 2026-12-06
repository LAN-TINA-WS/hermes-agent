"""Wave 2 regression tests for cron/scheduler.py fixes (#210 #11a, #11b, #11c).

Covers:
  11a. _send_media_via_adapter() returns error strings on failed attachments
       (SendResult(success=False), dict failure, None, exceptions, TimeoutError,
       unavailable loop) and propagates them into delivery_errors / adapter_ok
       so media-only jobs do not falsely report "delivered" and standalone
       fallback runs when appropriate.
  11b. Profile home tracking alongside _running_job_ids so
       mark_running_jobs_interrupted() enters use_cron_store(profile_home)
       and updates secondary profiles' jobs.json under multiplex_profiles.
  11c. _submit_with_guard() adds jobs skipped due to _running_job_ids overlap
       to _aborted_dispatch_ids so fresh run_claim + advanced next_run_at
       minted by the overlapping tick are rolled back instead of wedging 30m.
"""

from __future__ import annotations

import threading
import time
from concurrent.futures import Future
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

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


def _make_safe_media_file(tmp_path: Path, monkeypatch, name: str, data: bytes = b"img") -> Path:
    root = tmp_path / "media-cache"
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    monkeypatch.setattr("gateway.platforms.base.MEDIA_DELIVERY_SAFE_ROOTS", (root,))
    return path.resolve()


def _seed_due_job(home: Path, job_id: str, *, next_run_at: str | None = None) -> str:
    import cron.jobs as jobs

    cron_dir = home / "cron"
    cron_dir.mkdir(parents=True, exist_ok=True)
    due_iso = next_run_at or (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    with jobs.use_cron_store(home):
        jobs.save_jobs([
            {
                "id": job_id,
                "name": job_id,
                "prompt": "check",
                "schedule": {"kind": "interval", "minutes": 5},
                "next_run_at": due_iso,
                "enabled": True,
                "state": "scheduled",
            }
        ])
    return due_iso


# ---------------------------------------------------------------------------
# #11(a): _send_media_via_adapter error reporting & _deliver_result propagation
# ---------------------------------------------------------------------------


class TestSendMediaViaAdapterErrorReporting:
    def test_returns_empty_list_on_success(self, tmp_path, monkeypatch):
        from cron.scheduler import _send_media_via_adapter
        from gateway.platforms.base import SendResult

        photo = _make_safe_media_file(tmp_path, monkeypatch, "ok.png")
        adapter = MagicMock()
        adapter.send_image_file = AsyncMock()

        def fake_schedule(coro, _loop):
            coro.close()
            f = Future()
            f.set_result(SendResult(success=True, message_id="m1"))
            return f

        with patch("agent.async_utils.safe_schedule_threadsafe", side_effect=fake_schedule):
            errors = _send_media_via_adapter(
                adapter, "chat-1", [(str(photo), False)], None, MagicMock(), {"id": "j1"}
            )

        assert errors == []

    def test_returns_error_on_send_result_false(self, tmp_path, monkeypatch):
        from cron.scheduler import _send_media_via_adapter
        from gateway.platforms.base import SendResult

        photo = _make_safe_media_file(tmp_path, monkeypatch, "bad.png")
        adapter = MagicMock()
        adapter.send_image_file = AsyncMock()

        def fake_schedule(coro, _loop):
            coro.close()
            f = Future()
            f.set_result(SendResult(success=False, error="413 payload too large"))
            return f

        with patch("agent.async_utils.safe_schedule_threadsafe", side_effect=fake_schedule):
            errors = _send_media_via_adapter(
                adapter, "chat-1", [(str(photo), False)], None, MagicMock(), {"id": "j2"}
            )

        assert len(errors) == 1
        assert "413 payload too large" in errors[0]
        assert "bad.png" in errors[0]

    def test_returns_error_on_exception_and_timeout_and_continues(self, tmp_path, monkeypatch):
        from cron.scheduler import _send_media_via_adapter
        from gateway.platforms.base import SendResult

        p1 = _make_safe_media_file(tmp_path, monkeypatch, "a.png")
        p2 = _make_safe_media_file(tmp_path, monkeypatch, "b.mp4")
        p3 = _make_safe_media_file(tmp_path, monkeypatch, "c.pdf")
        adapter = MagicMock()
        adapter.send_image_file = AsyncMock()
        adapter.send_video = AsyncMock()
        adapter.send_document = AsyncMock()

        f_exc = Future()
        f_exc.set_exception(RuntimeError("upload socket reset"))

        f_timeout = Future()
        cancelled = []
        orig_cancel = f_timeout.cancel
        f_timeout.cancel = lambda: (cancelled.append(True), orig_cancel())[1]
        f_timeout.result = MagicMock(side_effect=TimeoutError("timed out"))

        f_ok = Future()
        f_ok.set_result(SendResult(success=True))

        futures = iter([f_exc, f_timeout, f_ok])

        def fake_schedule(coro, _loop):
            coro.close()
            return next(futures)

        with patch("agent.async_utils.safe_schedule_threadsafe", side_effect=fake_schedule):
            errors = _send_media_via_adapter(
                adapter,
                "chat-1",
                [(str(p1), False), (str(p2), False), (str(p3), False)],
                None,
                MagicMock(),
                {"id": "j3"},
            )

        assert len(errors) == 2
        assert "upload socket reset" in errors[0]
        assert "timed out" in errors[1]
        assert cancelled == [True]
        adapter.send_document.assert_called_once()

    def test_returns_errors_when_gateway_loop_unavailable(self, tmp_path, monkeypatch):
        from cron.scheduler import _send_media_via_adapter

        p1 = _make_safe_media_file(tmp_path, monkeypatch, "x.png")
        p2 = _make_safe_media_file(tmp_path, monkeypatch, "y.png")
        adapter = MagicMock()
        adapter.send_image_file = AsyncMock()

        def fake_schedule(coro, _loop):
            coro.close()
            return None

        with patch("agent.async_utils.safe_schedule_threadsafe", side_effect=fake_schedule):
            errors = _send_media_via_adapter(
                adapter, "chat-1", [(str(p1), False), (str(p2), False)], None, MagicMock(), {"id": "j4"}
            )

        assert len(errors) == 2
        assert all("gateway loop unavailable" in e for e in errors)


class TestDeliverResultMediaErrorPropagation:
    def _mock_gateway_config(self, platform):
        cfg = MagicMock()
        pconfig = MagicMock()
        pconfig.enabled = True
        cfg.platforms = {platform: pconfig}
        cfg.get_home_channel.return_value = None
        return cfg

    def test_media_only_all_failed_triggers_standalone_fallback(self, tmp_path, monkeypatch):
        from cron.scheduler import _deliver_result
        from gateway.config import Platform
        from gateway.platforms.base import SendResult

        photo = _make_safe_media_file(tmp_path, monkeypatch, "chart.png")
        job = {
            "id": "media-only-1",
            "name": "chart-job",
            "deliver": "telegram:12345",
        }
        content = f"MEDIA:{photo}"

        adapter = MagicMock()
        adapter.platform = Platform.TELEGRAM
        adapter.send_image_file = AsyncMock()
        adapters = {Platform.TELEGRAM: adapter}
        cfg = self._mock_gateway_config(Platform.TELEGRAM)

        def fail_schedule(coro, _loop):
            coro.close()
            f = Future()
            f.set_result(SendResult(success=False, error="telegram media rejected"))
            return f

        standalone_calls = []

        async def fake_standalone(platform, pconfig, chat_id, text, thread_id=None, media_files=None):
            standalone_calls.append((platform, chat_id, text, media_files))
            return {"ok": True}

        loop = MagicMock()
        loop.is_running.return_value = True

        with patch("gateway.config.load_gateway_config", return_value=cfg), \
             patch("cron.scheduler.load_config", return_value={"cron": {"wrap_response": False}}), \
             patch("agent.async_utils.safe_schedule_threadsafe", side_effect=fail_schedule), \
             patch("tools.send_message_tool._send_to_platform", side_effect=fake_standalone):
            err = _deliver_result(job, content, adapters=adapters, loop=loop)

        assert err is None
        assert len(standalone_calls) == 1
        assert standalone_calls[0][1] == "12345"
        assert standalone_calls[0][3] == [(str(photo), False)]

    def test_media_only_all_failed_and_standalone_fails_surfaces_error(self, tmp_path, monkeypatch):
        from cron.scheduler import _deliver_result
        from gateway.config import Platform
        from gateway.platforms.base import SendResult

        photo = _make_safe_media_file(tmp_path, monkeypatch, "chart2.png")
        job = {
            "id": "media-only-2",
            "name": "chart-job-2",
            "deliver": "telegram:12345",
        }
        content = f"MEDIA:{photo}"

        adapter = MagicMock()
        adapter.platform = Platform.TELEGRAM
        adapter.send_image_file = AsyncMock()
        adapters = {Platform.TELEGRAM: adapter}
        cfg = self._mock_gateway_config(Platform.TELEGRAM)

        def fail_schedule(coro, _loop):
            coro.close()
            f = Future()
            f.set_result(SendResult(success=False, error="media upload failed"))
            return f

        async def fail_standalone(*_a, **_kw):
            return {"error": "standalone upload also failed"}

        loop = MagicMock()
        loop.is_running.return_value = True

        with patch("gateway.config.load_gateway_config", return_value=cfg), \
             patch("cron.scheduler.load_config", return_value={"cron": {"wrap_response": False}}), \
             patch("agent.async_utils.safe_schedule_threadsafe", side_effect=fail_schedule), \
             patch("tools.send_message_tool._send_to_platform", side_effect=fail_standalone):
            err = _deliver_result(job, content, adapters=adapters, loop=loop)

        assert err is not None
        assert "media upload failed" in err
        assert "standalone upload also failed" in err

    def test_text_ok_but_media_failed_reports_delivery_error_without_duplicating_text(
        self, tmp_path, monkeypatch
    ):
        from cron.scheduler import _deliver_result
        from gateway.config import Platform
        from gateway.platforms.base import SendResult

        photo = _make_safe_media_file(tmp_path, monkeypatch, "report.png")
        job = {
            "id": "text-plus-media",
            "name": "brief",
            "deliver": "telegram:12345",
        }
        content = f"Daily brief ready!\nMEDIA:{photo}"

        adapter = MagicMock()
        adapter.platform = Platform.TELEGRAM
        adapter.send_image_file = AsyncMock()
        adapters = {Platform.TELEGRAM: adapter}
        cfg = self._mock_gateway_config(Platform.TELEGRAM)

        call_num = [0]

        def schedule_side_effect(coro, _loop):
            coro.close()
            call_num[0] += 1
            f = Future()
            if call_num[0] == 1:
                f.set_result(SendResult(success=True, message_id="txt-1"))
            else:
                f.set_result(SendResult(success=False, error="attachment refused"))
            return f

        standalone = MagicMock()
        loop = MagicMock()
        loop.is_running.return_value = True

        with patch("gateway.config.load_gateway_config", return_value=cfg), \
             patch("cron.scheduler.load_config", return_value={"cron": {"wrap_response": False}}), \
             patch("agent.async_utils.safe_schedule_threadsafe", side_effect=schedule_side_effect), \
             patch("tools.send_message_tool._send_to_platform", standalone):
            err = _deliver_result(job, content, adapters=adapters, loop=loop)

        assert err is not None
        assert "attachment refused" in err
        # Text already delivered via live adapter — must not duplicate via standalone
        standalone.assert_not_called()

    def test_media_only_partial_failure_reports_error_without_duplicating_sent_file(
        self, tmp_path, monkeypatch
    ):
        from cron.scheduler import _deliver_result
        from gateway.config import Platform
        from gateway.platforms.base import SendResult

        p1 = _make_safe_media_file(tmp_path, monkeypatch, "ok1.png")
        p2 = _make_safe_media_file(tmp_path, monkeypatch, "fail2.png")
        job = {
            "id": "media-partial",
            "name": "partial",
            "deliver": "telegram:12345",
        }
        content = f"MEDIA:{p1}\nMEDIA:{p2}"

        adapter = MagicMock()
        adapter.platform = Platform.TELEGRAM
        adapter.send_image_file = AsyncMock()
        adapters = {Platform.TELEGRAM: adapter}
        cfg = self._mock_gateway_config(Platform.TELEGRAM)

        results = iter([
            SendResult(success=True, message_id="ok-1"),
            SendResult(success=False, error="second attachment failed"),
        ])

        def schedule_side_effect(coro, _loop):
            coro.close()
            f = Future()
            f.set_result(next(results))
            return f

        standalone = MagicMock()
        loop = MagicMock()
        loop.is_running.return_value = True

        with patch("gateway.config.load_gateway_config", return_value=cfg), \
             patch("cron.scheduler.load_config", return_value={"cron": {"wrap_response": False}}), \
             patch("agent.async_utils.safe_schedule_threadsafe", side_effect=schedule_side_effect), \
             patch("tools.send_message_tool._send_to_platform", standalone):
            err = _deliver_result(job, content, adapters=adapters, loop=loop)

        assert err is not None
        assert "second attachment failed" in err
        standalone.assert_not_called()


# ---------------------------------------------------------------------------
# #11(b): Multiplex profile interrupt marking via use_cron_store(profile_home)
# ---------------------------------------------------------------------------


class TestMultiplexProfileInterruptMarking:
    def test_mark_running_jobs_interrupted_targets_secondary_profile_store(
        self, tmp_path, monkeypatch
    ):
        import cron.jobs as jobs
        import cron.scheduler as sched

        default_home = tmp_path / "default"
        secondary_home = tmp_path / "profiles" / "work"
        _seed_due_job(default_home, "default-job")
        _seed_due_job(secondary_home, "work-job")

        # Give work-job an active run_claim so we can verify interrupt clears it.
        with jobs.use_cron_store(secondary_home):
            due = jobs.get_due_jobs()
            assert [j["id"] for j in due] == ["work-job"]
            assert jobs.get_job("work-job").get("run_claim") is not None
            assert sched.try_claim_running_job("work-job") is True

        # Switch process context back to default profile (as gateway shutdown runs).
        monkeypatch.setattr(sched, "_hermes_home", default_home)
        with jobs.use_cron_store(default_home):
            marked = sched.mark_running_jobs_interrupted("gateway shutdown")

        assert marked == ["work-job"]
        assert "work-job" in sched._interrupted_job_ids

        # Secondary profile's jobs.json MUST be marked interrupted and claim cleared!
        with jobs.use_cron_store(secondary_home):
            work_job = jobs.get_job("work-job")
            assert work_job["last_status"] == "error"
            assert "gateway shutdown" in (work_job.get("last_error") or "")
            assert work_job.get("run_claim") is None

        # Default profile's jobs.json MUST remain untouched!
        with jobs.use_cron_store(default_home):
            default_job = jobs.get_job("default-job")
            assert default_job.get("last_status") is None

        sched.release_running_job("work-job")
        assert "work-job" not in sched._running_job_profiles

    def test_tick_multiplex_profiles_interrupted_on_shutdown(self, tmp_path, monkeypatch):
        import cron.jobs as jobs
        import cron.scheduler as sched

        default_home = tmp_path / "default"
        prof_a = tmp_path / "profiles" / "alpha"
        prof_b = tmp_path / "profiles" / "beta"
        _seed_due_job(default_home, "job-default")
        _seed_due_job(prof_a, "job-alpha")
        _seed_due_job(prof_b, "job-beta")

        started_a = threading.Event()
        started_b = threading.Event()
        release_workers = threading.Event()

        def fake_run_job(job, *, defer_agent_teardown=None):
            if job["id"] == "job-alpha":
                started_a.set()
            elif job["id"] == "job-beta":
                started_b.set()
            release_workers.wait(timeout=5.0)
            return True, "truncated output", "plausible final response", None

        with patch.object(sched, "run_job", side_effect=fake_run_job), \
             patch.object(sched, "save_job_output", return_value=str(tmp_path / "out.md")), \
             patch.object(sched, "_deliver_result", return_value=None), \
             patch("agent.secret_scope.set_secret_scope", return_value=None), \
             patch("agent.secret_scope.build_profile_secret_scope", return_value=None), \
             patch("agent.secret_scope.reset_secret_scope"):
            # Dispatch alpha and beta under their own use_cron_store contexts.
            monkeypatch.setattr(sched, "_hermes_home", prof_a)
            with jobs.use_cron_store(prof_a):
                assert sched.tick(verbose=False, sync=False) == 1

            monkeypatch.setattr(sched, "_hermes_home", prof_b)
            with jobs.use_cron_store(prof_b):
                assert sched.tick(verbose=False, sync=False) == 1

            assert started_a.wait(timeout=5.0)
            assert started_b.wait(timeout=5.0)

            # Gateway shutdown interrupts from default profile context.
            monkeypatch.setattr(sched, "_hermes_home", default_home)
            with jobs.use_cron_store(default_home):
                marked = sched.mark_running_jobs_interrupted("shutdown-kill")

            assert set(marked) == {"job-alpha", "job-beta"}

            # Let workers finish after kill; interrupted flag prevents false "ok".
            release_workers.set()
            deadline = time.time() + 5.0
            while sched.get_running_job_ids() and time.time() < deadline:
                time.sleep(0.02)

        assert not sched.get_running_job_ids()
        for home, jid in ((prof_a, "job-alpha"), (prof_b, "job-beta")):
            with jobs.use_cron_store(home):
                rec = jobs.get_job(jid)
                assert rec["last_status"] == "error"
                assert "shutdown-kill" in (rec.get("last_error") or "")
                assert rec.get("run_claim") is None


# ---------------------------------------------------------------------------
# #11(c): Overlapping tick rolls back skipped in-flight job's fresh run_claim
# ---------------------------------------------------------------------------


class TestOverlapTickRollsBackSkippedInFlightClaim:
    def test_skipped_running_job_rolls_back_claim_and_next_run_at(self, tmp_path, monkeypatch):
        import cron.jobs as jobs
        import cron.scheduler as sched

        monkeypatch.setattr(sched, "_hermes_home", tmp_path)
        old_next = _seed_due_job(tmp_path, "overlap-job")

        with jobs.use_cron_store(tmp_path):
            # Simulate the race window after mark_job_run() cleared run_claim
            # (or claim expired) while job is still in _running_job_ids prior to
            # worker finally: discard().
            sched._running_job_ids.add("overlap-job")
            try:
                assert sched.tick(verbose=False, sync=False) == 0
                reloaded = jobs.get_job("overlap-job")
                assert reloaded.get("run_claim") is None
                assert reloaded["next_run_at"] == old_next
            finally:
                sched._running_job_ids.discard("overlap-job")

            # Once the prior worker exits and discards the ID, the very next
            # tick must immediately find the job due and dispatch it (no 30m wedge).
            dispatched = []
            with patch.object(
                sched,
                "run_one_job",
                side_effect=lambda j, **_kw: dispatched.append(j["id"]) or True,
            ):
                assert sched.tick(verbose=False, sync=True) == 1
            assert dispatched == ["overlap-job"]
