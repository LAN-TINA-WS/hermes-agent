"""Focused regression tests for Group A CLI/Auth/Model-Routing/Perf hardening.

Covers findings #2, #3, #4, #8, #9(a-c), and #14 from board #206.
"""

from __future__ import annotations

import base64
import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

import hermes_cli.auth as auth
import hermes_cli.copilot_auth as copilot_auth
import hermes_cli.model_catalog as model_catalog
import hermes_cli.model_switch as model_switch
import hermes_cli.models as models
import hermes_cli.runtime_provider as runtime_provider


def _future_iso(seconds: int = 3600) -> str:
    return datetime.fromtimestamp(time.time() + seconds, tz=timezone.utc).isoformat()


def _past_iso(seconds: int = 3600) -> str:
    return datetime.fromtimestamp(time.time() - seconds, tz=timezone.utc).isoformat()


def _make_jwt(exp: float) -> str:
    header = base64.urlsafe_b64encode(b'{"alg":"RS256"}').decode().rstrip("=")
    payload = base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).decode().rstrip("=")
    return f"{header}.{payload}.sig"


# ---------------------------------------------------------------------------
# #2 (P0): MiniMax OAuth concurrent refresh serialization & quarantine guard
# ---------------------------------------------------------------------------


def test_minimax_concurrent_refresh_serializes_and_preserves_active_provider(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    auth_file = tmp_path / "auth.json"
    initial_store = {
        "version": 1,
        "active_provider": "openai-codex",
        "providers": {
            "minimax-oauth": {
                "provider": "minimax-oauth",
                "region": "global",
                "portal_base_url": "https://portal.minimax.io",
                "inference_base_url": "https://api.minimax.io/v1",
                "client_id": "test-client",
                "access_token": "old-access",
                "refresh_token": "rt-1",
                "expires_at": _past_iso(10),
            }
        },
    }
    auth_file.write_text(json.dumps(initial_store), encoding="utf-8")

    post_calls = 0
    post_lock = threading.Lock()
    barrier = threading.Barrier(2)

    def _fake_post_form(_client, _url, *, data, headers):
        nonlocal post_calls
        with post_lock:
            post_calls += 1
        time.sleep(0.08)
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = {
            "status": "success",
            "access_token": "rotated-access",
            "refresh_token": "rt-2",
            "expired_in": 3600,
        }
        return resp

    monkeypatch.setattr(auth, "_minimax_post_form", _fake_post_form)

    results = []
    errors = []

    def _worker():
        try:
            st = auth.get_provider_auth_state("minimax-oauth")
            barrier.wait(timeout=5.0)
            results.append(auth._refresh_minimax_oauth_state(st))
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=_worker) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10.0)

    assert not errors
    assert len(results) == 2
    assert post_calls == 1, "concurrent MiniMax refreshes must serialize and perform only 1 POST"
    assert all(r["access_token"] == "rotated-access" for r in results)

    saved = json.loads(auth_file.read_text(encoding="utf-8"))
    assert saved["active_provider"] == "openai-codex", "background refresh must not flip active_provider"
    assert saved["providers"]["minimax-oauth"]["refresh_token"] == "rt-2"


def test_minimax_quarantine_skips_when_disk_refresh_token_already_rotated(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    auth_file = tmp_path / "auth.json"
    auth_file.write_text(
        json.dumps({
            "version": 1,
            "active_provider": "openai-codex",
            "providers": {
                "minimax-oauth": {
                    "provider": "minimax-oauth",
                    "access_token": "fresh-access-from-A",
                    "refresh_token": "rt-rotated-by-A",
                    "expires_at": _future_iso(3600),
                }
            },
        }),
        encoding="utf-8",
    )

    stale_state = {
        "provider": "minimax-oauth",
        "access_token": "stale-access",
        "refresh_token": "rt-old",
        "expires_at": _past_iso(60),
    }
    exc = auth.AuthError(
        "refresh_token_reused",
        provider="minimax-oauth",
        code="refresh_failed",
        relogin_required=True,
    )
    auth._minimax_oauth_quarantine_on_terminal_refresh(stale_state, exc)

    on_disk = json.loads(auth_file.read_text(encoding="utf-8"))
    mm = on_disk["providers"]["minimax-oauth"]
    assert mm["access_token"] == "fresh-access-from-A"
    assert mm["refresh_token"] == "rt-rotated-by-A"
    assert "last_auth_error" not in mm
    assert on_disk["active_provider"] == "openai-codex"


# ---------------------------------------------------------------------------
# #3 (P0): Cross-profile Nous token & free-tier cache isolation
# ---------------------------------------------------------------------------


def _write_nous_auth(home: Path, token: str) -> None:
    home.mkdir(parents=True, exist_ok=True)
    (home / "auth.json").write_text(
        json.dumps({
            "version": 1,
            "active_provider": "nous",
            "providers": {
                "nous": {
                    "access_token": token,
                    "refresh_token": f"rt-{token}",
                    "client_id": "hermes-cli-vps",
                    "expires_at": _future_iso(3600),
                }
            },
        }),
        encoding="utf-8",
    )


def test_nous_resolve_token_cache_isolated_per_profile_and_invalidated(monkeypatch, tmp_path):
    auth.invalidate_nous_auth_status_cache()
    monkeypatch.setenv("HERMES_SHARED_AUTH_DIR", str(tmp_path / "shared"))
    prof_a = tmp_path / "prof_a"
    prof_b = tmp_path / "prof_b"
    _write_nous_auth(prof_a, "token-profile-A")
    _write_nous_auth(prof_b, "token-profile-B")

    monkeypatch.setenv("HERMES_HOME", str(prof_a))
    assert auth.resolve_nous_access_token() == "token-profile-A"

    # Switching profile within 5s TTL MUST NOT leak Profile A's token
    monkeypatch.setenv("HERMES_HOME", str(prof_b))
    assert auth.resolve_nous_access_token() == "token-profile-B"

    # Invalidation clears cached token immediately
    auth.invalidate_nous_auth_status_cache()
    assert auth._RESOLVE_TOKEN_CACHE is None


def test_nous_free_tier_cache_isolated_per_profile(monkeypatch, tmp_path):
    models.invalidate_nous_free_tier_cache()
    prof_a = tmp_path / "prof_a"
    prof_b = tmp_path / "prof_b"
    _write_nous_auth(prof_a, "tok-a")
    _write_nous_auth(prof_b, "tok-b")

    tier_by_home = {str(prof_a): True, str(prof_b): False}
    calls = []

    def _fake_account_info(*, force_fresh=False):
        home = os.environ["HERMES_HOME"]
        calls.append(home)
        info = MagicMock()
        info.is_free_tier = tier_by_home[home]
        return info

    with patch("hermes_cli.nous_account.get_nous_portal_account_info", side_effect=_fake_account_info):
        monkeypatch.setenv("HERMES_HOME", str(prof_a))
        assert models.check_nous_free_tier() is True
        assert models.check_nous_free_tier() is True  # cache hit within Profile A

        monkeypatch.setenv("HERMES_HOME", str(prof_b))
        assert models.check_nous_free_tier() is False  # MUST NOT reuse Profile A's True

    assert calls == [str(prof_a), str(prof_b)]


# ---------------------------------------------------------------------------
# #4 (P1): .env hot-reload, Copilot single exchange, runtime_provider, model_switch
# ---------------------------------------------------------------------------


def test_api_key_provider_base_url_hot_reloads_from_dotenv(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv("OPENAI_API_KEY", "sk-stale-env")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://stale.example.com/v1")
    (tmp_path / ".env").write_text(
        "OPENAI_API_KEY=sk-fresh-dotenv\nOPENAI_BASE_URL=https://fresh.example.com/v1\n",
        encoding="utf-8",
    )
    from hermes_cli.config import invalidate_env_cache
    invalidate_env_cache()

    creds = auth.resolve_api_key_provider_credentials("openai-api")
    assert creds["api_key"] == "sk-fresh-dotenv"
    assert creds["base_url"] == "https://fresh.example.com/v1"


def test_copilot_single_exchange_and_explicit_base_url_wins(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv("COPILOT_GITHUB_TOKEN", "ghu_test_token")
    monkeypatch.setenv("COPILOT_API_BASE_URL", "https://custom-proxy.example.com")

    exchange_calls = 0

    def _fake_get_api_token(raw_token):
        nonlocal exchange_calls
        exchange_calls += 1
        return ("exchanged-jwt", "https://api.enterprise.githubcopilot.com")

    with patch("hermes_cli.copilot_auth.get_copilot_api_token", side_effect=_fake_get_api_token):
        creds = auth.resolve_api_key_provider_credentials("copilot")

    assert exchange_calls == 1, "Copilot token must be exchanged once, not twice"
    assert creds["api_key"] == "exchanged-jwt"
    assert creds["base_url"] == "https://custom-proxy.example.com"

    # Without explicit COPILOT_API_BASE_URL, _resolve_explicit_runtime adopts Enterprise endpoints.api
    monkeypatch.delenv("COPILOT_API_BASE_URL", raising=False)
    with patch("hermes_cli.copilot_auth.get_copilot_api_token", side_effect=_fake_get_api_token):
        rt = runtime_provider._resolve_explicit_runtime(
            requested_provider="copilot",
            provider="copilot",
            model_cfg={},
            explicit_api_key="exchanged-jwt",
            explicit_base_url="",
        )
    assert rt is not None
    assert rt["base_url"] == "https://api.enterprise.githubcopilot.com"


def test_runtime_provider_lmstudio_normalizes_api_v1(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv("LM_BASE_URL", "http://127.0.0.1:1234/api/v1")
    rt = runtime_provider._resolve_explicit_runtime(
        requested_provider="lmstudio",
        provider="lmstudio",
        model_cfg={},
        explicit_api_key="lm-studio",
        explicit_base_url="",
    )
    assert rt is not None
    assert rt["base_url"] == "http://127.0.0.1:1234/v1"

    rt_explicit = runtime_provider._resolve_explicit_runtime(
        requested_provider="lmstudio",
        provider="lmstudio",
        model_cfg={},
        explicit_api_key="",
        explicit_base_url="http://127.0.0.1:1234/api/v1",
    )
    assert rt_explicit is not None
    assert rt_explicit["base_url"] == "http://127.0.0.1:1234/v1"


def test_model_switch_reads_dotenv_and_respects_multiplex_secret_scope(monkeypatch, tmp_path):
    from agent.secret_scope import reset_secret_scope, set_multiplex_active, set_secret_scope
    import agent.models_dev as md

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    # Simulate Profile A leaking into os.environ while Profile B has its own .env + secret_scope
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-profile-A-leak")
    (tmp_path / ".env").write_text("KIMI_API_KEY=sk-profile-B-dotenv\n", encoding="utf-8")

    monkeypatch.setattr(md, "PROVIDER_TO_MODELS_DEV", {
        "deepseek": "deepseek",
        "kimi-coding": "kimi-for-coding",
    })
    monkeypatch.setattr(md, "fetch_models_dev", lambda *a, **k: {
        "deepseek": {"name": "DeepSeek", "env": ["DEEPSEEK_API_KEY"]},
        "kimi-for-coding": {"name": "Kimi For Coding", "env": ["KIMI_API_KEY"]},
    })
    monkeypatch.setattr("hermes_cli.providers.HERMES_OVERLAYS", {})
    monkeypatch.setattr(models, "CANONICAL_PROVIDERS", [])
    monkeypatch.setattr(models, "cached_provider_model_ids", lambda slug, **kw: [f"{slug}-model"])

    set_multiplex_active(True)
    tok = set_secret_scope({"KIMI_API_KEY": "sk-profile-B-dotenv"})
    try:
        rows = model_switch.list_authenticated_providers()
    finally:
        reset_secret_scope(tok)
        set_multiplex_active(False)

    slugs = [r["slug"] for r in rows]
    assert "kimi-coding" in slugs
    assert "deepseek" not in slugs, "Profile A's os.environ key must not leak into Profile B"


# ---------------------------------------------------------------------------
# #8 (P1): Codex pool fallback dead/ms/ISO/exhausted/expired-JWT filtering
# ---------------------------------------------------------------------------


def test_pool_codex_access_token_filters_dead_ms_iso_exhausted_and_expired_jwt(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    now = time.time()
    future_ms = int((now + 600) * 1000)
    past_ms = int((now - 600) * 1000)
    future_iso = _future_iso(600)
    expired_jwt = _make_jwt(now - 300)
    valid_jwt = _make_jwt(now + 3600)

    store = {
        "version": 1,
        "providers": {},
        "credential_pool": {
            "openai-codex": [
                {"access_token": "tok-dead", "last_status": "dead"},
                {"access_token": "tok-future-ms", "last_status": "exhausted", "last_error_reset_at": future_ms},
                {"access_token": "tok-future-iso", "last_status": "exhausted", "last_error_reset_at": future_iso},
                {"access_token": "tok-exhausted-no-reset", "last_status": "exhausted", "last_status_at": now, "last_error_code": 429},
                {"access_token": expired_jwt, "last_status": None},
                # Past epoch-ms timestamp MUST NOT cause permanent sticky lockout!
                {"access_token": valid_jwt, "last_status": "exhausted", "last_error_reset_at": past_ms},
            ]
        },
    }
    (tmp_path / "auth.json").write_text(json.dumps(store), encoding="utf-8")

    assert auth._pool_codex_access_token() == valid_jwt


# ---------------------------------------------------------------------------
# #9 (P1): Windows lockfile concurrency, Copilot singleflight, SWR copy_context
# ---------------------------------------------------------------------------


def test_auth_file_lock_concurrent_windows_no_permission_error(tmp_path):
    lock_path = tmp_path / "concurrent.lock"
    active = 0
    max_active = 0
    counter = 0
    guard = threading.Lock()
    errors = []

    def _worker():
        nonlocal active, max_active, counter
        holder = threading.local()
        for _ in range(5):
            try:
                with auth._file_lock(lock_path, holder, 5.0, "timeout"):
                    with guard:
                        active += 1
                        max_active = max(max_active, active)
                    time.sleep(0.005)
                    with guard:
                        counter += 1
                        active -= 1
            except Exception as exc:
                errors.append(exc)

    threads = [threading.Thread(target=_worker) for _ in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=15.0)

    assert not errors
    assert counter == 30
    assert max_active == 1


def test_copilot_exchange_singleflight_and_atomic_disk_write(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    raw_token = "ghu_singleflight_test_token_12345"
    copilot_auth.evict_cached_exchanged_token(raw_token)

    http_calls = 0
    call_lock = threading.Lock()
    barrier = threading.Barrier(5)

    def _fake_urlopen(_req, timeout=10.0):
        nonlocal http_calls
        with call_lock:
            http_calls += 1
        time.sleep(0.08)
        cm = MagicMock()
        resp = MagicMock()
        resp.read.return_value = json.dumps({
            "token": "tid=abc;exp=9999999999",
            "expires_at": time.time() + 1800,
            "endpoints": {"api": "https://api.enterprise.githubcopilot.com"},
        }).encode("utf-8")
        cm.__enter__.return_value = resp
        cm.__exit__.return_value = False
        return cm

    results = []
    errors = []

    def _worker():
        try:
            barrier.wait(timeout=5.0)
            results.append(copilot_auth.exchange_copilot_token(raw_token))
        except Exception as exc:
            errors.append(exc)

    with patch("urllib.request.urlopen", side_effect=_fake_urlopen):
        threads = [threading.Thread(target=_worker) for _ in range(5)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10.0)

    assert not errors
    assert len(results) == 5
    assert http_calls == 1, "concurrent Copilot token exchanges must coalesce via singleflight"
    assert (tmp_path / ".copilot_jwt.json").is_file()


def test_swr_refresh_propagates_contextvar_hermes_home(monkeypatch, tmp_path):
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    default_home = tmp_path / "default_home"
    profile_home = tmp_path / "profile_home"
    default_home.mkdir()
    profile_home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(default_home))

    done = threading.Event()

    def _fake_provider_model_ids(provider, *, force_refresh=False):
        return ["swr-model-1"]

    orig_update = models._update_provider_models_cache_entries

    def _wrapped_update(updates):
        orig_update(updates)
        done.set()

    monkeypatch.setattr(models, "provider_model_ids", _fake_provider_model_ids)
    monkeypatch.setattr(models, "_update_provider_models_cache_entries", _wrapped_update)

    tok = set_hermes_home_override(profile_home)
    try:
        models._spawn_swr_refresh("deepseek")
    finally:
        reset_hermes_home_override(tok)

    assert done.wait(timeout=5.0)
    assert (profile_home / "provider_models_cache.json").is_file()
    assert not (default_home / "provider_models_cache.json").exists()


# ---------------------------------------------------------------------------
# #14 (P1 Perf): Gate unauthenticated fetches, negative-TTL caches, parallel cold fetch
# ---------------------------------------------------------------------------


def test_list_authenticated_providers_skips_unauthenticated_nous_and_ollama_cloud(monkeypatch, tmp_path):
    import agent.models_dev as md

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(md, "PROVIDER_TO_MODELS_DEV", {})
    monkeypatch.setattr(md, "fetch_models_dev", lambda *a, **k: {})
    monkeypatch.setattr("hermes_cli.providers.HERMES_OVERLAYS", {})
    monkeypatch.setattr(models, "CANONICAL_PROVIDERS", [])

    nous_called = False
    ollama_called = False

    def _fail_nous():
        nonlocal nous_called
        nous_called = True
        return ["nous-model"]

    def _fail_ollama(*a, **kw):
        nonlocal ollama_called
        ollama_called = True
        return ["ollama-model"]

    monkeypatch.setattr(models, "get_curated_nous_model_ids", _fail_nous)
    monkeypatch.setattr(models, "fetch_ollama_cloud_models", _fail_ollama)

    model_switch.list_authenticated_providers()
    assert not nous_called, "unauthenticated Nous must not fetch remote model catalog"
    assert not ollama_called, "unauthenticated Ollama Cloud must not fetch remote models"


def test_model_catalog_negative_failure_ttl_cache(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    model_catalog.reset_cache()

    fetch_calls = 0

    def _fail_fetch(_url, _timeout):
        nonlocal fetch_calls
        fetch_calls += 1
        return None

    monkeypatch.setattr(model_catalog, "_fetch_manifest_with_fallback", _fail_fetch)

    assert model_catalog.get_catalog() == {}
    assert model_catalog.get_catalog() == {}
    assert fetch_calls == 1, "cold catalog failure must be negatively cached"

    # force_refresh bypasses negative cache
    assert model_catalog.get_catalog(force_refresh=True) == {}
    assert fetch_calls == 2


def test_zai_probe_negative_failure_ttl_cache(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    with auth._zai_probe_failure_lock:
        auth._zai_probe_failure_cache.clear()

    probe_calls = 0

    def _fail_probe(_key):
        nonlocal probe_calls
        probe_calls += 1
        return None

    monkeypatch.setattr(auth, "detect_zai_endpoint", _fail_probe)

    default_url = "https://api.z.ai/api/paas/v4"
    assert auth._resolve_zai_base_url("zai-bad-key", default_url, "") == default_url
    assert auth._resolve_zai_base_url("zai-bad-key", default_url, "") == default_url
    assert probe_calls == 1, "failed Z.AI probe must be negatively cached"


def test_prefetch_provider_model_ids_parallel_and_single_disk_load(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    models.clear_provider_models_cache()

    load_calls = 0
    real_load = models._load_provider_models_cache

    def _counting_load():
        nonlocal load_calls
        load_calls += 1
        return real_load()

    barrier = threading.Barrier(2)

    def _parallel_fetch(provider, *, force_refresh=False):
        barrier.wait(timeout=3.0)
        return [f"{provider}-m1"]

    monkeypatch.setattr(models, "_load_provider_models_cache", _counting_load)
    monkeypatch.setattr(models, "provider_model_ids", _parallel_fetch)

    got = models.prefetch_provider_model_ids(["deepseek", "mistral"])
    assert got["deepseek"] == ["deepseek-m1"]
    assert got["mistral"] == ["mistral-m1"]
    # 1 initial read + 1 locked read inside _update_provider_models_cache_entries
    assert load_calls <= 2


def test_list_picker_providers_does_not_refetch_openrouter(monkeypatch):
    monkeypatch.setattr(
        model_switch,
        "list_authenticated_providers",
        lambda **kw: [{
            "slug": "openrouter",
            "name": "OpenRouter",
            "is_current": True,
            "is_user_defined": False,
            "models": ["openai/gpt-5.4", "anthropic/claude-sonnet-5"],
            "total_models": 2,
            "source": "built-in",
        }],
    )
    called = False

    def _boom(*a, **kw):
        nonlocal called
        called = True
        raise AssertionError("list_picker_providers must not re-fetch OpenRouter")

    monkeypatch.setattr(models, "fetch_openrouter_models", _boom)

    rows = model_switch.list_picker_providers(current_provider="openrouter", max_models=1)
    assert not called
    assert len(rows) == 1
    assert rows[0]["models"] == ["openai/gpt-5.4"]


def test_nous_global_fallback_cache_invalidates_when_local_auth_json_exists_without_nous(
    monkeypatch, tmp_path
):
    """Profile with local auth.json (no 'nous') falling back to global auth.json
    must see global rotations/revocations immediately in both token & free-tier caches."""
    auth.invalidate_nous_auth_status_cache()
    models.invalidate_nous_free_tier_cache()
    monkeypatch.setenv("HERMES_SHARED_AUTH_DIR", str(tmp_path / "shared"))

    global_root = tmp_path / "global_root"
    prof_b = tmp_path / "prof_b"
    global_root.mkdir()
    prof_b.mkdir()

    # Profile B has its own auth.json (e.g. zai state) but NO 'nous' entry.
    (prof_b / "auth.json").write_text(
        json.dumps({"version": 1, "providers": {"zai": {"detected_endpoint": {"base_url": "https://api.z.ai/api/paas/v4"}}}}),
        encoding="utf-8",
    )
    _write_nous_auth(global_root, "tok-global-v1")

    monkeypatch.setenv("HERMES_HOME", str(prof_b))
    monkeypatch.setattr(auth, "_global_auth_file_path", lambda: global_root / "auth.json")

    assert auth.resolve_nous_access_token() == "tok-global-v1"

    tier_calls = []

    def _fake_tier(*, force_fresh=False):
        tier_calls.append(len(tier_calls))
        info = MagicMock()
        info.is_free_tier = (len(tier_calls) == 1)
        return info

    with patch("hermes_cli.nous_account.get_nous_portal_account_info", side_effect=_fake_tier):
        assert models.check_nous_free_tier() is True
        assert models.check_nous_free_tier() is True  # cached

        # Rotate global auth.json and explicitly bump mtime_ns past Windows tick granularity.
        _write_nous_auth(global_root, "tok-global-v2-rotated")
        gpath = global_root / "auth.json"
        st = gpath.stat()
        os.utime(gpath, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))

        assert auth.resolve_nous_access_token() == "tok-global-v2-rotated"
        assert models.check_nous_free_tier() is False

    assert len(tier_calls) == 2


def test_model_switch_multiplex_secret_scope_blocks_dotenv_leak(monkeypatch, tmp_path):
    """Under profile multiplexing, active secret_scope is authoritative and must
    not leak un-scoped keys from HERMES_HOME/.env into list_authenticated_providers."""
    from agent.secret_scope import reset_secret_scope, set_multiplex_active, set_secret_scope
    import agent.models_dev as md

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    (tmp_path / ".env").write_text("DEEPSEEK_API_KEY=sk-from-dotenv\n", encoding="utf-8")

    monkeypatch.setattr(md, "PROVIDER_TO_MODELS_DEV", {
        "deepseek": "deepseek",
        "openrouter": "openrouter",
    })
    monkeypatch.setattr(md, "fetch_models_dev", lambda *a, **k: {
        "deepseek": {"name": "DeepSeek", "env": ["DEEPSEEK_API_KEY"]},
        "openrouter": {"name": "OpenRouter", "env": ["OPENROUTER_API_KEY"]},
    })
    monkeypatch.setattr("hermes_cli.providers.HERMES_OVERLAYS", {})
    monkeypatch.setattr(models, "CANONICAL_PROVIDERS", [])
    monkeypatch.setattr(models, "cached_provider_model_ids", lambda slug, **kw: [f"{slug}-model"])

    set_multiplex_active(True)
    tok = set_secret_scope({"OPENROUTER_API_KEY": "sk-or-scoped"})
    try:
        rows = model_switch.list_authenticated_providers()
    finally:
        reset_secret_scope(tok)
        set_multiplex_active(False)

    slugs = [r["slug"] for r in rows]
    assert "openrouter" in slugs
    assert "deepseek" not in slugs, "multiplex secret_scope must not leak un-scoped .env keys"
