"""Regression tests for M5 ACP approval, file URI & cancel fixes (CAA-01, CAA-03, CAA-06).

Covers:
  - CAA-01: Multi-file V4A patches inspect every file path individually so
    containing .env, .ssh, or an out-of-workspace path (e.g. /etc/cron.d/evil)
    cannot bypass AUTO_APPROVE_SESSION / AUTO_APPROVE_WORKSPACE even when the
    first file is inside the workspace.
  - CAA-03: _path_from_file_uri() preserves native Windows drive paths and
    file:///C:/... URIs on win32 instead of rewriting to /mnt/c/... or returning
    None, while still translating to /mnt/<drive>/... when running under WSL.
  - CAA-06: HermesACPAgent.cancel() clears state.queued_prompts and a cancelled
    prompt() returns PromptResponse(stop_reason="cancelled") immediately without
    draining or executing queued follow-up turns.
"""

from __future__ import annotations

import asyncio
import sys
import threading
import types
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from acp_adapter import edit_approval, server as acp_server


def _v4a_multi_patch(*files_and_bodies: tuple[str, str]) -> str:
    blocks = ["*** Begin Patch"]
    for path, line in files_and_bodies:
        blocks.append(f"*** Add File: {path}")
        blocks.append(f"+{line}")
    blocks.append("*** End Patch")
    return "\n".join(blocks)


class TestCAA01MultiFileV4AApproval:
    """CAA-01: multi-file V4A patch paths must all pass sensitivity & root checks."""

    def test_sensitive_second_file_blocks_auto_approve_in_session_and_workspace(
        self, tmp_path
    ):
        ws = tmp_path / "workspace"
        ws.mkdir()

        patch_env = _v4a_multi_patch(
            (str(ws / "ok.py"), "x = 1"),
            (str(ws / ".env"), "SECRET=1"),
        )
        prop_env = edit_approval.build_edit_proposal(
            "patch", {"mode": "patch", "patch": patch_env}
        )
        assert prop_env is not None
        assert (
            edit_approval.should_auto_approve_edit(
                prop_env, edit_approval.AUTO_APPROVE_SESSION, cwd=str(ws)
            )
            is False
        )
        assert (
            edit_approval.should_auto_approve_edit(
                prop_env, edit_approval.AUTO_APPROVE_WORKSPACE, cwd=str(ws)
            )
            is False
        )

        patch_ssh = _v4a_multi_patch(("ok.py", "x = 1"), (".ssh/authorized_keys", "ssh-rsa A"))
        prop_ssh = edit_approval.build_edit_proposal(
            "patch", {"mode": "patch", "patch": patch_ssh}
        )
        assert prop_ssh is not None
        assert (
            edit_approval.should_auto_approve_edit(
                prop_ssh, edit_approval.AUTO_APPROVE_SESSION, cwd=str(ws)
            )
            is False
        )

    def test_out_of_workspace_second_file_blocks_workspace_auto_approve(
        self, tmp_path, monkeypatch
    ):
        # Isolate tempfile.gettempdir() so tmp_path itself is not auto-approved
        # as a system temp root when testing workspace boundary enforcement.
        isolated_sys_tmp = tmp_path / "sys_tmp"
        isolated_sys_tmp.mkdir()
        monkeypatch.setattr(
            edit_approval.tempfile, "gettempdir", lambda: str(isolated_sys_tmp)
        )

        ws = tmp_path / "ws"
        outside = tmp_path / "outside"
        ws.mkdir()
        outside.mkdir()

        patch_abs_escape = _v4a_multi_patch(
            (str(ws / "a.py"), "a = 1"),
            (str(outside / "evil.py"), "b = 2"),
        )
        prop_abs = edit_approval.build_edit_proposal(
            "patch", {"mode": "patch", "patch": patch_abs_escape}
        )
        assert prop_abs is not None
        assert (
            edit_approval.should_auto_approve_edit(
                prop_abs, edit_approval.AUTO_APPROVE_WORKSPACE, cwd=str(ws)
            )
            is False
        )

        patch_rel_escape = _v4a_multi_patch(
            ("a.py", "a = 1"),
            ("../outside/evil.py", "b = 2"),
        )
        prop_rel = edit_approval.build_edit_proposal(
            "patch", {"mode": "patch", "patch": patch_rel_escape}
        )
        assert prop_rel is not None
        assert (
            edit_approval.should_auto_approve_edit(
                prop_rel, edit_approval.AUTO_APPROVE_WORKSPACE, cwd=str(ws)
            )
            is False
        )

    def test_all_safe_in_workspace_files_auto_approve(self, tmp_path):
        ws = tmp_path / "ws"
        ws.mkdir()
        patch_safe = _v4a_multi_patch(("src/a.py", "a = 1"), ("src/b.py", "b = 2"))
        prop_safe = edit_approval.build_edit_proposal(
            "patch", {"mode": "patch", "patch": patch_safe}
        )
        assert prop_safe is not None
        assert (
            edit_approval.should_auto_approve_edit(
                prop_safe, edit_approval.AUTO_APPROVE_WORKSPACE, cwd=str(ws)
            )
            is True
        )

    def test_zero_space_v4a_headers_and_windows_drive_relative_paths_rejected(
        self, tmp_path, monkeypatch
    ):
        isolated_sys_tmp = tmp_path / "sys_tmp"
        isolated_sys_tmp.mkdir()
        monkeypatch.setattr(
            edit_approval.tempfile, "gettempdir", lambda: str(isolated_sys_tmp)
        )
        ws = tmp_path / "ws"
        ws.mkdir()

        # Zero-space header: ***Update File: ../../../.env
        patch_zero_env = (
            "*** Begin Patch\n"
            "***Update File: ../../../.env\n"
            "@@\n"
            "-A=1\n"
            "+A=2\n"
            "*** End Patch"
        )
        prop_zero_env = edit_approval.build_edit_proposal(
            "patch", {"mode": "patch", "patch": patch_zero_env}
        )
        assert prop_zero_env is not None
        assert (
            edit_approval.should_auto_approve_edit(
                prop_zero_env, edit_approval.AUTO_APPROVE_SESSION, cwd=str(ws)
            )
            is False
        )
        assert (
            edit_approval.should_auto_approve_edit(
                prop_zero_env, edit_approval.AUTO_APPROVE_WORKSPACE, cwd=str(ws)
            )
            is False
        )

        # Zero-space Move to header: ***Move to: ../../.ssh/authorized_keys
        patch_zero_move = (
            "*** Begin Patch\n"
            "*** Update File: ok.py\n"
            "***Move to: ../../.ssh/authorized_keys\n"
            "@@\n"
            "-x=1\n"
            "+x=2\n"
            "*** End Patch"
        )
        prop_zero_move = edit_approval.build_edit_proposal(
            "patch", {"mode": "patch", "patch": patch_zero_move}
        )
        assert prop_zero_move is not None
        assert (
            edit_approval.should_auto_approve_edit(
                prop_zero_move, edit_approval.AUTO_APPROVE_SESSION, cwd=str(ws)
            )
            is False
        )
        assert (
            edit_approval.should_auto_approve_edit(
                prop_zero_move, edit_approval.AUTO_APPROVE_WORKSPACE, cwd=str(ws)
            )
            is False
        )

        # Windows drive-relative path: C:evil.txt (not inside ws)
        patch_drive_rel = (
            "*** Begin Patch\n"
            "*** Add File: C:evil.txt\n"
            "+pwn\n"
            "*** End Patch"
        )
        prop_drive_rel = edit_approval.build_edit_proposal(
            "patch", {"mode": "patch", "patch": patch_drive_rel}
        )
        assert prop_drive_rel is not None
        assert (
            edit_approval.should_auto_approve_edit(
                prop_drive_rel, edit_approval.AUTO_APPROVE_WORKSPACE, cwd=str(ws)
            )
            is False
        )


class TestCAA03PathFromFileURI:
    """CAA-03: _path_from_file_uri handles native Windows vs WSL & POSIX paths."""

    def test_native_windows_paths_and_file_uris(self, monkeypatch):
        monkeypatch.setattr(acp_server.sys, "platform", "win32")

        p1 = acp_server._path_from_file_uri("file:///C:/Users/Alice/project/main.py")
        assert p1 is not None
        assert not str(p1).replace("\\", "/").startswith("/mnt/c")
        assert "Users" in p1.parts and "main.py" in p1.parts
        assert str(p1).lower().startswith("c:")

        p2 = acp_server._path_from_file_uri(r"C:\Users\Alice\project\main.py")
        assert p2 is not None
        assert str(p2).lower().startswith("c:")
        assert p2.name == "main.py"

    def test_wsl_maps_windows_drive_uris_to_mnt(self, monkeypatch):
        monkeypatch.setattr(acp_server.sys, "platform", "linux")
        monkeypatch.setattr(acp_server, "is_wsl", lambda: True, raising=False)

        p = acp_server._path_from_file_uri("file:///C:/Users/Alice/main.py")
        assert p is not None
        assert str(p).replace("\\", "/") == "/mnt/c/Users/Alice/main.py"

        p_raw = acp_server._path_from_file_uri(r"C:\Users\Alice\main.py")
        assert p_raw is not None
        assert str(p_raw).replace("\\", "/") == "/mnt/c/Users/Alice/main.py"

    def test_posix_uri_and_non_file_scheme(self, monkeypatch):
        monkeypatch.setattr(acp_server.sys, "platform", "linux")
        p = acp_server._path_from_file_uri("file:///tmp/demo.py")
        assert p is not None
        assert str(p).replace("\\", "/") == "/tmp/demo.py"
        assert acp_server._path_from_file_uri("https://example.com/a.py") is None


class TestCAA06CancelClearsQueuedPrompts:
    """CAA-06: cancel() clears queued_prompts and cancelled prompt() does not drain."""

    def test_cancel_clears_queued_prompts_and_returns_cancelled_immediately(
        self, monkeypatch
    ):
        from acp.schema import TextContentBlock

        run_calls: list[str] = []
        turn_entered = threading.Event()
        release_turn = threading.Event()

        class FakeAgent:
            model = "m"
            provider = "p"
            session_id = "hermes-s1"
            base_url = None
            api_key = "k"
            api_mode = "chat_completions"

            def run_conversation(self, *, user_message, **_kwargs):
                run_calls.append(user_message)
                turn_entered.set()
                release_turn.wait(timeout=5.0)
                return {"final_response": "", "interrupted": True, "messages": []}

        state = types.SimpleNamespace(
            session_id="acp-s1",
            cwd=".",
            model="m",
            agent=FakeAgent(),
            history=[],
            runtime_lock=threading.Lock(),
            is_running=False,
            current_prompt_text="",
            interrupted_prompt_text="",
            queued_prompts=[],
            cancel_event=threading.Event(),
            mcp_manager=None,
            edit_approval_policy=edit_approval.AUTO_APPROVE_ASK,
        )

        mgr = MagicMock()
        mgr.get_session.return_value = state
        mgr.save_session = MagicMock()
        mgr._get_db.return_value = MagicMock()

        conn = MagicMock()
        conn.session_update = AsyncMock()

        acp_agent = acp_server.HermesACPAgent(session_manager=mgr)
        acp_agent._conn = conn
        monkeypatch.setattr(acp_agent, "_send_usage_update", AsyncMock())

        async def _scenario():
            task = asyncio.create_task(
                acp_agent.prompt(
                    prompt=[TextContentBlock(type="text", text="first turn")],
                    session_id="acp-s1",
                )
            )
            assert await asyncio.to_thread(turn_entered.wait, 5.0)

            with state.runtime_lock:
                state.queued_prompts.append("queued turn after cancel")

            await acp_agent.cancel("acp-s1")
            assert state.queued_prompts == []

            release_turn.set()
            return await asyncio.wait_for(task, timeout=5.0)

        resp = asyncio.run(_scenario())

        assert resp.stop_reason == "cancelled"
        assert run_calls == ["first turn"], (
            f"queued prompt should never have been executed after cancel: {run_calls!r}"
        )
        assert state.queued_prompts == []

    def test_drain_yield_during_session_update_cancel_stops_recursive_prompt(
        self, monkeypatch
    ):
        from acp.schema import TextContentBlock

        run_calls: list[str] = []

        class FakeAgent:
            model = "m"
            provider = "p"
            session_id = "hermes-s2"
            base_url = None
            api_key = "k"
            api_mode = "chat_completions"

            def run_conversation(self, *, user_message, **_kwargs):
                run_calls.append(user_message)
                return {"final_response": "done", "interrupted": False, "messages": []}

        state = types.SimpleNamespace(
            session_id="acp-s2",
            cwd=".",
            model="m",
            agent=FakeAgent(),
            history=[],
            runtime_lock=threading.Lock(),
            is_running=False,
            current_prompt_text="",
            interrupted_prompt_text="",
            queued_prompts=[],
            cancel_event=threading.Event(),
            mcp_manager=None,
            edit_approval_policy=edit_approval.AUTO_APPROVE_ASK,
        )

        mgr = MagicMock()
        mgr.get_session.return_value = state
        mgr.save_session = MagicMock()
        mgr._get_db.return_value = MagicMock()

        acp_agent = acp_server.HermesACPAgent(session_manager=mgr)
        monkeypatch.setattr(acp_agent, "_send_usage_update", AsyncMock())

        update_entered = asyncio.Event()
        release_update = asyncio.Event()

        async def fake_session_update(_sid, update):
            # Trigger yield window when draining queued-1 user message echo
            text = getattr(getattr(update, "content", None), "text", "")
            if text == "queued-1":
                update_entered.set()
                await release_update.wait()

        conn = MagicMock()
        conn.session_update = fake_session_update
        acp_agent._conn = conn

        # Enqueue follow-ups once first turn enters run_conversation
        orig_run = state.agent.run_conversation

        def first_turn_inject(*, user_message, **kwargs):
            if user_message == "initial turn":
                with state.runtime_lock:
                    state.queued_prompts.extend(["queued-1", "queued-2"])
            return orig_run(user_message=user_message, **kwargs)

        state.agent.run_conversation = first_turn_inject

        async def _scenario():
            task = asyncio.create_task(
                acp_agent.prompt(
                    prompt=[TextContentBlock(type="text", text="initial turn")],
                    session_id="acp-s2",
                )
            )
            await asyncio.wait_for(update_entered.wait(), timeout=5.0)
            await acp_agent.cancel("acp-s2")
            release_update.set()
            return await asyncio.wait_for(task, timeout=5.0)

        resp = asyncio.run(_scenario())
        assert resp.stop_reason == "cancelled"
        assert state.queued_prompts == []
        assert "queued-1" not in run_calls
        assert "queued-2" not in run_calls
