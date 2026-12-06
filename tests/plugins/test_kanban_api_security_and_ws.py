"""Regression tests for Kanban plugin API security and WebSocket lifecycle.

Covers #212 findings:
- #1: Path traversal / invalid profile name validation on
      PATCH /profiles/{profile_name}, POST /profiles/{profile_name}/describe-auto,
      and PUT /orchestration.
- #3: /events WebSocket Host/Origin/peer-IP check (_ws_request_is_allowed),
      disabled-plugin rejection, disconnect watcher stopping idle DB polling
      on tab close, and periodic idle heartbeat.
"""
from __future__ import annotations

import importlib.util
import sys
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from hermes_cli import kanban_db as kb


def _load_kanban_module():
    repo_root = Path(__file__).resolve().parents[2]
    plugin_file = repo_root / "plugins" / "kanban" / "dashboard" / "plugin_api.py"
    spec = importlib.util.spec_from_file_location(
        "hermes_dashboard_plugin_kanban_wave2_test",
        plugin_file,
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def kanban_env(tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    home.mkdir()
    (home / "profiles").mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    kb.init_db()
    mod = _load_kanban_module()
    app = FastAPI()
    app.include_router(mod.router, prefix="/api/plugins/kanban")
    client = TestClient(app)
    return home, mod, client


class TestKanbanProfileValidation:
    @pytest.mark.parametrize(
        "bad_name",
        [
            "..",
            "..%2F..",
            "foo%2Fbar",
            "C%3A%2FUsers%2Fvictim",
            "root",
            "hermes",
            ".hidden",
        ],
    )
    def test_patch_profile_rejects_traversal_and_invalid_names(
        self, kanban_env, tmp_path, bad_name
    ):
        home, _mod, client = kanban_env
        resp = client.patch(
            f"/api/plugins/kanban/profiles/{bad_name}",
            json={"description": "pwned"},
        )
        assert resp.status_code in (400, 404), resp.text
        # Never write profile.yaml / profile.json in HERMES_HOME or parent tmp_path
        assert not (home / "profile.yaml").exists()
        assert not (home / "profile.json").exists()
        assert not (tmp_path / "profile.yaml").exists()
        assert not (tmp_path / "profile.json").exists()

    def test_patch_profile_dotdot_returns_400_and_never_writes(self, kanban_env):
        home, mod, _client = kanban_env
        from fastapi import HTTPException

        with pytest.raises(HTTPException) as exc_info:
            mod.update_profile_description("..", mod.DescribeBody(description="escape"))
        assert exc_info.value.status_code == 400
        assert not (home / "profile.yaml").exists()
        assert not (home / "profile.json").exists()

    def test_describe_auto_rejects_traversal_before_calling_describer(
        self, kanban_env, monkeypatch
    ):
        _home, mod, _client = kanban_env
        from fastapi import HTTPException
        from hermes_cli import profile_describer

        called = MagicMock()
        monkeypatch.setattr(profile_describer, "describe_profile", called)

        with pytest.raises(HTTPException) as exc_info:
            mod.auto_describe_profile("../..", mod.DescribeAutoBody(overwrite=True))
        assert exc_info.value.status_code == 400
        called.assert_not_called()

    def test_patch_valid_profile_succeeds(self, kanban_env):
        home, _mod, client = kanban_env
        coder_dir = home / "profiles" / "coder"
        coder_dir.mkdir(parents=True)

        resp = client.patch(
            "/api/plugins/kanban/profiles/coder",
            json={"description": "Handles coding tasks"},
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["profile"] == "coder"
        assert (coder_dir / "profile.yaml").is_file()

    def test_orchestration_rejects_traversal_profile_name(self, kanban_env):
        _home, _mod, client = kanban_env
        resp = client.put(
            "/api/plugins/kanban/orchestration",
            json={"orchestrator_profile": "../.."},
        )
        assert resp.status_code == 400


class TestKanbanEventsWebSocket:
    def test_ws_rejects_disallowed_origin_or_peer(self, kanban_env, monkeypatch):
        from hermes_cli import web_server

        _home, mod, _client = kanban_env
        monkeypatch.setattr(web_server, "_ws_request_is_allowed", lambda ws: False)
        monkeypatch.setattr(web_server, "_ws_auth_ok", lambda ws: True)
        monkeypatch.setattr(web_server, "_is_plugin_api_enabled", lambda name: True)

        assert mod._ws_upgrade_authorized(MagicMock()) is False

    def test_ws_rejects_when_kanban_plugin_disabled(self, kanban_env, monkeypatch):
        from hermes_cli import web_server

        _home, mod, client = kanban_env
        monkeypatch.setattr(web_server, "_ws_request_is_allowed", lambda ws: True)
        monkeypatch.setattr(web_server, "_ws_auth_ok", lambda ws: True)
        monkeypatch.setattr(web_server, "_is_plugin_api_enabled", lambda name: False)

        assert mod._ws_upgrade_authorized(MagicMock()) is False

        with pytest.raises(Exception):
            with client.websocket_connect("/api/plugins/kanban/events") as ws:
                ws.receive_json()

    def test_ws_idle_disconnect_stops_db_polling_promptly(
        self, kanban_env, monkeypatch
    ):
        _home, mod, client = kanban_env
        monkeypatch.setattr(mod, "_ws_upgrade_authorized", lambda ws: True)
        monkeypatch.setattr(mod, "_EVENT_POLL_SECONDS", 0.02)
        monkeypatch.setattr(mod, "_EVENT_HEARTBEAT_SECONDS", 60.0)

        connect_calls = 0
        orig_connect = kb.connect

        def _counting_connect(*args, **kwargs):
            nonlocal connect_calls
            connect_calls += 1
            return orig_connect(*args, **kwargs)

        monkeypatch.setattr(kb, "connect", _counting_connect)

        with client.websocket_connect("/api/plugins/kanban/events"):
            time.sleep(0.08)

        # Wait briefly after closing client; polling must have stopped completely.
        time.sleep(0.06)
        after_close = connect_calls
        time.sleep(0.12)
        assert connect_calls == after_close, (
            f"Zombie WS poller kept hitting kanban.db after close "
            f"({after_close} -> {connect_calls})"
        )

    def test_ws_emits_periodic_heartbeat_on_idle_board(
        self, kanban_env, monkeypatch
    ):
        _home, mod, client = kanban_env
        monkeypatch.setattr(mod, "_ws_upgrade_authorized", lambda ws: True)
        monkeypatch.setattr(mod, "_EVENT_POLL_SECONDS", 0.02)
        monkeypatch.setattr(mod, "_EVENT_HEARTBEAT_SECONDS", 0.05)

        with client.websocket_connect("/api/plugins/kanban/events") as ws:
            msg = ws.receive_json()
            assert msg["type"] == "heartbeat"
            assert msg["cursor"] == 0
