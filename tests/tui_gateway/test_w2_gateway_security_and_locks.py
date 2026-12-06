"""Wave 2B regression tests for TUI gateway security, locking, and bounded caches.

Covers:
- #212 #2b: WS RPC shell.exec passes sanitized env=build_subprocess_env() and
  redacts secrets from stdout and stderr via redact_sensitive_text().
- #212 #7: _get_db() singleton initialization uses double-checked locking so
  concurrent callers construct SessionDB exactly once with zero leaks.
- #212 #8b: WS RPC session.delete resolves target IDs & full compression lineage
  before checking active sessions, matches {session_key, agent.session_id,
  lineage_ids} (ignoring _finalized) under canonical _session_resume_lock ->
  _sessions_lock order, and performs db.delete_session() under
  _session_resume_lock.
- #212 #14: _setup_cache is a bounded LRU OrderedDict (max 64); _paste_counter
  is lock-guarded with UUID filename suffixes; stale pastes/ files (>7d or
  >500 files) are pruned cleanly.
"""

from __future__ import annotations

import os
import subprocess
import threading
import time
import types
from collections import OrderedDict
from unittest.mock import patch

import pytest

from hermes_state import SessionDB
from tui_gateway import server


# ---------------------------------------------------------------------------
# #212 #2b: shell.exec env sanitization & stdout/stderr redaction
# ---------------------------------------------------------------------------


class TestShellExecSecurity:
    def test_shell_exec_sanitizes_env_and_redacts_stdout_and_stderr(self, monkeypatch):
        monkeypatch.setenv("OPENAI_API_KEY", "sk-proj-supersecret1234567890abcdef")
        monkeypatch.setenv(
            "HERMES_DASHBOARD_SESSION_TOKEN", "hermes-secret-dashboard-token-987654"
        )
        monkeypatch.setenv("DISCORD_BOT_TOKEN", "discord-secret-bot-token-123456")
        monkeypatch.setenv("GATEWAY_RELAY_SECRET", "relay-secret-abcdef123456")

        captured_env: dict = {}

        def _fake_run(cmd, **kwargs):
            captured_env.update(kwargs.get("env") or {})
            return subprocess.CompletedProcess(
                args=cmd,
                returncode=0,
                stdout=(
                    "prefix "
                    + "sk-proj-supersecret1234567890abcdef "
                    + "ghp_1234567890abcdef1234567890abcdef1234"
                ),
                stderr="Authorization: Bearer sk-ant-api03-secretvalue1234567890abcd",
            )

        with patch("subprocess.run", side_effect=_fake_run), patch(
            "tools.approval.detect_hardline_command", return_value=(False, "")
        ), patch(
            "tools.approval.detect_dangerous_command", return_value=(False, None, "")
        ):
            resp = server.handle_request(
                {"id": "se-1", "method": "shell.exec", "params": {"command": "echo hi"}}
            )

        assert "result" in resp, resp
        # Sensitive server env vars must be stripped before spawning child.
        assert "OPENAI_API_KEY" not in captured_env
        assert "HERMES_DASHBOARD_SESSION_TOKEN" not in captured_env
        assert "DISCORD_BOT_TOKEN" not in captured_env
        assert "GATEWAY_RELAY_SECRET" not in captured_env
        # Secret values in both stdout and stderr must be redacted.
        out = resp["result"]["stdout"]
        err = resp["result"]["stderr"]
        assert "sk-proj-supersecret1234567890abcdef" not in out
        assert "ghp_1234567890abcdef1234567890abcdef1234" not in out
        assert "sk-ant-api03-secretvalue1234567890abcd" not in err


# ---------------------------------------------------------------------------
# #212 #7: _get_db() double-checked locking
# ---------------------------------------------------------------------------


class TestGetDbSingletonLocking:
    def test_concurrent_get_db_constructs_exactly_one_instance(self, monkeypatch):
        created: list[object] = []
        created_lock = threading.Lock()

        class _SlowFakeSessionDB:
            def __init__(self):
                time.sleep(0.05)
                with created_lock:
                    created.append(self)

        monkeypatch.setattr(server, "_db", None)
        monkeypatch.setattr(server, "_db_error", None)
        monkeypatch.setattr("hermes_state.SessionDB", _SlowFakeSessionDB)

        n_threads = 12
        barrier = threading.Barrier(n_threads)
        results: list[object] = []
        results_lock = threading.Lock()

        def _worker():
            barrier.wait()
            inst = server._get_db()
            with results_lock:
                results.append(inst)

        threads = [threading.Thread(target=_worker) for _ in range(n_threads)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5.0)
            assert not t.is_alive()

        assert len(created) == 1, f"Expected 1 SessionDB instance, got {len(created)}"
        assert len(results) == n_threads
        assert all(r is created[0] for r in results)


# ---------------------------------------------------------------------------
# #212 #8b: WS session.delete lineage, agent.session_id, prefix & resume lock
# ---------------------------------------------------------------------------


class TestSessionDeleteLineageAndLocking:
    def test_delete_blocks_prefix_ancestor_descendant_and_rotated_agent_id(
        self, tmp_path, monkeypatch
    ):
        db_path = tmp_path / "state.db"
        db = SessionDB(db_path=db_path)
        try:
            # Compression chain: comp-root -> comp-tip
            db.create_session("comp-root-20260401", source="cli")
            db.end_session("comp-root-20260401", end_reason="compression")
            db.create_session(
                "comp-tip-20260402",
                source="cli",
                parent_session_id="comp-root-20260401",
            )
            # Standalone idle session & finalized session
            db.create_session("idle-delete-me", source="cli")
            db.create_session("finalized-delete-me", source="cli")

            monkeypatch.setattr(server, "_get_db", lambda: db)
            monkeypatch.setattr(server, "_hermes_home", tmp_path)

            # Live session whose session_key is the root while agent.session_id
            # rotated to the tip (post-compression state).
            fake_agent = types.SimpleNamespace(session_id="comp-tip-20260402")
            monkeypatch.setitem(
                server._sessions,
                "ui-live",
                {
                    "session_key": "comp-root-20260401",
                    "agent": fake_agent,
                },
            )
            monkeypatch.setitem(
                server._sessions,
                "ui-finalized",
                {
                    "session_key": "finalized-delete-me",
                    "_finalized": True,
                },
            )

            # 1) Unique prefix of active root is blocked (4023)
            r_prefix = server.handle_request(
                {
                    "id": "d1",
                    "method": "session.delete",
                    "params": {"session_id": "comp-root-2026"},
                }
            )
            assert r_prefix["error"]["code"] == 4023
            assert db.get_session("comp-root-20260401") is not None

            # 2) Active compression tip (via agent.session_id & lineage) is blocked
            r_tip = server.handle_request(
                {
                    "id": "d2",
                    "method": "session.delete",
                    "params": {"session_id": "comp-tip-20260402"},
                }
            )
            assert r_tip["error"]["code"] == 4023
            assert db.get_session("comp-tip-20260402") is not None

            # 3) Even if session_key only held the tip, deleting the ancestor is blocked
            server._sessions["ui-live"] = {"session_key": "comp-tip-20260402"}
            r_anc = server.handle_request(
                {
                    "id": "d3",
                    "method": "session.delete",
                    "params": {"session_id": "comp-root-20260401"},
                }
            )
            assert r_anc["error"]["code"] == 4023

            # 4) Even if session_key only held a rotated agent.session_id, ancestor is blocked
            server._sessions["ui-live"] = {
                "session_key": "unrelated-ui-key",
                "agent": types.SimpleNamespace(session_id="comp-tip-20260402"),
            }
            r_agent = server.handle_request(
                {
                    "id": "d4",
                    "method": "session.delete",
                    "params": {"session_id": "comp-root-20260401"},
                }
            )
            assert r_agent["error"]["code"] == 4023

            # 5) Finalized session does NOT block deletion
            r_fin = server.handle_request(
                {
                    "id": "d5",
                    "method": "session.delete",
                    "params": {"session_id": "finalized-delete-me"},
                }
            )
            assert r_fin["result"] == {"deleted": "finalized-delete-me"}
            assert db.get_session("finalized-delete-me") is None

            # 6) Idle session deletes cleanly by prefix and returns canonical ID
            r_idle = server.handle_request(
                {
                    "id": "d6",
                    "method": "session.delete",
                    "params": {"session_id": "idle-delete"},
                }
            )
            assert r_idle["result"] == {"deleted": "idle-delete-me"}
            assert db.get_session("idle-delete-me") is None
        finally:
            server._sessions.pop("ui-live", None)
            server._sessions.pop("ui-finalized", None)
            db.close()

    def test_delete_holds_session_resume_lock_during_db_delete(self, monkeypatch):
        observed: dict[str, bool] = {}

        class _SpyDB:
            def resolve_session_id(self, target):
                return target

            def delete_session(self, sid, sessions_dir=None):
                observed["resume_locked"] = server._session_resume_lock.locked()
                # _sessions_lock should NOT be held across slow DB delete I/O
                # (only snapshotted inside _session_resume_lock -> _sessions_lock).
                return True

        monkeypatch.setattr(server, "_get_db", lambda: _SpyDB())
        resp = server.handle_request(
            {
                "id": "d-lock",
                "method": "session.delete",
                "params": {"session_id": "some-idle-id"},
            }
        )
        assert resp["result"] == {"deleted": "some-idle-id"}
        assert observed.get("resume_locked") is True


# ---------------------------------------------------------------------------
# #212 #14: Bounded _setup_cache LRU + paste lock/UUID/pruning
# ---------------------------------------------------------------------------


class TestBoundedCachesAndPastePruning:
    def test_setup_cache_is_bounded_lru_max_64(self, monkeypatch):
        server._invalidate_setup_cache()
        assert isinstance(server._setup_cache, OrderedDict)
        assert server._SETUP_CACHE_MAX_ENTRIES == 64

        monkeypatch.setattr(
            "hermes_cli.runtime_provider.resolve_runtime_provider",
            lambda requested=None: {
                "provider": requested or "openai",
                "model": "gpt-4o",
                "source": "env",
                "api_key": "no-key-required",
            },
        )
        monkeypatch.setattr(
            "hermes_cli.main._has_any_provider_configured", lambda: True
        )

        # Populate > 64 distinct provider keys
        for i in range(90):
            resp = server.handle_request(
                {
                    "id": f"sc-{i}",
                    "method": "setup.runtime_check",
                    "params": {"provider": f"prov-{i}"},
                }
            )
            assert resp["result"]["ok"] is True

        with server._setup_cache_lock:
            assert len(server._setup_cache) <= 64
            cached_providers = [k[1] for k in server._setup_cache.keys()]
            # Oldest keys (prov-0..prov-25) were evicted; newest retained
            assert "prov-0" not in cached_providers
            assert "prov-89" in cached_providers

        server._invalidate_setup_cache()

    def test_paste_collapse_concurrent_counter_uuid_and_pruning(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(server, "_hermes_home", tmp_path)
        monkeypatch.setattr(server, "_paste_counter", 0)

        paste_dir = tmp_path / "pastes"
        paste_dir.mkdir(parents=True, exist_ok=True)

        # Seed a stale (>7 days old) paste file and an unrelated file
        stale_file = paste_dir / "paste_9999_000000.txt"
        stale_file.write_text("old paste", encoding="utf-8")
        old_ts = time.time() - (8 * 24 * 3600)
        os.utime(stale_file, (old_ts, old_ts))

        unrelated = paste_dir / "notes.txt"
        unrelated.write_text("keep me", encoding="utf-8")
        os.utime(unrelated, (old_ts, old_ts))

        n_threads = 16
        barrier = threading.Barrier(n_threads)
        results: list[dict] = []
        results_lock = threading.Lock()

        def _paste_worker(idx: int):
            barrier.wait()
            resp = server.handle_request(
                {
                    "id": f"p-{idx}",
                    "method": "paste.collapse",
                    "params": {"text": f"line1-{idx}\nline2-{idx}"},
                }
            )
            with results_lock:
                results.append(resp["result"])

        threads = [
            threading.Thread(target=_paste_worker, args=(i,)) for i in range(n_threads)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5.0)
            assert not t.is_alive()

        assert len(results) == n_threads
        paths = [r["path"] for r in results]
        placeholders = [r["placeholder"] for r in results]
        # All 16 paste files are unique and exist on disk with UUID suffix
        assert len(set(paths)) == n_threads
        assert len(set(placeholders)) == n_threads
        for p in paths:
            fname = os.path.basename(p)
            parts = fname.removesuffix(".txt").split("_")
            # paste_<counter>_<HHMMSS>_<8-hex-uuid>
            assert len(parts) == 4 and len(parts[3]) == 8
            assert os.path.isfile(p)

        # Stale paste file pruned; unrelated file preserved
        assert not stale_file.exists()
        assert unrelated.exists()

        # File-count cap pruning (>500 paste_*.txt files trims oldest)
        cap_dir = tmp_path / "pastes_cap"
        cap_dir.mkdir()
        base_ts = time.time() - 1000
        for i in range(515):
            f = cap_dir / f"paste_{i:04d}_120000_abcd1234.txt"
            f.write_text("x", encoding="utf-8")
            os.utime(f, (base_ts + i, base_ts + i))

        removed = server._prune_stale_pastes(cap_dir)
        assert removed == 15
        remaining = sorted(p.name for p in cap_dir.glob("paste_*.txt"))
        assert len(remaining) == 500
        # Oldest 15 (0000..0014) removed, newest 500 (0015..0514) kept
        assert remaining[0].startswith("paste_0015_")
        assert remaining[-1].startswith("paste_0514_")
