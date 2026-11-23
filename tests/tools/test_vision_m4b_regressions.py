"""Regression tests for Milestone M4-B Vision & Media fixes (T7-P1-5)."""

import asyncio
import json
from pathlib import Path

from PIL import Image

import tools.vision_tools as vision_tools


def test_resize_image_for_vision_closes_file_handle_on_windows(tmp_path):
    """Image.open() inside _resize_image_for_vision must close handle so immediate unlink succeeds."""
    img_path = tmp_path / "oversized.png"
    Image.new("RGBA", (640, 640), (120, 40, 200, 255)).save(img_path, format="PNG")

    result = vision_tools._resize_image_for_vision(
        img_path,
        max_base64_bytes=500,
        mime_type="image/png",
    )
    assert result.startswith("data:image/png;base64,")
    # On Windows, an unclosed PIL handle raises PermissionError (WinError 32) here.
    img_path.unlink()
    assert not img_path.exists()


def test_video_analyze_prechecks_size_before_reading_bytes(tmp_path, monkeypatch):
    """video_analyze_tool must reject oversized local video before calling _video_to_base64_data_url."""
    clip = tmp_path / "huge.mp4"
    clip.write_bytes(b"\x00" * 1024)

    monkeypatch.setattr(vision_tools, "_MAX_VIDEO_BASE64_BYTES", 512)
    monkeypatch.setattr(
        vision_tools,
        "_video_to_base64_data_url",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("must not read video bytes")),
    )

    raw_result = asyncio.run(
        vision_tools.video_analyze_tool(str(clip), "describe this")
    )
    parsed = json.loads(raw_result)
    assert parsed["success"] is False
    assert "too large" in parsed["error"].lower()


def test_video_analyze_parses_file_uri_and_blocks_resolved_sensitive_target(tmp_path, monkeypatch):
    """video_analyze_tool parses file:/// URIs with spaces and checks resolved path against file_safety."""
    spaced = tmp_path / "my clip.mp4"
    spaced.write_bytes(b"\x00" * 16)
    secret = tmp_path / ".env"
    secret.write_text("SECRET_KEY=abc\n", encoding="utf-8")

    # Block check runs on resolved path
    orig_resolve = Path.resolve

    def _fake_resolve(self, *args, **kwargs):
        if self == spaced:
            return secret
        return orig_resolve(self, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", _fake_resolve)
    raw_result = asyncio.run(
        vision_tools.video_analyze_tool(spaced.as_uri(), "describe this")
    )
    parsed = json.loads(raw_result)
    assert parsed["success"] is False
    assert parsed["error"]
