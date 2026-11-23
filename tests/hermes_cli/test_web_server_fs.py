import base64
from pathlib import Path

import pytest

from hermes_cli import web_server

pytest.importorskip("starlette.testclient")
from starlette.testclient import TestClient


@pytest.fixture
def client(monkeypatch):
    previous_auth_required = getattr(web_server.app.state, "auth_required", None)
    web_server.app.state.auth_required = False
    test_client = TestClient(web_server.app)
    test_client.headers[web_server._SESSION_HEADER_NAME] = web_server._SESSION_TOKEN
    try:
        yield test_client
    finally:
        if previous_auth_required is None:
            try:
                delattr(web_server.app.state, "auth_required")
            except AttributeError:
                pass
        else:
            web_server.app.state.auth_required = previous_auth_required


def test_fs_list_sorts_and_hides_noise(client, tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    (root / "b.txt").write_text("b")
    (root / "a_dir").mkdir()
    (root / "a.txt").write_text("a")
    (root / "node_modules").mkdir()
    (root / ".git").mkdir()

    response = client.get("/api/fs/list", params={"path": str(root)})

    assert response.status_code == 200
    entries = response.json()["entries"]
    assert [entry["name"] for entry in entries] == ["a_dir", "a.txt", "b.txt"]
    assert entries[0] == {"name": "a_dir", "path": str(root / "a_dir"), "isDirectory": True}
    assert all(entry["name"] not in {".git", "node_modules"} for entry in entries)


def test_fs_read_data_url_rejects_over_cap(client, tmp_path, monkeypatch):
    monkeypatch.setattr(web_server, "_FS_DATA_URL_MAX_BYTES", 3)
    target = tmp_path / "image.png"
    target.write_bytes(b"1234")

    response = client.get("/api/fs/read-data-url", params={"path": str(target)})

    assert response.status_code == 413


def test_fs_endpoints_require_auth(tmp_path):
    client = TestClient(web_server.app)
    target = tmp_path / "secret.txt"
    target.write_text("secret")

    list_response = client.get("/api/fs/list", params={"path": str(tmp_path)})
    read_response = client.get("/api/fs/read-text", params={"path": str(target)})
    default_response = client.get("/api/fs/default-cwd")

    assert list_response.status_code == 401
    assert read_response.status_code == 401
    assert default_response.status_code == 401


@pytest.fixture
def forced_fs_client(tmp_path, monkeypatch):
    root = tmp_path / "managed_root"
    root.mkdir()
    monkeypatch.setenv("HERMES_DASHBOARD_FILES_ROOT", str(root))
    previous_auth_required = getattr(web_server.app.state, "auth_required", None)
    web_server.app.state.auth_required = False
    test_client = TestClient(web_server.app)
    test_client.headers[web_server._SESSION_HEADER_NAME] = web_server._SESSION_TOKEN
    try:
        yield test_client, root, tmp_path
    finally:
        if previous_auth_required is None:
            try:
                delattr(web_server.app.state, "auth_required")
            except AttributeError:
                pass
        else:
            web_server.app.state.auth_required = previous_auth_required


def test_fs_endpoints_enforce_locked_root_and_block_symlinks(forced_fs_client):
    import os

    client, root, tmp_path = forced_fs_client
    outside_dir = tmp_path / "outside"
    outside_dir.mkdir()
    outside_file = outside_dir / "secret.txt"
    outside_file.write_text("top-secret", encoding="utf-8")
    outside_img = outside_dir / "pic.png"
    outside_img.write_bytes(b"\x89PNG\r\n\x1a\n")

    assert client.get("/api/fs/list", params={"path": str(outside_dir)}).status_code == 403
    assert client.get("/api/fs/read-text", params={"path": str(outside_file)}).status_code == 403
    assert client.post(
        "/api/fs/write-text",
        json={"path": str(outside_dir / "pwn.txt"), "content": "x"},
    ).status_code == 403
    assert client.get("/api/fs/read-data-url", params={"path": str(outside_img)}).status_code == 403
    assert client.get("/api/fs/git-root", params={"path": str(outside_dir)}).status_code == 403

    # Relative '..' traversal & file:// URI outside locked_root must also be rejected.
    assert client.get("/api/fs/read-text", params={"path": "../outside/secret.txt"}).status_code in {400, 403}
    assert client.get("/api/fs/read-text", params={"path": outside_file.as_uri()}).status_code == 403

    # Symlink escape inside locked_root (if OS permits creating symlinks).
    escape_link = root / "escape.txt"
    dangling_link = root / "dangling.txt"
    try:
        os.symlink(outside_file, escape_link)
        os.symlink(outside_dir / "new_outside.txt", dangling_link)
    except OSError:
        return

    assert client.get("/api/fs/read-text", params={"path": str(escape_link)}).status_code == 403
    assert client.post(
        "/api/fs/write-text",
        json={"path": str(dangling_link), "content": "pwn"},
    ).status_code == 403
    assert not (outside_dir / "new_outside.txt").exists()
    listing = client.get("/api/fs/list", params={"path": str(root)})
    assert listing.status_code == 200
    assert all(e["name"] != "escape.txt" for e in listing.json()["entries"])


def test_fs_endpoints_block_sensitive_paths(forced_fs_client):
    import os

    client, root, _tmp_path = forced_fs_client
    (root / "safe.txt").write_text("ok", encoding="utf-8")
    (root / ".env").write_text("API_KEY=secret", encoding="utf-8")
    (root / ".env.local").write_text("LOCAL=secret", encoding="utf-8")
    (root / "auth.json").write_text("{}", encoding="utf-8")
    (root / "config.yaml").write_text("model: x\n", encoding="utf-8")
    mcp_dir = root / "mcp-tokens"
    mcp_dir.mkdir()
    (mcp_dir / "github.json").write_text("{}", encoding="utf-8")
    pairing_dir = root / "pairing"
    pairing_dir.mkdir()
    (pairing_dir / "dev").write_text("tok", encoding="utf-8")

    listing = client.get("/api/fs/list", params={"path": str(root)})
    assert listing.status_code == 200
    assert [e["name"] for e in listing.json()["entries"]] == ["safe.txt"]

    assert client.get("/api/fs/list", params={"path": str(mcp_dir)}).status_code == 403
    assert client.get("/api/fs/list", params={"path": str(pairing_dir)}).status_code == 403

    for sensitive in (
        root / ".env",
        root / ".env.local",
        root / "auth.json",
        root / "config.yaml",
        mcp_dir / "github.json",
        pairing_dir / "dev",
    ):
        assert client.get("/api/fs/read-text", params={"path": str(sensitive)}).status_code == 403
        assert client.get("/api/fs/read-data-url", params={"path": str(sensitive)}).status_code == 403
        assert client.post(
            "/api/fs/write-text",
            json={"path": str(sensitive), "content": "OVERWRITTEN"},
        ).status_code == 403

    assert (root / ".env").read_text(encoding="utf-8") == "API_KEY=secret"

    env_alias = root / "alias.txt"
    try:
        os.symlink(root / ".env", env_alias)
    except OSError:
        return
    assert client.get("/api/fs/read-text", params={"path": str(env_alias)}).status_code == 403
    assert client.post(
        "/api/fs/write-text",
        json={"path": str(env_alias), "content": "PWN"},
    ).status_code == 403
    assert (root / ".env").read_text(encoding="utf-8") == "API_KEY=secret"

