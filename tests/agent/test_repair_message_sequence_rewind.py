"""Regression tests for repair_message_sequence Pass 2 rewind metadata preservation.

Covers:
- Preserving all absorbed ``_row_id`` values in order on ``_merged_row_ids`` when
  consecutive ``role == "user"`` messages merge (text and multimodal).
- Promoting ``display_kind`` and setting ``_has_real_user_turn = True`` when a
  synthetic bookkeeping marker (``model_switch``, ``auto_continue``,
  ``personality``, ``async_delegation_complete``, ``hidden``, or standalone
  ``[System: ...]``) merges with a real user turn (including ``skill_invocation``).
- Keeping input dicts unmutated and leaving plain non-synthetic merges free of
  spurious metadata keys.
- End-to-end restore via ``SessionDB.get_messages_as_conversation(repair_alternation=True, include_row_ids=True)``.
"""

from __future__ import annotations

import copy
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent.agent_runtime_helpers import (
    repair_message_sequence,
    repair_message_sequence_with_cursor,
)
from hermes_state import SessionDB


def test_model_switch_plus_user_plus_turn_error_plus_retry_preserves_ids_and_clears_kind():
    """Exact live-failure repro (#190): model_switch + user1 + turn_error + user2."""
    m_switch = {
        "role": "user",
        "content": (
            "[System: The active model for this chat has changed to step-5 via provider stepfun. "
            "From this point forward, use this runtime metadata when answering questions about "
            "what model/provider is active.]"
        ),
        "display_kind": "model_switch",
        "_row_id": 229616,
    }
    m_user1 = {
        "role": "user",
        "content": "看看目前的情况 你测试一下都能挂几分钟",
        "_row_id": 229617,
    }
    m_err = {
        "role": "assistant",
        "content": "HTTP 451 censorship_blocked",
        "display_kind": "turn_error",
        "_row_id": 229618,
    }
    m_user2 = {
        "role": "user",
        "content": "看看目前的情况 你测试一下都能挂几分钟",
        "_row_id": 229619,
    }
    orig_snapshots = [copy.deepcopy(m) for m in (m_switch, m_user1, m_err, m_user2)]

    messages = [m_switch, m_user1, m_err, m_user2]
    repairs = repair_message_sequence(None, messages)

    assert repairs == 3  # 1 dropped turn_error + 2 user merges
    assert len(messages) == 1
    merged = messages[0]
    assert merged["_row_id"] == 229616
    assert merged["_merged_row_ids"] == [229616, 229617, 229619]
    assert "display_kind" not in merged
    assert merged["_has_real_user_turn"] is True
    assert "看看目前的情况 你测试一下都能挂几分钟" in merged["content"]

    # Input dicts must never be mutated in place.
    for original, snap in zip((m_switch, m_user1, m_err, m_user2), orig_snapshots):
        assert original == snap


def test_model_switch_plus_skill_invocation_promotes_skill_display_kind_and_metadata():
    m_switch = {
        "role": "user",
        "content": "[System: The active model for this chat has changed to claude.]",
        "display_kind": "model_switch",
        "display_metadata": {"model": "claude"},
        "_row_id": 10,
    }
    m_skill = {
        "role": "user",
        "content": '[IMPORTANT: The user has invoked the "work" skill]',
        "display_kind": "skill_invocation",
        "display_metadata": {"skill": "work"},
        "_row_id": 11,
    }
    messages = [m_switch, m_skill]
    repairs = repair_message_sequence(None, messages)

    assert repairs == 1
    assert len(messages) == 1
    merged = messages[0]
    assert merged["display_kind"] == "skill_invocation"
    assert merged["display_metadata"] == {"skill": "work"}
    assert merged["_has_real_user_turn"] is True
    assert merged["_row_id"] == 10
    assert merged["_merged_row_ids"] == [10, 11]
    assert m_switch["display_kind"] == "model_switch"
    assert m_switch["display_metadata"] == {"model": "claude"}


@pytest.mark.parametrize(
    "synthetic_kind,synthetic_text",
    [
        ("model_switch", "[System: The active model for this chat has changed to gpt-5.]"),
        ("auto_continue", "[System note: Your previous turn was interrupted mid-run.]"),
        ("personality", "[System: The user has changed the assistant's personality.]"),
        ("async_delegation_complete", "[Delegation task completed]"),
        ("hidden", "internal hidden note"),
        (None, "[System: The user has cleared the personality overlay.]"),
    ],
)
def test_all_synthetic_bookkeeping_markers_promote_to_real_user_turn(
    synthetic_kind, synthetic_text
):
    marker = {"role": "user", "content": synthetic_text, "_row_id": 50}
    if synthetic_kind is not None:
        marker["display_kind"] = synthetic_kind
    real = {"role": "user", "content": "actual user prompt", "_row_id": 51}

    messages = [marker, real]
    repairs = repair_message_sequence(None, messages)

    assert repairs == 1
    assert len(messages) == 1
    merged = messages[0]
    assert "display_kind" not in merged
    assert merged["_has_real_user_turn"] is True
    assert merged["_row_id"] == 50
    assert merged["_merged_row_ids"] == [50, 51]


def test_consecutive_synthetic_markers_stay_synthetic_until_real_user_arrives():
    m1 = {
        "role": "user",
        "content": "[System: The active model for this chat has changed to step-5.]",
        "display_kind": "model_switch",
        "_row_id": 1,
    }
    m2 = {
        "role": "user",
        "content": "[System: The user has cleared the personality overlay.]",
        "display_kind": "hidden",
        "_row_id": 2,
    }
    only_synth = [m1, m2]
    assert repair_message_sequence(None, only_synth) == 1
    assert len(only_synth) == 1
    assert only_synth[0]["display_kind"] == "model_switch"
    assert not only_synth[0].get("_has_real_user_turn")
    assert only_synth[0]["_merged_row_ids"] == [1, 2]

    # Now append a real user turn and repair again (including standalone [System:] chain).
    m3 = {"role": "user", "content": "run tests now", "_row_id": 3}
    combined = [only_synth[0], m3]
    assert repair_message_sequence(None, combined) == 1
    assert len(combined) == 1
    assert "display_kind" not in combined[0]
    assert combined[0]["_has_real_user_turn"] is True
    assert combined[0]["_merged_row_ids"] == [1, 2, 3]
    # Earlier merged dict's _merged_row_ids list must not have been mutated in place.
    assert only_synth[0]["_merged_row_ids"] == [1, 2]


def test_real_user_followed_by_synthetic_marker_stays_real():
    real = {"role": "user", "content": "check deployment", "_row_id": 20}
    marker = {
        "role": "user",
        "content": "[System: The active model for this chat has changed to gpt-5.]",
        "display_kind": "model_switch",
        "_row_id": 21,
    }
    messages = [real, marker]
    assert repair_message_sequence(None, messages) == 1
    merged = messages[0]
    assert "display_kind" not in merged
    assert merged["_has_real_user_turn"] is True
    assert merged["_row_id"] == 20
    assert merged["_merged_row_ids"] == [20, 21]


def test_multimodal_user_turn_after_model_switch_promotes_and_preserves_row_ids():
    image_part = {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAA"}}
    m_switch = {
        "role": "user",
        "content": "[System: The active model for this chat has changed to vision-model.]",
        "display_kind": "model_switch",
        "_row_id": 300,
    }
    m_mm = {
        "role": "user",
        "content": [image_part, {"type": "text", "text": "describe this"}],
        "_row_id": 301,
    }
    m_retry = {
        "role": "user",
        "content": "please answer concisely",
        "_row_id": 302,
    }
    switch_snap = copy.deepcopy(m_switch)
    mm_snap = copy.deepcopy(m_mm)

    messages = [m_switch, m_mm, m_retry]
    repairs = repair_message_sequence(None, messages)

    assert repairs == 2
    assert len(messages) == 1
    merged = messages[0]
    assert isinstance(merged["content"], list)
    assert image_part in merged["content"]
    assert "display_kind" not in merged
    assert merged["_has_real_user_turn"] is True
    assert merged["_row_id"] == 300
    assert merged["_merged_row_ids"] == [300, 301, 302]
    assert m_switch == switch_snap
    assert m_mm == mm_snap


def test_merged_row_ids_deduplicates_in_order_and_cursor_stays_consistent():
    u1 = {
        "role": "user",
        "content": "first",
        "_row_id": 100,
        "_merged_row_ids": [99, 100, 101],
    }
    u2 = {
        "role": "user",
        "content": "second",
        "_row_id": 101,
        "_merged_row_ids": [101, 102],
    }
    asst = {"role": "assistant", "content": "ok"}
    working = [u1, u2, asst]
    fake_agent = SimpleNamespace(_last_flushed_db_idx=2)

    repairs = repair_message_sequence_with_cursor(fake_agent, working)
    assert repairs == 1
    assert len(working) == 2
    assert working[0]["_merged_row_ids"] == [100, 99, 101, 102]
    assert u1["_merged_row_ids"] == [99, 100, 101]
    assert fake_agent._last_flushed_db_idx == 1
    assert working[1] is asst


def test_session_db_restore_with_repair_alternation_preserves_merged_row_ids(
    tmp_path: Path,
):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("s-merge", source="tui")
        r_switch = db.append_message(
            "s-merge",
            "user",
            "[System: The active model for this chat has changed to step-5.]",
            display_kind="model_switch",
        )
        r_u1 = db.append_message("s-merge", "user", "看看目前的情况")
        db.append_message(
            "s-merge",
            "assistant",
            "HTTP 451 error",
            display_kind="turn_error",
        )
        r_u2 = db.append_message("s-merge", "user", "看看目前的情况")
        r_asst = db.append_message("s-merge", "assistant", "好的")

        history = db.get_messages_as_conversation(
            "s-merge", repair_alternation=True, include_row_ids=True
        )
        assert len(history) == 2
        assert history[0]["role"] == "user"
        assert history[0]["_row_id"] == r_switch
        assert history[0]["_merged_row_ids"] == [r_switch, r_u1, r_u2]
        assert "display_kind" not in history[0]
        assert history[0]["_has_real_user_turn"] is True
        assert history[1]["_row_id"] == r_asst
    finally:
        db.close()
