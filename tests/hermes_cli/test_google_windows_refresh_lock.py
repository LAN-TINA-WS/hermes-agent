"""Tests for Windows cross-process single-use OAuth refresh lock (google-ai-ultra hardening)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from hermes_cli import auth, auth_oauth_pkce_plugin, auth_plugin_providers


def test_pid_is_live_filters_dead_pid_and_accepts_current():
    assert auth._pid_is_live(os.getpid()) is True
    # Spawn a short-lived subprocess and confirm its exited PID is not reported live.
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    dead_pid = proc.pid
    proc.wait(timeout=10)
    assert auth._pid_is_live(dead_pid) is False


def test_plugin_refresh_lock_serializes_two_windows_processes(tmp_path: Path, monkeypatch):
    """Prove two real OS processes serialize single-use google-ai-ultra refresh via msvcrt/flock."""
    hermes_home = tmp_path / "hermes-home"
    hermes_home.mkdir()
    state_file = hermes_home / "refresh_state.json"
    state_file.write_text(
        json.dumps({"generation": 1, "active": 0, "overlaps": 0, "spends": 0, "adoptions": 0}),
        encoding="utf-8",
    )

    worker_code = """
import json, os, sys, time
from pathlib import Path
from hermes_cli.auth_plugin_providers import plugin_refresh_lock

state_path = Path(sys.argv[1])
seen_gen = int(sys.argv[2])
with plugin_refresh_lock("google-ai-ultra", timeout_seconds=15.0):
    data = json.loads(state_path.read_text(encoding="utf-8"))
    if data["active"] > 0:
        data["overlaps"] += 1
    data["active"] += 1
    state_path.write_text(json.dumps(data), encoding="utf-8")
    try:
        if data["generation"] > seen_gen:
            # Peer already rotated single-use grant; adopt instead of spending again.
            data["adoptions"] += 1
            time.sleep(0.1)
        else:
            time.sleep(0.35)
            data["generation"] += 1
            data["spends"] += 1
    finally:
        data["active"] -= 1
        state_path.write_text(json.dumps(data), encoding="utf-8")
"""

    env = os.environ.copy()
    env["HERMES_HOME"] = str(hermes_home)
    repo_root = str(Path(__file__).resolve().parents[2])
    env["PYTHONPATH"] = repo_root + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")

    p1 = subprocess.Popen([sys.executable, "-c", worker_code, str(state_file), "1"], env=env)
    p2 = subprocess.Popen([sys.executable, "-c", worker_code, str(state_file), "1"], env=env)
    rc1 = p1.wait(timeout=20)
    rc2 = p2.wait(timeout=20)
    assert rc1 == 0 and rc2 == 0

    final = json.loads(state_file.read_text(encoding="utf-8"))
    assert final["overlaps"] == 0
    assert final["spends"] == 1
    assert final["adoptions"] == 1
    assert final["generation"] == 2
    assert (hermes_home / "credentials" / ".refresh-google-ai-ultra.lock").exists()


def test_plugin_refresh_hook_wraps_single_use_provider_with_lock(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    events: list[str] = []

    def raw_refresh(entry):
        events.append(f"refresh:{entry.id}")
        return {"access_token": "tok-new"}

    fake_profile = SimpleNamespace(
        name="google-ai-ultra",
        single_use_refresh_token=True,
        refresh_credential=raw_refresh,
    )
    monkeypatch.setattr(auth_plugin_providers, "plugin_profile", lambda p: fake_profile)

    orig_lock = auth_plugin_providers.plugin_refresh_lock

    def tracking_lock(provider, *, timeout_seconds=None):
        events.append(f"lock_enter:{provider}")
        cm = orig_lock(provider, timeout_seconds=timeout_seconds)

        class _Wrap:
            def __enter__(self):
                return cm.__enter__()

            def __exit__(self, *exc):
                events.append(f"lock_exit:{provider}")
                return cm.__exit__(*exc)

        return _Wrap()

    monkeypatch.setattr(auth_plugin_providers, "plugin_refresh_lock", tracking_lock)

    hook = auth_plugin_providers.plugin_refresh_hook("google-ai-ultra")
    assert hook is not None
    out = hook(SimpleNamespace(id="abc123"))
    assert out == {"access_token": "tok-new"}
    assert events == [
        "lock_enter:google-ai-ultra",
        "refresh:abc123",
        "lock_exit:google-ai-ultra",
    ]


def test_pkce_refresh_adopts_peer_rotation_when_keychain_pointer_unchanged(tmp_path: Path, monkeypatch):
    """When refresh_token is a static keychain:<sub> pointer, a peer's newer access_token is still adopted."""
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    future_ms = int((time.time() + 3600) * 1000)

    def _fail_token_request(_grant):
        raise AssertionError("should have adopted peer rotation instead of POSTing")

    cfg = auth_oauth_pkce_plugin.OAuthPKCEConfig(
        client_id="cid",
        authorize_url="https://accounts.google.com/o/oauth2/v2/auth",
        token_url="https://oauth2.googleapis.com/token",
        token_request=_fail_token_request,
    )
    monkeypatch.setattr(
        auth,
        "read_credential_pool",
        lambda _prov: [{
            "id": "row1",
            "access_token": "fresh-peer-token",
            "refresh_token": "keychain:sub-123",
            "expires_at_ms": future_ms,
            "last_refresh": "2026-12-10T04:00:00Z",
        }],
    )
    entry = SimpleNamespace(
        provider="google-ai-ultra",
        id="row1",
        access_token="stale-token",
        refresh_token="keychain:sub-123",
    )
    rotated = auth_oauth_pkce_plugin.pkce_refresh_credential(cfg)(entry)
    assert rotated["access_token"] == "fresh-peer-token"
    assert rotated["refresh_token"] == "keychain:sub-123"
