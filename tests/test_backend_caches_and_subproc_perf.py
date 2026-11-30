"""Regression tests for Fix Squad B2 backend caches and subprocess elimination."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest


# ---------------------------------------------------------------------------
# 1. agent_browser_runnable caching & nous_subscription / tools_config
# ---------------------------------------------------------------------------


def test_agent_browser_runnable_caches_by_path_and_mtime(tmp_path, monkeypatch):
    import hermes_constants as hc

    hc.clear_agent_browser_runnable_cache()
    fake_bin = tmp_path / "agent-browser.cmd"
    fake_bin.write_text("@echo 1.0.0\n", encoding="utf-8")
    fake_bin.chmod(0o755)

    calls: list[list[str]] = []

    def fake_run(cmd, **kwargs):
        calls.append(list(cmd))
        return SimpleNamespace(returncode=0, stdout=b"1.0.0\n", stderr=b"")

    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(os, "access", lambda p, mode: True)

    assert hc.agent_browser_runnable(str(fake_bin)) is True
    assert hc.agent_browser_runnable(str(fake_bin)) is True
    assert hc.agent_browser_runnable(str(fake_bin)) is True
    assert len(calls) == 1

    # Bumping mtime invalidates cache and re-probes once.
    st = fake_bin.stat()
    os.utime(fake_bin, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))
    assert hc.agent_browser_runnable(str(fake_bin)) is True
    assert len(calls) == 2

    # Missing file returns False with zero spawns.
    assert hc.agent_browser_runnable(str(tmp_path / "does-not-exist")) is False
    assert len(calls) == 2

    hc.clear_agent_browser_runnable_cache()


def test_nous_subscription_calls_has_agent_browser_once(monkeypatch):
    from hermes_cli import nous_subscription as ns
    from hermes_cli.nous_account import NousPortalAccountInfo

    has_calls = 0

    def fake_has_browser():
        nonlocal has_calls
        has_calls += 1
        return True

    monkeypatch.setattr(ns, "_has_agent_browser", fake_has_browser)
    monkeypatch.setattr(ns, "get_env_value", lambda _k: "")
    monkeypatch.setattr(
        ns,
        "get_nous_portal_account_info",
        lambda **_kw: NousPortalAccountInfo(
            logged_in=False, source="none", fresh=False, paid_service_access=False
        ),
    )
    monkeypatch.setattr(ns, "_toolset_enabled", lambda _cfg, _k: True)
    monkeypatch.setattr(ns, "resolve_openai_audio_api_key", lambda: "")
    monkeypatch.setattr(ns, "has_direct_modal_credentials", lambda: False)
    monkeypatch.setattr(ns, "is_managed_tool_gateway_ready", lambda _v: False)
    monkeypatch.setattr("tools.browser_tool._chromium_installed", lambda: True)
    monkeypatch.setattr("tools.browser_tool._using_lightpanda_engine", lambda: False)

    features = ns.get_nous_subscription_features({"browser": {"cloud_provider": "local"}})
    assert features.browser.available is True
    assert has_calls == 1


def test_toolset_has_keys_vision_does_not_import_openai(tmp_path, monkeypatch):
    from hermes_cli import tools_config as tc

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
    monkeypatch.delenv("DEEPINFRA_API_KEY", raising=False)

    # Ensure resolve_vision_provider_client is never called.
    monkeypatch.setattr(
        "agent.auxiliary_client.resolve_vision_provider_client",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("should not call resolve_vision_provider_client")),
    )

    assert tc._toolset_has_keys("vision", {}) is False

    # Configured auxiliary.vision.base_url -> True without touching openai.
    assert tc._toolset_has_keys(
        "vision", {"auxiliary": {"vision": {"base_url": "http://localhost:11434/v1"}}}
    ) is True

    # OPENROUTER_API_KEY env var -> True.
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test")
    assert tc._toolset_has_keys("vision", {}) is True


def test_is_provider_active_reuses_passed_features(monkeypatch):
    from hermes_cli import tools_config as tc
    from hermes_cli.nous_subscription import NousFeatureState, NousSubscriptionFeatures

    called = 0

    def fail_if_called(*a, **kw):
        nonlocal called
        called += 1
        raise AssertionError("should reuse passed features")

    monkeypatch.setattr(tc, "get_nous_subscription_features", fail_if_called)

    fake_features = NousSubscriptionFeatures(
        subscribed=True,
        nous_auth_present=True,
        provider_is_nous=True,
        features={
            "web": NousFeatureState(
                key="web",
                label="Web tools",
                included_by_default=True,
                available=True,
                active=True,
                managed_by_nous=True,
                direct_override=False,
                toolset_enabled=True,
            )
        },
    )
    row = {"name": "Nous Subscription", "web_backend": "firecrawl", "managed_nous_feature": "web"}
    assert tc._is_provider_active(row, {"web": {"backend": "firecrawl"}}, features=fake_features) is True
    assert called == 0


# ---------------------------------------------------------------------------
# 2. _load_hermes_index mtime cache, _find_skill fast path + .archive pruning
# ---------------------------------------------------------------------------


def test_load_hermes_index_caches_by_mtime_and_size(tmp_path, monkeypatch):
    from tools import skills_hub as hub

    hub.clear_hermes_index_mem_cache()
    idx_file = tmp_path / "hermes-index.json"
    idx_file.write_text(json.dumps({"skills": [{"name": "alpha"}]}), encoding="utf-8")

    monkeypatch.setattr(hub, "_hermes_index_cache_file", lambda: idx_file)

    parse_calls = 0
    real_loads = json.loads

    def spy_loads(raw, *a, **kw):
        nonlocal parse_calls
        parse_calls += 1
        return real_loads(raw, *a, **kw)

    monkeypatch.setattr(hub.json, "loads", spy_loads)

    first = hub._load_hermes_index()
    second = hub._load_hermes_index()
    assert first == {"skills": [{"name": "alpha"}]}
    assert second is first
    assert parse_calls == 1

    # Rewrite file with different size/mtime -> cache miss, re-parses once.
    idx_file.write_text(
        json.dumps({"skills": [{"name": "alpha"}, {"name": "beta"}]}),
        encoding="utf-8",
    )
    st = idx_file.stat()
    os.utime(idx_file, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))
    third = hub._load_hermes_index()
    assert len(third["skills"]) == 2
    assert parse_calls == 2

    hub.clear_hermes_index_mem_cache()


def test_find_skill_fast_path_and_archive_exclusion(tmp_path, monkeypatch):
    from tools import skill_manager_tool as smt

    smt.invalidate_skill_path_cache()
    skills_dir = tmp_path / "skills"
    # Direct top-level skill
    (skills_dir / "direct-skill").mkdir(parents=True)
    (skills_dir / "direct-skill" / "SKILL.md").write_text("---\nname: direct-skill\n---\nbody\n")
    # Categorized skill
    (skills_dir / "mlops" / "nested-skill").mkdir(parents=True)
    (skills_dir / "mlops" / "nested-skill" / "SKILL.md").write_text("---\nname: nested-skill\n---\nbody\n")
    # Archived skill (must be excluded and pruned)
    (skills_dir / ".archive" / "ghost-skill").mkdir(parents=True)
    (skills_dir / ".archive" / "ghost-skill" / "SKILL.md").write_text("---\nname: ghost-skill\n---\nbody\n")

    monkeypatch.setattr("agent.skill_utils.get_all_skills_dirs", lambda: [skills_dir])

    # Direct skill hits fast path without even walking.
    walk_calls: list[str] = []
    real_walk = os.walk

    def spy_walk(*args, **kwargs):
        walk_calls.append(str(args[0]) if args else "")
        return real_walk(*args, **kwargs)

    monkeypatch.setattr(smt.os, "walk", spy_walk)

    hit_direct = smt._find_skill("direct-skill")
    assert hit_direct == {"path": skills_dir / "direct-skill"}
    assert len(walk_calls) == 0

    # Nested skill builds pruned index once, then caches it.
    hit_nested = smt._find_skill("nested-skill")
    assert hit_nested == {"path": skills_dir / "mlops" / "nested-skill"}
    assert len(walk_calls) == 1

    # Second lookup for nested skill or archived skill hits the cached index (0 extra walks).
    assert smt._find_skill("nested-skill") == {"path": skills_dir / "mlops" / "nested-skill"}
    assert smt._find_skill("ghost-skill") is None
    assert walk_calls == [str(skills_dir)]

    smt.invalidate_skill_path_cache()


def test_find_all_skills_avoids_repeated_external_dir_lookups(tmp_path, monkeypatch):
    from tools import skills_tool as st

    assert st._SKILLS_CACHE_TTL_SECONDS == 120.0
    skills_dir = tmp_path / "skills"
    for i in range(5):
        d = skills_dir / "cat" / f"skill-{i}"
        d.mkdir(parents=True)
        (d / "SKILL.md").write_text(
            f"---\nname: skill-{i}\ndescription: Desc {i}.\n---\nBody {i}\n",
            encoding="utf-8",
        )

    ext_calls = 0

    def spy_ext_dirs():
        nonlocal ext_calls
        ext_calls += 1
        return []

    monkeypatch.setattr(st, "SKILLS_DIR", skills_dir)
    monkeypatch.setattr("agent.skill_utils.get_external_skills_dirs", spy_ext_dirs)
    with st._SKILLS_CACHE_LOCK:
        st._SKILLS_CACHE.clear()

    found = st._find_all_skills(skip_disabled=True)
    assert len(found) == 5
    assert all(s["category"] == "cat" for s in found)
    # Called only ONCE for the whole scan (not once per skill!).
    assert ext_calls == 1


def test_learning_graph_prunes_archive_and_caches(tmp_path, monkeypatch):
    from agent import learning_graph as lg
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    lg.clear_learning_graph_cache()
    home = tmp_path / "home"
    (home / "skills" / ".archive" / "old-skill").mkdir(parents=True)
    (home / "skills" / ".archive" / "old-skill" / "SKILL.md").write_text("---\nname: old-skill\n---\n")
    (home / "skills" / "active-skill").mkdir(parents=True)
    (home / "skills" / "active-skill" / "SKILL.md").write_text("---\nname: active-skill\n---\n")
    (home / "skills" / ".usage.json").write_text(
        json.dumps({"active-skill": {"created_by": "agent", "use_count": 2}}),
        encoding="utf-8",
    )

    # _iter_skill_files must prune .archive before descending.
    yielded = list(lg._iter_skill_files([("profile", home / "skills")]))
    assert [p.parent.name for _, p in yielded] == ["active-skill"]

    build_calls = 0
    real_build = lg.build_skill_nodes

    def spy_build(roots):
        nonlocal build_calls
        build_calls += 1
        return real_build(roots)

    monkeypatch.setattr(lg, "build_skill_nodes", spy_build)
    token = set_hermes_home_override(home)
    try:
        g1 = lg.build_learning_graph()
        g2 = lg.build_learning_graph()
        assert g1["stats"]["learned_skills"] == 1
        assert g2["stats"]["learned_skills"] == 1
        assert build_calls == 1
    finally:
        reset_hermes_home_override(token)
        lg.clear_learning_graph_cache()


def test_computer_use_status_caches_and_force_refreshes(monkeypatch):
    from tools.computer_use import permissions as perm

    perm.invalidate_computer_use_status_cache()
    monkeypatch.setattr(perm, "_resolve_driver_cmd", lambda _o: "/fake/cua-driver")

    run_calls = 0

    def fake_run(binary, *args, timeout):
        nonlocal run_calls
        run_calls += 1
        return SimpleNamespace(stdout="1.2.3\n", returncode=0)

    monkeypatch.setattr(perm, "_run", fake_run)
    monkeypatch.setattr(perm, "_doctor", lambda _b: {"ok": True, "checks": []})
    monkeypatch.setattr(perm, "_mac_permissions", lambda _b, out: out.update({"accessibility": True, "screen_recording": True}))

    s1 = perm.computer_use_status()
    s2 = perm.computer_use_status()
    assert s1["version"] == "1.2.3"
    assert s2["version"] == "1.2.3"
    assert run_calls == 1

    # force_refresh bypasses cache
    perm.computer_use_status(force_refresh=True)
    assert run_calls == 2

    # invalidate forces re-probe
    perm.invalidate_computer_use_status_cache()
    perm.computer_use_status()
    assert run_calls == 3


def test_mcp_catalog_caches_parsed_manifests(tmp_path, monkeypatch):
    from hermes_cli import mcp_catalog as mc

    mc.clear_manifest_cache()
    manifest = tmp_path / "manifest.yaml"
    manifest.write_text(
        "manifest_version: 1\n"
        "name: demo-mcp\n"
        "description: Demo server\n"
        "transport:\n"
        "  type: stdio\n"
        "  command: echo\n"
        "auth:\n"
        "  type: none\n",
        encoding="utf-8",
    )

    load_calls = 0
    real_load = mc.yaml.load

    def spy_load(*a, **kw):
        nonlocal load_calls
        load_calls += 1
        return real_load(*a, **kw)

    monkeypatch.setattr(mc.yaml, "load", spy_load)

    e1 = mc._parse_manifest(manifest)
    e2 = mc._parse_manifest(manifest)
    assert e1.name == "demo-mcp"
    assert e2.name == "demo-mcp"
    assert load_calls == 1

    mc.clear_manifest_cache()


def test_profiles_count_skills_prunes_archive(tmp_path):
    from hermes_cli import profiles

    profiles._SKILL_COUNT_CACHE.clear()
    (tmp_path / "skills" / "ok-skill").mkdir(parents=True)
    (tmp_path / "skills" / "ok-skill" / "SKILL.md").write_text("---\nname: ok-skill\n---\n")
    (tmp_path / "skills" / ".archive" / "archived-skill").mkdir(parents=True)
    (tmp_path / "skills" / ".archive" / "archived-skill" / "SKILL.md").write_text("---\nname: archived-skill\n---\n")

    assert profiles._count_skills(tmp_path) == 1


# ---------------------------------------------------------------------------
# 3. _try_gh_cli_token 60s caching, model_switch memoization, inventory cache
# ---------------------------------------------------------------------------


def test_try_gh_cli_token_caches_hits_and_misses(monkeypatch):
    from hermes_cli import copilot_auth as ca

    ca.clear_gh_cli_token_cache()
    monkeypatch.delenv("COPILOT_GH_HOST", raising=False)
    monkeypatch.setattr(ca, "_gh_cli_candidates", lambda: ["/fake/gh"])

    calls = 0

    def fake_run_miss(cmd, **kwargs):
        nonlocal calls
        calls += 1
        return SimpleNamespace(returncode=1, stdout="", stderr="not logged in")

    monkeypatch.setattr(ca.subprocess, "run", fake_run_miss)
    assert ca._try_gh_cli_token() is None
    assert ca._try_gh_cli_token() is None
    assert calls == 1  # None miss cached!

    # Clear cache and test hit caching
    ca.clear_gh_cli_token_cache()

    def fake_run_hit(cmd, **kwargs):
        nonlocal calls
        calls += 1
        return SimpleNamespace(returncode=0, stdout="gho_cached_token\n", stderr="")

    monkeypatch.setattr(ca.subprocess, "run", fake_run_hit)
    assert ca._try_gh_cli_token() == "gho_cached_token"
    assert ca._try_gh_cli_token() == "gho_cached_token"
    assert calls == 2

    ca.clear_gh_cli_token_cache()


def test_inventory_build_model_options_payload_caches_30s(tmp_path, monkeypatch):
    from hermes_cli import inventory
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    inventory.invalidate_model_options_cache()
    (tmp_path / "config.yaml").write_text("model:\n  provider: openrouter\n", encoding="utf-8")
    (tmp_path / "auth.json").write_text("{}", encoding="utf-8")

    build_calls = 0

    def fake_build(ctx, **kwargs):
        nonlocal build_calls
        build_calls += 1
        return {"providers": [{"slug": "openrouter"}], "model": ctx.current_model, "provider": ctx.current_provider}

    monkeypatch.setattr(inventory, "build_models_payload", fake_build)
    ctx = inventory.ConfigContext(
        current_provider="openrouter",
        current_model="test/model",
        current_base_url="",
        user_providers={},
        custom_providers=[],
        excluded_providers=[],
    )
    token = set_hermes_home_override(tmp_path)
    try:
        r1 = inventory.build_model_options_payload(ctx, refresh=False)
        r2 = inventory.build_model_options_payload(ctx, refresh=False)
        assert r1 == r2
        assert build_calls == 1

        # Mutating caller result must not corrupt cache
        r1["providers"].append({"slug": "mutated"})
        r3 = inventory.build_model_options_payload(ctx, refresh=False)
        assert len(r3["providers"]) == 1
        assert build_calls == 1

        # refresh=True bypasses cache
        inventory.build_model_options_payload(ctx, refresh=True)
        assert build_calls == 2

        # Modifying config.yaml invalidates cache
        (tmp_path / "config.yaml").write_text("model:\n  provider: nous\n", encoding="utf-8")
        st = (tmp_path / "config.yaml").stat()
        os.utime(tmp_path / "config.yaml", ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))
        inventory.build_model_options_payload(ctx, refresh=False)
        assert build_calls == 3
    finally:
        reset_hermes_home_override(token)
        inventory.invalidate_model_options_cache()


# ---------------------------------------------------------------------------
# 4. tui_gateway: git_probe zero-subprocess, _cfg_cache_by_path, setup cache,
#    host_supervisor _windows_pid_command, _LONG_HANDLERS, _list_repo_files
# ---------------------------------------------------------------------------


def test_git_probe_zero_subprocess_for_non_git_standard_and_worktree(tmp_path, monkeypatch):
    from tui_gateway import git_probe

    git_probe.invalidate()

    def forbid_git(*args, **kwargs):
        raise AssertionError(f"git subprocess should NOT be spawned: {args}")

    monkeypatch.setattr(git_probe, "bounded_git_probe", forbid_git)

    # 1. Non-git directory -> "" / None with ZERO git spawns
    non_git = tmp_path / "plain_dir" / "sub"
    non_git.mkdir(parents=True)
    assert git_probe.repo_root(str(non_git)) == ""
    assert git_probe.common_repo_root(str(non_git)) == ""
    assert git_probe.resolve(str(non_git)) is None

    # 2. Standard repo with .git directory -> root == common root with ZERO git spawns
    repo = tmp_path / "my_repo"
    (repo / ".git").mkdir(parents=True)
    nested = repo / "src" / "pkg"
    nested.mkdir(parents=True)
    expected_repo = os.path.realpath(str(repo))
    assert git_probe.repo_root(str(nested)) == expected_repo
    assert git_probe.common_repo_root(str(nested)) == expected_repo
    assert git_probe.resolve(str(nested)) == {
        "repo_root": expected_repo,
        "worktree_root": expected_repo,
    }

    # 3. Linked worktree (.git file pointing to main/.git/worktrees/wt1 with commondir)
    wt_gitdir = repo / ".git" / "worktrees" / "wt1"
    wt_gitdir.mkdir(parents=True)
    (wt_gitdir / "commondir").write_text("../..\n", encoding="utf-8")
    wt = tmp_path / "my_repo_wt1"
    (wt / "app").mkdir(parents=True)
    (wt / ".git").write_text(f"gitdir: {wt_gitdir}\n", encoding="utf-8")

    expected_wt = os.path.realpath(str(wt))
    res = git_probe.resolve(str(wt / "app"))
    assert res == {"repo_root": expected_repo, "worktree_root": expected_wt}

    git_probe.invalidate()


def test_tui_server_cfg_cache_by_path_multi_profile_hits(tmp_path, monkeypatch):
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from tui_gateway import server

    home_a = tmp_path / "profile_a"
    home_b = tmp_path / "profile_b"
    home_a.mkdir()
    home_b.mkdir()
    (home_a / "config.yaml").write_text("display:\n  skin: coral\n", encoding="utf-8")
    (home_b / "config.yaml").write_text("display:\n  skin: ocean\n", encoding="utf-8")

    read_calls = 0
    import hermes_cli.config as cfg_mod

    real_read = cfg_mod.read_user_config_raw

    def spy_read(path=None):
        nonlocal read_calls
        read_calls += 1
        return real_read(path)

    monkeypatch.setattr(cfg_mod, "read_user_config_raw", spy_read)
    monkeypatch.setattr(server, "_hermes_home", home_a)
    server._cfg_cache = None
    server._cfg_cache_by_path.clear()

    # Read profile A, then profile B, then alternate A -> B -> A -> B.
    assert server._load_cfg_readonly()["display"]["skin"] == "coral"
    tok = set_hermes_home_override(str(home_b))
    try:
        assert server._load_cfg_readonly()["display"]["skin"] == "ocean"
    finally:
        reset_hermes_home_override(tok)

    # Alternating hits cached per-path entries without re-reading disk!
    for _ in range(3):
        ro_a = server._load_cfg_readonly()
        assert ro_a["display"]["skin"] == "coral"
        tok = set_hermes_home_override(str(home_b))
        try:
            ro_b = server._load_cfg_readonly()
            assert ro_b["display"]["skin"] == "ocean"
        finally:
            reset_hermes_home_override(tok)

    assert read_calls == 2


def test_tui_server_long_handlers_and_fuzzy_excludes():
    from tui_gateway import server

    assert "config.get" in server._LONG_HANDLERS
    assert "projects.list" in server._LONG_HANDLERS
    assert "AppData" in server._FUZZY_FALLBACK_EXCLUDES


def test_list_repo_files_refuses_home_os_walk(monkeypatch):
    from tui_gateway import git_probe, server

    with server._fuzzy_cache_lock:
        server._fuzzy_cache.clear()
    monkeypatch.setattr(git_probe, "repo_root", lambda _root: "")
    walk_called = False

    def fail_walk(*a, **kw):
        nonlocal walk_called
        walk_called = True
        return []

    monkeypatch.setattr(server.os, "walk", fail_walk)
    assert server._list_repo_files(str(Path.home())) == []
    assert walk_called is False


def test_setup_runtime_check_returns_provider_configured_and_caches(monkeypatch):
    from tui_gateway import server

    server._invalidate_setup_cache()
    resolve_calls = 0
    configured_calls = 0

    def fake_resolve(requested=None):
        nonlocal resolve_calls
        resolve_calls += 1
        return {"provider": "openrouter", "model": "gpt-4o", "api_key": "sk-or-1234567890", "source": "env"}

    def fake_has_any():
        nonlocal configured_calls
        configured_calls += 1
        return True

    monkeypatch.setattr("hermes_cli.runtime_provider.resolve_runtime_provider", fake_resolve)
    monkeypatch.setattr("hermes_cli.main._has_any_provider_configured", fake_has_any)

    r1 = server.handle_request({"id": "1", "method": "setup.runtime_check", "params": {}})
    r2 = server.handle_request({"id": "2", "method": "setup.runtime_check", "params": {}})
    assert r1["result"]["ok"] is True
    assert r1["result"]["provider_configured"] is True
    assert r2["result"] == r1["result"]
    assert resolve_calls == 1
    assert configured_calls == 1

    # setup.status also caches for 5s
    s1 = server.handle_request({"id": "3", "method": "setup.status", "params": {}})
    s2 = server.handle_request({"id": "4", "method": "setup.status", "params": {}})
    assert s1["result"]["provider_configured"] is True
    assert s2["result"] == s1["result"]
    assert configured_calls == 2

    # Invalidation clears both caches
    server._invalidate_setup_cache()
    server.handle_request({"id": "5", "method": "setup.runtime_check", "params": {}})
    assert resolve_calls == 2


def test_windows_pid_command_returns_empty_immediately_on_psutil_access_denied(monkeypatch):
    from tui_gateway import host_supervisor as hs

    class FakeAccessDenied(Exception):
        pass

    class FakeNoSuchProcess(Exception):
        pass

    class FakeZombieProcess(Exception):
        pass

    def make_fake_psutil(exc_cls):
        class _Proc:
            def __init__(self, pid):
                pass

            def cmdline(self):
                raise exc_cls("denied")

        return SimpleNamespace(
            Process=_Proc,
            AccessDenied=FakeAccessDenied,
            NoSuchProcess=FakeNoSuchProcess,
            ZombieProcess=FakeZombieProcess,
        )

    def forbid_powershell(*args, **kwargs):
        raise AssertionError("powershell fallback must NOT be spawned on AccessDenied/NoSuchProcess")

    monkeypatch.setattr(hs.subprocess, "check_output", forbid_powershell)

    with patch.dict(sys.modules, {"psutil": make_fake_psutil(FakeAccessDenied)}):
        assert hs._windows_pid_command(12345) == ""

    with patch.dict(sys.modules, {"psutil": make_fake_psutil(FakeNoSuchProcess)}):
        assert hs._windows_pid_command(12345) == ""
