"""Regression tests for M3 Kanban API fixes (KBN-01, KBN-02, KBN-03).

Covers:
  - KBN-01: delete_task and delete_archived_task cascade-delete task_attachments
    rows and clean up on-disk attachment blobs in the target board's root
    (including non-default boards); download_attachment returns 404 when the
    associated task does not exist.
  - KBN-02: /events WebSocket validates board slug and board_exists() before
    accepting, closing with 4400/4404/4004 instead of silently creating a ghost
    board directory and kanban.db on disk.
  - KBN-03: PATCH /api/plugins/kanban/tasks/{task_id} validates upfront and
    executes atomically so validation failures (HTTP 400/409) never persist
    partial assignee/priority/status updates.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from hermes_cli import kanban_db as kb


def _load_kanban_module():
    repo_root = Path(__file__).resolve().parents[2]
    plugin_file = repo_root / "plugins" / "kanban" / "dashboard" / "plugin_api.py"
    spec = importlib.util.spec_from_file_location(
        "hermes_dashboard_plugin_kanban_m3_test",
        plugin_file,
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def kanban_env(tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    home.mkdir()
    (home / "profiles").mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_KANBAN_HOME", raising=False)
    monkeypatch.delenv("HERMES_KANBAN_ATTACHMENTS_ROOT", raising=False)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    kb.init_db()
    mod = _load_kanban_module()
    app = FastAPI()
    app.include_router(mod.router, prefix="/api/plugins/kanban")
    client = TestClient(app)
    return home, mod, client


class TestKBN01AttachmentCascadeAndDownloadGuard:
    """KBN-01: task deletion cascades to task_attachments & disk blobs."""

    def test_delete_task_and_archived_task_clean_non_default_board_attachments(
        self, kanban_env
    ):
        _home, _mod, client = kanban_env
        kb.create_board("alt-board", name="Alt Board")

        conn = kb.connect(board="alt-board")
        try:
            t1 = kb.create_task(conn, title="Task one")
            t2 = kb.create_task(conn, title="Task two")
        finally:
            conn.close()

        # Upload attachments to both tasks on alt-board via REST
        up1 = client.post(
            f"/api/plugins/kanban/tasks/{t1}/attachments?board=alt-board",
            files={"file": ("doc1.txt", b"payload-one", "text/plain")},
        )
        assert up1.status_code == 200, up1.text
        att1_id = up1.json()["attachment"]["id"]
        att1_path = Path(up1.json()["attachment"]["stored_path"])
        assert att1_path.is_file()

        up2 = client.post(
            f"/api/plugins/kanban/tasks/{t2}/attachments?board=alt-board",
            files={"file": ("doc2.txt", b"payload-two", "text/plain")},
        )
        assert up2.status_code == 200, up2.text
        att2_id = up2.json()["attachment"]["id"]
        att2_path = Path(up2.json()["attachment"]["stored_path"])
        assert att2_path.is_file()

        # Confirm downloads work before deletion
        assert (
            client.get(f"/api/plugins/kanban/attachments/{att1_id}?board=alt-board").status_code
            == 200
        )

        # Delete t1 via REST DELETE /tasks/{task_id}?board=alt-board
        resp_del = client.delete(f"/api/plugins/kanban/tasks/{t1}?board=alt-board")
        assert resp_del.status_code == 200, resp_del.text
        assert not att1_path.exists()

        # DB row gone and download returns 404
        conn = kb.connect(board="alt-board")
        try:
            assert kb.list_attachments(conn, t1) == []
            assert kb.get_attachment(conn, att1_id) is None

            # Archive and delete t2 via delete_archived_task()
            assert kb.archive_task(conn, t2) is True
            assert kb.delete_archived_task(conn, t2) is True
            assert kb.list_attachments(conn, t2) == []
            assert kb.get_attachment(conn, att2_id) is None
        finally:
            conn.close()

        assert not att2_path.exists()
        assert (
            client.get(f"/api/plugins/kanban/attachments/{att1_id}?board=alt-board").status_code
            == 404
        )
        assert (
            client.get(f"/api/plugins/kanban/attachments/{att2_id}?board=alt-board").status_code
            == 404
        )

    def test_download_attachment_returns_404_for_orphaned_attachment(self, kanban_env):
        _home, _mod, client = kanban_env
        conn = kb.connect()
        try:
            tid = kb.create_task(conn, title="Orphan host")
            dest_dir = kb.task_attachments_dir(tid)
            dest_dir.mkdir(parents=True, exist_ok=True)
            blob = dest_dir / "orphan.bin"
            blob.write_bytes(b"secret")
            att_id = kb.add_attachment(
                conn,
                tid,
                filename="orphan.bin",
                stored_path=str(blob.resolve()),
                content_type="application/octet-stream",
                size=6,
            )
            # Simulate an orphaned row where the task row no longer exists
            with kb.write_txn(conn):
                conn.execute("DELETE FROM tasks WHERE id = ?", (tid,))
        finally:
            conn.close()

        resp = client.get(f"/api/plugins/kanban/attachments/{att_id}")
        assert resp.status_code == 404


class TestKBN02EventsWebsocketBoardValidation:
    """KBN-02: /events WS rejects invalid or missing boards without creating ghost DBs."""

    def test_events_ws_rejects_ghost_and_invalid_boards_without_creating_files(
        self, kanban_env, monkeypatch
    ):
        home, mod, client = kanban_env
        monkeypatch.setattr(mod, "_ws_upgrade_authorized", lambda _ws: True)

        boards_before = {b["slug"] for b in kb.list_boards()}
        assert boards_before == {"default"}

        # Missing/nonexistent board must be rejected and not created on disk
        with pytest.raises(WebSocketDisconnect) as exc_ghost:
            with client.websocket_connect("/api/plugins/kanban/events?board=ghost-board") as ws:
                ws.receive_json()
        assert exc_ghost.value.code in (4004, 4404)

        # Invalid/traversal board slug must be rejected with 4400
        with pytest.raises(WebSocketDisconnect) as exc_bad:
            with client.websocket_connect("/api/plugins/kanban/events?board=../bad") as ws:
                ws.receive_json()
        assert exc_bad.value.code == 4400

        # Neither directory nor DB was created, and GET /boards remains clean
        assert not (home / "kanban" / "boards" / "ghost-board").exists()
        assert not (home / "kanban" / "boards" / "bad").exists()
        boards_resp = client.get("/api/plugins/kanban/boards")
        assert boards_resp.status_code == 200
        slugs = [b["slug"] for b in boards_resp.json()["boards"]]
        assert slugs == ["default"]


class TestKBN03PatchTaskAtomicity:
    """KBN-03: PATCH /tasks/{id} must not partially persist on validation error."""

    def test_patch_validation_error_rolls_back_all_fields(self, kanban_env):
        _home, _mod, client = kanban_env
        conn = kb.connect()
        try:
            tid = kb.create_task(conn, title="Original Title", priority=2)
            parent_id = kb.create_task(conn, title="Blocking Parent", priority=1)
            kb.link_tasks(conn, parent_id, tid)
        finally:
            conn.close()

        # Case 1: valid assignee + priority paired with whitespace title -> 400, no mutation
        r1 = client.patch(
            f"/api/plugins/kanban/tasks/{tid}",
            json={"assignee": "worker-x", "priority": 9, "title": "   "},
        )
        assert r1.status_code == 400, r1.text

        conn = kb.connect()
        try:
            t = kb.get_task(conn, tid)
            assert t is not None
            assert t.assignee is None
            assert t.priority == 2
            assert t.title == "Original Title"
        finally:
            conn.close()

        # Case 2: valid assignee + priority paired with blocked status='ready' -> 409, no mutation
        r2 = client.patch(
            f"/api/plugins/kanban/tasks/{tid}",
            json={"assignee": "worker-x", "priority": 8, "status": "ready"},
        )
        assert r2.status_code == 409, r2.text

        # Case 3: valid assignee + priority paired with invalid reasoning_effort -> 400, no mutation
        r3 = client.patch(
            f"/api/plugins/kanban/tasks/{tid}",
            json={
                "assignee": "worker-x",
                "priority": 7,
                "reasoning_effort": "bogus-effort-level",
            },
        )
        assert r3.status_code == 400, r3.text

        conn = kb.connect()
        try:
            t_after = kb.get_task(conn, tid)
            assert t_after is not None
            assert t_after.assignee is None
            assert t_after.priority == 2
            assert t_after.status == "todo"
            assert t_after.title == "Original Title"
        finally:
            conn.close()
