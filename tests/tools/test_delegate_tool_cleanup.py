"""Regression tests for M3.3 delegate_tool cleanup, interrupt abandonment, and locking.

Covers:
- T3-P0-3 (subagent side): task_id propagation + child.close() on success/error/timeout + cancelled queued futures
- T3-P0-4: DaemonThreadPoolExecutor abandonment without __exit__ hang + background capacity-rejection attachment
- T3-P2-1: No unlocked global model_tools._last_resolved_tool_names clobber + partial batch build cleanup
"""
from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import MagicMock

import pytest

import tools.delegate_tool as dt


def _make_parent():
    parent = MagicMock()
    parent._delegate_depth = 0
    parent.session_id = "parent-sess-1"
    parent._interrupt_requested = False
    parent._active_children = []
    parent._active_children_lock = threading.Lock()
    parent.tool_progress_callback = MagicMock()
    parent._delegate_spinner = None
    parent._print_fn = None
    return parent


def _stub_creds():
    return {
        "model": "test/model",
        "provider": None,
        "base_url": None,
        "api_key": None,
        "api_mode": None,
        "command": None,
        "args": None,
    }


def test_run_single_child_passes_subagent_task_id_and_closes_on_success_error_timeout(
    monkeypatch,
):
    parent = _make_parent()

    # 1. Success path
    child_ok = MagicMock()
    child_ok._subagent_id = "sa-0-ok111"
    child_ok._delegate_role = "leaf"
    child_ok.session_id = "child-sess-ok"
    child_ok.run_conversation.return_value = {
        "final_response": "done ok",
        "completed": True,
        "interrupted": False,
        "api_calls": 1,
    }
    res_ok = dt._run_single_child(0, "goal ok", child_ok, parent)
    assert res_ok["status"] == "completed"
    assert child_ok.run_conversation.call_args.kwargs["task_id"] == "sa-0-ok111"
    child_ok.close.assert_called_once()

    # 2. Exception path
    child_err = MagicMock()
    child_err._subagent_id = "sa-1-err222"
    child_err._delegate_role = "leaf"
    child_err.session_id = "child-sess-err"
    child_err.run_conversation.side_effect = RuntimeError("boom")
    res_err = dt._run_single_child(1, "goal err", child_err, parent)
    assert res_err["status"] == "error"
    assert child_err.run_conversation.call_args.kwargs["task_id"] == "sa-1-err222"
    child_err.close.assert_called_once()

    # 3. Timeout path
    release_hang = threading.Event()
    monkeypatch.setattr(dt, "_get_child_timeout", lambda: 0.05)

    child_to = MagicMock()
    child_to._subagent_id = "sa-2-to333"
    child_to._delegate_role = "leaf"
    child_to.session_id = "child-sess-to"
    child_to.get_activity_summary.return_value = {"api_call_count": 1}

    def _slow_run(user_message, task_id=None, stream_callback=None):
        release_hang.wait(timeout=5.0)
        return {"final_response": "", "completed": False, "api_calls": 1}

    child_to.run_conversation.side_effect = _slow_run
    try:
        res_to = dt._run_single_child(2, "goal timeout", child_to, parent)
    finally:
        release_hang.set()

    assert res_to["status"] == "timeout"
    assert child_to.run_conversation.call_args.kwargs["task_id"] == "sa-2-to333"
    child_to.close.assert_called_once()


def test_batch_interrupt_abandons_wedged_child_without_hanging(monkeypatch):
    parent = _make_parent()
    wedged_gate = threading.Event()
    started = threading.Event()

    def _build_child(**kwargs):
        idx = kwargs["task_index"]
        child = MagicMock()
        child._subagent_id = f"sa-{idx}-w"
        child._delegate_role = "leaf"
        child.session_id = f"child-w-{idx}"
        child.tool_progress_callback = parent.tool_progress_callback
        parent._active_children.append(child)
        return child

    def _run_child(task_index, goal, child, parent_agent=None, **kw):
        if task_index == 0:
            started.set()
            wedged_gate.wait(timeout=30.0)
        return {
            "task_index": task_index,
            "status": "completed",
            "summary": "ok",
            "api_calls": 1,
            "duration_seconds": 0.01,
        }

    monkeypatch.setattr(dt, "_build_child_agent", _build_child)
    monkeypatch.setattr(dt, "_run_single_child", _run_child)
    monkeypatch.setattr(dt, "_resolve_delegation_credentials", lambda *a, **k: _stub_creds())

    def _trigger_interrupt():
        started.wait(timeout=2.0)
        time.sleep(0.05)
        parent._interrupt_requested = True

    t = threading.Thread(target=_trigger_interrupt, daemon=True)
    t.start()

    t0 = time.monotonic()
    try:
        raw = dt.delegate_task(
            tasks=[{"goal": "wedged"}, {"goal": "other"}],
            parent_agent=parent,
        )
    finally:
        wedged_gate.set()
        t.join(timeout=2.0)

    elapsed = time.monotonic() - t0
    assert elapsed < 2.5, f"delegate_task hung for {elapsed:.2f}s despite parent interrupt"
    data = json.loads(raw)
    statuses = {r["task_index"]: r["status"] for r in data["results"]}
    assert statuses[0] == "interrupted"


def test_batch_interrupt_cleans_up_cancelled_queued_futures(monkeypatch):
    parent = _make_parent()
    task0_started = threading.Event()
    task0_gate = threading.Event()
    built_children = []

    class _SingleWorkerDaemonPool(ThreadPoolExecutor):
        def __init__(self, max_workers=None, **kwargs):
            super().__init__(max_workers=1, **kwargs)

    import tools.daemon_pool as dp

    monkeypatch.setattr(dp, "DaemonThreadPoolExecutor", _SingleWorkerDaemonPool)

    def _build_child(**kwargs):
        idx = kwargs["task_index"]
        child = MagicMock()
        child._subagent_id = f"sa-{idx}-q"
        child._delegate_role = "leaf"
        child.session_id = f"child-q-{idx}"
        child.tool_progress_callback = parent.tool_progress_callback
        parent._active_children.append(child)
        built_children.append(child)
        return child

    def _run_child(task_index, goal, child, parent_agent=None, **kw):
        if task_index == 0:
            task0_started.set()
            task0_gate.wait(timeout=30.0)
        return {
            "task_index": task_index,
            "status": "completed",
            "summary": "ok",
            "api_calls": 1,
            "duration_seconds": 0.01,
        }

    monkeypatch.setattr(dt, "_build_child_agent", _build_child)
    monkeypatch.setattr(dt, "_run_single_child", _run_child)
    monkeypatch.setattr(dt, "_resolve_delegation_credentials", lambda *a, **k: _stub_creds())

    def _interrupt_while_queued():
        task0_started.wait(timeout=2.0)
        time.sleep(0.05)
        parent._interrupt_requested = True

    t = threading.Thread(target=_interrupt_while_queued, daemon=True)
    t.start()
    try:
        raw = dt.delegate_task(
            tasks=[{"goal": "first"}, {"goal": "queued-second"}],
            parent_agent=parent,
        )
    finally:
        task0_gate.set()
        t.join(timeout=2.0)

    data = json.loads(raw)
    assert len(built_children) == 2
    queued_child = built_children[1]
    assert queued_child not in parent._active_children
    queued_child.close.assert_called_once()
    assert any(
        call.args and call.args[0] == "subagent.complete" and call.kwargs.get("status") == "interrupted"
        for call in parent.tool_progress_callback.call_args_list
    )
    assert {r["task_index"]: r["status"] for r in data["results"]}[1] == "interrupted"


def test_background_capacity_rejection_keeps_children_attached_and_interruptible(
    monkeypatch,
):
    parent = _make_parent()
    attached_during_run = []
    started = threading.Event()
    gate = threading.Event()

    def _build_child(**kwargs):
        idx = kwargs["task_index"]
        child = MagicMock()
        child._subagent_id = f"sa-{idx}-cap"
        child._delegate_role = "leaf"
        child.session_id = f"child-cap-{idx}"
        child.tool_progress_callback = parent.tool_progress_callback
        parent._active_children.append(child)
        return child

    def _run_child(task_index, goal, child, parent_agent=None, **kw):
        attached_during_run.append(child in parent._active_children)
        if task_index == 0:
            started.set()
            gate.wait(timeout=30.0)
        return {
            "task_index": task_index,
            "status": "completed",
            "summary": "ok",
            "api_calls": 1,
            "duration_seconds": 0.01,
        }

    import tools.async_delegation as ad

    monkeypatch.setattr(dt, "_build_child_agent", _build_child)
    monkeypatch.setattr(dt, "_run_single_child", _run_child)
    monkeypatch.setattr(dt, "_resolve_delegation_credentials", lambda *a, **k: _stub_creds())
    monkeypatch.setattr(
        ad,
        "dispatch_async_delegation_batch",
        lambda **kwargs: {"status": "rejected", "error": "capacity"},
    )
    monkeypatch.setattr("gateway.session_context.async_delivery_supported", lambda: True)

    def _interrupt_parent():
        started.wait(timeout=2.0)
        time.sleep(0.05)
        parent._interrupt_requested = True

    t = threading.Thread(target=_interrupt_parent, daemon=True)
    t.start()
    t0 = time.monotonic()
    try:
        raw = dt.delegate_task(
            tasks=[{"goal": "cap-0"}, {"goal": "cap-1"}],
            background=True,
            parent_agent=parent,
        )
    finally:
        gate.set()
        t.join(timeout=2.0)

    elapsed = time.monotonic() - t0
    assert elapsed < 2.5
    assert attached_during_run and all(attached_during_run)
    data = json.loads(raw)
    assert any(r["status"] == "interrupted" for r in data["results"])


def test_background_dispatch_accepted_detaches_children(monkeypatch):
    parent = _make_parent()

    def _build_child(**kwargs):
        idx = kwargs["task_index"]
        child = MagicMock()
        child._subagent_id = f"sa-{idx}-bg"
        child._delegate_role = "leaf"
        child.session_id = f"child-bg-{idx}"
        child.tool_progress_callback = parent.tool_progress_callback
        parent._active_children.append(child)
        return child

    import tools.async_delegation as ad

    monkeypatch.setattr(dt, "_build_child_agent", _build_child)
    monkeypatch.setattr(dt, "_resolve_delegation_credentials", lambda *a, **k: _stub_creds())
    monkeypatch.setattr(
        ad,
        "dispatch_async_delegation_batch",
        lambda **kwargs: {"status": "dispatched", "delegation_id": "deleg_ok"},
    )
    monkeypatch.setattr("gateway.session_context.async_delivery_supported", lambda: True)

    raw = dt.delegate_task(
        tasks=[{"goal": "bg-0"}, {"goal": "bg-1"}],
        background=True,
        parent_agent=parent,
    )
    data = json.loads(raw)
    assert data["status"] == "dispatched"
    assert data["delegation_id"] == "deleg_ok"
    assert parent._active_children == []


def test_run_single_child_does_not_clobber_last_resolved_tool_names(monkeypatch):
    import model_tools

    orig = list(model_tools._last_resolved_tool_names)
    parent = _make_parent()
    try:
        # 1. Success path
        model_tools._last_resolved_tool_names = ["parent_a"]
        child_ok = MagicMock()
        child_ok._subagent_id = "sa-0-tools"
        child_ok._delegate_role = "leaf"
        child_ok.session_id = "child-tools-ok"
        child_ok._delegate_saved_tool_names = ["parent_a"]

        def _mutate_during_run_ok(*args, **kwargs):
            model_tools._last_resolved_tool_names = ["concurrent_mcp_tool"]
            return {
                "final_response": "ok",
                "completed": True,
                "interrupted": False,
                "api_calls": 1,
            }

        child_ok.run_conversation.side_effect = _mutate_during_run_ok
        dt._run_single_child(0, "goal", child_ok, parent)
        assert model_tools._last_resolved_tool_names == ["concurrent_mcp_tool"]

        # 2. Exception path
        model_tools._last_resolved_tool_names = ["parent_a"]
        child_err = MagicMock()
        child_err._subagent_id = "sa-1-tools"
        child_err._delegate_role = "leaf"
        child_err.session_id = "child-tools-err"
        child_err._delegate_saved_tool_names = ["parent_a"]

        def _mutate_during_run_err(*args, **kwargs):
            model_tools._last_resolved_tool_names = ["concurrent_mcp_tool"]
            raise RuntimeError("boom")

        child_err.run_conversation.side_effect = _mutate_during_run_err
        dt._run_single_child(1, "goal", child_err, parent)
        assert model_tools._last_resolved_tool_names == ["concurrent_mcp_tool"]
    finally:
        model_tools._last_resolved_tool_names = orig


def test_batch_build_failure_cleans_up_partial_children(monkeypatch):
    parent = _make_parent()
    built = []

    def _build_child(**kwargs):
        idx = kwargs["task_index"]
        if idx == 2:
            raise RuntimeError("boom on child 2")
        child = MagicMock()
        child._subagent_id = f"sa-{idx}-part"
        child._delegate_role = "leaf"
        child.session_id = f"child-part-{idx}"
        child.tool_progress_callback = parent.tool_progress_callback
        parent._active_children.append(child)
        built.append(child)
        return child

    monkeypatch.setattr(dt, "_build_child_agent", _build_child)
    monkeypatch.setattr(dt, "_resolve_delegation_credentials", lambda *a, **k: _stub_creds())

    with pytest.raises(RuntimeError, match="boom on child 2"):
        dt.delegate_task(
            tasks=[{"goal": "t0"}, {"goal": "t1"}, {"goal": "t2"}],
            parent_agent=parent,
        )

    assert len(built) == 2
    assert parent._active_children == []
    built[0].close.assert_called_once()
    built[1].close.assert_called_once()
    complete_calls = [
        c
        for c in parent.tool_progress_callback.call_args_list
        if c.args and c.args[0] == "subagent.complete" and c.kwargs.get("status") == "failed"
    ]
    assert len(complete_calls) == 2
