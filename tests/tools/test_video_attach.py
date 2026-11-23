"""Tests for ``tools.video_attach_tool``.

Covers the contract the agent relies on: a valid local video becomes a
``_multimodal`` envelope whose ``image_url`` part carries the exact bytes,
and every rejection path returns a JSON error string instead of raising.
"""

import base64
import json
from pathlib import Path

import pytest

import tools.video_attach_tool as mod
from tools.video_attach_tool import (
    VIDEO_ATTACH_SCHEMA,
    _mime_for,
    video_attach_tool,
)


def _err(result: str) -> str:
    """Parse a tool_error() JSON string and return its message."""
    return json.loads(result)["error"].lower()


def test_schema_shape():
    assert VIDEO_ATTACH_SCHEMA["name"] == "video_attach"
    assert VIDEO_ATTACH_SCHEMA["parameters"]["required"] == ["video_path"]
    props = VIDEO_ATTACH_SCHEMA["parameters"]["properties"]
    assert set(props) == {"video_path", "note"}


@pytest.mark.parametrize(
    "ext,mime",
    [
        (".mp4", "video/mp4"),
        (".m4v", "video/mp4"),
        (".webm", "video/webm"),
        (".mov", "video/quicktime"),
        (".avi", "video/x-msvideo"),
        (".mkv", "video/x-matroska"),
        (".MP4", "video/mp4"),
    ],
)
def test_mime_lookup(ext, mime):
    assert _mime_for(Path(f"clip{ext}")) == mime


def test_unsupported_extension_has_no_mime():
    assert _mime_for(Path("notes.txt")) is None


def test_missing_file_returns_error():
    assert "not found" in _err(video_attach_tool("/nope/missing.mp4"))


def test_unsupported_extension_returns_error(tmp_path):
    p = tmp_path / "clip.avi.bak"
    p.write_bytes(b"x")
    assert "unsupported" in _err(video_attach_tool(str(p)))


def test_empty_file_returns_error(tmp_path):
    p = tmp_path / "empty.mp4"
    p.write_bytes(b"")
    assert "empty" in _err(video_attach_tool(str(p)))


def test_oversize_returns_error(tmp_path, monkeypatch):
    monkeypatch.setattr(mod, "_MAX_BYTES", 16)
    p = tmp_path / "big.mp4"
    p.write_bytes(b"x" * 32)
    assert "above the" in _err(video_attach_tool(str(p)))


def test_embeds_exact_bytes_as_image_url(tmp_path):
    payload = b"\x00\x00\x00\x18ftypmp42" + bytes(range(64))
    p = tmp_path / "clip.mp4"
    p.write_bytes(payload)

    out = video_attach_tool(str(p), note="watch the spinner")

    assert out["_multimodal"] is True
    assert out["text_summary"].startswith("[video attached: clip.mp4")
    assert out["meta"]["mime"] == "video/mp4"
    assert out["meta"]["bytes"] == len(payload)

    parts = out["content"]
    assert len(parts) == 2
    assert parts[0] == {"type": "text", "text": "watch the spinner"}
    assert parts[1]["type"] == "image_url"

    url = parts[1]["image_url"]["url"]
    prefix, b64 = url.split(",", 1)
    assert prefix == "data:video/mp4;base64"
    assert base64.b64decode(b64) == payload


def test_default_note_mentions_filename(tmp_path):
    p = tmp_path / "scene.mov"
    p.write_bytes(b"\x00" * 8)
    out = video_attach_tool(str(p))
    text = out["content"][0]["text"]
    assert "scene.mov" in text
    assert "video/quicktime" in text


def test_file_url_prefix_is_stripped(tmp_path):
    p = tmp_path / "clip.mp4"
    p.write_bytes(b"\x00" * 8)
    out = video_attach_tool(f"file://{p}")
    assert out["_multimodal"] is True


def test_default_max_bytes_lowered_and_env_override(tmp_path, monkeypatch):
    assert mod._MAX_BYTES == 32 * 1024 * 1024

    p = tmp_path / "clip.mp4"
    p.write_bytes(b"x" * 32)
    monkeypatch.setenv("HERMES_VIDEO_ATTACH_MAX_BYTES", "16")
    assert "above the" in _err(video_attach_tool(str(p)))

    monkeypatch.setenv("HERMES_VIDEO_ATTACH_MAX_BYTES", "64")
    out = video_attach_tool(str(p))
    assert out["_multimodal"] is True

    # Invalid env values fall back to _MAX_BYTES
    monkeypatch.setenv("HERMES_VIDEO_ATTACH_MAX_BYTES", "not-an-int")
    assert mod._get_max_bytes() == mod._MAX_BYTES
    monkeypatch.setenv("HERMES_VIDEO_ATTACH_MAX_BYTES", "-5")
    assert mod._get_max_bytes() == mod._MAX_BYTES


def test_file_uri_edge_cases_and_scheme_rejection(tmp_path, monkeypatch):
    spaced = tmp_path / "my clip.mp4"
    spaced.write_bytes(b"\x00" * 8)

    # Standard RFC file:/// URI with percent-encoded space
    out_uri = video_attach_tool(spaced.as_uri())
    assert out_uri["_multimodal"] is True

    # file://localhost/...
    posix_path = spaced.as_posix()
    localhost_uri = (
        f"file://localhost/{posix_path.replace(' ', '%20')}"
        if not posix_path.startswith("/")
        else f"file://localhost{posix_path.replace(' ', '%20')}"
    )
    assert video_attach_tool(localhost_uri)["_multimodal"] is True

    # Non-file URI schemes rejected cleanly
    assert "unsupported uri scheme" in _err(video_attach_tool("https://example.com/a.mp4"))
    assert "unsupported uri scheme" in _err(video_attach_tool("s3://bucket/a.mp4"))

    # Netloc-aware drive / UNC parsing
    assert mod._parse_local_path("file://C%3A/foo%20bar/clip.mp4") == str(Path("C:/foo bar/clip.mp4"))
    assert mod._parse_local_path("file://server/share/my%20clip.mp4").endswith("clip.mp4")
    assert "server" in mod._parse_local_path("file://server/share/my%20clip.mp4")


def test_read_blocked_prevents_sensitive_or_symlink_read(tmp_path, monkeypatch):
    secret = tmp_path / ".env"
    secret.write_text("SECRET_KEY=super_secret_value\n", encoding="utf-8")

    # Direct .env read blocked by file_safety before MIME/read
    res_direct = _err(video_attach_tool(str(secret)))
    assert "blocked" in res_direct or "sensitive" in res_direct or "unsafe" in res_direct or "env" in res_direct

    # Extension-disguised file resolving to .env is blocked before read_bytes
    disguised = tmp_path / "leak.mp4"
    disguised.write_bytes(b"\x00" * 8)
    orig_resolve = Path.resolve

    def _fake_resolve(self, *args, **kwargs):
        if self == disguised:
            return secret
        return orig_resolve(self, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", _fake_resolve)
    monkeypatch.setattr(Path, "read_bytes", lambda self: (_ for _ in ()).throw(AssertionError("must not read")))
    res_symlink = _err(video_attach_tool(str(disguised)))
    assert res_symlink

