"""Regression tests for profile-scoped skills_tool path resolution."""

import importlib
import json
from pathlib import Path


def _write_skill(root: Path, category: str, name: str, description: str) -> Path:
    skill_dir = root / "skills" / category / name
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\n"
        f"name: {name}\n"
        f"description: {description}\n"
        f"---\n\n"
        f"# {name}\n\n"
        f"Loaded from {description}.\n",
        encoding="utf-8",
    )
    return skill_dir


def _reload_skills_tool(import_home: Path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(import_home))
    import tools.skills_tool as skills_tool

    return importlib.reload(skills_tool)


def test_skill_view_uses_live_profile_home_after_module_import(tmp_path, monkeypatch):
    """skill_view should not stay pinned to HERMES_HOME from import time."""
    default_home = tmp_path / "default-home"
    profile_home = tmp_path / "profiles" / "orchestrator"
    _write_skill(default_home, "autonomous-ai-agents", "default-only", "default home")
    profile_skill_dir = _write_skill(
        profile_home,
        "software-development",
        "kanban-orchestrator-operations",
        "orchestrator profile",
    )

    skills_tool = _reload_skills_tool(default_home, monkeypatch)
    assert skills_tool.SKILLS_DIR == default_home / "skills"

    monkeypatch.setenv("HERMES_HOME", str(profile_home))

    result = json.loads(
        skills_tool.skill_view("kanban-orchestrator-operations", preprocess=False)
    )

    assert result["success"] is True
    assert result["name"] == "kanban-orchestrator-operations"
    assert Path(result["skill_dir"]) == profile_skill_dir
    assert "orchestrator profile" in result["content"]


def test_explicit_skills_dir_monkeypatch_still_wins(tmp_path, monkeypatch):
    """Existing tests can still override tools.skills_tool.SKILLS_DIR directly."""
    default_home = tmp_path / "default-home"
    profile_home = tmp_path / "profiles" / "orchestrator"
    patched_root = tmp_path / "patched"
    patched_skill_dir = _write_skill(
        patched_root,
        "software-development",
        "patched-skill",
        "patched skills dir",
    )
    _write_skill(
        profile_home,
        "software-development",
        "profile-skill",
        "orchestrator profile",
    )

    skills_tool = _reload_skills_tool(default_home, monkeypatch)
    monkeypatch.setenv("HERMES_HOME", str(profile_home))
    monkeypatch.setattr(skills_tool, "SKILLS_DIR", patched_root / "skills")

    result = json.loads(skills_tool.skill_view("patched-skill", preprocess=False))

    assert result["success"] is True
    assert Path(result["skill_dir"]) == patched_skill_dir


def test_secret_capture_callback_isolated_across_threads_and_contexts(monkeypatch):
    """T3-P0-2: ContextVar secret-capture callbacks must not bleed across concurrent threads."""
    import threading
    from tools import skills_tool
    from tools.thread_context import propagate_context_to_thread

    barrier = threading.Barrier(2)
    observed = {}
    errors = []

    def worker(label: str):
        try:
            def cb(name, prompt, metadata):
                return {"value": f"{label}:{name}", "saved": True}

            token = skills_tool.set_secret_capture_callback(cb)
            try:
                barrier.wait(timeout=5)
                observed[label] = skills_tool.get_secret_capture_callback()("API_KEY", "p", {})
                # ContextVar must propagate through propagate_context_to_thread.
                box = {}
                runner = propagate_context_to_thread(
                    lambda: box.setdefault(
                        "res",
                        skills_tool.get_secret_capture_callback()("CHILD", "p", {}),
                    )
                )
                child = threading.Thread(target=runner)
                child.start()
                child.join(timeout=5)
                observed[f"{label}_child"] = box.get("res")
            finally:
                skills_tool.reset_secret_capture_callback(token)
        except Exception as exc:
            errors.append(exc)

    t1 = threading.Thread(target=worker, args=("A",))
    t2 = threading.Thread(target=worker, args=("B",))
    t1.start()
    t2.start()
    t1.join(timeout=5)
    t2.join(timeout=5)

    assert not errors
    assert observed == {
        "A": {"value": "A:API_KEY", "saved": True},
        "A_child": {"value": "A:CHILD", "saved": True},
        "B": {"value": "B:API_KEY", "saved": True},
        "B_child": {"value": "B:CHILD", "saved": True},
    }
    assert skills_tool.get_secret_capture_callback() is None

    # Backwards-compat: monkeypatch.setattr(_secret_capture_callback) + undo() must not shadow future sets.
    legacy_cb = lambda *a: {"legacy": True}
    monkeypatch.setattr(skills_tool, "_secret_capture_callback", legacy_cb, raising=False)
    assert skills_tool._secret_capture_callback is legacy_cb
    monkeypatch.undo()
    tok = skills_tool.set_secret_capture_callback(legacy_cb)
    try:
        assert skills_tool._secret_capture_callback is legacy_cb
    finally:
        skills_tool.reset_secret_capture_callback(tok)


def test_get_skills_dir_and_cache_isolated_across_concurrent_profiles(tmp_path, monkeypatch):
    """T3-P1-1: get_skills_dir() + _SKILLS_CACHE must isolate concurrent profile ContextVars."""
    import threading
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from tools import skill_manager_tool, skills_tool

    home_a = tmp_path / "profile_a"
    home_b = tmp_path / "profile_b"
    _write_skill(home_a, "cat", "skill-alpha", "alpha profile")
    _write_skill(home_b, "cat", "skill-beta", "beta profile")
    monkeypatch.setattr("agent.skill_utils.get_external_skills_dirs", lambda: [])
    monkeypatch.setattr(skills_tool, "_get_disabled_skill_names", lambda: set())
    skills_tool._SKILLS_CACHE.clear()

    before_global = skills_tool.SKILLS_DIR
    barrier = threading.Barrier(2)
    results = {}

    def run_profile(name: str, home: Path):
        tok = set_hermes_home_override(str(home))
        try:
            barrier.wait(timeout=5)
            results[name] = {
                "skills_dir": skills_tool.get_skills_dir(),
                "mgr_dir": skill_manager_tool.get_skills_dir(),
                "found": [s["name"] for s in skills_tool._find_all_skills()],
            }
        finally:
            reset_hermes_home_override(tok)

    t1 = threading.Thread(target=run_profile, args=("a", home_a))
    t2 = threading.Thread(target=run_profile, args=("b", home_b))
    t1.start()
    t2.start()
    t1.join(timeout=5)
    t2.join(timeout=5)

    assert results["a"] == {
        "skills_dir": home_a / "skills",
        "mgr_dir": home_a / "skills",
        "found": ["skill-alpha"],
    }
    assert results["b"] == {
        "skills_dir": home_b / "skills",
        "mgr_dir": home_b / "skills",
        "found": ["skill-beta"],
    }
    assert skills_tool.SKILLS_DIR == before_global

