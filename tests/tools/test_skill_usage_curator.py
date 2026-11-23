"""Regression tests for M2.2 fixes in agent/curator.py and agent/curator_backup.py."""

import importlib
import json
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest


@pytest.fixture
def curator_env(tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    (home / "skills").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("HERMES_HOME", str(home))

    import tools.skill_usage as skill_usage
    import agent.curator_backup as curator_backup
    import agent.curator as curator

    importlib.reload(skill_usage)
    importlib.reload(curator_backup)
    importlib.reload(curator)
    monkeypatch.setattr(skill_usage, "_prune_builtins_enabled", lambda: False)
    return {
        "home": home,
        "skills": home / "skills",
        "usage": skill_usage,
        "backup": curator_backup,
        "curator": curator,
    }


def _write_skill(skills_dir: Path, name: str) -> Path:
    d = skills_dir / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: test\n---\n\n# {name}\n",
        encoding="utf-8",
    )
    return d


def test_rollback_aborts_when_snapshot_returns_none(curator_env, monkeypatch):
    cb = curator_env["backup"]
    skills = curator_env["skills"]

    _write_skill(skills, "original-skill")
    snap = cb.snapshot_skills(reason="seed")
    assert snap is not None

    # Replace skills tree with a newer skill that must NOT be wiped if safety snapshot fails
    (skills / "original-skill" / "SKILL.md").write_text("modified-current", encoding="utf-8")
    _write_skill(skills, "unsaved-new-skill")

    monkeypatch.setattr(cb, "snapshot_skills", lambda *a, **kw: None)
    ok, msg, restored = cb.rollback(backup_id=snap.name)

    assert ok is False
    assert "safety snapshot failed" in msg
    assert restored is None
    assert (skills / "unsaved-new-skill" / "SKILL.md").exists()
    assert (skills / "original-skill" / "SKILL.md").read_text(encoding="utf-8") == "modified-current"


def test_rollback_forces_safety_snapshot_even_when_backups_disabled(
    curator_env, monkeypatch
):
    cb = curator_env["backup"]
    skills = curator_env["skills"]

    _write_skill(skills, "skill-one")
    first_snap = cb.snapshot_skills(reason="before-disable")
    assert first_snap is not None

    # Modify live state, then disable curator backups in config
    (skills / "skill-one" / "SKILL.md").write_text("changed", encoding="utf-8")
    monkeypatch.setattr(cb, "is_enabled", lambda: False)

    assert cb.snapshot_skills(reason="normal") is None

    ok, _msg, _ = cb.rollback(backup_id=first_snap.name)
    assert ok is True
    # Safety pre-rollback snapshot must have been created despite is_enabled() == False
    backups = cb.list_backups()
    assert any(b.get("reason", "").startswith("pre-rollback to") for b in backups)
    assert "name: skill-one" in (skills / "skill-one" / "SKILL.md").read_text(encoding="utf-8")


def test_run_llm_review_uses_thread_scoped_silence(curator_env, monkeypatch):
    curator = curator_env["curator"]

    class FakeAgent:
        def __init__(self, *args, **kwargs):
            self._session_messages = []

        def run_conversation(self, user_message: str):
            # Writing inside the silenced curator thread must be dropped;
            # a sibling thread writing concurrently must still hit sys.stdout/stderr.
            sibling_err = []

            def sibling():
                try:
                    sys.stdout.write("sibling-stdout\n")
                    sys.stderr.write("sibling-stderr\n")
                except Exception as exc:
                    sibling_err.append(exc)

            t = threading.Thread(target=sibling)
            t.start()
            t.join(timeout=5)
            assert sibling_err == []
            print("curator-silenced-stdout")
            sys.stderr.write("curator-silenced-stderr\n")
            return {"final_response": "all good"}

        def close(self):
            pass

    import types
    fake_run_agent = types.ModuleType("run_agent")
    fake_run_agent.AIAgent = FakeAgent  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "run_agent", fake_run_agent)
    monkeypatch.setattr(
        "hermes_cli.config.load_config_readonly", lambda: {}, raising=False
    )

    class CaptureStream:
        def __init__(self):
            self.buf = []

        def write(self, s):
            self.buf.append(s)
            return len(s)

        def flush(self):
            pass

    out_cap = CaptureStream()
    err_cap = CaptureStream()
    monkeypatch.setattr(sys, "stdout", out_cap)
    monkeypatch.setattr(sys, "stderr", err_cap)
    # Reset thread_scoped_output installed cache for the monkeypatched streams
    import agent.thread_scoped_output as tso
    monkeypatch.setattr(tso, "_installed", {})

    meta = curator._run_llm_review("hello")
    assert meta["final"] == "all good"
    joined_out = "".join(out_cap.buf)
    joined_err = "".join(err_cap.buf)
    assert "sibling-stdout" in joined_out
    assert "sibling-stderr" in joined_err
    assert "curator-silenced-stdout" not in joined_out
    assert "curator-silenced-stderr" not in joined_err


def test_curator_lock_prevents_concurrent_runs_and_releases_after_async_thread(
    curator_env, monkeypatch
):
    curator = curator_env["curator"]
    usage = curator_env["usage"]
    skills = curator_env["skills"]

    _write_skill(skills, "my-skill")
    usage.mark_agent_created("my-skill")

    # 1. Held lock prevents maybe_run_curator() even before should_run_now()
    should_called = []
    monkeypatch.setattr(
        curator,
        "should_run_now",
        lambda: (should_called.append(True) or True),
    )

    held = curator._try_acquire_curator_lock()
    assert held is not None
    try:
        assert curator.maybe_run_curator() is None
        assert should_called == []

        summaries = []
        skipped = curator.run_curator_review(on_summary=summaries.append, synchronous=True)
        assert skipped["skipped"] is True
        assert skipped["reason"] == "already_running"
        assert any("already running" in s for s in summaries)
    finally:
        held.release()

    # 2. Async run keeps lock held until _llm_pass finishes
    entered = threading.Event()
    release_llm = threading.Event()
    finished = threading.Event()

    def blocking_llm(_prompt):
        entered.set()
        release_llm.wait(timeout=5)
        return {
            "final": "done",
            "summary": "done",
            "model": "m",
            "provider": "p",
            "tool_calls": [],
            "error": None,
        }

    monkeypatch.setattr(curator, "_run_llm_review", blocking_llm)
    monkeypatch.setattr(curator, "get_consolidate", lambda: True)

    res = curator.run_curator_review(
        synchronous=False,
        consolidate=True,
        on_summary=lambda _s: finished.set(),
    )
    assert res.get("skipped") is not True
    assert entered.wait(timeout=5)

    # Lock must still be held while daemon thread is in _run_llm_review
    assert curator._try_acquire_curator_lock() is None

    release_llm.set()
    assert finished.wait(timeout=5)
    # Give thread finally a moment to release
    deadline = time.monotonic() + 3.0
    reacquired = None
    while time.monotonic() < deadline:
        reacquired = curator._try_acquire_curator_lock()
        if reacquired is not None:
            break
        time.sleep(0.02)
    assert reacquired is not None
    reacquired.release()


def test_run_curator_review_skips_llm_when_no_candidates(curator_env, monkeypatch):
    curator = curator_env["curator"]

    llm_calls = []
    monkeypatch.setattr(
        curator,
        "_run_llm_review",
        lambda prompt: llm_calls.append(prompt) or {},
    )
    summaries = []
    curator.run_curator_review(
        on_summary=summaries.append,
        synchronous=True,
        consolidate=True,
    )

    assert llm_calls == []
    assert any("skipped (no candidates)" in s for s in summaries)


def test_classification_uses_untruncated_args_while_run_json_truncates(
    curator_env, monkeypatch
):
    curator = curator_env["curator"]

    long_content = ("# Umbrella\n" + ("x" * 1000) + "\nabsorbed from old-skill\n")
    long_args = json.dumps({"action": "create", "name": "umbrella-skill", "content": long_content})
    assert len(long_args) > 1000

    # Verify _run_llm_review itself preserves full untruncated arguments
    class FakeAgent:
        def __init__(self, *args, **kwargs):
            self._session_messages = [
                {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "function": {
                                "name": "skill_manage",
                                "arguments": long_args,
                            }
                        }
                    ],
                }
            ]

        def run_conversation(self, user_message: str):
            return {"final_response": "consolidated"}

        def close(self):
            pass

    import types
    fake_run_agent = types.ModuleType("run_agent")
    fake_run_agent.AIAgent = FakeAgent  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "run_agent", fake_run_agent)
    monkeypatch.setattr(
        "hermes_cli.config.load_config_readonly", lambda: {}, raising=False
    )

    meta = curator._run_llm_review("prompt")
    assert len(meta["tool_calls"][0]["arguments"]) == len(long_args)

    # Now write run report where old-skill was removed and umbrella-skill exists
    run_dir = curator._write_run_report(
        started_at=datetime.now(timezone.utc),
        elapsed_seconds=1.0,
        auto_counts={"checked": 1, "marked_stale": 0, "archived": 0, "reactivated": 0},
        auto_summary="no changes",
        before_report=[{"name": "old-skill", "state": "active"}],
        before_names={"old-skill"},
        after_report=[{"name": "umbrella-skill", "state": "active"}],
        llm_meta=meta,
        dry_run=True,
    )
    assert run_dir is not None
    run_json = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
    # Classification saw the full args (including "old-skill" past char 400)
    assert [c["name"] for c in run_json["consolidated"]] == ["old-skill"]
    assert run_json["pruned"] == []
    # Serialized run.json truncated arguments to <= 401 chars while meta stayed intact
    assert len(run_json["tool_calls"][0]["arguments"]) == 401
    assert run_json["tool_calls"][0]["arguments"].endswith("…")
    assert len(meta["tool_calls"][0]["arguments"]) == len(long_args)


def test_dry_run_does_not_rewrite_cron_skill_refs(curator_env, monkeypatch):
    curator = curator_env["curator"]

    rewrite_calls = []
    import cron.jobs as cron_jobs
    monkeypatch.setattr(
        cron_jobs,
        "rewrite_skill_refs",
        lambda **kw: rewrite_calls.append(kw) or {"rewrites": [], "jobs_updated": 1, "jobs_scanned": 1},
    )

    # 1. Direct _write_run_report(dry_run=True) must not call rewrite_skill_refs
    curator._write_run_report(
        started_at=datetime.now(timezone.utc),
        elapsed_seconds=0.5,
        auto_counts={"checked": 1, "marked_stale": 0, "archived": 0, "reactivated": 0},
        auto_summary="no changes",
        before_report=[{"name": "stale-skill", "state": "stale"}],
        before_names={"stale-skill"},
        after_report=[],
        llm_meta={"final": "", "summary": "pruned", "model": "", "provider": "", "tool_calls": [], "error": None},
        dry_run=True,
    )
    assert rewrite_calls == []

    # 2. run_curator_review(..., dry_run=True) also skips rewrite_skill_refs
    skills = curator_env["skills"]
    usage = curator_env["usage"]
    _write_skill(skills, "stale-skill")
    usage.mark_agent_created("stale-skill")
    monkeypatch.setattr(
        curator,
        "_run_llm_review",
        lambda _p: {
            "final": "archived",
            "summary": "archived",
            "model": "m",
            "provider": "p",
            "tool_calls": [
                {
                    "name": "skill_manage",
                    "arguments": json.dumps({"action": "delete", "name": "stale-skill", "absorbed_into": ""}),
                }
            ],
            "error": None,
        },
    )

    curator.run_curator_review(synchronous=True, dry_run=True, consolidate=True)
    assert rewrite_calls == []
