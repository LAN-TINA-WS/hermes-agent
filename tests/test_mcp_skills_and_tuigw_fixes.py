"""Regression tests for MCP, Skills Hub, Skill Manager, TUI Gateway, tools_config, and web_git fixes."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import subprocess
import sys
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest


# ---------------------------------------------------------------------------
# 1. tools/mcp_tool.py — stdio PID isolation, shutdown orphan reap, win32 node
# ---------------------------------------------------------------------------


def test_run_stdio_serializes_spawn_pid_capture_and_closes_replaced_job_handle(monkeypatch):
    from tools import mcp_tool

    # Reset tracked PID state around the test.
    with mcp_tool._lock:
        saved_pids = dict(mcp_tool._stdio_pids)
        saved_pgids = dict(mcp_tool._stdio_pgids)
        saved_jobs = dict(mcp_tool._stdio_job_handles)
        saved_orphans = set(mcp_tool._orphan_stdio_pids)
        saved_orphan_servers = dict(mcp_tool._orphan_stdio_pid_servers)
        mcp_tool._stdio_pids.clear()
        mcp_tool._stdio_pgids.clear()
        mcp_tool._stdio_job_handles.clear()
        mcp_tool._orphan_stdio_pids.clear()
        mcp_tool._orphan_stdio_pid_servers.clear()

    live_pids = {1000}
    next_pid = {"val": 2000}
    closed_handles: list[int] = []
    init_entered = 0
    both_initializing = asyncio.Event()
    spawn_active = 0
    max_concurrent_spawns = 0

    @asynccontextmanager
    async def fake_stdio_client(params, errlog=None):
        nonlocal spawn_active, max_concurrent_spawns
        spawn_active += 1
        max_concurrent_spawns = max(max_concurrent_spawns, spawn_active)
        # Yield control inside __aenter__ to prove the spawn lock serializes
        # concurrent servers across the spawn+capture window.
        await asyncio.sleep(0.02)
        next_pid["val"] += 1
        my_pid = next_pid["val"]
        live_pids.add(my_pid)
        spawn_active -= 1
        try:
            yield (SimpleNamespace(pid=my_pid), SimpleNamespace(pid=my_pid))
        finally:
            # Simulate Server A's child surviving teardown as an orphan while
            # Server B's child exits cleanly.
            if params.command == "cmd_b":
                live_pids.discard(my_pid)

    class FakeClientSession:
        def __init__(self, read_stream, write_stream, **kwargs):
            self._pid = read_stream.pid

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def initialize(self):
            nonlocal init_entered
            init_entered += 1
            if init_entered >= 2:
                both_initializing.set()
            # Wait briefly to verify BOTH servers enter initialize() concurrently
            # (meaning the spawn lock was released before initialize()).
            await asyncio.wait_for(both_initializing.wait(), timeout=2.0)
            if self._pid == 2001:
                raise RuntimeError("server A handshake failed")
            return SimpleNamespace(capabilities=None)

        async def list_tools(self):
            return SimpleNamespace(tools=[], nextCursor=None)

    monkeypatch.setattr(mcp_tool, "_MCP_AVAILABLE", True)
    monkeypatch.setattr(mcp_tool, "stdio_client", fake_stdio_client)
    monkeypatch.setattr(mcp_tool, "ClientSession", FakeClientSession)
    monkeypatch.setattr(mcp_tool, "StdioServerParameters", lambda **kw: SimpleNamespace(**kw))
    monkeypatch.setattr(mcp_tool, "_snapshot_child_pids", lambda: set(live_pids))
    monkeypatch.setattr(mcp_tool, "_filter_mcp_children", lambda pids: set(pids))
    monkeypatch.setattr(mcp_tool, "_kill_orphaned_mcp_children", lambda **kw: None)
    monkeypatch.setattr(mcp_tool, "_write_stderr_log_header", lambda name: None)
    monkeypatch.setattr(mcp_tool, "_get_mcp_stderr_log", lambda: sys.stderr)
    monkeypatch.setattr(mcp_tool, "_wrap_command_with_watchdog", lambda cmd, args: (cmd, args))
    monkeypatch.setattr("gateway.status._pid_exists", lambda pid: pid in live_pids)

    # Simulate stale prior job handle on PID 2001 to verify close-before-overwrite.
    monkeypatch.setattr(mcp_tool.sys, "platform", "win32")
    monkeypatch.setattr(mcp_tool, "_assign_pid_to_job_object", lambda pid: pid + 90000)
    monkeypatch.setattr(mcp_tool, "_close_job_handle", lambda jh: closed_handles.append(jh))
    with mcp_tool._lock:
        mcp_tool._stdio_job_handles[2001] = 77777

    async def _run():
        task_a = mcp_tool.MCPServerTask("srv_a")
        task_b = mcp_tool.MCPServerTask("srv_b")

        async def run_a():
            with pytest.raises(RuntimeError, match="server A handshake failed"):
                await task_a._run_stdio({"command": "cmd_a", "args": []})

        async def run_b():
            t = asyncio.create_task(task_b._run_stdio({"command": "cmd_b", "args": []}))
            await asyncio.wait_for(task_b._ready.wait(), timeout=2.0)
            # Server A has failed and unwound, while Server B is still healthy.
            with mcp_tool._lock:
                assert mcp_tool._stdio_pids.get(2002) == "srv_b"
                assert 2002 not in mcp_tool._orphan_stdio_pids
            task_b._shutdown_event.set()
            await t

        await asyncio.gather(run_a(), run_b())

    try:
        asyncio.run(_run())
        assert max_concurrent_spawns == 1
        assert both_initializing.is_set()
        assert 77777 in closed_handles
        with mcp_tool._lock:
            # Only Server A's orphan PID was recorded — never Server B's.
            assert 2001 in mcp_tool._orphan_stdio_pids
            assert mcp_tool._orphan_stdio_pid_servers.get(2001) == "srv_a"
            assert 2002 not in mcp_tool._orphan_stdio_pids
    finally:
        with mcp_tool._lock:
            mcp_tool._stdio_pids.clear()
            mcp_tool._stdio_pids.update(saved_pids)
            mcp_tool._stdio_pgids.clear()
            mcp_tool._stdio_pgids.update(saved_pgids)
            mcp_tool._stdio_job_handles.clear()
            mcp_tool._stdio_job_handles.update(saved_jobs)
            mcp_tool._orphan_stdio_pids.clear()
            mcp_tool._orphan_stdio_pids.update(saved_orphans)
            mcp_tool._orphan_stdio_pid_servers.clear()
            mcp_tool._orphan_stdio_pid_servers.update(saved_orphan_servers)


def test_mcp_server_task_shutdown_invokes_scoped_orphan_cleanup(monkeypatch):
    from tools import mcp_tool

    reaped_servers: list[str | None] = []
    monkeypatch.setattr(
        mcp_tool,
        "_kill_orphaned_mcp_children",
        lambda include_active=False, server_name=None: reaped_servers.append(server_name),
    )

    task = mcp_tool.MCPServerTask("scoped-srv")
    asyncio.run(task.shutdown())
    assert reaped_servers == ["scoped-srv"]


def test_resolve_stdio_command_windows_node_fallback(tmp_path, monkeypatch):
    from tools import mcp_tool

    node_dir = tmp_path / "node"
    node_dir.mkdir()
    npx_cmd = node_dir / "npx.cmd"
    npx_cmd.write_text("@echo off\n", encoding="utf-8")
    node_exe = node_dir / "node.exe"
    node_exe.write_bytes(b"MZ")

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(mcp_tool.sys, "platform", "win32")
    monkeypatch.setattr(mcp_tool.shutil, "which", lambda cmd, path=None: None)
    monkeypatch.setattr(mcp_tool.os, "access", lambda p, mode: True)

    cmd, env = mcp_tool._resolve_stdio_command("npx", {"PATH": ""})
    assert Path(cmd) == npx_cmd
    assert str(node_dir) in env["PATH"].split(os.pathsep)

    cmd2, _ = mcp_tool._resolve_stdio_command("node", {"PATH": ""})
    assert Path(cmd2) == node_exe


# ---------------------------------------------------------------------------
# 2. MCP Catalog / Config / Web Router / n8n manifest
# ---------------------------------------------------------------------------


def test_n8n_manifest_cross_platform_venv_expansion(tmp_path, monkeypatch):
    from hermes_cli import mcp_catalog as mc

    manifest = Path(__file__).resolve().parents[1] / "optional-mcps" / "n8n" / "manifest.yaml"
    entry = mc._parse_manifest(manifest)
    assert entry.name == "n8n"
    assert entry.install is not None

    install_dir = tmp_path / "mcp-installs" / "n8n"

    monkeypatch.setattr(mc.sys, "platform", "win32")
    win_cfg = mc._build_server_config(entry, install_dir)
    assert win_cfg["command"].endswith(os.path.join(".venv", "Scripts", "python.exe"))
    win_boot = [mc._expand_install_dir(c, install_dir) for c in entry.install.bootstrap]
    assert sys.executable in win_boot[0]
    assert os.path.join(".venv", "Scripts", "pip.exe") in win_boot[1]

    monkeypatch.setattr(mc.sys, "platform", "linux")
    posix_cfg = mc._build_server_config(entry, install_dir)
    assert posix_cfg["command"].endswith(os.path.join(".venv", "bin", "python"))
    posix_boot = [mc._expand_install_dir(c, install_dir) for c in entry.install.bootstrap]
    assert os.path.join(".venv", "bin", "pip") in posix_boot[1]


def test_mcp_catalog_non_interactive_raises_and_skips_curses(tmp_path, monkeypatch):
    from hermes_cli import mcp_catalog as mc

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.delenv("HERMES_NONINTERACTIVE", raising=False)
    monkeypatch.delenv("TEST_REQUIRED_TOKEN", raising=False)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(
        mc,
        "_prompt_input",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("must not prompt in non_interactive mode")),
    )

    entry = mc.CatalogEntry(
        name="ni-demo",
        description="demo",
        source="",
        transport=mc.TransportSpec(type="stdio", command="echo", args=["ok"]),
        auth=mc.AuthSpec(
            type="api_key",
            env=[
                mc.EnvVarSpec(name="TEST_DEFAULT_URL", prompt="url", default="http://127.0.0.1:9999", required=True, secret=False),
                mc.EnvVarSpec(name="TEST_REQUIRED_TOKEN", prompt="tok", required=True, secret=True),
            ],
        ),
        tools=mc.ToolsSpec(default_enabled=["t1", "t2"]),
    )

    with pytest.raises(mc.CatalogError, match="TEST_REQUIRED_TOKEN"):
        mc.install_entry(entry, enable=True, non_interactive=True)

    # Once required var is set, install succeeds without curses and applies default_enabled.
    monkeypatch.setenv("TEST_REQUIRED_TOKEN", "secret-123")
    monkeypatch.setattr(
        mc,
        "_probe_tools",
        lambda name: (_ for _ in ()).throw(AssertionError("should skip probe/curses in non_interactive mode")),
    )
    mc.install_entry(entry, enable=True, non_interactive=True)

    from hermes_cli.config import load_config

    cfg = load_config()
    assert cfg["mcp_servers"]["ni-demo"]["tools"]["include"] == ["t1", "t2"]
    assert cfg["mcp_servers"]["ni-demo"]["enabled"] is True


def test_mcp_catalog_rmtree_force_clears_readonly_files(tmp_path):
    from hermes_cli.mcp_catalog import _rmtree_force

    pack_dir = tmp_path / "repo" / ".git" / "objects" / "pack"
    pack_dir.mkdir(parents=True)
    ro_file = pack_dir / "pack-123.idx"
    ro_file.write_bytes(b"pack")
    os.chmod(ro_file, stat.S_IREAD)

    _rmtree_force(tmp_path / "repo")
    assert not (tmp_path / "repo").exists()


def test_web_router_mcp_catalog_install_and_delete(tmp_path, monkeypatch):
    from hermes_cli import mcp_catalog as mc
    from hermes_cli.web_models import MCPCatalogInstall
    from hermes_cli.web_routers import mcp as mcp_router

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))

    saved_env: dict[str, str] = {}
    install_calls: list[dict] = []
    spawn_calls: list[tuple] = []

    http_entry = mc.CatalogEntry(
        name="http-demo",
        description="http demo",
        source="",
        transport=mc.TransportSpec(type="http", url="https://example.com/mcp"),
        auth=mc.AuthSpec(
            type="api_key",
            env=[mc.EnvVarSpec(name="MCP_HTTP_DEMO_API_KEY", prompt="key", required=True)],
        ),
    )
    git_entry = mc.CatalogEntry(
        name="git-demo",
        description="git demo",
        source="",
        transport=mc.TransportSpec(type="stdio", command="${VENV_PYTHON}"),
        auth=mc.AuthSpec(type="none"),
        install=mc.InstallSpec(type="git", url="https://example.com/repo.git", ref="a" * 40),
    )

    monkeypatch.setattr(mc, "get_entry", lambda n: http_entry if n == "http-demo" else git_entry)
    monkeypatch.setattr(
        mc,
        "install_entry",
        lambda entry, **kw: install_calls.append({"name": entry.name, **kw}),
    )
    monkeypatch.setattr(mcp_router, "save_env_value", lambda k, v: saved_env.__setitem__(k, v))
    monkeypatch.setattr(
        mcp_router,
        "_spawn_hermes_action",
        lambda args, action, **kw: spawn_calls.append((args, action, kw)),
    )

    # 1. HTTP api_key install strips "Bearer " and passes non_interactive=True.
    res = asyncio.run(
        mcp_router.install_mcp_catalog_entry(
            MCPCatalogInstall(
                name="http-demo",
                enable=True,
                env={"MCP_HTTP_DEMO_API_KEY": "Bearer sk-abc123"},
            )
        )
    )
    assert res["ok"] is True
    assert saved_env["MCP_HTTP_DEMO_API_KEY"] == "sk-abc123"
    assert install_calls == [{"name": "http-demo", "enable": True, "non_interactive": True}]

    # 2. Git-bootstrap install respects enable=False via env_overrides.
    res2 = asyncio.run(
        mcp_router.install_mcp_catalog_entry(
            MCPCatalogInstall(name="git-demo", enable=False)
        )
    )
    assert res2["background"] is True
    assert spawn_calls[-1][2] == {"env_overrides": {"HERMES_MCP_INSTALL_ENABLE": "0"}}

    # 3. DELETE /api/mcp/servers/{name} evicts OAuth tokens via get_manager().remove(name).
    removed_oauth: list[str] = []
    monkeypatch.setattr("hermes_cli.mcp_config._remove_mcp_server", lambda name: True)
    monkeypatch.setattr(
        "tools.mcp_oauth_manager.get_manager",
        lambda: SimpleNamespace(remove=lambda name: removed_oauth.append(name)),
    )
    res3 = asyncio.run(mcp_router.remove_mcp_server("http-demo"))
    assert res3 == {"ok": True}
    assert removed_oauth == ["http-demo"]


def test_mcp_config_concurrent_saves_do_not_drop_servers(tmp_path, monkeypatch):
    from hermes_cli import mcp_config

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    errors: list[Exception] = []

    def worker(idx: int):
        try:
            ok = mcp_config._save_mcp_server(
                f"srv_{idx}", {"command": "echo", "args": [str(idx)]}
            )
            assert ok is True
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    servers = mcp_config._get_mcp_servers()
    assert {f"srv_{i}" for i in range(8)}.issubset(servers.keys())


# ---------------------------------------------------------------------------
# 3. Skills Hub, Skills Tool, Skill Manager Tool, Web Router Skills
# ---------------------------------------------------------------------------


def test_skills_hub_quarantine_lf_hash_match_and_symlink_order(tmp_path, monkeypatch):
    from tools import skills_guard, skills_hub, skills_tool

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(skills_tool, "SKILLS_DIR", tmp_path / "skills")
    skills_tool.invalidate_skills_cache()

    bundle = skills_hub.SkillBundle(
        name="lf-skill",
        files={
            "SKILL.md": "---\nname: lf-skill\ndescription: LF check\n---\nBody\n",
            "scripts/run.sh": "#!/usr/bin/env bash\necho hi\n",
            "references/guide.md": "# Guide\nLine 2\n",
        },
        source="github",
        identifier="owner/repo/lf-skill",
        trust_level="community",
    )

    q_path = skills_hub.quarantine_bundle(bundle)
    # On Windows, LF must be preserved (no \r\n corruption in .sh or SKILL.md).
    assert b"\r\n" not in (q_path / "scripts" / "run.sh").read_bytes()
    assert b"\r\n" not in (q_path / "SKILL.md").read_bytes()

    scan_res = skills_guard.scan_skill(q_path, source="github")
    install_dir = skills_hub.install_from_quarantine(
        q_path, "lf-skill", "devops", bundle, scan_res
    )
    assert skills_guard.content_hash(install_dir) == skills_hub.bundle_content_hash(bundle)

    # Lock entry stores POSIX install_path and update check reports up_to_date!
    lock = skills_hub.HubLockFile()
    entry = lock.get_installed("lf-skill")
    assert entry is not None
    assert entry["install_path"] == "devops/lf-skill"

    fake_source = SimpleNamespace(
        source_id=lambda: "github",
        fetch=lambda ident: bundle,
    )
    updates = skills_hub.check_for_skill_updates("lf-skill", lock=lock, sources=[fake_source])
    assert updates and updates[0]["status"] == "up_to_date"

    # OptionalSkillSource.fetch() must emit POSIX slashes in files & identifier.
    opt_root = tmp_path / "optional-skills"
    opt_skill = opt_root / "mlops" / "training" / "axolotl"
    (opt_skill / "references").mkdir(parents=True)
    (opt_skill / "SKILL.md").write_bytes(b"---\nname: axolotl\ndescription: d\n---\n")
    (opt_skill / "references" / "cfg.md").write_bytes(b"ref\n")
    opt_src = skills_hub.OptionalSkillSource()
    opt_src._optional_dir = opt_root
    opt_bundle = opt_src.fetch("official/mlops/training/axolotl")
    assert opt_bundle is not None
    assert opt_bundle.identifier == "official/mlops/training/axolotl"
    assert "references/cfg.md" in opt_bundle.files
    assert all("\\" not in k for k in opt_bundle.files)

    # bundle_content_hash normalizes backslash keys to POSIX.
    bs_bundle = skills_hub.SkillBundle(
        name="lf-skill",
        files={k.replace("/", "\\"): v for k, v in bundle.files.items()},
        source="github",
        identifier="owner/repo/lf-skill",
        trust_level="community",
    )
    assert skills_hub.bundle_content_hash(bs_bundle) == skills_hub.bundle_content_hash(bundle)

    # Symlink rejection must run BEFORE deleting the existing installed skill!
    bad_q = skills_hub._quarantine_dir() / "lf-skill-bad"
    bad_q.mkdir(parents=True, exist_ok=True)
    (bad_q / "SKILL.md").write_text("---\nname: lf-skill\ndescription: bad\n---\n", encoding="utf-8")
    (bad_q / "evil.txt").write_text("x", encoding="utf-8")
    monkeypatch.setattr(
        skills_hub,
        "_is_path_redirect",
        lambda p: p.name == "evil.txt",
    )
    with pytest.raises(ValueError, match="symlinks"):
        skills_hub.install_from_quarantine(bad_q, "lf-skill", "devops", bundle, scan_res)
    # The existing working skill must still be intact!
    assert (install_dir / "SKILL.md").is_file()


def test_skill_manager_guards_and_cache_invalidation_and_posix_skill_view(tmp_path, monkeypatch):
    from tools import skill_manager_tool as smt
    from tools import skills_tool as st

    skills_dir = tmp_path / "skills"
    skills_dir.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(st, "SKILLS_DIR", skills_dir)
    monkeypatch.setattr(smt, "SKILLS_DIR", skills_dir)
    monkeypatch.setattr("agent.skill_utils.get_external_skills_dirs", lambda: [])
    st.invalidate_skills_cache()
    smt.invalidate_skill_path_cache()

    valid_v1 = "---\nname: alpha\ndescription: Version one.\n---\n\n# Alpha\nBody one.\n"
    valid_v2 = "---\nname: alpha\ndescription: Version two.\n---\n\n# Alpha\nBody two.\n"

    assert smt._create_skill("alpha", valid_v1)["success"] is True

    # Populate _SKILLS_CACHE, then mutate via _edit_skill — cache must invalidate immediately.
    first_list = st._find_all_skills(skip_disabled=True)
    assert first_list[0]["description"] == "Version one."

    assert smt._edit_skill("alpha", valid_v2)["success"] is True
    second_list = st._find_all_skills(skip_disabled=True)
    assert second_list[0]["description"] == "Version two."

    # _remove_file must reject SKILL.md and <skill>/SKILL.md.
    rem_root = smt._remove_file("alpha", "SKILL.md")
    assert rem_root["success"] is False
    rem_nested = smt._remove_file("alpha", "alpha/SKILL.md")
    assert rem_nested["success"] is False
    assert (skills_dir / "alpha" / "SKILL.md").is_file()

    # _write_file / _patch_skill targeting SKILL.md must validate frontmatter and
    # normalize "<skill>/SKILL.md" to skill_dir / "SKILL.md".
    bad_write = smt._write_file("alpha", "SKILL.md", "no frontmatter at all")
    assert bad_write["success"] is False
    bad_patch = smt._patch_skill("alpha", "---\nname: alpha", "BROKEN", file_path="SKILL.md")
    assert bad_patch["success"] is False

    good_patch = smt._patch_skill("alpha", "Body two.", "Body three.", file_path="alpha/SKILL.md")
    assert good_patch["success"] is True
    assert "Body three." in (skills_dir / "alpha" / "SKILL.md").read_text(encoding="utf-8")
    assert not (skills_dir / "alpha" / "alpha" / "SKILL.md").exists()

    # _remove_file must enforce _org_mirror_write_guard.
    org_skill = skills_dir / "_org" / "shared-skill"
    (org_skill / "references").mkdir(parents=True)
    (org_skill / "SKILL.md").write_text("---\nname: shared-skill\ndescription: org\n---\nbody\n", encoding="utf-8")
    (org_skill / "references" / "doc.md").write_text("hi\n", encoding="utf-8")
    smt.invalidate_skill_path_cache()
    org_rem = smt._remove_file("shared-skill", "references/doc.md")
    assert org_rem["success"] is False
    assert "organisation" in org_rem["error"].lower()
    assert (org_skill / "references" / "doc.md").is_file()

    # skill_view linked_files and missing-file available_files must use POSIX "/" paths.
    assert smt._write_file("alpha", "references/api.md", "# API\n")["success"] is True
    assert smt._write_file("alpha", "assets/diagram.bin", "data")["success"] is True
    assert smt._write_file("alpha", "scripts/build.sh", "echo ok\n")["success"] is True

    view_main = json.loads(st.skill_view("alpha"))
    assert view_main["success"] is True
    assert view_main["linked_files"]["references"] == ["references/api.md"]
    assert view_main["linked_files"]["assets"] == ["assets/diagram.bin"]
    assert view_main["linked_files"]["scripts"] == ["scripts/build.sh"]
    assert "\\" not in view_main["path"]

    view_missing = json.loads(st.skill_view("alpha", file_path="references/missing.md"))
    assert view_missing["success"] is False
    assert view_missing["available_files"]["references"] == ["references/api.md"]
    assert view_missing["available_files"]["assets"] == ["assets/diagram.bin"]
    assert view_missing["available_files"]["scripts"] == ["scripts/build.sh"]


def test_web_router_skills_http_exception_and_toggle_cache_invalidation(monkeypatch):
    from fastapi import HTTPException
    from hermes_cli.web_models import SkillCreate, SkillToggle
    from hermes_cli.web_routers import skills as skills_router
    from tools import skills_tool

    class _FailScope:
        def __init__(self, profile):
            self.profile = profile

        def __enter__(self):
            raise HTTPException(status_code=404, detail=f"Unknown profile: {self.profile}")

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(skills_router, "_config_profile_scope", lambda p: _FailScope(p))

    with pytest.raises(HTTPException) as exc1:
        asyncio.run(skills_router.preview_skill_hub(identifier="owner/skill", profile="missing"))
    assert exc1.value.status_code == 404

    with pytest.raises(HTTPException) as exc2:
        asyncio.run(skills_router.scan_skill_hub(identifier="owner/skill", profile="missing"))
    assert exc2.value.status_code == 404

    # PUT /api/skills/toggle invalidates both _SKILLS_CACHE and prompt cache.
    prompt_cleared = 0
    skills_cache_cleared = 0

    class _OkScope:
        def __init__(self, p):
            self.p = p

        def __enter__(self):
            return None

        def __exit__(self, *a):
            return False

    seen_profiles: list[str | None] = []

    def track_scope(p):
        seen_profiles.append(p)
        return _OkScope(p)

    monkeypatch.setattr(skills_router, "_config_profile_scope", track_scope)
    monkeypatch.setattr(skills_router, "load_config", lambda: {})
    monkeypatch.setattr("hermes_cli.skills_config.get_disabled_skills", lambda cfg: set())
    monkeypatch.setattr("hermes_cli.skills_config.save_disabled_skills", lambda cfg, dis: None)
    monkeypatch.setattr(
        skills_router,
        "_clear_skills_prompt_cache",
        lambda: nonlocal_inc("prompt"),
    )
    monkeypatch.setattr(
        skills_tool,
        "invalidate_skills_cache",
        lambda: nonlocal_inc("skills"),
    )

    counts = {"prompt": 0, "skills": 0}

    def nonlocal_inc(k):
        counts[k] += 1

    res = asyncio.run(
        skills_router.toggle_skill(SkillToggle(name="alpha", enabled=False), profile="work")
    )
    assert res["ok"] is True
    assert counts["prompt"] == 1
    assert counts["skills"] == 1
    assert seen_profiles[-1] == "work"

    # POST /api/skills accepts query ?profile= fallback when body.profile is omitted.
    monkeypatch.setattr("tools.skill_manager_tool._create_skill", lambda n, c, cat: {"success": True})
    asyncio.run(
        skills_router.create_skill(
            SkillCreate(name="beta", content="---\nname: beta\n---\nbody\n"),
            profile="secondary",
        )
    )
    assert seen_profiles[-1] == "secondary"


# ---------------------------------------------------------------------------
# 4. tui_gateway — compute_host close, transport races, fuzzy LRU, _save_cfg,
#    project tree invalidation
# ---------------------------------------------------------------------------


def test_compute_host_session_close_and_parent_forward(monkeypatch):
    from tui_gateway import compute_host, server

    emitted: list[dict] = []
    host = compute_host.ComputeHost(heartbeat_secs=0)
    monkeypatch.setattr(host, "emit", lambda frame: emitted.append(frame))

    # 1. Spike session evicted cleanly.
    host.handle_frame({"type": "session.seed", "sid": "sp1", "history": []})
    assert "sp1" in host._sessions
    host.handle_frame({"type": "session.close", "sid": "sp1", "request_id": "r1"})
    assert "sp1" not in host._sessions
    assert any(f.get("type") == "session.close.ack" and f.get("closed") is True for f in emitted)

    # 2. Real server session closed via server._close_session_by_id(sid).
    closed_calls: list[tuple[str, str]] = []
    monkeypatch.setattr(
        server,
        "_close_session_by_id",
        lambda sid, end_reason="tui_close", predicate=None: closed_calls.append((sid, end_reason)) or True,
    )
    host.handle_frame({"type": "session.close", "sid": "real1", "end_reason": "ws_disconnect", "request_id": "r2"})
    assert closed_calls == [("real1", "ws_disconnect")]
    host.close()

    # 3. Parent _teardown_popped_session forwards session.close when _compute_host_active is True.
    sent_frames: list[dict] = []
    fake_sup = SimpleNamespace(
        is_running=lambda: True,
        _send_frame=lambda frame: sent_frames.append(frame),
    )
    monkeypatch.setattr(server, "_compute_host_supervisor", fake_sup)
    monkeypatch.setattr(server, "_inside_compute_host_child", lambda: False)
    monkeypatch.setattr(server, "_teardown_session", lambda sess, end_reason="tui_close": None)

    sess = {"_sid": "parent_s1", "_compute_host_active": True}
    assert server._teardown_popped_session(sess, end_reason="tui_close") is True
    assert len(sent_frames) == 1
    assert sent_frames[0]["type"] == "session.close"
    assert sent_frames[0]["sid"] == "parent_s1"


def test_close_sessions_for_transport_does_not_clobber_reconnected_transport(monkeypatch):
    from tui_gateway import server

    t1 = SimpleNamespace(name="T1", _closed=True)
    t2 = SimpleNamespace(name="T2", _closed=False)
    scheduled: list[str] = []
    monkeypatch.setattr(server, "_schedule_ws_orphan_reap", lambda sid: scheduled.append(sid))
    monkeypatch.setattr(server, "_teardown_session", lambda sess, end_reason="tui_close": None)

    s_detach = {"transport": t1, "close_on_disconnect": False, "history_lock": threading.Lock()}
    s_close = {"transport": t1, "close_on_disconnect": True, "history_lock": threading.Lock()}

    with server._sessions_lock:
        # Insert s_close first so racing_close fires before s_detach is processed,
        # simulating T2 rebinding both sessions mid-teardown.
        server._sessions["s_close"] = s_close
        server._sessions["s_detach"] = s_detach

    # Simulate rapid reconnect on T2 happening right after snapshot but before detach/close.
    orig_close_by_id = server._close_session_by_id

    def racing_close(sid, **kwargs):
        # Rebind BOTH sessions to T2 before teardown executes!
        s_close["transport"] = t2
        s_detach["transport"] = t2
        return orig_close_by_id(sid, **kwargs)

    monkeypatch.setattr(server, "_close_session_by_id", racing_close)
    try:
        reaped, detached = server._close_sessions_for_transport(t1)
        assert reaped == 0
        assert detached == 0
        assert s_detach["transport"] is t2
        assert s_close["transport"] is t2
        assert "s_close" in server._sessions
        assert "s_detach" in server._sessions
        assert scheduled == []
    finally:
        with server._sessions_lock:
            server._sessions.pop("s_detach", None)
            server._sessions.pop("s_close", None)


def test_drain_queued_prompt_keeps_live_transport_on_reconnect(monkeypatch):
    from tui_gateway import server

    dead_t1 = SimpleNamespace(_closed=True)
    live_t2 = SimpleNamespace(_closed=False)
    submitted: list[str] = []

    session = {
        "session_key": "k1",
        "history": [],
        "history_lock": threading.Lock(),
        "running": False,
        "transport": live_t2,
        "queued_prompt": {"text": "next turn", "transport": dead_t1},
        "_queued_prompt_generation": 1,
    }

    monkeypatch.setattr(server, "_session_uses_compute_host", lambda s: False)
    monkeypatch.setattr(server, "_ensure_session_db_row", lambda s: None)
    monkeypatch.setattr(server, "_persist_branch_seed", lambda s: None)
    monkeypatch.setattr(server, "_run_prompt_submit", lambda rid, sid, s, txt, **kw: submitted.append(txt))

    assert server._drain_queued_prompt("r1", "sid1", session) is True
    assert session["transport"] is live_t2
    assert submitted == ["next turn"]


def test_fuzzy_cache_bounded_lru_and_prunes_expired(tmp_path, monkeypatch):
    from tui_gateway import git_probe, server

    with server._fuzzy_cache_lock:
        server._fuzzy_cache.clear()
    monkeypatch.setattr(git_probe, "repo_root", lambda _r: "")

    roots = []
    for i in range(server._FUZZY_CACHE_MAX_ENTRIES + 6):
        d = tmp_path / f"repo_{i}"
        d.mkdir()
        (d / "f.txt").write_text("x", encoding="utf-8")
        roots.append(str(d))
        server._list_repo_files(str(d))

    with server._fuzzy_cache_lock:
        assert len(server._fuzzy_cache) == server._FUZZY_CACHE_MAX_ENTRIES
        # Earliest roots were evicted by LRU cap.
        assert roots[0] not in server._fuzzy_cache
        assert roots[-1] in server._fuzzy_cache
        # Expired entry is pruned on subsequent insert.
        server._fuzzy_cache["stale_root"] = (time.monotonic() - 999.0, ["old.txt"])

    extra = tmp_path / "repo_extra"
    extra.mkdir()
    server._list_repo_files(str(extra))
    with server._fuzzy_cache_lock:
        assert "stale_root" not in server._fuzzy_cache
        server._fuzzy_cache.clear()


def test_tui_server_save_cfg_respects_hermes_home_override(tmp_path, monkeypatch):
    from hermes_cli import config as cfg_mod
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from tui_gateway import server

    default_home = tmp_path / "default"
    other_home = tmp_path / "other"
    default_home.mkdir()
    other_home.mkdir()
    (default_home / "config.yaml").write_text("display:\n  skin: default\n", encoding="utf-8")
    (other_home / "config.yaml").write_text("display:\n  skin: ocean\n", encoding="utf-8")

    monkeypatch.setattr(server, "_hermes_home", default_home)
    server._cfg_cache = None
    server._cfg_cache_by_path.clear()

    tok = set_hermes_home_override(str(other_home))
    try:
        # Warm both caches for other_home.
        _ = server._load_cfg_readonly()
        _ = cfg_mod.load_config()
        server._save_cfg({"display": {"skin": "coral"}})
        # Default profile must NOT be touched; other_home must have updated skin.
        assert "default" in (default_home / "config.yaml").read_text(encoding="utf-8")
        assert "coral" in (other_home / "config.yaml").read_text(encoding="utf-8")
        assert server._load_cfg_readonly()["display"]["skin"] == "coral"
        assert cfg_mod.load_config()["display"]["skin"] == "coral"
        # config.get mtime also honors hermes_home override.
        mtime_resp = server.handle_request({"id": "m1", "method": "config.get", "params": {"key": "mtime"}})
        assert mtime_resp["result"]["mtime"] == pytest.approx((other_home / "config.yaml").stat().st_mtime)
    finally:
        reset_hermes_home_override(tok)


def test_project_tree_cache_invalidation_and_policy_key(tmp_path, monkeypatch):
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from tui_gateway import server

    home = tmp_path / "home"
    home.mkdir()
    db_file = home / "state.db"
    db_file.write_bytes(b"")

    tok = set_hermes_home_override(str(home))
    try:
        fake_db = SimpleNamespace(db_path=str(db_file))
        (home / "config.yaml").write_text("desktop:\n  repo_scan_enabled: true\n", encoding="utf-8")
        server._cfg_cache = None
        k1 = server._project_tree_cache_key(
            fake_db, preview_limit=3, hydrate=False, session_limit=100, include_discovered=True
        )
        (home / "config.yaml").write_text("desktop:\n  repo_scan_enabled: false\n", encoding="utf-8")
        server._cfg_cache = None
        k2 = server._project_tree_cache_key(
            fake_db, preview_limit=3, hydrate=False, session_limit=100, include_discovered=True
        )
        assert k1 != k2

        # Populate cache, then call projects.create — cache must be invalidated.
        with server._PROJECT_TREE_CACHE_LOCK:
            server._PROJECT_TREE_CACHE[("dummy",)] = (time.monotonic(), {}, None)
        proj_dir = tmp_path / "proj"
        proj_dir.mkdir()
        resp = server.handle_request(
            {"id": "p1", "method": "projects.create", "params": {"name": "P", "folders": [str(proj_dir)]}}
        )
        assert "result" in resp
        with server._PROJECT_TREE_CACHE_LOCK:
            assert len(server._PROJECT_TREE_CACHE) == 0
    finally:
        reset_hermes_home_override(tok)


# ---------------------------------------------------------------------------
# 5. hermes_cli/tools_config.py & hermes_cli/web_git.py
# ---------------------------------------------------------------------------


def test_vision_credentials_present_v12_providers_global_auth_and_claude_code(tmp_path, monkeypatch):
    from hermes_cli import tools_config as tc

    root = tmp_path / "hermes-root"
    profile = root / "profiles" / "work"
    profile.mkdir(parents=True)

    monkeypatch.setenv("HERMES_HOME", str(profile))
    for var in ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "DEEPINFRA_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_TOKEN"):
        monkeypatch.delenv(var, raising=False)

    # 1. v12+ config["providers"] detected for both bare slug and custom:<slug>.
    cfg_v12 = {
        "model": {"provider": "myproxy"},
        "providers": {"myproxy": {"base_url": "http://127.0.0.1:4000/v1"}},
    }
    assert tc._vision_credentials_present(cfg_v12) is True
    assert tc._vision_credentials_present(
        {
            "auxiliary": {"vision": {"provider": "custom:myproxy"}},
            "providers": {"myproxy": {"base_url": "http://127.0.0.1:4000/v1"}},
        }
    ) is True

    # 2. Global fallback auth.json visible on non-default profile.
    (root / "auth.json").write_text(
        json.dumps({"providers": {"nous": {"access_token": "tok-global"}}}),
        encoding="utf-8",
    )
    assert tc._vision_credentials_present({"model": {"provider": "nous"}}) is True
    (root / "auth.json").unlink()

    # 3. Claude Code credentials detected when Anthropic is selected.
    monkeypatch.setattr(
        "agent.anthropic_adapter.read_claude_code_credentials",
        lambda: {"accessToken": "cc-oauth-token"},
    )
    assert tc._vision_credentials_present({"model": {"provider": "anthropic"}}) is True


def test_web_git_revert_unborn_chinese_subdir_detached_push_and_diff_cap(tmp_path):
    from hermes_cli import web_git

    web_git.clear_git_caches()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)

    # 1. Unborn HEAD: stage + unstage + revert staged new file.
    (repo / "unborn.txt").write_text("hello\n", encoding="utf-8")
    web_git.review_stage(str(repo), "unborn.txt")
    web_git.review_unstage(str(repo), "unborn.txt")
    st_unborn = web_git.repo_status(str(repo), fresh=True)
    assert st_unborn is not None and st_unborn["staged"] == 0

    web_git.review_stage(str(repo), "unborn.txt")
    web_git.review_revert(str(repo), "unborn.txt")
    assert not (repo / "unborn.txt").exists()

    # Commit initial file + subdirectory file.
    sub = repo / "sub"
    sub.mkdir()
    (sub / "base.txt").write_text("line1\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-qm", "init"], cwd=repo, check=True)

    # 2. Staged new file (index == 'A') reverted cleanly from subdirectory cwd.
    staged_new = sub / "staged_new.txt"
    staged_new.write_text("brand new\n", encoding="utf-8")
    web_git.review_stage(str(sub), "sub/staged_new.txt")
    web_git.review_revert(str(sub), "sub/staged_new.txt")
    assert not staged_new.exists()
    st_after = web_git.repo_status(str(sub), fresh=True)
    assert st_after is not None and st_after["staged"] == 0 and st_after["changed"] == 0
    assert Path(st_after["repoRoot"]).resolve() == repo.resolve()

    # 3. Chinese filename line counts work accurately via -c core.quotepath=false.
    cn_file = repo / "中文文件.txt"
    cn_file.write_text("第一行\n第二行\n", encoding="utf-8")
    subprocess.run(["git", "add", "中文文件.txt"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-qm", "add cn"], cwd=repo, check=True)
    cn_file.write_text("第一行\n第二行\n第三行\n", encoding="utf-8")
    rev = web_git.review_list(str(sub), "uncommitted", None, fresh=True)
    cn_rows = [f for f in rev["files"] if f["path"] == "中文文件.txt"]
    assert len(cn_rows) == 1
    assert cn_rows[0]["added"] == 1 and cn_rows[0]["removed"] == 0

    # 4. Detached HEAD push raises explicit RuntimeError (never silent ok).
    head_sha = web_git.review_rev_parse(str(repo), "HEAD")
    assert head_sha
    subprocess.run(["git", "checkout", "-q", head_sha], cwd=repo, check=True)
    with pytest.raises(RuntimeError, match="detached HEAD"):
        web_git.review_push(str(repo))

    # 5. Diff cap truncates oversized payloads cleanly.
    big_diff = ("+line\n" * 500_000)
    capped = web_git._cap_diff(big_diff, limit=1024)
    assert len(capped) < 1200
    assert "diff truncated" in capped

    # 6. Bounded cache eviction keeps dicts within _MAX_CACHE_ENTRIES.
    dummy_cache: dict = {}
    for i in range(web_git._MAX_CACHE_ENTRIES + 10):
        web_git._cache_set(dummy_cache, ("k", i), (time.monotonic(), i))
    assert len(dummy_cache) == web_git._MAX_CACHE_ENTRIES

    # 7. review_commit invalidates repo caches in finally even when push fails,
    #    and review_revert propagates real git errors instead of swallowing them.
    subprocess.run(["git", "checkout", "-q", "-b", "topic"], cwd=repo, check=True)
    (repo / "c.txt").write_text("commit me\n", encoding="utf-8")
    _ = web_git.repo_status(str(repo))  # warm status cache
    with pytest.raises(RuntimeError):
        # No origin remote configured -> push fails after commit succeeds.
        web_git.review_commit(str(repo), "commit before failed push", push=True)
    st_post_commit = web_git.repo_status(str(repo))
    assert st_post_commit is not None and st_post_commit["changed"] == 0

    with pytest.raises(RuntimeError):
        # Invalid git dir / failure must raise instead of returning {"ok": True}.
        web_git.review_revert(str(tmp_path / "not_a_repo"), "ghost.txt")
