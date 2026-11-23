"""Additional M4-B regressions: attach size limits, URI parsing and read-safety guard."""

import pytest

from tools import audio_attach_tool as aat
from tools import video_attach_tool as vat


@pytest.mark.parametrize(
    "mod,limit_env,max_default",
    [
        (vat, "HERMES_VIDEO_ATTACH_MAX_BYTES", 50 * 1024 * 1024),
        (aat, "HERMES_AUDIO_ATTACH_MAX_BYTES", 25 * 1024 * 1024),
    ],
)
def test_attach_max_bytes_sane_default_and_env_override(monkeypatch, mod, limit_env, max_default):
    monkeypatch.delenv(limit_env, raising=False)
    assert 0 < mod._get_max_bytes() <= max_default
    monkeypatch.setenv(limit_env, "1234")
    assert mod._get_max_bytes() == 1234
    monkeypatch.setenv(limit_env, "garbage")
    assert mod._get_max_bytes() == mod._MAX_BYTES
    monkeypatch.setenv(limit_env, "-5")
    assert mod._get_max_bytes() == mod._MAX_BYTES


def test_video_attach_rejects_over_limit_before_reading(tmp_path, monkeypatch):
    f = tmp_path / "clip.mp4"
    f.write_bytes(b"x" * 64)
    monkeypatch.setenv("HERMES_VIDEO_ATTACH_MAX_BYTES", "16")
    out = vat.video_attach_tool(str(f))
    assert "embed limit" in str(out)


def test_audio_attach_rejects_over_limit_before_reading(tmp_path, monkeypatch):
    f = tmp_path / "clip.wav"
    f.write_bytes(b"x" * 64)
    monkeypatch.setenv("HERMES_AUDIO_ATTACH_MAX_BYTES", "16")
    out = aat.audio_attach_tool(str(f))
    assert "embed limit" in str(out)


@pytest.mark.parametrize("mod", [vat, aat])
def test_attach_file_uri_percent_decoded(tmp_path, mod):
    f = tmp_path / "my clip.bin"
    f.write_bytes(b"x")
    uri = f.as_uri()
    assert "%20" in uri
    parsed = mod._parse_local_path(uri)
    assert parsed.replace("\\", "/").endswith("my clip.bin")
    assert "%20" not in parsed
    with pytest.raises(ValueError):
        mod._parse_local_path("https://example.com/a.mp4")


def test_video_attach_blocks_read_blocked_resolved_path(tmp_path, monkeypatch):
    f = tmp_path / "clip.mp4"
    f.write_bytes(b"x" * 8)

    def _block(path):
        raise ValueError("blocked by file_safety")

    monkeypatch.setattr("agent.file_safety.raise_if_read_blocked", _block)
    out = vat.video_attach_tool(str(f))
    assert "blocked by file_safety" in str(out)
    out = aat.audio_attach_tool(str(tmp_path / "x.wav"))
    assert "not found" in str(out).lower()
