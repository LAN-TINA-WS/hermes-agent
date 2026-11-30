"""Targeted regression tests for gateway & cron audit fixes (#64 #1-#23 & #53)."""

from __future__ import annotations

import asyncio
import json
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from zoneinfo import ZoneInfo

import pytest


# ---------------------------------------------------------------------------
# P0 #1 & P1 #13: Windows --replace takeover watcher, graceful wait & markers
# ---------------------------------------------------------------------------


def test_planned_stop_watcher_triggers_on_takeover_marker(tmp_path, monkeypatch):
    from gateway import status as status_mod
    from gateway.run import _run_planned_stop_watcher

    planned_path = tmp_path / ".gateway-planned-stop.json"
    takeover_path = tmp_path / ".gateway-takeover.json"
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(status_mod, "_get_planned_stop_marker_path", lambda: planned_path)
    monkeypatch.setattr(status_mod, "_get_takeover_marker_path", lambda target_home=None: takeover_path)

    # Foreign takeover marker must NOT trigger shutdown.
    foreign_record = {
        "target_pid": os.getpid() + 99999,
        "target_start_time": -1,
        "target_hermes_home": str(tmp_path),
        "replacer_pid": os.getpid(),
        "written_at": status_mod._utc_now_iso(),
    }
    takeover_path.write_text(json.dumps(foreign_record), encoding="utf-8")
    assert status_mod.takeover_marker_targets_self() is False

    # Self-targeting takeover marker triggers shutdown_handler(None).
    assert status_mod.write_takeover_marker(os.getpid()) is True
    assert status_mod.takeover_marker_targets_self() is True

    runner = SimpleNamespace(_running=True, _draining=False)
    captured = []
    loop = MagicMock(spec=asyncio.AbstractEventLoop)
    loop.call_soon_threadsafe.side_effect = lambda fn, *args: captured.append((fn, args))
    shutdown_handler = MagicMock()
    stop_event = threading.Event()

    t = threading.Thread(
        target=_run_planned_stop_watcher,
        args=(stop_event, runner, loop, shutdown_handler),
        kwargs={"poll_interval": 0.02},
        daemon=True,
    )
    t.start()
    t.join(timeout=5.0)
    assert not t.is_alive()
    assert captured == [(shutdown_handler, (None,))]


def test_windows_scoped_lock_takeover_waits_gracefully_before_force(tmp_path, monkeypatch):
    from gateway import status as status_mod

    replacer_home = tmp_path / "replacer"
    target_home = tmp_path / "target"
    replacer_home.mkdir()
    target_home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(replacer_home))
    monkeypatch.setattr(status_mod, "_IS_WINDOWS", True)

    record = {
        "pid": 4242,
        "kind": "hermes-gateway",
        "argv": ["python", "-m", "hermes_cli.main", "gateway", "run"],
        "start_time": 123,
        "hermes_home": str(target_home),
    }
    (target_home / "gateway.pid").write_text(json.dumps(record), encoding="utf-8")

    # Case 1: Target drains gracefully after takeover marker — NO terminate_pid called.
    alive = iter([True, True, False])
    monkeypatch.setattr(status_mod, "_pid_exists", lambda _pid: next(alive))
    monkeypatch.setattr(status_mod, "_get_process_start_time", lambda _pid: 123)
    monkeypatch.setattr(
        status_mod,
        "_read_process_cmdline",
        lambda _pid: "python -m hermes_cli.main gateway run",
    )
    monkeypatch.setattr(status_mod, "_snapshot_gateway_children", lambda _pid: [])
    monkeypatch.setattr(status_mod.time, "sleep", lambda _s: None)
    calls = []
    monkeypatch.setattr(status_mod, "terminate_pid", lambda pid, *, force=False: calls.append((pid, force)))

    assert status_mod.take_over_scoped_lock_holder(record, graceful_attempts=2) == 4242
    assert calls == []

    # Case 2: Target ignores graceful wait — escalates directly to force=True (taskkill /T /F).
    alive2 = iter([True, True, True, True, False])
    monkeypatch.setattr(status_mod, "_pid_exists", lambda _pid: next(alive2))
    calls.clear()
    assert status_mod.take_over_scoped_lock_holder(record, graceful_attempts=1, force_attempts=1) == 4242
    assert calls == [(4242, True)]


def test_consume_pid_marker_preserves_live_foreign_pid_marker(tmp_path, monkeypatch):
    from gateway import status as status_mod

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    marker = tmp_path / ".gateway-takeover.json"
    foreign_pid = os.getpid() + 12345
    marker.write_text(
        json.dumps(
            {
                "target_pid": foreign_pid,
                "target_start_time": 999,
                "target_hermes_home": str(tmp_path),
                "written_at": status_mod._utc_now_iso(),
            }
        ),
        encoding="utf-8",
    )

    # Foreign PID is alive -> must return False AND leave marker intact.
    monkeypatch.setattr(status_mod, "_pid_exists", lambda pid: pid == foreign_pid)
    assert status_mod.consume_takeover_marker_for_self() is False
    assert marker.exists()

    # Foreign PID is dead -> returns False and cleans up stale marker.
    monkeypatch.setattr(status_mod, "_pid_exists", lambda _pid: False)
    assert status_mod.consume_takeover_marker_for_self() is False
    assert not marker.exists()


# ---------------------------------------------------------------------------
# P0 #2: Cross-profile _auth_env secret_scope isolation
# ---------------------------------------------------------------------------


def test_auth_env_isolated_under_secret_scope(monkeypatch):
    from agent import secret_scope
    from gateway.authz_mixin import _auth_env

    monkeypatch.setenv("GATEWAY_ALLOW_ALL_USERS", "true")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "default_owner")

    token = secret_scope.set_secret_scope({"TELEGRAM_ALLOWED_USERS": "coder_user"})
    try:
        assert _auth_env("TELEGRAM_ALLOWED_USERS") == "coder_user"
        assert _auth_env("GATEWAY_ALLOW_ALL_USERS") == ""
        assert _auth_env("DISCORD_ALLOWED_USERS") == ""
    finally:
        secret_scope.reset_secret_scope(token)


def test_weixin_open_dm_and_slack_interactive_auth_isolated_under_scope(monkeypatch):
    from agent import secret_scope
    from gateway.config import PlatformConfig
    from gateway.platforms.weixin import WeixinAdapter
    from plugins.platforms.slack.adapter import SlackAdapter

    monkeypatch.setenv("GATEWAY_ALLOW_ALL_USERS", "true")
    monkeypatch.setenv("WEIXIN_ALLOW_ALL_USERS", "true")
    monkeypatch.setenv("SLACK_ALLOW_ALL_USERS", "true")

    prev_mux = secret_scope.is_multiplex_active()
    secret_scope.set_multiplex_active(True)
    token = secret_scope.set_secret_scope({"OTHER_KEY": "1"})
    try:
        wx = object.__new__(WeixinAdapter)
        assert wx._open_dm_opted_in() is False

        sl = object.__new__(SlackAdapter)
        sl._message_handler = None
        sl._gateway_runner = None
        sl._authorization_check = None
        assert sl._is_interactive_user_authorized("U_STRANGER", channel_id="D123") is False
    finally:
        secret_scope.reset_secret_scope(token)
        secret_scope.set_multiplex_active(prev_mux)


# ---------------------------------------------------------------------------
# P0 #3: Slack DM pairing early-reject fix
# ---------------------------------------------------------------------------


def test_slack_dm_pairing_not_dropped_by_early_reject(monkeypatch):
    from gateway.config import Platform, PlatformConfig
    from plugins.platforms.slack.adapter import SlackAdapter

    adapter = object.__new__(SlackAdapter)
    adapter.platform = Platform.SLACK
    adapter.config = PlatformConfig(enabled=True, extra={})
    adapter._bot_user_id = "U_BOT"
    adapter._team_bot_user_ids = {}
    adapter._workspace_team_id = "T1"
    adapter._channel_team = {}
    adapter._channel_teams = {}
    adapter._processed_events = {}
    adapter._dedup = MagicMock(is_duplicate=MagicMock(return_value=False))
    adapter._slack_disable_dms = lambda: False
    adapter._dm_top_level_threads_as_sessions = lambda: True
    adapter._remember_channel_team = lambda *a, **kw: None
    adapter._resolve_event_actor_and_team = lambda ev, tid, uid: (tid, uid)
    adapter._event_team_id = lambda ev, body: "T1"
    adapter._event_is_from_self_bot = lambda ev, tid: False
    adapter._is_own_bot_message = lambda ev: False
    adapter._resolve_user_is_bot = AsyncMock(return_value=False)
    adapter._resolve_assistant_thread_meta = lambda ev, body: {}
    adapter._profile_name = None

    forwarded = []

    async def fake_handle_message(ev):
        forwarded.append(ev)

    adapter.handle_message = fake_handle_message

    runner = SimpleNamespace(
        _is_user_authorized=lambda _src: False,
        _get_unauthorized_dm_behavior=lambda plat, profile=None: "pair",
    )
    adapter._gateway_runner = runner

    event = {
        "type": "message",
        "channel": "D999",
        "channel_type": "im",
        "user": "U_NEW",
        "text": "hello bot",
        "ts": "1700000000.000100",
    }

    asyncio.run(adapter._handle_slack_message(event, {}))
    assert len(forwarded) == 1
    assert forwarded[0].source.chat_type == "dm"
    assert forwarded[0].source.user_id == "U_NEW"
    assert forwarded[0].text == "hello bot"

    # When behavior is "ignore", unauthorized DM is still dropped early.
    forwarded.clear()
    adapter._gateway_runner = SimpleNamespace(
        _is_user_authorized=lambda _src: False,
        _get_unauthorized_dm_behavior=lambda plat, profile=None: "ignore",
    )
    asyncio.run(adapter._handle_slack_message(event, {}))
    assert forwarded == []


# ---------------------------------------------------------------------------
# P0 #4, P1 #14, P2 #21: Pairing live revocation, lazy dir, profile .env & lock
# ---------------------------------------------------------------------------


def test_pairing_cross_process_revocation_takes_effect_immediately(tmp_path, monkeypatch):
    from gateway.config import GatewayConfig, Platform, PlatformConfig
    from gateway.pairing import PairingStore, _ENV_SYNC_CACHE
    from gateway.run import GatewayRunner
    from gateway.session import SessionSource
    from plugins.platforms.discord.adapter import DiscordAdapter

    home = tmp_path / "hermes_home"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    _ENV_SYNC_CACHE.clear()

    # Initial .env + live gateway process state.
    env_file = home / ".env"
    env_file.write_text(
        "TELEGRAM_ALLOWED_USERS=owner1,paired2\nDISCORD_ALLOWED_USERS=owner1,paired2\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "owner1,paired2")
    monkeypatch.setenv("DISCORD_ALLOWED_USERS", "owner1,paired2")

    store = PairingStore()
    store._approve_user("telegram", "paired2", "Paired Two")
    store._approve_user("discord", "paired2", "Paired Two")

    runner = object.__new__(GatewayRunner)
    runner.config = GatewayConfig()
    runner.pairing_store = store
    discord_adapter = object.__new__(DiscordAdapter)
    discord_adapter.platform = Platform.DISCORD
    discord_adapter.config = PlatformConfig(enabled=True)
    discord_adapter._allowed_user_ids = {"owner1", "paired2"}
    discord_adapter._allowed_role_ids = set()
    discord_adapter._profile_name = None
    runner.adapters = {Platform.DISCORD: discord_adapter}
    runner._profile_adapters = {}

    tg_source = SessionSource(
        platform=Platform.TELEGRAM,
        chat_id="c1",
        chat_type="dm",
        user_id="paired2",
    )
    assert runner._is_user_authorized(tg_source) is True
    assert discord_adapter._is_allowed_user("paired2", is_dm=True) is True

    # Simulate a SEPARATE CLI/Dashboard process revoking paired2:
    # revoke updates disk (.env + approved.json + _revocations.json), while
    # this running gateway still has stale os.environ + stale adapter set.
    assert store.revoke("telegram", "paired2") is True
    assert store.revoke("discord", "paired2") is True
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "owner1,paired2")
    monkeypatch.setenv("DISCORD_ALLOWED_USERS", "owner1,paired2")
    discord_adapter._allowed_user_ids = {"owner1", "paired2"}

    # Next authorization check in the live gateway immediately denies paired2!
    assert runner._is_user_authorized(tg_source) is False
    assert os.environ.get("TELEGRAM_ALLOWED_USERS") == "owner1"
    assert discord_adapter._is_allowed_user("paired2", is_dm=True) is False
    assert "paired2" not in discord_adapter._allowed_user_ids


def test_pairing_store_lazy_dir_and_profile_env_isolation(tmp_path, monkeypatch):
    from gateway.pairing import PairingStore
    from plugins.platforms.discord.adapter import DiscordAdapter

    root = tmp_path / "root_home"
    home_a = tmp_path / "home_a"
    home_b = tmp_path / "home_b"
    coder_home = root / "profiles" / "coder"
    for d in (root, home_a, home_b, coder_home):
        d.mkdir(parents=True)

    # Lazy PAIRING_DIR follows runtime HERMES_HOME changes without reloading module.
    monkeypatch.setenv("HERMES_HOME", str(home_a))
    store_a = PairingStore()
    monkeypatch.setenv("HERMES_HOME", str(home_b))
    store_b = PairingStore()
    assert store_a._dir != store_b._dir
    assert str(home_a) in str(store_a._dir)
    assert str(home_b) in str(store_b._dir)

    # Multi-profile approve writes to profiles/coder/.env, NOT root .env or os.environ.
    monkeypatch.setattr("gateway.pairing.get_default_hermes_root", lambda: root)
    root_env = root / ".env"
    root_env.write_text("DISCORD_ALLOWED_USERS=root_only\n", encoding="utf-8")
    coder_env = coder_home / ".env"
    coder_env.write_text("DISCORD_ALLOWED_USERS=coder_owner\n", encoding="utf-8")
    monkeypatch.setenv("DISCORD_ALLOWED_USERS", "root_only")

    coder_store = PairingStore(profile="coder")
    coder_store._approve_user("discord", "coder_guest", "Guest")

    assert "coder_guest" in coder_env.read_text(encoding="utf-8")
    assert "coder_guest" not in root_env.read_text(encoding="utf-8")
    assert os.environ.get("DISCORD_ALLOWED_USERS") == "root_only"
    assert (coder_store._dir / ".pairing.lock").exists()

    # DiscordAdapter checks its bound profile's PairingStore, not the default store.
    disc = object.__new__(DiscordAdapter)
    disc._profile_name = "coder"
    assert disc._is_pairing_approved_user("coder_guest") is True
    disc._profile_name = "default"
    assert disc._is_pairing_approved_user("coder_guest") is False


# ---------------------------------------------------------------------------
# P0 #5: Unified run_claim / fire_claim + _running_job_ids tracking
# ---------------------------------------------------------------------------


def test_cron_unified_run_claim_and_fire_claim_prevent_double_fire(tmp_path, monkeypatch):
    from cron import jobs as cron_jobs

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    past_iso = (cron_jobs._hermes_now() - timedelta(seconds=10)).isoformat()

    # 1) Job claimed by get_due_jobs() (run_claim) cannot be double-claimed by claim_job_for_fire().
    j1 = cron_jobs.create_job(prompt="check", schedule="every 5m", name="j1")
    cron_jobs.update_job(j1["id"], {"next_run_at": past_iso})
    due = cron_jobs.get_due_jobs()
    assert [j["id"] for j in due] == [j1["id"]]
    assert cron_jobs.claim_job_for_fire(j1["id"]) is False

    # 2) One-shot claimed by claim_job_for_fire() is skipped by get_due_jobs().
    j2 = cron_jobs.create_job(prompt="once", schedule=past_iso, name="j2")
    assert cron_jobs.claim_job_for_fire(j2["id"]) is True
    reloaded = cron_jobs.get_job(j2["id"])
    assert reloaded.get("fire_claim") is not None
    assert reloaded.get("run_claim") is not None
    due2 = cron_jobs.get_due_jobs()
    assert j2["id"] not in [j["id"] for j in due2]


def test_cron_running_job_ids_tracked_in_fire_due_and_execute_now(tmp_path, monkeypatch):
    from cron import jobs as cron_jobs
    from cron import scheduler as cron_sched
    from cron.scheduler_provider import InProcessCronScheduler
    from tools import cronjob_tools

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    job = cron_jobs.create_job(prompt="hello", schedule="every 10m", name="track")
    jid = job["id"]

    observed_during_fire_due = []

    def fake_run_one_job(j, **_kw):
        observed_during_fire_due.append(jid in cron_sched.get_running_job_ids())
        cron_jobs.mark_job_run(jid, True)
        return True

    monkeypatch.setattr(cron_sched, "run_one_job", fake_run_one_job)

    provider = InProcessCronScheduler()
    assert provider.fire_due(jid) is True
    assert observed_during_fire_due == [True]
    assert jid not in cron_sched.get_running_job_ids()

    # Also verified for tools/cronjob_tools._execute_job_now()
    observed_during_fire_due.clear()
    res = cronjob_tools._execute_job_now(cron_jobs.get_job(jid))
    assert res["claimed"] is True
    assert res["success"] is True
    assert observed_during_fire_due == [True]
    assert jid not in cron_sched.get_running_job_ids()

    # If job is already in _running_job_ids, both fire_due and _execute_job_now reject it.
    assert cron_sched.try_claim_running_job(jid) is True
    try:
        assert provider.fire_due(jid) is False
        blocked = cronjob_tools._execute_job_now(cron_jobs.get_job(jid))
        assert blocked["claimed"] is False
    finally:
        cron_sched.release_running_job(jid)


# ---------------------------------------------------------------------------
# P1 #6: Feishu WS done callback, closed-loop disconnect, platform lock
# ---------------------------------------------------------------------------


def test_feishu_ws_future_done_and_disconnect_closed_loop():
    from gateway.config import Platform, PlatformConfig
    from plugins.platforms.feishu.adapter import FeishuAdapter

    async def _run():
        adapter = object.__new__(FeishuAdapter)
        adapter.platform = Platform.FEISHU
        adapter.config = PlatformConfig(enabled=True)
        adapter._running = True
        adapter._loop = asyncio.get_running_loop()
        adapter._fatal_error_code = None
        adapter._fatal_error_message = None
        adapter._fatal_error_retryable = True
        adapter._status_write_logged = set()
        notified = []

        async def on_fatal(a):
            notified.append(a.fatal_error_code)

        adapter._fatal_error_handler = on_fatal

        fut = adapter._loop.create_future()
        fut.set_exception(RuntimeError("ws died"))
        adapter._on_ws_future_done(fut)
        await asyncio.sleep(0.05)

        assert adapter.fatal_error_code == "feishu_ws_exited"
        assert adapter.fatal_error_retryable is True
        assert notified == ["feishu_ws_exited"]

        # disconnect() must survive RuntimeError from closed ws_thread_loop
        # and still call _shutdown_sdk_executor / _persist_seen_message_ids / _release_app_lock.
        cleaned = []
        adapter._pending_text_batch_tasks = {}
        adapter._pending_media_batch_tasks = {}
        adapter._reset_batch_buffers = lambda: None
        adapter._ws_client = None
        closed_loop = MagicMock()
        closed_loop.is_closed.return_value = False
        closed_loop.call_soon_threadsafe.side_effect = RuntimeError("Event loop is closed")
        adapter._ws_thread_loop = closed_loop
        adapter._disable_websocket_auto_reconnect = lambda: None
        adapter._stop_webhook_server = AsyncMock()
        adapter._ws_future = None
        adapter._shutdown_sdk_executor = lambda: cleaned.append("sdk")
        adapter._persist_seen_message_ids = lambda: cleaned.append("seen")
        adapter._release_app_lock = AsyncMock(side_effect=lambda: cleaned.append("lock"))
        adapter._mark_disconnected = lambda: cleaned.append("disconnected")

        await adapter.disconnect()
        assert cleaned == ["sdk", "seen", "lock", "disconnected"]

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# P1 #7: QQBot fatal notification on reconnect exhaustion
# ---------------------------------------------------------------------------


def test_qqbot_listen_loop_notifies_fatal_error_on_exhaustion():
    from gateway.config import Platform, PlatformConfig
    from gateway.platforms.qqbot import adapter as qq_mod

    async def _run():
        adapter = object.__new__(qq_mod.QQAdapter)
        adapter.platform = Platform.QQBOT
        adapter.config = PlatformConfig(enabled=True)
        adapter._running = True
        adapter._app_id = "test-qq-app"
        adapter._fatal_error_code = None
        adapter._fatal_error_message = None
        adapter._fatal_error_retryable = True
        adapter._status_write_logged = set()
        adapter._mark_transport_disconnected = lambda: None
        adapter._fail_pending = lambda _msg: None
        adapter._mark_disconnected = lambda: None
        adapter._receive_frames = AsyncMock(side_effect=RuntimeError("boom"))
        adapter._reconnect = AsyncMock(return_value=False)

        notified = []

        async def on_fatal(a):
            notified.append((a.fatal_error_code, a.fatal_error_retryable))

        adapter._fatal_error_handler = on_fatal
        with patch.object(qq_mod, "MAX_RECONNECT_ATTEMPTS", 1):
            await adapter._listen_loop()

        assert notified == [("qq_reconnect_exhausted", True)]

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# P1 #8: Secondary multiplexed profile fatal error detaches + shields
# ---------------------------------------------------------------------------


def test_secondary_profile_fatal_error_survives_self_cancellation():
    from gateway.config import Platform
    from gateway.run import GatewayRunner

    async def _run():
        runner = object.__new__(GatewayRunner)
        runner._running = True
        adapter = SimpleNamespace(platform=Platform.DISCORD, fatal_error_code="ws_dead")
        runner._profile_adapters = {"coder": {Platform.DISCORD: adapter}}
        scheduled = []
        runner._schedule_secondary_profile_reconnect = lambda p, plat, a: scheduled.append((p, plat))

        caller_task_ref = {}

        async def fake_disconnect(_adapter, _platform):
            # Simulate disconnect cancelling the polling task that called fatal handler.
            caller_task_ref["task"].cancel()
            await asyncio.sleep(0.02)

        runner._safe_adapter_disconnect = fake_disconnect

        async def polling_task():
            await runner._handle_profile_adapter_fatal_error("coder", Platform.DISCORD, adapter)

        task = asyncio.create_task(polling_task())
        caller_task_ref["task"] = task
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0.05)

        assert scheduled == [("coder", Platform.DISCORD)]
        assert Platform.DISCORD not in runner._profile_adapters["coder"]

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# P1 #9: Multiplex closure handlers resolve runner & scope for Telegram/Slack
# ---------------------------------------------------------------------------


def test_multiplex_closure_handler_resolves_runner_for_telegram_and_slack(tmp_path, monkeypatch):
    from gateway.config import GatewayConfig, Platform, PlatformConfig
    from gateway.run import GatewayRunner
    from plugins.platforms.slack.adapter import SlackAdapter
    from plugins.platforms.telegram.adapter import TelegramAdapter

    coder_home = tmp_path / "coder"
    coder_home.mkdir()
    (coder_home / ".env").write_text(
        "TELEGRAM_ALLOWED_USERS=tg_coder\nSLACK_ALLOWED_USERS=sl_coder\n",
        encoding="utf-8",
    )
    monkeypatch.setattr("hermes_cli.profiles.get_profile_dir", lambda name: coder_home)
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "root_only")
    monkeypatch.setenv("SLACK_ALLOWED_USERS", "root_only")

    runner = object.__new__(GatewayRunner)
    runner.config = GatewayConfig(multiplex_profiles=True)
    runner.adapters = {}
    runner._profile_adapters = {}
    runner.pairing_store = MagicMock(is_approved=MagicMock(return_value=False))

    handler = runner._make_profile_message_handler("coder")
    assert getattr(handler, "_gateway_runner", None) is runner

    tg = object.__new__(TelegramAdapter)
    tg.platform = Platform.TELEGRAM
    tg.config = PlatformConfig(enabled=True)
    tg._profile_name = "coder"
    tg._authorization_check = None
    tg.set_message_handler(handler)
    assert tg._resolve_gateway_runner() is runner
    assert tg._is_callback_user_authorized("tg_coder", chat_id="1", chat_type="private") is True
    assert tg._is_callback_user_authorized("root_only", chat_id="1", chat_type="private") is False

    sl = object.__new__(SlackAdapter)
    sl.platform = Platform.SLACK
    sl.config = PlatformConfig(enabled=True)
    sl._profile_name = "coder"
    sl._authorization_check = None
    sl.set_message_handler(handler)
    assert sl._resolve_gateway_runner() is runner
    assert sl._is_interactive_user_authorized("sl_coder", channel_id="D1") is True
    assert sl._is_interactive_user_authorized("root_only", channel_id="D1") is False


# ---------------------------------------------------------------------------
# P1 #10: DST spring-forward / fall-back schedule computation
# ---------------------------------------------------------------------------


def test_cron_dst_spring_forward_and_fall_back_no_double_fire_or_offset(monkeypatch):
    from cron import jobs as cron_jobs
    import hermes_time

    ny = ZoneInfo("America/New_York")
    monkeypatch.setattr(hermes_time, "get_timezone", lambda: ny)

    # Spring-forward: 2026-03-08 02:00 -> 03:00 EDT (-04:00)
    t_before_spring = datetime(2026, 3, 7, 9, 0, tzinfo=ny)
    monkeypatch.setattr(cron_jobs, "_hermes_now", lambda: t_before_spring)
    nxt1 = cron_jobs.compute_next_run({"kind": "cron", "expr": "0 9 * * *"}, t_before_spring.isoformat())
    assert nxt1 == "2026-03-08T09:00:00-04:00"

    nxt2 = cron_jobs.compute_next_run({"kind": "cron", "expr": "0 9 * * *"}, nxt1)
    assert nxt2 == "2026-03-09T09:00:00-04:00"

    # Fall-back: 2026-11-01 02:00 -> 01:00 EST (-05:00)
    t_before_fall = datetime(2026, 10, 31, 9, 0, tzinfo=ny)
    monkeypatch.setattr(cron_jobs, "_hermes_now", lambda: t_before_fall)
    nxt_fall = cron_jobs.compute_next_run({"kind": "cron", "expr": "0 9 * * *"}, t_before_fall.isoformat())
    assert nxt_fall == "2026-11-01T09:00:00-05:00"

    # Naive future ISO timestamp gets target date's DST offset (-04:00 in July even if today is Jan).
    monkeypatch.setattr(cron_jobs, "_hermes_now", lambda: datetime(2026, 1, 15, 9, 0, tzinfo=ny))
    parsed = cron_jobs.parse_schedule("2026-07-01T09:00:00")
    assert parsed["run_at"] == "2026-07-01T09:00:00-04:00"


# ---------------------------------------------------------------------------
# P1 #11 & P1 #16 & #53: Cron multiplex scope, /sethome, platforms, Weixin RL
# ---------------------------------------------------------------------------


def test_cron_home_target_respects_secret_scope_and_config_sethome(tmp_path, monkeypatch):
    from agent import secret_scope
    from cron import scheduler as cron_sched
    from gateway.config import GatewayConfig, HomeChannel, Platform, PlatformConfig

    monkeypatch.setenv("TELEGRAM_HOME_CHANNEL", "default_chat")
    prev_mux = secret_scope.is_multiplex_active()
    secret_scope.set_multiplex_active(True)

    # Secondary profile scope overrides default env var.
    tok = secret_scope.set_secret_scope({"TELEGRAM_HOME_CHANNEL": "coder_chat"})
    try:
        assert cron_sched._get_home_target_chat_id("telegram") == "coder_chat"
    finally:
        secret_scope.reset_secret_scope(tok)

    # Empty scope falls back to config.yaml home_channel (/sethome), NOT default os.environ.
    cfg_with_home = GatewayConfig(
        platforms={
            Platform.TELEGRAM: PlatformConfig(
                enabled=True,
                home_channel=HomeChannel(
                    platform=Platform.TELEGRAM,
                    chat_id="sethome_chat_42",
                    name="MyHome",
                    thread_id="77",
                ),
            )
        }
    )
    monkeypatch.setattr("gateway.config.load_gateway_config", lambda: cfg_with_home)
    tok2 = secret_scope.set_secret_scope({})
    try:
        assert cron_sched._get_home_target_chat_id("telegram") == "sethome_chat_42"
        assert cron_sched._get_home_target_thread_id("telegram") == "77"
    finally:
        secret_scope.reset_secret_scope(tok2)
        secret_scope.set_multiplex_active(prev_mux)


def test_cron_run_one_job_keeps_secret_scope_during_delivery(tmp_path, monkeypatch):
    from agent import secret_scope
    from cron import jobs as cron_jobs
    from cron import scheduler as cron_sched

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    (tmp_path / ".env").write_text("CRON_PROFILE_MARKER=from_secondary_env\n", encoding="utf-8")

    job = cron_jobs.create_job(prompt="hi", schedule="every 10m", deliver="local", name="scoped")
    seen_during_deliver = []

    def fake_run_job(j, **_kw):
        return True, "full output", "hello result", None

    def fake_deliver(j, content, **_kw):
        scope = secret_scope.current_secret_scope()
        seen_during_deliver.append(scope.get("CRON_PROFILE_MARKER") if scope else None)
        return None

    monkeypatch.setattr(cron_sched, "run_job", fake_run_job)
    monkeypatch.setattr(cron_sched, "_deliver_result", fake_deliver)

    assert cron_sched.run_one_job(job) is True
    assert seen_during_deliver == ["from_secondary_env"]
    assert secret_scope.current_secret_scope() is None


def test_whatsapp_cloud_and_yuanbao_delivery_and_attach_to_session(monkeypatch):
    from cron import scheduler as cron_sched
    from tools.registry import registry

    assert "whatsapp_cloud" in cron_sched._KNOWN_DELIVERY_PLATFORMS
    assert cron_sched._HOME_TARGET_ENV_VARS.get("yuanbao") == "YUANBAO_HOME_CHANNEL"

    captured = {}

    def fake_cronjob(**kwargs):
        captured.update(kwargs)
        return "{}"

    monkeypatch.setattr("tools.cronjob_tools.cronjob", fake_cronjob)
    entry = registry._tools["cronjob"]
    entry.handler({"action": "create", "prompt": "p", "schedule": "every 1h", "attach_to_session": True})
    assert captured.get("attach_to_session") is True


def test_cron_scheduler_skips_standalone_retry_on_weixin_rate_limit_cooldown(tmp_path, monkeypatch):
    from cron import scheduler as cron_sched
    from gateway.config import GatewayConfig, Platform, PlatformConfig
    from gateway.platforms.base import SendResult

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    cfg = GatewayConfig(
        platforms={Platform.WEIXIN: PlatformConfig(enabled=True, token="tok")}
    )
    monkeypatch.setattr("gateway.config.load_gateway_config", lambda: cfg)

    class _FakeWeixinAdapter:
        is_connected = True

        async def send(self, *a, **kw):
            return SendResult(
                success=False,
                error="iLink sendmessage rate limited; cooldown active for 30.0s",
            )

    standalone_called = []

    async def fake_send_to_platform(*a, **kw):
        standalone_called.append(True)
        return SendResult(success=False, error="should not run")

    monkeypatch.setattr("tools.send_message_tool._send_to_platform", fake_send_to_platform)

    loop = asyncio.new_event_loop()
    loop_thread = threading.Thread(target=loop.run_forever, daemon=True)
    loop_thread.start()
    try:
        job = {
            "id": "wx-rl-1",
            "name": "wx-rl",
            "deliver": "weixin:user@im.wechat",
            "origin": None,
        }
        err = cron_sched._deliver_result(
            job,
            "Daily brief",
            adapters={Platform.WEIXIN: _FakeWeixinAdapter()},
            loop=loop,
        )
        assert err is not None
        assert "cooldown active" in err.lower() or "rate limited" in err.lower()
        assert standalone_called == []
    finally:
        loop.call_soon_threadsafe(loop.stop)
        loop_thread.join(timeout=2.0)
        loop.close()


# ---------------------------------------------------------------------------
# P1 #15: config.yaml allow_from & own-policy union with GATEWAY_ALLOWED_USERS
# ---------------------------------------------------------------------------


def test_config_allow_from_and_own_policy_honored_with_global_allowlist(monkeypatch):
    from gateway.config import GatewayConfig, Platform, PlatformConfig
    from gateway.run import GatewayRunner
    from gateway.session import SessionSource

    for k in (
        "TELEGRAM_ALLOWED_USERS",
        "TELEGRAM_ALLOW_ALL_USERS",
        "TELEGRAM_GROUP_ALLOWED_USERS",
        "TELEGRAM_GROUP_ALLOWED_CHATS",
        "WECOM_ALLOWED_USERS",
        "WECOM_ALLOW_ALL_USERS",
        "GATEWAY_ALLOW_ALL_USERS",
    ):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("GATEWAY_ALLOWED_USERS", "global_admin")

    runner = object.__new__(GatewayRunner)
    runner.config = GatewayConfig(
        platforms={
            Platform.TELEGRAM: PlatformConfig(enabled=True, extra={"allow_from": ["yaml_user"]}),
            Platform.WECOM: PlatformConfig(enabled=True, extra={"dm_policy": "allowlist"}),
        }
    )
    tg_adapter = SimpleNamespace(
        config=runner.config.platforms[Platform.TELEGRAM],
        enforces_own_access_policy=False,
    )
    wecom_adapter = SimpleNamespace(
        config=runner.config.platforms[Platform.WECOM],
        enforces_own_access_policy=True,
        _dm_policy="allowlist",
        _is_dm_allowed=lambda uid: uid == "wecom_yaml_user",
    )
    runner.adapters = {Platform.TELEGRAM: tg_adapter, Platform.WECOM: wecom_adapter}
    runner._profile_adapters = {}
    runner.pairing_store = MagicMock(is_approved=MagicMock(return_value=False))

    assert runner._is_user_authorized(
        SessionSource(platform=Platform.TELEGRAM, chat_id="1", chat_type="dm", user_id="yaml_user")
    ) is True
    assert runner._is_user_authorized(
        SessionSource(platform=Platform.WECOM, chat_id="2", chat_type="dm", user_id="wecom_yaml_user")
    ) is True
    assert runner._is_user_authorized(
        SessionSource(platform=Platform.WECOM, chat_id="2", chat_type="dm", user_id="intruder")
    ) is False


# ---------------------------------------------------------------------------
# P1 #17: gateway/config.py managed_dir config.yaml/.env cache key + invalidation
# ---------------------------------------------------------------------------


def test_gateway_config_cache_busts_on_managed_config_yaml_and_invalidation(tmp_path, monkeypatch):
    from gateway import config as gw_config

    home = tmp_path / "home"
    managed = tmp_path / "managed"
    home.mkdir()
    managed.mkdir()
    (home / "config.yaml").write_text("gateway: {}\n", encoding="utf-8")
    (managed / "config.yaml").write_text("gateway:\n  streaming:\n    enabled: false\n", encoding="utf-8")

    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("HERMES_MANAGED_DIR", str(managed))
    gw_config.invalidate_gateway_config_cache()

    k1 = gw_config._gateway_config_cache_key(home)
    (managed / "config.yaml").write_text("gateway:\n  streaming:\n    enabled: true\n# extra\n", encoding="utf-8")
    k2 = gw_config._gateway_config_cache_key(home)
    assert k1 != k2

    (managed / ".env").write_text("MANAGED_KEY=abc\n", encoding="utf-8")
    k3 = gw_config._gateway_config_cache_key(home)
    assert k2 != k3

    # persist_home_channel invalidates gateway config cache.
    gw_config.load_gateway_config()
    assert len(gw_config._gateway_config_cache) >= 1
    gw_config.persist_home_channel(
        gw_config.HomeChannel(platform=gw_config.Platform.TELEGRAM, chat_id="999", name="Home")
    )
    assert len(gw_config._gateway_config_cache) == 0


# ---------------------------------------------------------------------------
# P2 #18 & #19: Zero duration rejection, update_job guards, Windows locks
# ---------------------------------------------------------------------------


def test_cron_rejects_zero_duration_and_update_job_validations(tmp_path, monkeypatch):
    from cron import jobs as cron_jobs

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))

    for bad in ("0m", "0h", "0d"):
        with pytest.raises(ValueError):
            cron_jobs.parse_duration(bad)
    with pytest.raises(ValueError):
        cron_jobs.parse_schedule("every 0m")

    assert cron_jobs.compute_next_run({"kind": "interval", "minutes": 0}) is None

    job = cron_jobs.create_job(prompt="check status", schedule="every 15m", name="u1")

    # update_job must not mutate caller's updates dict in place.
    caller_updates = {"workdir": ""}
    cron_jobs.update_job(job["id"], caller_updates)
    assert caller_updates == {"workdir": ""}

    # update_job must reject no_agent=True without script.
    with pytest.raises(ValueError, match="no_agent"):
        cron_jobs.update_job(job["id"], {"no_agent": True})

    # update_job must enforce check_gateway_lifecycle on prompt/script updates.
    with pytest.raises(ValueError):
        cron_jobs.update_job(job["id"], {"prompt": "run `hermes gateway restart` now"})


def test_cron_tick_lock_uses_append_plus_without_truncation(tmp_path, monkeypatch):
    from cron import scheduler as cron_sched

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    lock_dir, lock_file = cron_sched._get_lock_paths()
    lock_dir.mkdir(parents=True, exist_ok=True)
    lock_file.write_text("holder-pid=12345\n", encoding="utf-8")

    # Even if another holder holds the lock, tick() must NOT truncate .tick.lock.
    if cron_sched.msvcrt is not None:
        fh = open(lock_file, "a+", encoding="utf-8")
        try:
            fh.seek(0)
            cron_sched.msvcrt.locking(fh.fileno(), cron_sched.msvcrt.LK_NBLCK, 1)
            assert cron_sched.tick(verbose=False) == 0
            fh.seek(0)
            assert "holder-pid=12345" in fh.read()
        finally:
            fh.seek(0)
            cron_sched.msvcrt.locking(fh.fileno(), cron_sched.msvcrt.LK_UNLCK, 1)
            fh.close()
    else:
        assert "holder-pid=12345" in lock_file.read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# P2 #20: Loop liveness watchdog cleanup + _process_hermes_home
# ---------------------------------------------------------------------------


def test_loop_liveness_watchdog_cleans_locks_drains_logs_and_process_home(tmp_path, monkeypatch):
    from gateway import shutdown_watchdog as sw
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    # _process_hermes_home ignores task-local profile overrides when HERMES_HOME is unset.
    monkeypatch.delenv("HERMES_HOME", raising=False)
    tok = set_hermes_home_override(str(tmp_path / "override_profile"))
    try:
        resolved = sw._process_hermes_home()
        assert str(tmp_path / "override_profile") not in str(resolved)
    finally:
        reset_hermes_home_override(tok)

    # Watchdog hard-exit cleans PID/locks and drains log queue before os._exit.
    events = []
    loop = MagicMock(spec=asyncio.AbstractEventLoop)
    with (
        patch("gateway.shutdown_watchdog.faulthandler.dump_traceback"),
        patch("gateway.status.remove_pid_file", side_effect=lambda: events.append("pid")),
        patch("gateway.status.release_gateway_runtime_lock", side_effect=lambda: events.append("runtime_lock")),
        patch("gateway.status.release_all_scoped_locks", side_effect=lambda **kw: events.append("scoped_locks")),
        patch("hermes_logging.drain_log_queue", side_effect=lambda **kw: events.append("drain_logs")),
        patch("gateway.lifecycle_ledger.mark_exited", side_effect=lambda *a, **kw: events.append("mark_exited")),
        patch("gateway.shutdown_watchdog.os._exit", side_effect=lambda code: events.append(("exit", code))),
    ):
        handle = sw.start_loop_liveness_watchdog(
            loop, probe_interval=0.01, probe_timeout=0.01, max_strikes=1, exit_code=75
        )
        assert handle is not None
        handle.join(timeout=3.0)

    assert "pid" in events
    assert "runtime_lock" in events
    assert "scoped_locks" in events
    assert "drain_logs" in events
    assert ("exit", 75) in events
    assert events.index("drain_logs") < events.index(("exit", 75))


# ---------------------------------------------------------------------------
# P2 #22: Strong-ref background task set in web_routers/cron.py
# ---------------------------------------------------------------------------


def test_web_routers_cron_keeps_strong_ref_on_background_fire_task(monkeypatch):
    from hermes_cli.web_routers import cron as cron_router

    assert hasattr(cron_router, "_BACKGROUND_FIRE_TASKS")
    assert isinstance(cron_router._BACKGROUND_FIRE_TASKS, set)

    gate = threading.Event()
    fired = []

    def slow_fire(profile, job_id):
        gate.wait(timeout=2.0)
        fired.append((profile, job_id))

    async def _run():
        req = MagicMock()
        req.headers = {"Authorization": "Bearer valid"}
        req.json = AsyncMock(return_value={"job_id": "job-123"})

        with (
            patch("plugins.cron_providers.chronos.verify.get_fire_verifier", return_value=lambda **_kw: {"sub": "ok"}),
            patch.object(cron_router, "load_config", return_value={}),
            patch.object(cron_router, "cfg_get", return_value=""),
            patch.object(cron_router, "_run_cron_dashboard_io", new=AsyncMock(return_value="default")),
            patch.object(cron_router, "_fire_cron_job_for_profile", side_effect=slow_fire),
        ):
            resp = await cron_router.cron_fire_webhook(req)
            assert resp.status_code == 202
            assert len(cron_router._BACKGROUND_FIRE_TASKS) == 1
            gate.set()
            await asyncio.gather(*list(cron_router._BACKGROUND_FIRE_TASKS))
            await asyncio.sleep(0)
            assert len(cron_router._BACKGROUND_FIRE_TASKS) == 0
            assert fired == [("default", "job-123")]

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# P2 #23: Weixin session-expired status & tracked tasks; DingTalk resilience
# ---------------------------------------------------------------------------


def test_weixin_session_expired_status_and_tracked_tasks():
    from gateway.config import Platform, PlatformConfig
    from gateway.platforms import weixin as wx_mod

    async def _run():
        adapter = object.__new__(wx_mod.WeixinAdapter)
        adapter.platform = Platform.WEIXIN
        adapter.config = PlatformConfig(enabled=True)
        adapter._running = True
        adapter._token = "tok"
        adapter._account_id = "acc"
        adapter._hermes_home = "."
        adapter._base_url = "https://example.invalid"
        adapter._poll_session = object()
        adapter._send_session = None
        adapter._poll_task = None
        adapter._pending_text_batches = {}
        adapter._pending_text_batch_tasks = {}
        adapter._bg_tasks = set()
        adapter._session_expired_degraded = False

        status_writes = []
        adapter._write_runtime_status_safe = lambda ctx, **kw: status_writes.append((ctx, kw))

        # Track spawned bg tasks and cancel them cleanly on disconnect().
        blocker = asyncio.Event()
        task = adapter._spawn_bg_task(blocker.wait())
        assert task in adapter._bg_tasks
        adapter._close_sessions_and_poll_task = AsyncMock()
        adapter._release_platform_lock = lambda: None
        adapter._mark_disconnected = lambda: None
        await adapter.disconnect()
        assert task.cancelled()
        assert len(adapter._bg_tasks) == 0

        # SESSION_EXPIRED_ERRCODE updates runtime status to disconnected/weixin_session_expired.
        adapter._running = True

        async def fake_get_updates(*_a, **_kw):
            return {"ret": wx_mod.SESSION_EXPIRED_ERRCODE, "errmsg": "session expired"}

        async def fake_sleep(_s):
            adapter._running = False

        with (
            patch.object(wx_mod, "_load_sync_buf", return_value=""),
            patch.object(wx_mod, "_get_updates", side_effect=fake_get_updates),
            patch.object(wx_mod.asyncio, "sleep", side_effect=fake_sleep),
        ):
            await adapter._poll_loop()

        assert any(
            ctx == "session_expired"
            and kw.get("platform_state") == "disconnected"
            and kw.get("error_code") == "weixin_session_expired"
            for ctx, kw in status_writes
        )

    asyncio.run(_run())


def test_dingtalk_scoped_client_id_backoff_reset_and_close_timeout(monkeypatch):
    from agent import secret_scope
    from gateway.config import Platform, PlatformConfig
    from plugins.platforms.dingtalk import adapter as dt_mod

    monkeypatch.setenv("DINGTALK_CLIENT_ID", "default_cid")
    monkeypatch.setenv("DINGTALK_CLIENT_SECRET", "default_sec")
    prev_mux = secret_scope.is_multiplex_active()
    secret_scope.set_multiplex_active(True)
    tok = secret_scope.set_secret_scope(
        {"DINGTALK_CLIENT_ID": "scoped_cid", "DINGTALK_CLIENT_SECRET": "scoped_sec"}
    )
    try:
        adapter = dt_mod.DingTalkAdapter(PlatformConfig(enabled=True))
        assert adapter._client_id == "scoped_cid"
        assert adapter._client_secret == "scoped_sec"
    finally:
        secret_scope.reset_secret_scope(tok)
        secret_scope.set_multiplex_active(prev_mux)

    # Backoff resets after sustained run (>= 60s), and disconnect bounds close() timeout.
    async def _run():
        adapter._running = True
        delays = []
        clock = iter([0.0, 1.0, 10.0, 11.0, 20.0, 90.0])  # 3rd run lasts 70s -> resets backoff

        calls = 0

        async def fake_start():
            nonlocal calls
            calls += 1
            if calls >= 4:
                adapter._running = False

        adapter._stream_client = SimpleNamespace(start=fake_start, websocket=None)

        async def fake_sleep(d):
            delays.append(d)

        with (
            patch.object(dt_mod.time, "monotonic", side_effect=lambda: next(clock, 200.0)),
            patch.object(dt_mod.asyncio, "sleep", side_effect=fake_sleep),
        ):
            await adapter._run_stream()

        # Delay sequence: backoff[0], backoff[1], then reset back to backoff[0] after 70s run!
        assert delays == [
            dt_mod.RECONNECT_BACKOFF[0],
            dt_mod.RECONNECT_BACKOFF[1],
            dt_mod.RECONNECT_BACKOFF[0],
        ]

        # disconnect() wraps close() in asyncio.wait_for(..., timeout=5.0)
        wait_timeouts = []
        real_wait_for = asyncio.wait_for

        async def spy_wait_for(aw, timeout):
            wait_timeouts.append(timeout)
            return await real_wait_for(aw, timeout=timeout)

        adapter._running = True
        adapter._stream_client = SimpleNamespace(close=lambda: None, websocket=None)
        adapter._stream_task = asyncio.create_task(asyncio.sleep(10))
        adapter._mark_disconnected = lambda: None
        adapter._streaming_cards = {}
        adapter._bg_tasks = set()
        adapter._http_client = None

        with patch.object(dt_mod.asyncio, "wait_for", side_effect=spy_wait_for):
            await adapter.disconnect()

        assert 5.0 in wait_timeouts

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# P1 #12: start_gateway() runs cron/watcher/MCP teardown on failure exit
# ---------------------------------------------------------------------------


def test_start_gateway_teardown_runs_on_should_exit_with_failure(tmp_path, monkeypatch):
    from gateway.config import GatewayConfig
    from gateway.run import start_gateway

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    teardown_events = []

    class _FailExitRunner:
        def __init__(self, config):
            self.config = config
            self._running = True
            self._draining = False
            self._external_drain_active = False
            self.should_exit_cleanly = False
            self.should_exit_with_failure = True
            self.exit_reason = "fatal adapter failure"
            self.exit_code = None
            self.adapters = {}
            self._restart_requested = False
            self._restart_via_service = False

        async def start(self):
            return True

        async def wait_for_shutdown(self):
            return None

    class _FakeCronProvider:
        def start(self, stop_event, **_kw):
            stop_event.wait(timeout=2.0)
            teardown_events.append("cron_thread_exited")

        def stop(self):
            teardown_events.append("cron_provider_stop")

    monkeypatch.setattr("gateway.status.get_running_pid", lambda: None)
    monkeypatch.setattr("gateway.status.acquire_gateway_runtime_lock", lambda: True)
    monkeypatch.setattr("gateway.status.write_pid_file", lambda: None)
    monkeypatch.setattr("gateway.status.remove_pid_file", lambda: None)
    monkeypatch.setattr("gateway.status.release_gateway_runtime_lock", lambda: None)
    monkeypatch.setattr("tools.skills_sync.sync_skills", lambda quiet=True: None)
    monkeypatch.setattr("hermes_logging.setup_logging", lambda hermes_home, mode: tmp_path)
    monkeypatch.setattr("gateway.run.GatewayRunner", _FailExitRunner)
    monkeypatch.setattr("cron.scheduler_provider.resolve_cron_scheduler", lambda: _FakeCronProvider())
    monkeypatch.setattr("gateway.run._start_gateway_housekeeping", lambda stop_ev, **_kw: stop_ev.wait(timeout=2.0))
    monkeypatch.setattr("tools.mcp_tool.discover_mcp_tools", lambda: None)
    monkeypatch.setattr("tools.mcp_tool.shutdown_mcp_servers", lambda: teardown_events.append("mcp_shutdown"))
    monkeypatch.setattr("hermes_cli.nous_auth_keepalive.start_nous_auth_keepalive", lambda: None)
    monkeypatch.setattr("hermes_cli.nous_auth_keepalive.stop_nous_auth_keepalive", lambda: teardown_events.append("keepalive_stop"))

    ok = asyncio.run(start_gateway(config=GatewayConfig(), replace=False, verbosity=None))
    assert ok is False
    assert "cron_provider_stop" in teardown_events
    assert "cron_thread_exited" in teardown_events
    assert "mcp_shutdown" in teardown_events


# ---------------------------------------------------------------------------
# P2 #19: Windows cron/jobs.py LK_NBLCK retry loop
# ---------------------------------------------------------------------------


def test_cron_jobs_windows_lock_retries_lk_nblck(tmp_path, monkeypatch):
    import cron.jobs as cj

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    attempts = []

    def fake_locking(fd, mode, nbytes):
        attempts.append(mode)
        if mode == 2 and len(attempts) < 3:  # LK_NBLCK fails twice then succeeds
            raise OSError(13, "Permission denied")

    fake_msvcrt = SimpleNamespace(LK_LOCK=1, LK_NBLCK=2, LK_UNLCK=0, locking=fake_locking)
    monkeypatch.setattr(cj, "fcntl", None)
    monkeypatch.setattr(cj, "msvcrt", fake_msvcrt)
    monkeypatch.setattr(cj.time, "sleep", lambda _s: None)

    with cj._jobs_lock():
        pass

    assert attempts == [2, 2, 2, 0]

