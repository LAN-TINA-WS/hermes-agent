"""Regression tests for M1C T3-P0-3 (run_agent.py task_id tracking & close cleanup)."""

from __future__ import annotations

import threading
from types import SimpleNamespace

import pytest


def _bare_agent(session_id: str | None = "parent-sess"):
    from run_agent import AIAgent

    agent = AIAgent.__new__(AIAgent)
    agent.session_id = session_id
    agent.platform = "subagent"
    agent.model = "mock-model"
    agent.client = None
    agent._active_children_lock = threading.Lock()
    agent._active_children = set()
    agent._end_session_on_close = False
    agent._session_messages = []
    agent._parent_session_id = ""
    agent._conversation_root_id = lambda: session_id or "root"
    agent._task_ids = set()
    return agent


def _patch_run_conversation_deps(monkeypatch, calls_out: list[str]):
    import agent.relay_runtime as relay_runtime

    fake_turn = SimpleNamespace(relay_enabled=False)
    monkeypatch.setattr(relay_runtime.SESSION_COORDINATOR, "acquire_conversation", lambda **_kw: SimpleNamespace(released=False))
    monkeypatch.setattr(relay_runtime.SESSION_COORDINATOR, "begin_turn", lambda _lease, **_kw: fake_turn)
    monkeypatch.setattr(relay_runtime.SESSION_COORDINATOR, "finish_logical_calls", lambda _turn, **_kw: None)
    monkeypatch.setattr(relay_runtime.SESSION_COORDINATOR, "end_turn", lambda _turn, **_kw: None)
    monkeypatch.setattr(relay_runtime.SESSION_COORDINATOR, "release_conversation", lambda _lease, **_kw: None)
    monkeypatch.setattr(relay_runtime, "current_profile_key", lambda: "default")
    monkeypatch.setattr(
        "agent.conversation_loop.run_conversation",
        lambda _agent, _user_msg, _sys_msg, _hist, eff_tid, *_args, **_kw: (
            calls_out.append(eff_tid) or {"final_response": "ok"}
        ),
    )


def test_t3_p0_3_init_sets_task_ids_and_run_conversation_records_all(monkeypatch):
    from run_agent import AIAgent

    recorded_init_task_ids = []

    def _fake_init_agent(self, **_kw):
        recorded_init_task_ids.append(self._task_ids)

    monkeypatch.setattr("agent.agent_init.init_agent", _fake_init_agent)
    created = AIAgent(model="mock-model")
    assert isinstance(created._task_ids, set)
    assert recorded_init_task_ids == [set()]

    agent = _bare_agent("parent-sess")
    loop_task_ids: list[str] = []
    _patch_run_conversation_deps(monkeypatch, loop_task_ids)

    agent.run_conversation("hello 1", task_id="sa-0-aaaa")
    agent.run_conversation("hello 2", task_id="sa-1-bbbb")
    agent.run_conversation("hello 3", task_id=None)

    assert len(loop_task_ids) == 3
    auto_tid = loop_task_ids[2]
    assert auto_tid and auto_tid not in {"sa-0-aaaa", "sa-1-bbbb"}
    assert agent._task_ids == {"sa-0-aaaa", "sa-1-bbbb", auto_tid}

    killed = []
    vm_cleaned = []
    browser_cleaned = []
    cu_released = []

    from tools.process_registry import process_registry

    monkeypatch.setattr(process_registry, "kill_all", lambda task_id=None: killed.append(task_id))
    monkeypatch.setattr("run_agent.cleanup_vm", lambda tid: vm_cleaned.append(tid))
    monkeypatch.setattr("run_agent.cleanup_browser", lambda tid: browser_cleaned.append(tid))
    monkeypatch.setattr(
        "tools.computer_use.release_computer_use_session",
        lambda tid: cu_released.append(tid),
    )

    agent.close()

    expected = {"sa-0-aaaa", "sa-1-bbbb", auto_tid, "parent-sess"}
    assert set(killed) == expected
    assert set(vm_cleaned) == expected
    assert set(browser_cleaned) == expected
    assert set(cu_released) == expected


def test_t3_p0_3_close_isolates_exceptions_across_task_ids_and_steps(monkeypatch):
    agent = _bare_agent("parent-sess")
    agent._task_ids = {"sa-0-aaaa", "sa-1-bbbb"}

    killed = []
    vm_cleaned = []
    browser_cleaned = []
    cu_released = []

    from tools.process_registry import process_registry

    def _kill(task_id=None):
        killed.append(task_id)
        if task_id == "sa-0-aaaa":
            raise RuntimeError("kill failed")

    def _vm(tid):
        vm_cleaned.append(tid)
        if tid == "sa-0-aaaa":
            raise RuntimeError("vm failed")

    monkeypatch.setattr(process_registry, "kill_all", _kill)
    monkeypatch.setattr("run_agent.cleanup_vm", _vm)
    monkeypatch.setattr("run_agent.cleanup_browser", lambda tid: browser_cleaned.append(tid))
    monkeypatch.setattr(
        "tools.computer_use.release_computer_use_session",
        lambda tid: cu_released.append(tid),
    )

    agent.close()

    expected = {"sa-0-aaaa", "sa-1-bbbb", "parent-sess"}
    assert set(killed) == expected
    assert set(vm_cleaned) == expected
    assert set(browser_cleaned) == expected
    assert set(cu_released) == expected


def test_t3_p0_3_close_handles_bare_agent_without_task_ids_attr(monkeypatch):
    from run_agent import AIAgent
    from tools.process_registry import process_registry

    # Case 1: bare agent with session_id, missing _task_ids
    agent = AIAgent.__new__(AIAgent)
    agent.session_id = "bare-sess"
    agent.client = None
    agent._active_children_lock = threading.Lock()
    agent._active_children = set()
    agent._end_session_on_close = False
    agent._session_messages = []

    seen = {"kill": [], "vm": [], "browser": [], "cu": []}
    monkeypatch.setattr(process_registry, "kill_all", lambda task_id=None: seen["kill"].append(task_id))
    monkeypatch.setattr("run_agent.cleanup_vm", lambda tid: seen["vm"].append(tid))
    monkeypatch.setattr("run_agent.cleanup_browser", lambda tid: seen["browser"].append(tid))
    monkeypatch.setattr("tools.computer_use.release_computer_use_session", lambda tid: seen["cu"].append(tid))

    agent.close()
    assert seen == {
        "kill": ["bare-sess"],
        "vm": ["bare-sess"],
        "browser": ["bare-sess"],
        "cu": ["bare-sess"],
    }

    # Case 2: bare agent with session_id=None falls back to ""
    agent2 = AIAgent.__new__(AIAgent)
    agent2.session_id = None
    agent2.client = None
    agent2._active_children_lock = threading.Lock()
    agent2._active_children = set()
    agent2._end_session_on_close = False
    agent2._session_messages = []

    seen2 = {"kill": [], "vm": [], "browser": [], "cu": []}
    monkeypatch.setattr(process_registry, "kill_all", lambda task_id=None: seen2["kill"].append(task_id))
    monkeypatch.setattr("run_agent.cleanup_vm", lambda tid: seen2["vm"].append(tid))
    monkeypatch.setattr("run_agent.cleanup_browser", lambda tid: seen2["browser"].append(tid))
    monkeypatch.setattr("tools.computer_use.release_computer_use_session", lambda tid: seen2["cu"].append(tid))

    agent2.close()
    assert seen2 == {"kill": [""], "vm": [""], "browser": [""], "cu": [""]}


def test_t3_p0_3_delegate_child_close_cleans_child_task_id_distinct_from_session_id(monkeypatch):
    child = _bare_agent("20261122_000000_abc123")
    loop_task_ids: list[str] = []
    _patch_run_conversation_deps(monkeypatch, loop_task_ids)

    child.run_conversation("subagent goal", task_id="sa-0-deadbeef")

    from tools.process_registry import process_registry

    seen = {"kill": [], "vm": [], "browser": [], "cu": []}
    monkeypatch.setattr(process_registry, "kill_all", lambda task_id=None: seen["kill"].append(task_id))
    monkeypatch.setattr("run_agent.cleanup_vm", lambda tid: seen["vm"].append(tid))
    monkeypatch.setattr("run_agent.cleanup_browser", lambda tid: seen["browser"].append(tid))
    monkeypatch.setattr("tools.computer_use.release_computer_use_session", lambda tid: seen["cu"].append(tid))

    child.close()

    expected = {"sa-0-deadbeef", "20261122_000000_abc123"}
    assert set(seen["kill"]) == expected
    assert set(seen["vm"]) == expected
    assert set(seen["browser"]) == expected
    assert set(seen["cu"]) == expected
