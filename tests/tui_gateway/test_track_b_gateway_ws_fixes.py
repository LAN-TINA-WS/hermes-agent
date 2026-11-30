"""Regression tests for Track B TUI Gateway & WebSocket fixes.

Covers:
1. _is_model_switch_marker() preserving merged historical user messages
2. _run_prompt_submit() finally UnboundLocalError & cleanup resilience (no 4009 busy wedge)
3. WS-orphan, idle TTL, and LRU reapers exempting sessions with active background processes
4. Persisted usage baseline across message.complete, terminal errors, compress, fallback info,
   reasoning total non-double-count, model-switch stale last_turn_metrics clearing,
   _reset_session_agent baseline refresh, compression process_registry re-key, and compute_host hydration
5. Loopback WebSocket send timeout (120s) vs remote (10s)
6. Multi-session notification parking/replay on resume, interrupted-turn wakeup suppression,
   post-turn async_delegation display_kind/metadata forwarding, and deferred delivery completion/release
"""

from __future__ import annotations

import asyncio
import json
import queue
import threading
import time
import types
from unittest.mock import MagicMock, patch

import pytest

from hermes_state import SessionDB
from tui_gateway import server
from tui_gateway import ws as ws_mod


class _ImmediateThread:
    def __init__(self, target=None, daemon=None, **_kw):
        self._target = target

    def start(self):
        if self._target is not None:
            self._target()

    def is_alive(self):
        return False


def _make_session(**overrides) -> dict:
    base = {
        "agent": None,
        "session_key": "sess_track_b",
        "history": [],
        "history_lock": threading.Lock(),
        "history_version": 0,
        "inflight_turn": None,
        "created_at": time.time(),
        "last_active": time.time(),
        "running": False,
        "attached_images": [],
        "image_counter": 0,
        "cwd": ".",
        "cols": 80,
        "slash_worker": None,
        "show_reasoning": False,
        "tool_progress_mode": "all",
        "edit_snapshots": {},
        "tool_started_at": {},
        "transport": server._detached_ws_transport,
    }
    base.update(overrides)
    return base


# ---------------------------------------------------------------------------
# 1. Model-switch marker preservation for merged user messages
# ---------------------------------------------------------------------------


class TestModelSwitchMarkerPreservation:
    def test_merged_user_message_is_never_deleted_on_subsequent_switch(self):
        marker_line = (
            f"{server._MODEL_SWITCH_MARKER_PREFIX}model-a via provider p. "
            "From this point forward, use this runtime metadata when answering "
            "questions about what model/provider is active.]"
        )
        merged_without_kind = {
            "role": "user",
            "content": f"{marker_line}\n\nPlease refactor the auth module carefully.",
        }
        merged_with_inherited_kind = {
            "role": "user",
            "content": f"{marker_line}\n\nKeep the public API backwards compatible.",
            "display_kind": "model_switch",
        }
        standalone_marker = {
            "role": "user",
            "content": marker_line,
            "display_kind": "model_switch",
        }
        trailing_text_same_line = {
            "role": "user",
            "content": f"{marker_line} extra user note",
        }
        quoted_brackets_same_line = {
            "role": "user",
            "content": f"{marker_line} [user note]",
        }
        other_kind = {
            "role": "user",
            "content": marker_line,
            "display_kind": "async_delegation_complete",
        }

        assert server._is_model_switch_marker(standalone_marker) is True
        assert server._is_model_switch_marker(merged_without_kind) is False
        assert server._is_model_switch_marker(merged_with_inherited_kind) is False
        assert server._is_model_switch_marker(trailing_text_same_line) is False
        assert server._is_model_switch_marker(quoted_brackets_same_line) is False
        assert server._is_model_switch_marker(other_kind) is False

        session = {
            "session_key": "sess_merge_keep",
            "history_lock": threading.Lock(),
            "history": [
                merged_without_kind,
                {"role": "assistant", "content": "Done refactoring."},
                merged_with_inherited_kind,
                {"role": "assistant", "content": "Kept compatible."},
                standalone_marker,
            ],
        }
        server._append_model_switch_marker(session, model="model-b", provider="p")

        # Both merged historical messages survived intact (preserving real user text
        # and prompt-cache prefix), while the pure standalone marker was replaced.
        contents = [m["content"] for m in session["history"]]
        assert merged_without_kind["content"] in contents
        assert merged_with_inherited_kind["content"] in contents
        assert marker_line not in contents
        assert server._is_model_switch_marker(session["history"][-1]) is True
        assert "model-b" in session["history"][-1]["content"]
        assert len(session["history"]) == 5


# ---------------------------------------------------------------------------
# 2. _run_prompt_submit finally UnboundLocalError & cleanup resilience
# ---------------------------------------------------------------------------


class TestRunPromptSubmitFinallyResilience:
    def test_early_exception_before_history_snapshot_does_not_wedge_running_flag(
        self, monkeypatch, tmp_path
    ):
        agent = types.SimpleNamespace(
            model="gemini-2.5-pro",
            provider="vertex",
            session_id="sess_early_fail",
            interim_assistant_callback=None,
            clear_interrupt=lambda: None,
        )
        session = _make_session(
            agent=agent,
            session_key="sess_early_fail",
            running=True,
            cwd=str(tmp_path),
        )
        emitted = []
        settled = []
        retired = []

        monkeypatch.setattr(server.threading, "Thread", _ImmediateThread)
        monkeypatch.setattr(server, "_emit", lambda *a, **kw: emitted.append(a))
        monkeypatch.setattr(
            server,
            "_wire_callbacks",
            lambda _sid: (_ for _ in ()).throw(RuntimeError("callback wiring boom")),
        )
        monkeypatch.setattr(
            server,
            "_clear_session_context",
            lambda _tokens: (_ for _ in ()).throw(RuntimeError("context reset boom")),
        )
        monkeypatch.setattr(
            server,
            "_retire_turn_marker",
            lambda s, key=None: retired.append(key),
        )
        monkeypatch.setattr(
            server,
            "_emit_settled_session_info",
            lambda sid, s, ag: settled.append(sid),
        )
        monkeypatch.setattr(server, "record_turn_start", lambda *a, **kw: None)

        server._run_prompt_submit("rid-1", "sid-early", session, "hello")

        assert session["running"] is False
        assert retired, "_retire_turn_marker must always execute"
        assert settled == ["sid-early"], "_emit_settled_session_info must always execute"
        assert any(
            len(ev) >= 3 and ev[0] == "message.complete" and ev[2].get("status") == "error"
            for ev in emitted
        )


# ---------------------------------------------------------------------------
# 3. Reapers exempt sessions with active background processes
# ---------------------------------------------------------------------------


class TestReaperBackgroundProcessProtection:
    def test_session_has_active_processes_checks_registry_and_fallback(self, monkeypatch):
        from tools import process_registry as pr_mod

        fake_reg = types.SimpleNamespace(
            has_active_for_session=lambda key: key == "agent_rotated_key"
        )
        monkeypatch.setattr(pr_mod, "process_registry", fake_reg)

        agent = types.SimpleNamespace(session_id="agent_rotated_key")
        sess = _make_session(session_key="old_key", agent=agent)
        assert server._session_has_active_processes(sess) is True

        sess_idle = _make_session(session_key="other_key", agent=None)
        assert server._session_has_active_processes(sess_idle) is False

        # Fallback path when has_active_for_session is absent
        fake_proc = types.SimpleNamespace(session_key="sess_fb", task_id="", exited=False)
        fallback_reg = types.SimpleNamespace(
            _lock=threading.Lock(),
            _running={"p1": fake_proc},
        )
        monkeypatch.setattr(pr_mod, "process_registry", fallback_reg)
        assert server._session_has_active_processes(_make_session(session_key="sess_fb")) is True
        fake_proc.exited = True
        assert server._session_has_active_processes(_make_session(session_key="sess_fb")) is False

    def test_ttl_lru_and_ws_orphan_reapers_skip_sessions_with_active_processes(
        self, monkeypatch
    ):
        now = time.time()
        old_ts = now - (server._SESSION_TTL_S + 3600.0)
        sess = _make_session(
            session_key="sess_bg_proc",
            created_at=old_ts,
            last_active=old_ts,
            transport=server._detached_ws_transport,
        )
        monkeypatch.setattr(server, "_session_has_active_delegations", lambda _sid, _s=None: False)
        monkeypatch.setattr(server, "_session_has_active_processes", lambda _s: True)

        assert server._session_is_evictable("sid_bg", sess, now) is False
        assert server._session_is_lru_evictable("sid_bg", sess) is False

        # WS orphan reaper must reschedule instead of popping/tearing down
        scheduled = []

        class _FakeTimer:
            def __init__(self, delay, fn):
                self.delay = delay
                self.fn = fn
                self.daemon = False

            def start(self):
                scheduled.append(self.fn)

        teardowns = []
        monkeypatch.setattr(server, "_WS_ORPHAN_REAP_GRACE_S", 1.0)
        monkeypatch.setattr(server.threading, "Timer", _FakeTimer)
        monkeypatch.setattr(
            server,
            "_teardown_popped_session",
            lambda s, end_reason="": teardowns.append((s, end_reason)),
        )
        server._sessions["sid_bg"] = sess
        try:
            server._schedule_ws_orphan_reap("sid_bg")
            assert len(scheduled) == 1
            scheduled[0]()  # run first reap callback
            assert "sid_bg" in server._sessions
            assert teardowns == []
            assert len(scheduled) == 2  # rescheduled!
        finally:
            server._sessions.pop("sid_bg", None)


# ---------------------------------------------------------------------------
# 4. Persisted usage baseline, model switch clearing, reset, compression rekey, compute_host
# ---------------------------------------------------------------------------


class TestPersistedUsageAndCompressionRekey:
    def test_reasoning_tokens_not_double_counted_in_total(self):
        baseline = {
            "input": 1_000,
            "output": 500,  # already includes 200 reasoning tokens
            "cache_read": 4_000,
            "cache_write": 0,
            "reasoning": 200,
            "calls": 2,
            "last_turn_metrics": None,
        }
        live = {
            "model": "gemini-2.5-pro",
            "input": 100,
            "output": 80,
            "cache_read": 900,
            "cache_write": 0,
            "reasoning": 30,
            "prompt": 1_000,
            "total": 1_080,
            "calls": 1,
        }
        merged = server._apply_persisted_usage_baseline(live, baseline, has_live_turn=True)
        # base_prompt = 5000, live_prompt = 1000 -> total_prompt = 6000
        # base_output = 500, live_output = 80 -> total_output = 580
        # total must be 6580, NOT 6580 + 230!
        assert merged["prompt"] == 6_000
        assert merged["output"] == 580
        assert merged["reasoning"] == 230
        assert merged["total"] == 6_580

    def test_fallback_session_info_and_terminal_error_and_compress_use_snapshot(self, monkeypatch):
        baseline = {
            "input": 10_000,
            "output": 2_000,
            "cache_read": 90_000,
            "cache_write": 0,
            "reasoning": 0,
            "calls": 5,
            "last_turn_metrics": {
                "prompt_tokens": 50_000,
                "cache_read_tokens": 45_000,
                "output_tokens": 500,
                "latency_s": 10.0,
                "tps": 50.0,
            },
        }
        cold_sess = _make_session(agent=None, persisted_usage_baseline=baseline)
        fallback = server._fallback_session_info(cold_sess)
        assert "usage" in fallback
        assert fallback["usage"]["cache_read"] == 90_000
        assert fallback["usage"]["cache_hit_percent"] == 90
        assert fallback["usage"]["last_tps"] == 50.0

        # Terminal turn error emits baseline-merged usage
        idle_agent = types.SimpleNamespace(
            model="gemini-2.5-pro",
            session_input_tokens=0,
            session_output_tokens=0,
            session_reasoning_tokens=0,
            session_prompt_tokens=0,
            session_completion_tokens=0,
            session_total_tokens=0,
            session_api_calls=0,
            session_cache_read_tokens=0,
            session_cache_write_tokens=0,
            _last_completed_turn_metrics=None,
            _last_turn_usage=None,
            context_compressor=None,
        )
        sess_with_agent = _make_session(agent=idle_agent, persisted_usage_baseline=baseline)
        emitted = []
        monkeypatch.setattr(server, "_emit", lambda *a, **kw: emitted.append(a))
        monkeypatch.setattr(server, "_persist_turn_status_row", lambda *a, **kw: None)
        monkeypatch.setattr(server, "_retire_turn_marker", lambda *a, **kw: None)
        server._emit_terminal_turn_error("sid_err", sess_with_agent, RuntimeError("boom"))
        err_payload = next(p for ev, _sid, p in emitted if ev == "message.complete")
        assert err_payload["usage"]["calls"] == 5
        assert err_payload["usage"]["cache_read"] == 90_000

        # _compress_session_history short-circuit (<4 msgs) also returns baseline snapshot
        dropped, comp_usage = server._compress_session_history(sess_with_agent)
        assert dropped == 0
        assert comp_usage["calls"] == 5
        assert comp_usage["cache_read"] == 90_000

    def test_model_switch_clears_stale_last_turn_metrics_and_prevents_resurrection(
        self, monkeypatch, tmp_path
    ):
        db = SessionDB(db_path=tmp_path / "state.db")
        try:
            skey = "sess_switch_metrics"
            db.create_session(skey, source="desktop", model="model-old")
            db.update_token_counts(
                skey,
                input_tokens=10_000,
                output_tokens=1_000,
                cache_read_tokens=90_000,
                api_call_count=4,
                model="model-old",
            )
            db.patch_session_model_config(
                skey,
                {
                    "last_turn_metrics": {
                        "model": "model-old",
                        "prompt_tokens": 50_000,
                        "cache_read_tokens": 45_000,
                        "output_tokens": 500,
                        "latency_s": 10.0,
                        "tps": 50.0,
                    }
                },
            )
            baseline = server._persisted_usage_from_session_row(db.get_session(skey))
            assert baseline is not None

            # Model mismatch guard directly in _apply_persisted_usage_baseline
            mismatched = server._apply_persisted_usage_baseline(
                {"model": "model-new", "calls": 0}, baseline, has_live_turn=False
            )
            assert mismatched["cache_hit_percent"] is None
            assert mismatched["last_tps"] is None

            # Now verify _apply_model_switch clears baseline + state.db + emitted session.info
            class _FakeAgent:
                def __init__(self):
                    self.model = "model-old"
                    self.provider = "openrouter"
                    self.base_url = "https://openrouter.ai/api/v1"
                    self.api_key = "sk-test"
                    self.session_id = skey
                    self._session_db = db
                    self.session_api_calls = 0
                    self._last_completed_turn_metrics = {
                        "prompt_tokens": 50_000,
                        "cache_read_tokens": 45_000,
                        "tps": 50.0,
                    }
                    self._last_turn_usage = None
                    self.tools = []

                def switch_model(self, **kw):
                    self.model = kw["new_model"]
                    self.provider = kw["new_provider"]

            class _FakeResult:
                success = True
                error_message = ""
                warning_message = ""
                new_model = "gemini-2.5-pro"
                target_provider = "vertex"
                base_url = ""
                api_key = ""
                api_mode = "chat_completions"
                model_info = None

            agent = _FakeAgent()
            sess = _make_session(
                agent=agent,
                session_key=skey,
                persisted_usage_baseline=baseline,
            )
            emitted = []
            with (
                patch("hermes_cli.model_switch.parse_model_switch_args", return_value=("gemini-2.5-pro", "vertex", False, False, True)),
                patch("hermes_cli.model_switch.resolve_persist_behavior", return_value=False),
                patch("hermes_cli.model_switch.switch_model", return_value=_FakeResult()),
                patch("tui_gateway.server._restart_slash_worker"),
                patch("tui_gateway.server._persist_live_session_system_prompt"),
                patch("tui_gateway.server._emit", side_effect=lambda *a: emitted.append(a)),
            ):
                server._apply_model_switch("sid_sw", sess, "gemini-2.5-pro --provider vertex")

            assert sess["persisted_usage_baseline"]["last_turn_metrics"] is None
            assert sess["persisted_usage_baseline"]["model_switched"] is True
            info_payload = next(p for ev, _s, p in emitted if ev == "session.info")
            assert info_payload["usage"]["cache_hit_percent"] is None
            assert info_payload["usage"]["last_tps"] is None

            # Verify state.db also cleared last_turn_metrics
            reloaded = server._persisted_usage_from_session_row(db.get_session(skey))
            assert reloaded is not None
            assert reloaded["last_turn_metrics"] is None
        finally:
            db.close()

    def test_reset_session_agent_refreshes_persisted_usage_baseline(self, monkeypatch, tmp_path):
        db = SessionDB(db_path=tmp_path / "state.db")
        try:
            skey = "sess_reset_keep"
            db.create_session(skey, source="desktop", model="gemini-2.5-pro")
            db.update_token_counts(
                skey,
                input_tokens=5_000,
                output_tokens=1_000,
                cache_read_tokens=20_000,
                api_call_count=3,
                model="gemini-2.5-pro",
            )
            new_agent = types.SimpleNamespace(
                model="gemini-2.5-pro",
                provider="vertex",
                session_id=skey,
                _session_db=db,
                session_api_calls=0,
                tools=[],
            )
            sess = _make_session(
                session_key=skey,
                persisted_usage_baseline=None,
            )
            monkeypatch.setattr(server, "_make_agent", lambda *a, **kw: new_agent)
            monkeypatch.setattr(server, "_emit", lambda *a, **kw: None)
            monkeypatch.setattr(server, "_restart_slash_worker", lambda *a, **kw: None)

            info = server._reset_session_agent("sid_reset", sess)
            assert sess["persisted_usage_baseline"] is not None
            assert sess["persisted_usage_baseline"]["calls"] == 3
            assert info["usage"]["calls"] == 3
            assert info["usage"]["cache_read"] == 20_000
        finally:
            db.close()

    def test_sync_session_key_after_compress_rekeys_process_registry(self, monkeypatch):
        from tools import process_registry as pr_mod

        proc_run = types.SimpleNamespace(session_key="old_k", task_id="old_k")
        proc_fin = types.SimpleNamespace(session_key="old_k", task_id="old_k")
        proc_other = types.SimpleNamespace(session_key="other_k", task_id="other_k")
        fake_reg = types.SimpleNamespace(
            _lock=threading.Lock(),
            _running={"p1": proc_run, "p3": proc_other},
            _finished={"p2": proc_fin},
        )
        monkeypatch.setattr(pr_mod, "process_registry", fake_reg)
        monkeypatch.setattr(server, "_transfer_active_session_slot", lambda *a, **kw: True)
        monkeypatch.setattr(server, "rekey_turn_marker", lambda *a, **kw: None)
        monkeypatch.setattr(server, "_restart_slash_worker", lambda *a, **kw: None)

        sess = _make_session(
            session_key="old_k",
            agent=types.SimpleNamespace(session_id="new_k"),
        )
        server._sync_session_key_after_compress("sid_c", sess, restart_slash_worker=False)

        assert sess["session_key"] == "new_k"
        assert proc_run.session_key == "new_k"
        assert proc_run.task_id == "new_k"
        assert proc_fin.session_key == "new_k"
        assert proc_fin.task_id == "new_k"
        assert proc_other.session_key == "other_k"

    def test_compute_host_ensure_server_session_hydrates_persisted_usage_baseline(
        self, monkeypatch, tmp_path
    ):
        import io
        from tui_gateway.compute_host import ComputeHost

        db = SessionDB(db_path=tmp_path / "state.db")
        try:
            skey = "sess_compute_host_1"
            db.create_session(skey, source="desktop", model="gemini-2.5-pro")
            db.update_token_counts(
                skey,
                input_tokens=3_000,
                output_tokens=600,
                cache_read_tokens=27_000,
                api_call_count=6,
                model="gemini-2.5-pro",
            )
            db.close()

            worker = ComputeHost(stdout=io.StringIO(), heartbeat_secs=0)
            stub_agent = types.SimpleNamespace(
                model="gemini-2.5-pro",
                provider="vertex",
                session_id=skey,
                tools=[],
                session_api_calls=0,
            )
            monkeypatch.setattr(server, "_make_agent", lambda *a, **kw: stub_agent)
            monkeypatch.setattr(
                server,
                "_init_session",
                lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("minimal host fallback")),
            )

            try:
                sess = worker._ensure_server_session(
                    server,
                    {
                        "sid": "sid_ch_1",
                        "session_key": skey,
                        "profile_home": str(tmp_path),
                        "history": [],
                    },
                )
                assert sess.get("persisted_usage_baseline") is not None
                assert sess["persisted_usage_baseline"]["calls"] == 6
                assert sess["persisted_usage_baseline"]["cache_read"] == 27_000
                snap = server._session_usage_snapshot(sess)
                assert snap["calls"] == 6
                assert snap["session_cache_hit_percent"] == 90
            finally:
                server._sessions.pop("sid_ch_1", None)
                worker.close()
        finally:
            try:
                db.close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# 6. Loopback WS send timeout (120s) vs remote (10s)
# ---------------------------------------------------------------------------


class TestLoopbackWebSocketTimeout:
    @pytest.mark.parametrize(
        ("peer", "expected"),
        [
            ("127.0.0.1:54321", True),
            ("127.0.0.1", True),
            ("127.0.1.1:8080", True),
            ("::1:54321", True),
            ("[::1]:54321", True),
            ("::1", True),
            ("::ffff:127.0.0.1:54321", True),
            ("localhost:8642", True),
            ("localhost", True),
            ("192.168.1.10:54321", False),
            ("10.0.0.5:443", False),
            ("example.com:443", False),
            ("unknown", False),
            ("", False),
        ],
    )
    def test_is_loopback_peer(self, peer, expected):
        assert ws_mod._is_loopback_peer(peer) is expected

    def test_loopback_peer_uses_120s_timeout_and_survives_remote_timeout_window(
        self, monkeypatch
    ):
        assert ws_mod._WS_LOOPBACK_SEND_TIMEOUT_S == 120.0
        assert ws_mod._WS_SEND_TIMEOUT_S == 10.0

        monkeypatch.setattr(ws_mod, "_WS_SEND_TIMEOUT_S", 0.05)
        monkeypatch.setattr(ws_mod, "_WS_LOOPBACK_SEND_TIMEOUT_S", 1.0)

        async def scenario():
            sent = []

            class SlowButHealthyWS:
                async def send_text(self, line: str):
                    await asyncio.sleep(0.15)
                    sent.append(line)

                async def close(self):
                    pass

            loop = asyncio.get_running_loop()
            local_t = ws_mod.WSTransport(SlowButHealthyWS(), loop, peer="127.0.0.1:55555")
            assert local_t._effective_send_timeout() == 1.0
            await local_t._safe_send_many(['{"ok": true}'])
            assert local_t._closed is False
            assert sent == ['{"ok": true}']

            remote_t = ws_mod.WSTransport(SlowButHealthyWS(), loop, peer="203.0.113.5:55555")
            assert remote_t._effective_send_timeout() == 0.05
            await remote_t._safe_send_many(['{"ok": true}'])
            assert remote_t._closed is True

        asyncio.run(scenario())


# ---------------------------------------------------------------------------
# 7. Multi-session notification parking/replay, interrupt guard & deferred delivery
# ---------------------------------------------------------------------------


class TestNotificationParkingAndDeliveryLifecycle:
    def setup_method(self):
        with server._PARKED_NOTIFICATIONS_LOCK:
            server._PARKED_NOTIFICATIONS.clear()

    def teardown_method(self):
        with server._PARKED_NOTIFICATIONS_LOCK:
            server._PARKED_NOTIFICATIONS.clear()

    def test_foreign_detached_event_is_parked_and_replayed_on_resume(self, monkeypatch):
        from tools.process_registry import process_registry

        isolated_q: queue.Queue = queue.Queue()
        monkeypatch.setattr(process_registry, "completion_queue", isolated_q)
        monkeypatch.setattr(server, "_get_db", lambda: None)
        monkeypatch.setattr(server, "_emit", lambda *a, **kw: None)

        evt = {
            "type": "async_delegation",
            "delegation_id": "del_park_1",
            "session_key": "sess_detached_owner",
            "origin_ui_session_id": "dead_tab_1",
            "results": [{"status": "completed", "summary": "done"}],
        }
        isolated_q.put(evt)

        other_session = _make_session(session_key="sess_other_live")
        server._sessions["sid_other"] = other_session
        try:
            stop = threading.Event()
            stop.set()
            server._notification_poller_loop(stop, "sid_other", other_session)
            # Removed from queue, not delivered to other_session, and parked for owner!
            assert isolated_q.empty()
            with server._PARKED_NOTIFICATIONS_LOCK:
                assert "sess_detached_owner" in server._PARKED_NOTIFICATIONS
                assert len(server._PARKED_NOTIFICATIONS["sess_detached_owner"]) == 1

            # Resuming the owning session via _claim_or_reuse_live replays it onto completion_queue
            resumed_record = _make_session(session_key="sess_detached_owner", lazy=False)
            winner = server._claim_or_reuse_live(
                "sid_resumed_owner", "sess_detached_owner", resumed_record, None
            )
            assert winner is None
            assert isolated_q.qsize() == 1
            assert isolated_q.get_nowait() is evt
        finally:
            server._sessions.pop("sid_other", None)
            server._sessions.pop("sid_resumed_owner", None)

    def test_parked_notifications_enforces_cap_and_ttl(self, monkeypatch):
        monkeypatch.setattr(server, "_get_db", lambda: None)
        monkeypatch.setattr(server, "_PARKED_NOTIFICATION_MAX_ENTRIES", 4)
        for i in range(6):
            assert server._park_notification_event({"session_key": f"k{i}", "idx": i}) is True
        with server._PARKED_NOTIFICATIONS_LOCK:
            total = sum(len(v) for v in server._PARKED_NOTIFICATIONS.values())
            assert total == 4
            assert "k0" not in server._PARKED_NOTIFICATIONS
            assert "k1" not in server._PARKED_NOTIFICATIONS

    def test_post_turn_drain_forwards_display_metadata_and_defers_complete_delivery(
        self, monkeypatch, tmp_path
    ):
        from tools import async_delegation as ad
        from tools.process_registry import process_registry

        isolated_q: queue.Queue = queue.Queue()
        monkeypatch.setattr(process_registry, "completion_queue", isolated_q)
        monkeypatch.setattr(server.threading, "Thread", _ImmediateThread)
        monkeypatch.setattr(server, "_emit", lambda *a, **kw: None)
        monkeypatch.setattr(server, "make_stream_renderer", lambda _c: None)
        monkeypatch.setattr(server, "render_message", lambda _t, _c: "")
        monkeypatch.setattr(server, "_wire_callbacks", lambda _sid: None)
        monkeypatch.setattr(server, "_sync_agent_model_with_config", lambda *a: None)
        monkeypatch.setattr(server, "_session_cwd", lambda _s: str(tmp_path))
        monkeypatch.setattr(server, "_register_session_cwd", lambda _s: None)
        monkeypatch.setattr(server, "_set_session_context", lambda *a, **kw: [])
        monkeypatch.setattr(server, "_clear_session_context", lambda _t: None)
        monkeypatch.setattr(server, "record_turn_start", lambda *a, **kw: None)
        monkeypatch.setattr(server, "_retire_turn_marker", lambda *a, **kw: None)
        monkeypatch.setattr(server, "_emit_settled_session_info", lambda *a, **kw: None)

        events_log = []
        monkeypatch.setattr(ad, "claim_event_delivery", lambda evt, consumer: "claim_xyz")
        monkeypatch.setattr(
            ad,
            "complete_event_delivery",
            lambda evt, claim: events_log.append(("complete", evt.get("delegation_id"), claim)),
        )
        monkeypatch.setattr(
            ad,
            "release_event_delivery",
            lambda evt, claim: events_log.append(("release", evt.get("delegation_id"), claim)),
        )

        captured_run_kwargs = []
        turn_count = {"n": 0}
        deleg_evt = {
            "type": "async_delegation",
            "delegation_id": "del_busy_1",
            "session_key": "sess_busy_drain",
            "origin_ui_session_id": "sid_busy_drain",
            "results": [{"status": "completed", "task": "check", "summary": "all good"}],
        }

        class _FakeAgent:
            model = "gemini-2.5-pro"
            provider = "vertex"
            session_id = "sess_busy_drain"
            interim_assistant_callback = None

            def run_conversation(
                self,
                prompt,
                conversation_history=None,
                stream_callback=None,
                persist_user_message=None,
                persist_user_display_kind=None,
                persist_user_display_metadata=None,
                **_kw,
            ):
                turn_count["n"] += 1
                captured_run_kwargs.append(
                    {
                        "display_kind": persist_user_display_kind,
                        "display_metadata": persist_user_display_metadata,
                    }
                )
                if turn_count["n"] == 1:
                    # Delegation finishes mid-turn
                    isolated_q.put(deleg_evt)
                else:
                    # During the wakeup turn itself, delivery must NOT yet be completed!
                    assert ("complete", "del_busy_1", "claim_xyz") not in events_log
                    events_log.append(("wakeup_ran", "del_busy_1", None))
                return {"final_response": f"reply {turn_count['n']}", "messages": []}

        sess = _make_session(
            agent=_FakeAgent(),
            session_key="sess_busy_drain",
            running=True,
            cwd=str(tmp_path),
        )
        server._run_prompt_submit("rid_1", "sid_busy_drain", sess, "first turn")

        assert turn_count["n"] == 2
        assert captured_run_kwargs[1]["display_kind"] == "async_delegation_complete"
        assert captured_run_kwargs[1]["display_metadata"]["delegation_id"] == "del_busy_1"
        # Delivery was completed strictly AFTER the wakeup turn executed
        assert events_log == [
            ("wakeup_ran", "del_busy_1", None),
            ("complete", "del_busy_1", "claim_xyz"),
        ]

    def test_interrupted_turn_parks_busy_notification_without_hijacking(
        self, monkeypatch, tmp_path
    ):
        from tools.process_registry import process_registry

        isolated_q: queue.Queue = queue.Queue()
        monkeypatch.setattr(process_registry, "completion_queue", isolated_q)
        monkeypatch.setattr(server.threading, "Thread", _ImmediateThread)
        monkeypatch.setattr(server, "_emit", lambda *a, **kw: None)
        monkeypatch.setattr(server, "make_stream_renderer", lambda _c: None)
        monkeypatch.setattr(server, "render_message", lambda _t, _c: "")
        monkeypatch.setattr(server, "_wire_callbacks", lambda _sid: None)
        monkeypatch.setattr(server, "_sync_agent_model_with_config", lambda *a: None)
        monkeypatch.setattr(server, "_session_cwd", lambda _s: str(tmp_path))
        monkeypatch.setattr(server, "_register_session_cwd", lambda _s: None)
        monkeypatch.setattr(server, "_set_session_context", lambda *a, **kw: [])
        monkeypatch.setattr(server, "_clear_session_context", lambda _t: None)
        monkeypatch.setattr(server, "record_turn_start", lambda *a, **kw: None)
        monkeypatch.setattr(server, "_retire_turn_marker", lambda *a, **kw: None)
        monkeypatch.setattr(server, "_emit_settled_session_info", lambda *a, **kw: None)

        calls = {"n": 0}
        deleg_evt = {
            "type": "async_delegation",
            "delegation_id": "del_int_1",
            "session_key": "sess_int",
            "origin_ui_session_id": "sid_int",
            "results": [{"status": "completed", "summary": "ok"}],
        }

        class _InterruptedAgent:
            model = "gemini-2.5-pro"
            provider = "vertex"
            session_id = "sess_int"
            interim_assistant_callback = None

            def run_conversation(self, *_a, **_kw):
                calls["n"] += 1
                isolated_q.put(deleg_evt)
                return {"final_response": "", "interrupted": True, "messages": []}

        sess = _make_session(
            agent=_InterruptedAgent(),
            session_key="sess_int",
            running=True,
            cwd=str(tmp_path),
        )
        server._run_prompt_submit("rid_int", "sid_int", sess, "stop me")

        # Must NOT have launched a second wakeup turn on an interrupted turn
        assert calls["n"] == 1
        assert isolated_q.empty()
        with server._PARKED_NOTIFICATIONS_LOCK:
            assert "sess_int" in server._PARKED_NOTIFICATIONS
            assert server._PARKED_NOTIFICATIONS["sess_int"][0][1] is deleg_evt

    def test_failed_wakeup_turn_releases_delivery_claim(self, monkeypatch, tmp_path):
        from tools import async_delegation as ad

        monkeypatch.setattr(server.threading, "Thread", _ImmediateThread)
        monkeypatch.setattr(server, "_emit", lambda *a, **kw: None)
        monkeypatch.setattr(
            server,
            "_wire_callbacks",
            lambda _sid: (_ for _ in ()).throw(RuntimeError("pre-turn crash")),
        )
        monkeypatch.setattr(server, "record_turn_start", lambda *a, **kw: None)
        monkeypatch.setattr(server, "_retire_turn_marker", lambda *a, **kw: None)
        monkeypatch.setattr(server, "_emit_settled_session_info", lambda *a, **kw: None)

        events_log = []
        monkeypatch.setattr(
            ad,
            "complete_event_delivery",
            lambda evt, claim: events_log.append(("complete", claim)),
        )
        monkeypatch.setattr(
            ad,
            "release_event_delivery",
            lambda evt, claim: events_log.append(("release", claim)),
        )

        evt = {"type": "async_delegation", "delegation_id": "del_fail_1"}
        sess = _make_session(
            agent=types.SimpleNamespace(model="m", provider="p", interim_assistant_callback=None),
            session_key="sess_fail_rel",
            running=True,
            cwd=str(tmp_path),
        )
        server._run_prompt_submit(
            "rid_f",
            "sid_f",
            sess,
            "delegation result",
            delivery_event=evt,
            delivery_claim="claim_fail",
        )
        assert sess["running"] is False
        assert events_log == [("release", "claim_fail")]
