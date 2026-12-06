"""Focused regression tests for config, dump/debug, credential lifecycle,
fallback, backup, and update_lock hardening (Findings #1, #5, #6, #7, #9b/d).
"""

from __future__ import annotations

import contextlib
import errno
import os
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
import yaml


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


@contextlib.contextmanager
def _secret_scope(secrets, *, multiplex: bool):
    from agent.secret_scope import (
        reset_secret_scope,
        set_multiplex_active,
        set_secret_scope,
    )

    set_multiplex_active(multiplex)
    token = set_secret_scope(secrets) if secrets is not None else None
    try:
        yield
    finally:
        if token is not None:
            reset_secret_scope(token)
        set_multiplex_active(False)


@pytest.fixture()
def isolated_home(tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    home.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    from hermes_cli.config import invalidate_config_cache, invalidate_env_cache

    invalidate_config_cache()
    invalidate_env_cache()
    yield home
    invalidate_config_cache()
    invalidate_env_cache()


# ---------------------------------------------------------------------------
# Finding #1: P0 Secret Leak in dump.py & debug.py
# ---------------------------------------------------------------------------


class TestDumpAndDebugSecretRedaction:
    def test_dump_redacts_fallback_providers_inline_expanded_and_headers(
        self, isolated_home, monkeypatch, capsys
    ):
        from hermes_cli import dump

        inline_secret = "cfut_OPAQUEFALLBACKSECRET99998888"
        expanded_secret = "sk-proj-EXPANDEDFBSECRET1234567890"
        bearer_secret = "sk-hdr-BEARERSECRET9876543210abcd"
        x_api_secret = "opaque-x-api-key-secret-value-12345"
        custom_auth_secret = "opaque-custom-auth-secret-value-999"
        url_pass = "urlsupersecretpassword9876"
        query_secret = "querysecretvalue1234567890"

        monkeypatch.setenv("CUSTOM_FB_KEY", expanded_secret)
        monkeypatch.setenv("HERMES_REDACT_SECRETS", "false")
        monkeypatch.setattr(dump, "get_project_root", lambda: isolated_home / "no_proj")

        cfg = {
            "model": {"provider": "openai", "default": "gpt-5.1"},
            "fallback_providers": [
                {
                    "provider": "custom",
                    "model": "fb-model-1",
                    "api_key": inline_secret,
                    "base_url": f"https://alice:{url_pass}@proxy.example.com/v1?api_key={query_secret}",
                    "extra_headers": {
                        "Authorization": f"Bearer {bearer_secret}",
                        "X-API-Key": x_api_secret,
                        "X-Custom-Auth": custom_auth_secret,
                        "X-Title": "HermesSupportCheck",
                    },
                },
                {
                    "provider": "custom",
                    "model": "fb-model-2",
                    "api_key": "${CUSTOM_FB_KEY}",
                },
            ],
        }
        (isolated_home / "config.yaml").write_text(
            yaml.safe_dump(cfg, sort_keys=False), encoding="utf-8"
        )
        (isolated_home / ".env").write_text("", encoding="utf-8")

        dump.run_dump(SimpleNamespace(show_keys=False))
        out = capsys.readouterr().out

        for secret in (
            inline_secret,
            expanded_secret,
            bearer_secret,
            x_api_secret,
            custom_auth_secret,
            url_pass,
            query_secret,
        ):
            assert secret not in out, f"raw secret leaked in hermes dump: {secret}"

        assert "fallback_providers:" in out
        assert "fb-model-1" in out
        assert "fb-model-2" in out
        assert "HermesSupportCheck" in out

    def test_collect_share_bundle_redacts_dump_text_in_all_files(
        self, isolated_home, monkeypatch
    ):
        from hermes_cli import debug

        logs_dir = isolated_home / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        for name in ("agent.log", "errors.log", "gateway.log", "gui.log", "desktop.log"):
            (logs_dir / name).write_text(f"2026-12-06 INFO {name}: ok\n", encoding="utf-8")

        leaked_token = "sk-proj-DUMPHEADERSECRET1234567890"
        leaked_email = "private-user@example.com"
        fake_dump = (
            "--- hermes dump ---\n"
            f"user_email: {leaked_email}\n"
            f"config_overrides:\n  fallback_providers: [{{'api_key': '{leaked_token}'}}]\n"
            "--- end dump ---\n"
        )

        monkeypatch.setattr(debug, "_capture_dump", lambda: fake_dump)
        monkeypatch.setenv("HERMES_REDACT_SECRETS", "false")

        redacted = debug.collect_share_bundle(log_lines=50, redact=True)
        assert set(redacted.keys()) == {
            "report",
            "agent.log",
            "gateway.log",
            "gui.log",
            "desktop.log",
        }
        for label, body in redacted.items():
            assert leaked_token not in body, f"raw token leaked into {label}"
            assert leaked_email not in body, f"raw email leaked into {label}"
            assert "[REDACTED_EMAIL]" in body
            assert "redacted at upload time" in body

        unredacted = debug.collect_share_bundle(log_lines=50, redact=False)
        assert leaked_token in unredacted["report"]
        assert leaked_email in unredacted["report"]
        assert "redacted at upload time" not in unredacted["report"]

    def test_collect_debug_report_direct_redacts_captured_dump(
        self, isolated_home, monkeypatch
    ):
        from hermes_cli import debug

        logs_dir = isolated_home / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        (logs_dir / "agent.log").write_text("ok\n", encoding="utf-8")

        secret = "sk-proj-DIRECTREPORTSECRET987654321"
        monkeypatch.setattr(
            debug,
            "_capture_dump",
            lambda: f"--- hermes dump ---\napi_key={secret}\n--- end dump ---\n",
        )
        report = debug.collect_debug_report(log_lines=20)
        assert secret not in report


# ---------------------------------------------------------------------------
# Finding #5: Config Cache Staleness, Comment Preservation, Locks & Fallback
# ---------------------------------------------------------------------------


class TestConfigCacheAndCommentHardening:
    def test_save_config_invalidates_both_caches_even_on_same_mtime_and_size(
        self, isolated_home
    ):
        from hermes_cli import config as cfg_mod

        cfg_path = isolated_home / "config.yaml"
        cfg_path.write_text(
            "model:\n  provider: openai\n  default: gpt-5.1\n", encoding="utf-8"
        )
        orig_stat = cfg_path.stat()

        # Populate both _LOAD_CONFIG_CACHE and _RAW_CONFIG_CACHE.
        assert cfg_mod.load_config()["model"]["default"] == "gpt-5.1"
        assert cfg_mod.read_raw_config()["model"]["default"] == "gpt-5.1"

        # Same-size write ("gpt-5.1" -> "gpt-5.2") + pin exact old mtime_ns
        # to simulate Windows NTFS ~15.6ms mtime tick collision.
        updated = cfg_mod.load_config()
        updated["model"]["default"] = "gpt-5.2"
        cfg_mod.save_config(updated)
        os.utime(cfg_path, ns=(orig_stat.st_atime_ns, orig_stat.st_mtime_ns))

        # Caches were invalidated by save_config(), so immediate reads MUST see gpt-5.2.
        assert cfg_mod.load_config()["model"]["default"] == "gpt-5.2"
        assert cfg_mod.read_raw_config()["model"]["default"] == "gpt-5.2"

    def test_set_and_unset_config_value_preserve_comments_and_invalidate_caches(
        self, isolated_home
    ):
        from hermes_cli import config as cfg_mod

        cfg_path = isolated_home / "config.yaml"
        cfg_path.write_text(
            "# Header comment that must survive\n"
            "model:\n"
            "  # Model section comment\n"
            "  provider: openai\n"
            "  default: gpt-5.1  # inline model comment\n"
            "terminal:\n"
            "  # Terminal section comment\n"
            "  backend: local\n"
            "agent:\n"
            "  max_turns: 40\n",
            encoding="utf-8",
        )
        (isolated_home / ".env").write_text("", encoding="utf-8")

        # Warm both caches.
        assert cfg_mod.load_config()["agent"]["max_turns"] == 40
        assert cfg_mod.read_raw_config()["agent"]["max_turns"] == 40

        # Single-key same-size update: 40 -> 75.
        cfg_mod.set_config_value("agent.max_turns", "75")
        text_after_set = cfg_path.read_text(encoding="utf-8")
        assert "# Header comment that must survive" in text_after_set
        assert "# Model section comment" in text_after_set
        assert "# inline model comment" in text_after_set
        assert "# Terminal section comment" in text_after_set
        assert cfg_mod.load_config()["agent"]["max_turns"] == 75
        assert cfg_mod.read_raw_config()["agent"]["max_turns"] == 75

        # api_base alias redirects to model.base_url without losing comments.
        cfg_mod.set_config_value("model.api_base", "https://api.example.test/v1")
        text_after_alias = cfg_path.read_text(encoding="utf-8")
        assert "# Header comment that must survive" in text_after_alias
        assert "# inline model comment" in text_after_alias
        loaded = cfg_mod.load_config()
        assert loaded["model"]["base_url"] == "https://api.example.test/v1"
        assert "api_base" not in cfg_mod.read_raw_config().get("model", {})

        # Unset preserves comments and invalidates caches.
        cfg_mod.unset_config_value("agent.max_turns")
        text_after_unset = cfg_path.read_text(encoding="utf-8")
        assert "# Header comment that must survive" in text_after_unset
        assert "# Model section comment" in text_after_unset
        assert "# Terminal section comment" in text_after_unset
        assert "max_turns" not in cfg_mod.read_raw_config().get("agent", {})
        assert cfg_mod.load_config()["agent"]["max_turns"] == cfg_mod.DEFAULT_CONFIG["agent"]["max_turns"]

    def test_scrub_config_yaml_mirrors_invalidates_cache_and_preserves_comments(
        self, isolated_home
    ):
        from hermes_cli import config as cfg_mod
        from hermes_cli.credential_lifecycle import _scrub_config_yaml_mirrors

        old_key = "sk-old-" + "a" * 20
        new_key = "sk-new-" + "b" * 20
        cfg_path = isolated_home / "config.yaml"
        cfg_path.write_text(
            "# Keep this mirror comment\n"
            "model:\n"
            "  provider: custom\n"
            "  default: my-model\n"
            f"  api_key: {old_key}\n",
            encoding="utf-8",
        )
        orig_stat = cfg_path.stat()

        assert cfg_mod.load_config()["model"]["api_key"] == old_key
        assert cfg_mod.read_raw_config()["model"]["api_key"] == old_key

        touched = _scrub_config_yaml_mirrors(old_key, new_key)
        assert touched == ["model.api_key"]
        os.utime(cfg_path, ns=(orig_stat.st_atime_ns, orig_stat.st_mtime_ns))

        assert cfg_mod.load_config()["model"]["api_key"] == new_key
        assert cfg_mod.read_raw_config()["model"]["api_key"] == new_key
        assert "# Keep this mirror comment" in cfg_path.read_text(encoding="utf-8")

    def test_fallback_add_restores_primary_on_keyboard_interrupt(
        self, isolated_home
    ):
        from hermes_cli.config import load_config, save_config
        from hermes_cli.fallback_cmd import cmd_fallback_add

        cfg_path = isolated_home / "config.yaml"
        cfg_path.write_text(
            yaml.safe_dump(
                {"model": {"provider": "openai", "default": "gpt-5.1"}},
                sort_keys=False,
            ),
            encoding="utf-8",
        )

        def picker_mutates_then_ctrl_c(args=None):
            cfg = load_config()
            cfg["model"] = {"provider": "openrouter", "default": "gpt-5.2"}
            save_config(cfg)
            raise KeyboardInterrupt()

        with patch(
            "hermes_cli.main.select_provider_and_model",
            side_effect=picker_mutates_then_ctrl_c,
        ), patch("hermes_cli.main._require_tty"):
            with pytest.raises(KeyboardInterrupt):
                cmd_fallback_add(SimpleNamespace())

        restored = load_config()
        assert restored["model"]["provider"] == "openai"
        assert restored["model"]["default"] == "gpt-5.1"

    def test_fallback_add_same_size_model_swap_does_not_clobber_primary(
        self, isolated_home, monkeypatch
    ):
        from hermes_cli import config as cfg_mod
        from hermes_cli.fallback_cmd import cmd_fallback_add

        cfg_path = isolated_home / "config.yaml"
        cfg_path.write_text(
            yaml.safe_dump(
                {"model": {"provider": "openai", "default": "gpt-5.1"}},
                sort_keys=False,
            ),
            encoding="utf-8",
        )
        pinned_mtime_ns = cfg_path.stat().st_mtime_ns
        orig_save = cfg_mod.save_config

        def save_with_pinned_mtime(*args, **kwargs):
            orig_save(*args, **kwargs)
            st = cfg_path.stat()
            os.utime(cfg_path, ns=(st.st_atime_ns, pinned_mtime_ns))

        monkeypatch.setattr(cfg_mod, "save_config", save_with_pinned_mtime)

        def fake_picker(args=None):
            cfg = cfg_mod.load_config()
            cfg["model"] = {"provider": "openai", "default": "gpt-5.2"}
            cfg_mod.save_config(cfg)

        with patch("hermes_cli.main.select_provider_and_model", side_effect=fake_picker), patch(
            "hermes_cli.main._require_tty"
        ):
            cmd_fallback_add(SimpleNamespace())

        final = cfg_mod.load_config()
        assert final["model"]["default"] == "gpt-5.1"
        assert final["fallback_providers"] == [{"provider": "openai", "model": "gpt-5.2"}]

    def test_file_lock_blocks_cross_process_and_avoids_portalocker(
        self, isolated_home
    ):
        from hermes_cli.config import config_write_lock

        cfg_path = isolated_home / "config.yaml"
        cfg_path.write_text("model: gpt-5.1\n", encoding="utf-8")

        repo_root = Path(__file__).resolve().parents[2]
        probe = (
            "import sys, pathlib\n"
            f"sys.path.insert(0, {str(repo_root)!r})\n"
            "from hermes_cli.config import config_write_lock\n"
            f"p = pathlib.Path({str(cfg_path)!r})\n"
            "try:\n"
            "    with config_write_lock(p, timeout_seconds=0.2):\n"
            "        print('ACQUIRED')\n"
            "except TimeoutError:\n"
            "    print('TIMED_OUT')\n"
            "assert 'portalocker' not in sys.modules\n"
            "assert 'redis' not in sys.modules\n"
        )

        with config_write_lock(cfg_path, timeout_seconds=2.0):
            proc = subprocess.run(
                [sys.executable, "-c", probe],
                capture_output=True,
                text=True,
                timeout=15,
            )
            assert proc.returncode == 0, proc.stderr
            assert "TIMED_OUT" in proc.stdout

        # Once released, another process acquires immediately.
        proc2 = subprocess.run(
            [sys.executable, "-c", probe],
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert proc2.returncode == 0, proc2.stderr
        assert "ACQUIRED" in proc2.stdout

    def test_concurrent_save_env_value_preserves_all_keys(self, isolated_home):
        from hermes_cli.config import load_env, save_env_value

        (isolated_home / ".env").write_text("", encoding="utf-8")
        barrier = threading.Barrier(6)
        errors: list[BaseException] = []

        def worker(idx: int) -> None:
            try:
                barrier.wait(timeout=5)
                save_env_value(f"CONCURRENT_TEST_VAR_{idx}", f"value-{idx}")
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)

        assert not errors
        loaded = load_env()
        for i in range(6):
            assert loaded.get(f"CONCURRENT_TEST_VAR_{i}") == f"value-{i}"
            os.environ.pop(f"CONCURRENT_TEST_VAR_{i}", None)


# ---------------------------------------------------------------------------
# Finding #6: Non-ASCII Preservation for Non-Credential .env Keys
# ---------------------------------------------------------------------------


class TestNonAsciiEnvGating:
    @pytest.mark.parametrize(
        "key,value",
        [
            ("VERTEX_CREDENTIALS_PATH", r"C:\Users\张三\sa.json"),
            ("TERMINAL_SANDBOX_DIR", r"C:\Users\张三\沙箱目录"),
            ("TERMINAL_SSH_KEY", r"C:\Users\张三\.ssh\id_ed25519"),
            ("TELEGRAM_HOME_CHANNEL_NAME", "研发讨论组"),
        ],
    )
    def test_non_credential_keys_preserve_cjk_values(
        self, isolated_home, monkeypatch, capsys, key, value
    ):
        from hermes_cli.config import load_env, save_env_value

        (isolated_home / ".env").write_text("", encoding="utf-8")
        monkeypatch.delenv(key, raising=False)

        save_env_value(key, value)
        err = capsys.readouterr().err

        assert "non-ASCII" not in err
        assert load_env()[key] == value
        assert os.environ[key] == value
        monkeypatch.delenv(key, raising=False)

    def test_credential_keys_still_strip_non_ascii_with_warning(
        self, isolated_home, monkeypatch, capsys
    ):
        from hermes_cli.config import load_env, save_env_value

        (isolated_home / ".env").write_text("", encoding="utf-8")
        monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)

        save_env_value("OPENROUTER_API_KEY", "sk-or-abc\u028bdef")
        err = capsys.readouterr().err

        assert "non-ASCII" in err
        assert load_env()["OPENROUTER_API_KEY"] == "sk-or-abcdef"
        assert os.environ["OPENROUTER_API_KEY"] == "sk-or-abcdef"

    def test_terminal_ssh_key_cjk_survives_save_and_reload_env_roundtrip(
        self, isolated_home, monkeypatch, capsys
    ):
        from hermes_cli.config import load_env, reload_env, save_env_value

        cjk_path = r"C:\Users\张三\.ssh\id_ed25519"
        (isolated_home / ".env").write_text("", encoding="utf-8")
        monkeypatch.delenv("TERMINAL_SSH_KEY", raising=False)

        save_env_value("TERMINAL_SSH_KEY", cjk_path)
        reload_env()
        err = capsys.readouterr().err

        assert "non-ASCII" not in err
        assert load_env()["TERMINAL_SSH_KEY"] == cjk_path
        assert os.environ["TERMINAL_SSH_KEY"] == cjk_path
        monkeypatch.delenv("TERMINAL_SSH_KEY", raising=False)


# ---------------------------------------------------------------------------
# Finding #7: .env Empty-Key Resurrection & Non-Destructive reload_env
# ---------------------------------------------------------------------------


class TestEmptyKeyAndNonDestructiveReload:
    def test_prefer_dotenv_respects_explicit_empty_assignment(
        self, isolated_home, monkeypatch
    ):
        from hermes_cli.config import (
            get_env_value_prefer_dotenv,
            save_anthropic_oauth_token,
        )

        (isolated_home / ".env").write_text("", encoding="utf-8")
        monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-stale-shell-key")
        monkeypatch.setenv("OPENAI_API_KEY", "sk-openai-from-shell")

        save_anthropic_oauth_token("oat-fresh-oauth-token")
        # Simulate stale parent-shell value still present in os.environ
        # (e.g. another process edited .env or shell inherited old value).
        monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-stale-shell-key")

        assert get_env_value_prefer_dotenv("ANTHROPIC_API_KEY") is None
        assert get_env_value_prefer_dotenv("ANTHROPIC_TOKEN") == "oat-fresh-oauth-token"
        # Key absent from .env still falls back to os.environ in non-multiplex mode.
        assert get_env_value_prefer_dotenv("OPENAI_API_KEY") == "sk-openai-from-shell"

    def test_prefer_dotenv_enforces_multiplex_secret_scope(
        self, isolated_home, monkeypatch
    ):
        from agent.secret_scope import UnscopedSecretError
        from hermes_cli.config import get_env_value_prefer_dotenv

        (isolated_home / ".env").write_text(
            "OPENAI_API_KEY=sk-default-profile-dotenv\n", encoding="utf-8"
        )
        monkeypatch.setenv("OPENAI_API_KEY", "sk-other-profile-env")

        # Empty profile scope under multiplexing must NOT leak .env or os.environ.
        with _secret_scope({}, multiplex=True):
            assert get_env_value_prefer_dotenv("OPENAI_API_KEY") is None

        # Explicit empty key in profile scope returns None.
        with _secret_scope({"OPENAI_API_KEY": ""}, multiplex=True):
            assert get_env_value_prefer_dotenv("OPENAI_API_KEY") is None

        # Scoped key wins over .env and os.environ.
        with _secret_scope({"OPENAI_API_KEY": "sk-profile-b"}, multiplex=True):
            assert get_env_value_prefer_dotenv("OPENAI_API_KEY") == "sk-profile-b"

        # Unscoped read under multiplexing must fail closed even if .env has the key.
        with _secret_scope(None, multiplex=True):
            with pytest.raises(UnscopedSecretError):
                get_env_value_prefer_dotenv("OPENAI_API_KEY")

    def test_reload_env_is_non_destructive_and_preserves_terminal_bridge(
        self, isolated_home, monkeypatch
    ):
        from hermes_cli import config as cfg_mod
        from hermes_cli import env_loader

        (isolated_home / "config.yaml").write_text(
            "terminal:\n  backend: local\n", encoding="utf-8"
        )
        (isolated_home / ".env").write_text(
            "TERMINAL_ENV=docker\nRELOAD_NEW_KEY=v1\n", encoding="utf-8"
        )

        # Shell-exported key absent from .env must survive /reload.
        monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-shell-exported")
        # Stale inherited profile-managed routing key absent from .env should be scrubbed.
        monkeypatch.setenv("HERMES_ACP_AUTH_METHOD", "stale-acp-method")
        monkeypatch.setenv("TERMINAL_ENV", "local")
        monkeypatch.delenv("RELOAD_NEW_KEY", raising=False)

        # Warm config cache and secret-source applied-homes cache.
        cfg_mod.load_config()
        env_loader._APPLIED_HOMES.add(str(isolated_home.resolve()))

        count = cfg_mod.reload_env()
        assert count >= 1
        assert os.environ.get("OPENROUTER_API_KEY") == "sk-or-shell-exported"
        assert os.environ.get("RELOAD_NEW_KEY") == "v1"
        assert os.environ.get("TERMINAL_ENV") == "local"
        assert "HERMES_ACP_AUTH_METHOD" not in os.environ
        assert str(isolated_home.resolve()) not in env_loader._APPLIED_HOMES

        monkeypatch.delenv("RELOAD_NEW_KEY", raising=False)


# ---------------------------------------------------------------------------
# Finding #9(b,d): backup.py atomic_replace & UpdateLock atomic claim
# ---------------------------------------------------------------------------


class TestBackupAndUpdateLockHardening:
    def test_backup_retries_transient_windows_sharing_violation(
        self, isolated_home, monkeypatch
    ):
        import hermes_cli.backup as backup_mod

        (isolated_home / "config.yaml").write_text("model: gpt-5.1\n", encoding="utf-8")
        db_path = isolated_home / "state.db"
        conn = sqlite3.connect(str(db_path))
        conn.execute("CREATE TABLE t (x INT)")
        conn.execute("INSERT INTO t VALUES (1)")
        conn.commit()
        conn.close()

        real_replace = os.replace
        flaky_attempts: dict[str, int] = {"snap": 0, "restore": 0}
        seen_restore_tmps: list[str] = []

        def flaky_replace(src, dst):
            src_p = Path(src)
            dst_p = Path(dst)
            if dst_p.parent == isolated_home / "state-snapshots":
                flaky_attempts["snap"] += 1
                if flaky_attempts["snap"] == 1:
                    raise PermissionError(13, "WinError 32: sharing violation")
            elif dst_p.name == "state.db":
                seen_restore_tmps.append(src_p.name)
                flaky_attempts["restore"] += 1
                if flaky_attempts["restore"] == 1:
                    raise PermissionError(13, "WinError 32: sharing violation")
            return real_replace(src, dst)

        monkeypatch.setattr(os, "replace", flaky_replace)

        snap_id = backup_mod.create_quick_snapshot(hermes_home=isolated_home)
        assert snap_id is not None
        assert flaky_attempts["snap"] == 2

        res = backup_mod.restore_quick_snapshot_detailed(
            snap_id, hermes_home=isolated_home, check_db_locks=False
        )
        assert res.ok is True
        assert flaky_attempts["restore"] == 2
        # Temp filename for DB restore must include PID+thread, never fixed name.
        assert seen_restore_tmps
        assert all(name != ".state.db.snap_restore" for name in seen_restore_tmps)
        assert all(name.endswith(".snap_restore") for name in seen_restore_tmps)

    def test_update_lock_concurrent_acquire_has_single_winner(self, tmp_path):
        from hermes_cli.update_lock import UpdateLock

        marker = tmp_path / ".hermes-update-in-progress"
        n = 10
        barrier = threading.Barrier(n)
        results: list[tuple[bool, bool]] = []
        lock_obj = threading.Lock()
        locks: list[UpdateLock] = []

        def worker():
            ul = UpdateLock(path=marker)
            barrier.wait(timeout=5)
            ok = ul.acquire()
            with lock_obj:
                results.append((ok, ul.acquired))
                locks.append(ul)

        threads = [threading.Thread(target=worker) for _ in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)

        winners = [r for r in results if r == (True, True)]
        losers = [r for r in results if r == (False, False)]
        assert len(winners) == 1
        assert len(losers) == n - 1
        assert marker.exists()
        raw_bytes = marker.read_bytes()
        assert b"\r\n" not in raw_bytes
        lines = raw_bytes.decode("utf-8").splitlines()
        assert len(lines) == 2 and int(lines[0]) == os.getpid()

        for ul in locks:
            ul.release()
        assert not marker.exists()

    def test_update_lock_stale_reclaim_aba_never_unlinks_new_live_lock(
        self, tmp_path, monkeypatch
    ):
        from hermes_cli import update_lock

        marker = tmp_path / ".hermes-update-in-progress"
        dead_pid = 4294967294
        marker.write_text(f"{dead_pid}\n{int(time.time())}\n", encoding="utf-8")

        orig_unlink_if_unchanged = update_lock._unlink_if_unchanged
        swapped = {"done": False}

        def simulate_concurrent_reclaim(path: Path, expected_sig):
            if not swapped["done"]:
                swapped["done"] = True
                # Another updater unlinks the dead marker and atomically creates
                # a fresh live marker (new inode/mtime) right before reader unlinks.
                path.unlink()
                update_lock._atomic_create_marker(
                    path, f"{os.getpid()}\n{int(time.time())}\n".encode("utf-8")
                )
            return orig_unlink_if_unchanged(path, expected_sig)

        monkeypatch.setattr(
            update_lock, "_unlink_if_unchanged", simulate_concurrent_reclaim
        )

        # Reader that saw the stale marker returns None, MUST NOT delete the new live marker.
        assert update_lock.read_live_update(path=marker) is None
        assert marker.exists()
        live = update_lock.read_live_update(path=marker)
        assert live is not None
        assert live.pid == os.getpid()

    def test_update_lock_o_creat_o_excl_fallback_when_os_link_unsupported(
        self, tmp_path, monkeypatch
    ):
        from hermes_cli.update_lock import UpdateLock

        marker = tmp_path / ".hermes-update-in-progress"

        def no_hardlinks(_src, _dst):
            raise OSError(errno.EPERM, "hardlinks not supported")

        monkeypatch.setattr(os, "link", no_hardlinks)

        first = UpdateLock(path=marker)
        assert first.acquire() is True
        assert first.acquired is True
        assert b"\r\n" not in marker.read_bytes()

        second = UpdateLock(path=marker)
        assert second.acquire() is False
        assert second.holder is not None
        assert second.holder.pid == os.getpid()

        first.release()
        assert not marker.exists()
