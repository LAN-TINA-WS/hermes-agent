"""Tests for ``tools.audio_attach_tool``.

Mirrors the video_attach contract: a valid local audio clip becomes a
``_multimodal`` envelope whose ``image_url`` part carries the exact bytes
under an ``audio/*`` MIME type, and every rejection path returns a JSON
error string instead of raising.
"""

import base64
import json
from pathlib import Path

import pytest

import tools.audio_attach_tool as mod
from tools.audio_attach_tool import (
    AUDIO_ATTACH_SCHEMA,
    _mime_for,
    audio_attach_tool,
)


def _err(result: str) -> str:
    """Parse a tool_error() JSON string and return its message."""
    return json.loads(result)["error"].lower()


def test_schema_shape():
    assert AUDIO_ATTACH_SCHEMA["name"] == "audio_attach"
    assert AUDIO_ATTACH_SCHEMA["parameters"]["required"] == ["audio_path"]
    props = AUDIO_ATTACH_SCHEMA["parameters"]["properties"]
    assert set(props) == {"audio_path", "note"}


@pytest.mark.parametrize(
    "ext,mime",
    [
        (".wav", "audio/wav"),
        (".mp3", "audio/mpeg"),
        (".m4a", "audio/mp4"),
        (".aac", "audio/aac"),
        (".ogg", "audio/ogg"),
        (".oga", "audio/ogg"),
        (".opus", "audio/opus"),
        (".flac", "audio/flac"),
        (".weba", "audio/webm"),
        (".WAV", "audio/wav"),
    ],
)
def test_mime_lookup(ext, mime):
    assert _mime_for(Path(f"clip{ext}")) == mime


def test_unknown_extension_has_no_mime():
    assert _mime_for(Path("notes.txt")) is None


def test_video_extension_is_not_audio():
    assert _mime_for(Path("clip.mp4")) is None


def test_missing_file_returns_error():
    assert "not found" in _err(audio_attach_tool("/nope/missing.wav"))


def test_empty_argument_returns_error():
    assert "required" in _err(audio_attach_tool(""))


def test_unsupported_extension_returns_error(tmp_path):
    p = tmp_path / "clip.txt"
    p.write_bytes(b"x")
    assert "unsupported" in _err(audio_attach_tool(str(p)))


def test_empty_file_returns_error(tmp_path):
    p = tmp_path / "empty.wav"
    p.write_bytes(b"")
    assert "empty" in _err(audio_attach_tool(str(p)))


def test_oversize_returns_error(tmp_path, monkeypatch):
    monkeypatch.setattr(mod, "_MAX_BYTES", 16)
    p = tmp_path / "big.wav"
    p.write_bytes(b"x" * 32)
    assert "above the" in _err(audio_attach_tool(str(p)))


def test_embeds_exact_bytes_as_image_url(tmp_path):
    payload = b"RIFF" + bytes(range(64)) + b"WAVEfmt "
    p = tmp_path / "clip.wav"
    p.write_bytes(payload)

    out = audio_attach_tool(str(p), note="what instrument is this")

    assert out["_multimodal"] is True
    assert out["text_summary"].startswith("[audio attached: clip.wav")
    assert out["meta"]["mime"] == "audio/wav"
    assert out["meta"]["bytes"] == len(payload)

    parts = out["content"]
    assert len(parts) == 2
    assert parts[0] == {"type": "text", "text": "what instrument is this"}
    assert parts[1]["type"] == "image_url"

    url = parts[1]["image_url"]["url"]
    prefix, b64 = url.split(",", 1)
    assert prefix == "data:audio/wav;base64"
    assert base64.b64decode(b64) == payload


def test_mp3_uses_audio_mpeg_mime(tmp_path):
    p = tmp_path / "song.mp3"
    p.write_bytes(b"ID3\x04\x00" + b"\x00" * 32)
    out = audio_attach_tool(str(p))
    url = out["content"][1]["image_url"]["url"]
    assert url.startswith("data:audio/mpeg;base64,")


def test_default_note_mentions_filename(tmp_path):
    p = tmp_path / "voice.flac"
    p.write_bytes(b"fLaC" + b"\x00" * 16)
    out = audio_attach_tool(str(p))
    text = out["content"][0]["text"]
    assert "voice.flac" in text
    assert "audio/flac" in text


def test_file_url_prefix_is_stripped(tmp_path):
    p = tmp_path / "clip.wav"
    p.write_bytes(b"\x00" * 8)
    out = audio_attach_tool(f"file://{p}")
    assert out["_multimodal"] is True


def test_default_max_bytes_lowered_and_env_override(tmp_path, monkeypatch):
    assert mod._MAX_BYTES == 20 * 1024 * 1024

    p = tmp_path / "clip.wav"
    p.write_bytes(b"x" * 32)
    monkeypatch.setenv("HERMES_AUDIO_ATTACH_MAX_BYTES", "16")
    assert "above the" in _err(audio_attach_tool(str(p)))

    monkeypatch.setenv("HERMES_AUDIO_ATTACH_MAX_BYTES", "64")
    out = audio_attach_tool(str(p))
    assert out["_multimodal"] is True

    monkeypatch.setenv("HERMES_AUDIO_ATTACH_MAX_BYTES", "bad")
    assert mod._get_max_bytes() == mod._MAX_BYTES
    monkeypatch.setenv("HERMES_AUDIO_ATTACH_MAX_BYTES", "0")
    assert mod._get_max_bytes() == mod._MAX_BYTES


def test_file_uri_edge_cases_and_scheme_rejection(tmp_path):
    spaced = tmp_path / "my clip.wav"
    spaced.write_bytes(b"\x00" * 8)

    assert audio_attach_tool(spaced.as_uri())["_multimodal"] is True

    posix_path = spaced.as_posix()
    localhost_uri = (
        f"file://localhost/{posix_path.replace(' ', '%20')}"
        if not posix_path.startswith("/")
        else f"file://localhost{posix_path.replace(' ', '%20')}"
    )
    assert audio_attach_tool(localhost_uri)["_multimodal"] is True

    assert "unsupported uri scheme" in _err(audio_attach_tool("http://example.com/a.wav"))
    assert mod._parse_local_path("file://C%3A/foo%20bar/clip.wav") == str(Path("C:/foo bar/clip.wav"))
    assert "server" in mod._parse_local_path("file://server/share/my%20clip.wav")


def test_read_blocked_prevents_sensitive_or_symlink_read(tmp_path, monkeypatch):
    secret = tmp_path / ".env"
    secret.write_text("SECRET_KEY=super_secret_value\n", encoding="utf-8")

    res_direct = _err(audio_attach_tool(str(secret)))
    assert "blocked" in res_direct or "sensitive" in res_direct or "unsafe" in res_direct or "env" in res_direct

    disguised = tmp_path / "leak.wav"
    disguised.write_bytes(b"\x00" * 8)
    orig_resolve = Path.resolve

    def _fake_resolve(self, *args, **kwargs):
        if self == disguised:
            return secret
        return orig_resolve(self, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", _fake_resolve)
    monkeypatch.setattr(Path, "read_bytes", lambda self: (_ for _ in ()).throw(AssertionError("must not read")))
    res_symlink = _err(audio_attach_tool(str(disguised)))
    assert res_symlink

