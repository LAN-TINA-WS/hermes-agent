"""Regression tests for compaction row_id refresh, rewind_to_message guards,
and list_recent_user_messages filtering (#190 / #192).
"""

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

import agent.skill_commands as skill_commands
import tools.skills_tool as skills_tool
from agent.context_compressor import ContextCompressor, SUMMARY_PREFIX
from agent.conversation_compression import compress_context
from hermes_state import SessionCompressionInProgressError, SessionDB


@pytest.fixture()
def db(tmp_path: Path):
    session_db = SessionDB(db_path=tmp_path / "state.db")
    yield session_db
    session_db.close()


def _make_compression_agent(db: SessionDB, session_id: str, *, in_place: bool):
    """Real AIAgent wired to ``db`` and ``session_id`` with a stub compressor."""
    with patch.dict(os.environ, {"OPENROUTER_API_KEY": "test-key"}):
        from run_agent import AIAgent

        agent = AIAgent(
            api_key="test-key",
            base_url="https://openrouter.ai/api/v1",
            model="test/model",
            quiet_mode=True,
            session_db=db,
            session_id=session_id,
            skip_context_files=True,
            skip_memory=True,
        )
    agent.compression_in_place = in_place
    agent._cached_system_prompt = "sys"

    compressor = MagicMock()
    compressor.compression_count = 1
    compressor.last_compression_succeeded = True
    compressor.last_compression_aborted = False
    compressor.last_prompt_tokens = 1000
    compressor.last_completion_tokens = 0
    compressor._last_summary_error = None
    compressor._last_compress_aborted = False
    compressor._last_aux_model_failure_model = None
    compressor._last_aux_model_failure_error = None
    compressor._proactive_prune_rearm_tokens = 0
    compressor.threshold_tokens = 80_000
    compressor.context_length = 128_000
    agent.context_compressor = compressor
    return agent


# ---------------------------------------------------------------------------
# 1. archive_and_compact / publish_compression_child row_ids_out
# ---------------------------------------------------------------------------


def test_archive_and_compact_populates_row_ids_out_only_on_commit(db: SessionDB):
    db.create_session("s-ac", source="tui")
    old_u = db.append_message("s-ac", "user", "old prompt")
    old_a = db.append_message("s-ac", "assistant", "old reply")

    # Failure under compression lock must not populate row_ids_out.
    assert db.try_acquire_compression_lock("s-ac", "holder-1", ttl_seconds=60) is True
    failed_ids: list[int] = []
    with pytest.raises(SessionCompressionInProgressError):
        db.archive_and_compact(
            "s-ac",
            [{"role": "user", "content": "summary"}],
            row_ids_out=failed_ids,
        )
    assert failed_ids == []
    db.release_compression_lock("s-ac", "holder-1")

    # Successful compaction populates exact newly inserted active row IDs.
    compacted = [
        {"role": "user", "content": f"{SUMMARY_PREFIX}\nEarlier summary"},
        {"role": "assistant", "content": "Understood."},
        {"role": "user", "content": "surviving tail prompt"},
    ]
    new_ids: list[int] = []
    inserted = db.archive_and_compact("s-ac", compacted, row_ids_out=new_ids)

    assert inserted == 3
    assert len(new_ids) == 3
    assert all(rid > old_a for rid in new_ids)
    active = db.get_messages("s-ac")
    assert [r["id"] for r in active] == new_ids
    assert old_u not in new_ids


def test_publish_compression_child_populates_row_ids_out(db: SessionDB):
    db.create_session("parent-1", source="tui")
    parent_u = db.append_message("parent-1", "user", "old turn")
    assert db.try_acquire_compression_lock("parent-1", "holder-rot", ttl_seconds=60) is True

    # Failure with empty handoff must not pollute row_ids_out.
    empty_ids: list[int] = []
    with pytest.raises(RuntimeError):
        db.publish_compression_child(
            parent_session_id="parent-1",
            child_session_id="child-empty",
            source="tui",
            messages=[],
            compression_lock_holder="holder-rot",
            row_ids_out=empty_ids,
        )
    assert empty_ids == []

    child_msgs = [
        {"role": "user", "content": f"{SUMMARY_PREFIX}\nHandoff"},
        {"role": "assistant", "content": "Ready."},
        {"role": "user", "content": "latest user ask"},
    ]
    child_ids: list[int] = []
    db.publish_compression_child(
        parent_session_id="parent-1",
        child_session_id="child-1",
        source="tui",
        messages=child_msgs,
        compression_lock_holder="holder-rot",
        row_ids_out=child_ids,
    )
    assert len(child_ids) == 3
    assert all(rid > parent_u for rid in child_ids)
    child_rows = db.get_messages("child-1")
    assert [r["id"] for r in child_rows] == child_ids


# ---------------------------------------------------------------------------
# 2. All 4 compaction callers refresh _row_id and clear stale _merged_row_ids
# ---------------------------------------------------------------------------


def test_compress_context_in_place_refreshes_row_ids_and_clears_merged_ids(
    db: SessionDB,
):
    sid = "s-inplace-refresh"
    db.create_session(sid, source="tui")
    r1 = db.append_message(sid, "user", "early prompt")
    r2 = db.append_message(sid, "assistant", "early reply")
    r3 = db.append_message(sid, "user", "tail prompt")

    agent = _make_compression_agent(db, sid, in_place=True)
    compacted_output = [
        {
            "role": "user",
            "content": f"{SUMMARY_PREFIX}\nSummary of early turn",
            "_compressed_summary": True,
        },
        {"role": "assistant", "content": "Noted."},
        {
            "role": "user",
            "content": "tail prompt",
            "_row_id": r3,
            "_merged_row_ids": [r1, r3],
        },
    ]
    agent.context_compressor.compress.return_value = compacted_output

    original = [
        {"role": "user", "content": "early prompt", "_row_id": r1},
        {"role": "assistant", "content": "early reply", "_row_id": r2},
        {"role": "user", "content": "tail prompt", "_row_id": r3, "_merged_row_ids": [r1, r3]},
    ]
    result_msgs, _ = compress_context(agent, original, "sys", approx_tokens=100_000)

    active_rows = db.get_messages(sid)
    active_ids = [r["id"] for r in active_rows]
    assert len(active_ids) == len(result_msgs) == 3
    assert [m["_row_id"] for m in result_msgs] == active_ids
    assert all(m["_row_id"] > r3 for m in result_msgs)
    assert all("_merged_row_ids" not in m for m in result_msgs)


def test_compress_context_rotation_refreshes_row_ids_and_clears_merged_ids(
    db: SessionDB,
):
    sid = "s-rot-parent"
    db.create_session(sid, source="tui")
    r1 = db.append_message(sid, "user", "early prompt")
    r2 = db.append_message(sid, "assistant", "early reply")
    r3 = db.append_message(sid, "user", "tail prompt")

    agent = _make_compression_agent(db, sid, in_place=False)
    compacted_output = [
        {
            "role": "user",
            "content": f"{SUMMARY_PREFIX}\nSummary of parent",
            "_compressed_summary": True,
        },
        {"role": "assistant", "content": "Noted."},
        {
            "role": "user",
            "content": "tail prompt",
            "_row_id": r3,
            "_merged_row_ids": [r1, r3],
        },
    ]
    agent.context_compressor.compress.return_value = compacted_output

    original = [
        {"role": "user", "content": "early prompt", "_row_id": r1},
        {"role": "assistant", "content": "early reply", "_row_id": r2},
        {"role": "user", "content": "tail prompt", "_row_id": r3, "_merged_row_ids": [r1, r3]},
    ]
    result_msgs, _ = compress_context(agent, original, "sys", approx_tokens=100_000)

    assert agent.session_id != sid
    child_rows = db.get_messages(agent.session_id)
    child_ids = [r["id"] for r in child_rows]
    assert len(child_ids) == len(result_msgs) == 3
    assert [m["_row_id"] for m in result_msgs] == child_ids
    assert all(m["_row_id"] > r3 for m in result_msgs)
    assert all("_merged_row_ids" not in m for m in result_msgs)


def test_proactive_prune_refreshes_row_ids_and_clears_merged_ids(db: SessionDB):
    sid = "s-prune-refresh"
    db.create_session(sid, source="tui")
    big_tool_out = "x" * 20_000
    r_u1 = db.append_message(sid, "user", "first")
    r_a1 = db.append_message(
        sid,
        "assistant",
        "",
        tool_calls=[
            {"id": "c1", "type": "function", "function": {"name": "terminal", "arguments": "{}"}}
        ],
    )
    r_t1 = db.append_message(sid, "tool", big_tool_out, tool_call_id="c1", tool_name="terminal")
    r_u2 = db.append_message(sid, "user", "follow up")
    r_a2 = db.append_message(sid, "assistant", "done")

    messages = [
        {"role": "user", "content": "first", "_row_id": r_u1, "_merged_row_ids": [r_u1]},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "terminal", "arguments": "{}"}}
            ],
            "_row_id": r_a1,
        },
        {
            "role": "tool",
            "tool_call_id": "c1",
            "name": "terminal",
            "content": big_tool_out,
            "_row_id": r_t1,
        },
        {"role": "user", "content": "follow up", "_row_id": r_u2, "_merged_row_ids": [999, r_u2]},
        {"role": "assistant", "content": "done", "_row_id": r_a2},
    ]

    compressor = ContextCompressor(
        model="test/model",
        config_context_length=100_000,
        protect_first_n=1,
        protect_last_n=2,
        proactive_prune_tokens=100,
        proactive_prune_min_reclaim_tokens=100,
        proactive_prune_min_result_chars=200,
        quiet_mode=True,
    )
    compressor._session_db = db
    compressor._session_id = sid
    compressor._proactive_prune_rearm_tokens = 100

    pruned_msgs, pruned_count = compressor.prune_tool_results_only(
        messages, current_tokens=50_000
    )
    assert pruned_count >= 1
    assert pruned_msgs is not messages

    active_ids = [r["id"] for r in db.get_messages(sid)]
    assert len(active_ids) == len(pruned_msgs)
    assert [m["_row_id"] for m in pruned_msgs] == active_ids
    assert all(m["_row_id"] > r_a2 for m in pruned_msgs)
    assert all("_merged_row_ids" not in m for m in pruned_msgs)
    # Old pre-prune row_id is now compacted and rejected; fresh row_id rewinds cleanly.
    with pytest.raises(ValueError, match=f"cannot rewind to compacted message {r_u2}"):
        db.rewind_to_message(sid, r_u2)
    rewound = db.rewind_to_message(sid, pruned_msgs[-2]["_row_id"])
    assert rewound["rewound_count"] == 2


def test_micro_compact_db_sync_refreshes_row_ids_and_clears_merged_ids(db: SessionDB):
    sid = "s-micro-refresh"
    db.create_session(sid, source="tui")
    old_u = db.append_message(sid, "user", "old msg")
    old_a = db.append_message(sid, "assistant", "old reply")

    compressor = ContextCompressor(
        model="test/model",
        config_context_length=100_000,
        quiet_mode=True,
    )
    compressor._session_db = db
    compressor._session_id = sid

    compacted_messages = [
        {"role": "user", "content": "first", "_row_id": old_u, "_merged_row_ids": [old_u]},
        {"role": "assistant", "content": "[micro summary]", "_compressed_summary": True},
        {"role": "user", "content": "latest", "_row_id": old_a, "_merged_row_ids": [old_u, old_a]},
    ]
    compressor._sync_micro_compact_to_db(compacted_messages)

    active_ids = [r["id"] for r in db.get_messages(sid)]
    assert len(active_ids) == 3
    assert [m["_row_id"] for m in compacted_messages] == active_ids
    assert all(m["_row_id"] > old_a for m in compacted_messages)
    assert all("_merged_row_ids" not in m for m in compacted_messages)


def test_micro_compact_sync_tolerates_duck_typed_db_without_row_ids_out():
    calls = []

    class _LegacyStubDB:
        def archive_and_compact(self, session_id, compacted_messages):
            calls.append((session_id, len(compacted_messages)))
            return len(compacted_messages)

    compressor = ContextCompressor(
        model="test/model",
        config_context_length=100_000,
        quiet_mode=True,
    )
    compressor._session_db = _LegacyStubDB()
    compressor._session_id = "stub-s"

    msgs = [{"role": "user", "content": "hi"}]
    compressor._sync_micro_compact_to_db(msgs)
    assert calls == [("stub-s", 1)]
    assert msgs[0]["_db_persisted"] is True


# ---------------------------------------------------------------------------
# 3. SessionDB.rewind_to_message guards against compacted / inactive row_ids
# ---------------------------------------------------------------------------


def test_rewind_to_message_rejects_compacted_row_without_wiping_active_transcript(
    db: SessionDB,
):
    """Stale pre-compaction row_id MUST raise ValueError and NEVER wipe post-compaction rows."""
    sid = "s-compacted-guard"
    db.create_session(sid, source="tui")
    old_u1 = db.append_message(sid, "user", "pre-compaction turn 1")
    db.append_message(sid, "assistant", "pre-compaction reply 1")
    old_u2 = db.append_message(sid, "user", "pre-compaction turn 2")
    db.append_message(sid, "assistant", "pre-compaction reply 2")

    post_ids: list[int] = []
    db.archive_and_compact(
        sid,
        [
            {"role": "user", "content": f"{SUMMARY_PREFIX}\nCompacted summary"},
            {"role": "assistant", "content": "Ack."},
            {"role": "user", "content": "post-compaction user turn"},
            {"role": "assistant", "content": "post-compaction reply"},
        ],
        row_ids_out=post_ids,
    )
    assert len(post_ids) == 4

    # Both default require_active=True and explicit require_active=False must reject compacted=1!
    for req_active in (True, False):
        with pytest.raises(ValueError, match=f"cannot rewind to compacted message {old_u2}"):
            db.rewind_to_message(sid, old_u2, require_active=req_active)

    # Every single active post-compaction row MUST still be active!
    still_active = db.get_messages(sid)
    assert [r["id"] for r in still_active] == post_ids
    sess = db.get_session(sid)
    assert sess["message_count"] == 4
    assert int(sess.get("rewind_count") or 0) == 0

    # Rewinding to the FRESH post-compaction active user row succeeds cleanly.
    res = db.rewind_to_message(sid, post_ids[2])
    assert res["rewound_count"] == 2
    assert [r["id"] for r in db.get_messages(sid)] == post_ids[:2]
    # Pre-compaction archived rows remain intact (active=0, compacted=1).
    with db._read_ctx() as conn:
        comp_row = conn.execute(
            "SELECT active, compacted FROM messages WHERE id = ?", (old_u1,)
        ).fetchone()
    assert comp_row["active"] == 0 and comp_row["compacted"] == 1


def test_rewind_to_message_rejects_inactive_row_by_default_without_wiping_later_turns(
    db: SessionDB,
):
    sid = "s-inactive-guard"
    db.create_session(sid, source="tui")
    u1 = db.append_message(sid, "user", "turn 1")
    a1 = db.append_message(sid, "assistant", "reply 1")
    u2 = db.append_message(sid, "user", "turn 2 (to rewind)")
    db.append_message(sid, "assistant", "reply 2")

    # First rewind on active u2 succeeds.
    first = db.rewind_to_message(sid, u2)
    assert first["rewound_count"] == 2
    assert [r["id"] for r in db.get_messages(sid)] == [u1, a1]

    # User sends a brand-new turn 2' after the rewind.
    u2_new = db.append_message(sid, "user", "replacement turn 2")
    a2_new = db.append_message(sid, "assistant", "replacement reply 2")

    # Re-sending stale rewound row_id u2 (active=0, compacted=0) with default
    # require_active=True MUST fail instead of wiping u2_new / a2_new!
    with pytest.raises(ValueError, match=f"cannot rewind to inactive message {u2}"):
        db.rewind_to_message(sid, u2)

    assert [r["id"] for r in db.get_messages(sid)] == [u1, a1, u2_new, a2_new]
    assert db.get_session(sid)["rewind_count"] == 1

    # Explicit require_active=False remains available for non-compacted inactive rows.
    res_relaxed = db.rewind_to_message(sid, u2, require_active=False)
    assert res_relaxed["rewound_count"] == 2
    assert [r["id"] for r in db.get_messages(sid)] == [u1, a1]
    assert db.get_session(sid)["rewind_count"] == 2


# ---------------------------------------------------------------------------
# 4. SessionDB.list_recent_user_messages alignment
# ---------------------------------------------------------------------------


def test_list_recent_user_messages_includes_skill_invocation_and_excludes_synthetic(
    db: SessionDB, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    skills_dir = tmp_path / "skills"
    skill_dir = skills_dir / "work"
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: work\ndescription: Worktree helper\n---\n\n# work\n\nBody text.\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(skills_tool, "SKILLS_DIR", skills_dir)
    monkeypatch.setattr(skill_commands, "_skill_commands", {})
    monkeypatch.setattr(skill_commands, "_skill_commands_platform", None)
    skill_commands.scan_skill_commands()

    sid = "s-recent-users"
    db.create_session(sid, source="tui")

    r_compaction = db.append_message(
        sid,
        "user",
        f"{SUMMARY_PREFIX}\nEarlier turns summarized here.",
    )
    r_double_dash_compaction = db.append_message(
        sid,
        "user",
        "[CONTEXT COMPACTION -- REFERENCE ONLY] Double-dash handoff summary.",
    )
    r_prior_context_compaction = db.append_message(
        sid,
        "user",
        "[PRIOR CONTEXT — for reference only; not a new message]\nOld tail\n"
        "[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\nSummary.",
    )
    r_legacy_compaction = db.append_message(
        sid,
        "user",
        "  [CONTEXT SUMMARY]: legacy compacted handoff",
    )
    r_real1 = db.append_message(sid, "user", "first real user turn")
    db.append_message(sid, "assistant", "reply 1")
    r_switch = db.append_message(
        sid,
        "user",
        "[System: The active model for this chat has changed to step-5.]",
        display_kind="model_switch",
    )
    skill_body = skill_commands.build_skill_invocation_message(
        "/work", user_instruction="ship the fix"
    )
    r_skill = db.append_message(
        sid,
        "user",
        skill_body,
        display_kind="skill_invocation",
    )
    db.append_message(sid, "assistant", "reply 2")
    r_bg = db.append_message(
        sid,
        "user",
        "[IMPORTANT: Background process proc_123 completed normally with exit code 0]",
    )
    r_bg_ws = db.append_message(
        sid,
        "user",
        "\n[IMPORTANT: Background process proc_456 matched watch pattern 'READY']",
    )
    r_hidden = db.append_message(
        sid,
        "user",
        "hidden scaffolding",
        display_kind="hidden",
    )
    r_real2 = db.append_message(sid, "user", "second real user turn", display_kind="")

    # Trailing synthetic rows must NOT crowd out real turns under a small LIMIT.
    db.append_message(
        sid,
        "user",
        "[IMPORTANT: Background process proc_789 finished]",
    )
    db.append_message(
        sid,
        "user",
        f"{SUMMARY_PREFIX}\nTrailing compaction summary",
    )

    recents = db.list_recent_user_messages(sid, limit=10)
    ids = [entry["id"] for entry in recents]
    assert ids == [r_real2, r_skill, r_real1]
    assert recents[0]["preview"] == "second real user turn"
    assert recents[1]["preview"] == "/work — ship the fix"
    assert recents[2]["preview"] == "first real user turn"

    # Excluded synthetic rows must never appear.
    excluded = {
        r_compaction,
        r_double_dash_compaction,
        r_prior_context_compaction,
        r_legacy_compaction,
        r_switch,
        r_bg,
        r_bg_ws,
        r_hidden,
    }
    assert excluded.isdisjoint(ids)

    # Small limit still returns real turns even when newest rows are synthetic.
    top_two = db.list_recent_user_messages(sid, limit=2)
    assert [entry["id"] for entry in top_two] == [r_real2, r_skill]
