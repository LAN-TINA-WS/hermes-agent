"""Regression tests for M5 CLI env, profiles, config, auth & provider fixes (CAA-02, CAA-04, CAA-05, CAA-07, CAA-08a..c).

Covers:
  - CAA-02: load_hermes_dotenv() falls back to get_hermes_home() (honoring
    %LOCALAPPDATA%\\hermes on win32) when HERMES_HOME is unset or empty.
  - CAA-04: export_profile() excludes .op.env and .copilot_jwt.json alongside
    .env and auth.json.
  - CAA-05: resolve_runtime_provider() keeps returning str api_key for
    minimax-oauth, falls through on AuthError when requested="auto", and raises
    when requested="minimax-oauth".
  - CAA-07: Qwen concurrent refresh single-flight lock; Spotify refresh and xAI
    terminal AuthError quarantine write back to global auth.json when running
    under a named profile.
  - CAA-08a: edit_config() splits EDITOR command arguments safely (and preserves
    spaced executable paths).
  - CAA-08b: resolve_external_process_provider_credentials() preserves Windows
    backslashes in HERMES_COPILOT_ACP_ARGS via posix=False splitting.
  - CAA-08c: resolve_runtime_provider() checks providers.<canon>.enabled before
    aliases/case-variants (e.g. --provider glm / ZAI when zai.enabled: false).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tarfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import MagicMock

import httpx
import pytest


# ---------------------------------------------------------------------------
# CAA-02: load_hermes_dotenv() Windows %LOCALAPPDATA%\hermes fallback
# ---------------------------------------------------------------------------


class TestCAA02LoadHermesDotenvWindowsHome:
    def test_loads_localappdata_hermes_dotenv_when_hermes_home_unset_or_empty(
        self, tmp_path, monkeypatch
    ):
        import hermes_constants
        from hermes_cli import env_loader

        local_app = tmp_path / "LocalAppData"
        win_hermes = local_app / "hermes"
        win_hermes.mkdir(parents=True)
        (win_hermes / ".env").write_text(
            "CAA02_TEST_DOTENV_VAR=loaded_from_localappdata\n",
            encoding="utf-8",
        )

        monkeypatch.setattr(sys, "platform", "win32")
        monkeypatch.setattr(hermes_constants.sys, "platform", "win32")
        monkeypatch.setenv("LOCALAPPDATA", str(local_app))
        monkeypatch.delenv("HERMES_HOME", raising=False)
        monkeypatch.delenv("CAA02_TEST_DOTENV_VAR", raising=False)
        # Ensure context-local override is clear if any
        monkeypatch.setattr(hermes_constants, "get_hermes_home_override", lambda: None)

        loaded = env_loader.load_hermes_dotenv()
        assert (win_hermes / ".env") in loaded
        assert os.environ.get("CAA02_TEST_DOTENV_VAR") == "loaded_from_localappdata"

        # Empty HERMES_HOME="" must also fall back to get_hermes_home(), never Path(".")
        monkeypatch.delenv("CAA02_TEST_DOTENV_VAR", raising=False)
        monkeypatch.setenv("HERMES_HOME", "")
        loaded_empty = env_loader.load_hermes_dotenv()
        assert (win_hermes / ".env") in loaded_empty
        assert os.environ.get("CAA02_TEST_DOTENV_VAR") == "loaded_from_localappdata"


# ---------------------------------------------------------------------------
# CAA-04: profile export excludes .op.env and .copilot_jwt.json
# ---------------------------------------------------------------------------


class TestCAA04ProfileExportExclusions:
    def test_export_profile_excludes_op_env_and_copilot_jwt(self, tmp_path, monkeypatch):
        from hermes_cli import profiles

        root = tmp_path / "hermes_root"
        work_dir = root / "profiles" / "work"
        work_dir.mkdir(parents=True)
        (work_dir / "config.yaml").write_text("model: gpt-5\n", encoding="utf-8")
        (work_dir / ".env").write_text("OPENAI_API_KEY=sk-secret\n", encoding="utf-8")
        (work_dir / "auth.json").write_text('{"providers":{}}', encoding="utf-8")
        (work_dir / ".op.env").write_text(
            "OP_SERVICE_ACCOUNT_TOKEN=ops_secret\n", encoding="utf-8"
        )
        (work_dir / ".copilot_jwt.json").write_text(
            '{"token":"ghu_secret"}', encoding="utf-8"
        )

        monkeypatch.setenv("HERMES_HOME", str(root))

        out_archive = tmp_path / "work-export.tar.gz"
        result_path = profiles.export_profile("work", str(out_archive))
        assert result_path.is_file()

        with tarfile.open(result_path, "r:gz") as tf:
            names = {m.name.replace("\\", "/") for m in tf.getmembers() if m.isfile()}

        assert "work/config.yaml" in names
        assert not any(n.endswith("/.env") for n in names)
        assert not any(n.endswith("/auth.json") for n in names)
        assert not any(n.endswith("/.op.env") for n in names)
        assert not any(n.endswith("/.copilot_jwt.json") for n in names)


# ---------------------------------------------------------------------------
# CAA-05: minimax-oauth AuthError fallback under requested="auto"
# ---------------------------------------------------------------------------


class TestCAA05MinimaxOAuthFallback:
    def test_minimax_oauth_auth_error_falls_back_in_auto_and_raises_when_explicit(
        self, monkeypatch
    ):
        from hermes_cli import auth as auth_mod
        from hermes_cli import runtime_provider as rp

        monkeypatch.setattr(rp, "load_config", lambda: {"model": {"provider": "auto"}})
        monkeypatch.setattr(rp, "resolve_provider", lambda *_a, **_kw: "minimax-oauth")

        # Explicit request raises AuthError
        monkeypatch.setattr(
            auth_mod,
            "resolve_minimax_oauth_runtime_credentials",
            lambda **_kw: (_ for _ in ()).throw(
                auth_mod.AuthError("expired", provider="minimax-oauth")
            ),
        )
        with pytest.raises(auth_mod.AuthError):
            rp.resolve_runtime_provider(requested="minimax-oauth")

        # Auto request falls through to an available provider (e.g. openrouter)
        monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-fallback")
        res = rp.resolve_runtime_provider(requested="auto")
        assert res["provider"] == "openrouter"
        assert isinstance(res["api_key"], str)

    def test_minimax_oauth_returns_str_api_key_by_default(self, monkeypatch):
        from hermes_cli import auth as auth_mod
        from hermes_cli import runtime_provider as rp

        monkeypatch.setattr(rp, "load_config", lambda: {})
        monkeypatch.setattr(
            auth_mod,
            "resolve_minimax_oauth_runtime_credentials",
            lambda **_kw: {
                "provider": "minimax-oauth",
                "base_url": "https://api.minimax.io/anthropic",
                "api_key": "mm-static-str-token",
                "source": "oauth",
            },
        )
        res = rp.resolve_runtime_provider(requested="minimax-oauth")
        assert res["provider"] == "minimax-oauth"
        assert isinstance(res["api_key"], str)
        assert res["api_key"] == "mm-static-str-token"


# ---------------------------------------------------------------------------
# CAA-07: Qwen single-flight refresh; Spotify & xAI global store writeback
# ---------------------------------------------------------------------------


class TestCAA07AuthLocksAndGlobalStoreWriteback:
    def test_qwen_concurrent_refresh_performs_single_post(self, tmp_path, monkeypatch):
        from hermes_cli import auth as auth_mod

        qwen_file = tmp_path / "qwen_oauth.json"
        qwen_file.write_text(
            json.dumps(
                {
                    "access_token": "expired-at",
                    "refresh_token": "rt-1",
                    "expiry_date": int((time.time() - 3600) * 1000),
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setattr(auth_mod, "_qwen_cli_auth_path", lambda: qwen_file)

        post_count = 0
        post_lock = threading.Lock()
        barrier = threading.Barrier(2)

        def fake_post(*_args, **_kwargs):
            nonlocal post_count
            with post_lock:
                post_count += 1
            time.sleep(0.05)
            req = httpx.Request("POST", auth_mod.QWEN_OAUTH_TOKEN_URL)
            return httpx.Response(
                200,
                request=req,
                json={
                    "access_token": "fresh-qwen-at",
                    "refresh_token": "fresh-qwen-rt",
                    "expires_in": 3600,
                },
            )

        monkeypatch.setattr(auth_mod.httpx, "post", fake_post)

        results: list[dict] = []
        errors: list[BaseException] = []

        def worker():
            try:
                barrier.wait(timeout=5.0)
                results.append(auth_mod.resolve_qwen_runtime_credentials())
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=worker)
        t2 = threading.Thread(target=worker)
        t1.start()
        t2.start()
        t1.join(timeout=5.0)
        t2.join(timeout=5.0)

        assert errors == []
        assert len(results) == 2
        assert post_count == 1
        assert all(r["api_key"] == "fresh-qwen-at" for r in results)

    def test_spotify_refresh_under_named_profile_writes_back_to_global_auth_json(
        self, tmp_path, monkeypatch
    ):
        from hermes_cli import auth as auth_mod

        root = tmp_path / "hermes_root"
        prof = root / "profiles" / "work"
        root.mkdir(parents=True)
        prof.mkdir(parents=True)

        global_auth = root / "auth.json"
        profile_auth = prof / "auth.json"
        past_iso = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
        global_auth.write_text(
            json.dumps(
                {
                    "version": 1,
                    "providers": {
                        "spotify": {
                            "client_id": "test-client",
                            "access_token": "old-at",
                            "refresh_token": "old_rt_single_use",
                            "expires_at": past_iso,
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        profile_auth.write_text(json.dumps({"version": 1, "providers": {}}), encoding="utf-8")
        monkeypatch.setenv("HERMES_HOME", str(prof))

        monkeypatch.setattr(
            auth_mod,
            "_refresh_spotify_oauth_state",
            lambda st: {
                **st,
                "access_token": "new-sp-at",
                "refresh_token": "new-sp-rt",
                "expires_at": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
            },
        )

        creds = auth_mod.resolve_spotify_runtime_credentials()
        assert creds["api_key"] == "new-sp-at"

        saved_global = json.loads(global_auth.read_text(encoding="utf-8"))
        saved_prof = json.loads(profile_auth.read_text(encoding="utf-8"))
        assert saved_global["providers"]["spotify"]["refresh_token"] == "new-sp-rt"
        assert "spotify" not in saved_prof.get("providers", {})

    def test_xai_terminal_error_under_named_profile_quarantines_global_auth_json(
        self, tmp_path, monkeypatch
    ):
        from hermes_cli import auth as auth_mod

        root = tmp_path / "hermes_root"
        prof = root / "profiles" / "work"
        root.mkdir(parents=True)
        prof.mkdir(parents=True)

        global_auth = root / "auth.json"
        profile_auth = prof / "auth.json"
        global_auth.write_text(
            json.dumps(
                {
                    "version": 1,
                    "providers": {
                        "xai-oauth": {
                            "tokens": {
                                "access_token": "expired-xai-at",
                                "refresh_token": "dead_xai_rt",
                            },
                            "discovery": {"token_endpoint": "https://auth.x.ai/token"},
                            "redirect_uri": "http://localhost/cb",
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        profile_auth.write_text(json.dumps({"version": 1, "providers": {}}), encoding="utf-8")
        monkeypatch.setenv("HERMES_HOME", str(prof))

        monkeypatch.setattr(auth_mod, "_xai_access_token_is_expiring", lambda *_a: True)

        def fail_terminal(*_a, **_kw):
            raise auth_mod.AuthError(
                "invalid_grant",
                provider="xai-oauth",
                code="xai_refresh_failed",
                relogin_required=True,
            )

        monkeypatch.setattr(auth_mod, "_refresh_xai_oauth_tokens", fail_terminal)
        monkeypatch.setattr(auth_mod, "_is_terminal_xai_oauth_refresh_error", lambda _e: True)

        with pytest.raises(auth_mod.AuthError):
            auth_mod.resolve_xai_oauth_runtime_credentials()

        saved_global = json.loads(global_auth.read_text(encoding="utf-8"))
        saved_prof = json.loads(profile_auth.read_text(encoding="utf-8"))
        g_tokens = saved_global["providers"]["xai-oauth"].get("tokens", {})
        assert "refresh_token" not in g_tokens
        assert "access_token" not in g_tokens
        assert "xai-oauth" not in saved_prof.get("providers", {})


# ---------------------------------------------------------------------------
# CAA-08a..c: $EDITOR splitting, Windows ACP args, disabled provider aliases
# ---------------------------------------------------------------------------


class TestCAA08CliAndProviderRouting:
    def test_edit_config_splits_editor_args_and_handles_quoted_paths(
        self, tmp_path, monkeypatch
    ):
        from hermes_cli import config as cfg_mod

        cfg_path = tmp_path / "config.yaml"
        cfg_path.write_text("model: test\n", encoding="utf-8")
        monkeypatch.setattr(cfg_mod, "get_config_path", lambda: cfg_path)

        calls: list[list[str]] = []
        monkeypatch.setattr(
            subprocess, "run", lambda cmd, **_kw: calls.append(list(cmd)) or MagicMock(returncode=0)
        )

        # Case 1: EDITOR with flags
        monkeypatch.setenv("EDITOR", "code --wait")
        cfg_mod.edit_config()
        assert calls[-1] == ["code", "--wait", str(cfg_path)]

        # Case 2: Quoted Windows-style path + flag
        monkeypatch.setattr(sys, "platform", "win32")
        monkeypatch.setenv("EDITOR", r'"C:\Program Files\VS Code\Code.exe" --wait')
        cfg_mod.edit_config()
        assert calls[-1] == [r"C:\Program Files\VS Code\Code.exe", "--wait", str(cfg_path)]

        # Case 3: Mid-token quotes with spaces on Windows stay a single arg
        monkeypatch.setenv("EDITOR", 'notepad.exe -title="my config"')
        cfg_mod.edit_config()
        assert calls[-1] == ["notepad.exe", "-title=my config", str(cfg_path)]

    def test_copilot_acp_args_preserve_windows_backslashes(self, monkeypatch):
        from hermes_cli import auth as auth_mod

        monkeypatch.setattr(auth_mod.os, "name", "nt")
        monkeypatch.setattr(auth_mod.sys, "platform", "win32")
        monkeypatch.setattr(auth_mod.shutil, "which", lambda cmd: cmd)
        monkeypatch.setenv(
            "HERMES_COPILOT_ACP_ARGS",
            r'--acp --config "C:\Users\Alice\my dir\copilot.json"',
        )

        creds = auth_mod.resolve_external_process_provider_credentials("copilot-acp")
        assert creds["args"] == [
            "--acp",
            "--config",
            r"C:\Users\Alice\my dir\copilot.json",
        ]

    def test_disabled_provider_blocks_aliases_and_mixed_case(self, monkeypatch):
        from hermes_cli import runtime_provider as rp

        monkeypatch.setattr(
            rp,
            "load_config",
            lambda: {"providers": {"zai": {"enabled": False}}},
        )

        for alias in ("zai", "ZAI", "glm", "GLM"):
            with pytest.raises(ValueError, match="disabled"):
                rp.resolve_runtime_provider(requested=alias)

    def test_disabled_zai_skipped_under_auto_even_with_zai_api_key(self, monkeypatch):
        from hermes_cli import auth as auth_mod
        from hermes_cli import runtime_provider as rp

        monkeypatch.setattr(
            rp,
            "load_config",
            lambda: {"providers": {"zai": {"enabled": False}}},
        )
        monkeypatch.setenv("ZAI_API_KEY", "sk-zai-secret")
        monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)

        # Without fallback credentials, auto must NOT select disabled zai
        with pytest.raises(auth_mod.AuthError):
            rp.resolve_runtime_provider(requested="auto")

        # With fallback credentials present, auto skips disabled zai and picks fallback
        monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-alt")
        res = rp.resolve_runtime_provider(requested="auto")
        assert res["provider"] == "openrouter"
