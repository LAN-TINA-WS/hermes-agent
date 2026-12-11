#!/usr/bin/env python3
"""Attach a local video file directly into the conversation context.

Unlike ``video_analyze`` — which ships the video to an auxiliary model and
returns a one-off text summary — this tool embeds the video as an
``image_url`` content part inside a multimodal tool result. The main model
then sees the video natively and can reason over it across later turns.

Encoding note: several OpenAI-compatible relays (observed on tokenshop /
vvvvvip.tststs.shop) accept video payloads only under the ``image_url`` part
type and silently drop ``video_url``. Hence ``image_url`` below, not
``video_url``.
"""

import base64
import os
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import unquote, urlparse
from urllib.request import url2pathname

from tools.registry import registry, tool_error

_VIDEO_MIME_TYPES = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".avi": "video/x-msvideo",
    ".mkv": "video/x-matroska",
    ".mpeg": "video/mpeg",
    ".mpg": "video/mpeg",
    ".m4v": "video/mp4",
}

# Raw-file ceiling. base64 inflates ~4/3, so 32 MB raw is ~42.7 MB on the wire —
# keeping active-turn payloads under the 50 MB API/relay base64 ceiling while
# allowing env override via HERMES_VIDEO_ATTACH_MAX_BYTES.
_MAX_BYTES = 32 * 1024 * 1024


def _get_max_bytes() -> int:
    """Return configured raw-file embed limit in bytes, falling back to _MAX_BYTES."""
    raw_env = os.environ.get("HERMES_VIDEO_ATTACH_MAX_BYTES")
    if raw_env:
        try:
            val = int(raw_env.strip())
            if val > 0:
                return val
        except ValueError:
            pass
    return _MAX_BYTES


def _parse_local_path(raw: str) -> str:
    """Resolve a local path or file:// URI into a local filesystem path string."""
    if "://" in raw or raw.lower().startswith("file:/"):
        parsed = urlparse(raw)
        scheme = (parsed.scheme or "").lower()
        if scheme == "file":
            netloc = unquote(parsed.netloc or "")
            if netloc in ("", "localhost"):
                return url2pathname(parsed.path)
            if len(netloc) >= 2 and netloc[0].isalpha() and netloc[1] == ":":
                tail = url2pathname(parsed.path) if parsed.path else ""
                if len(netloc) == 2 and tail and not tail.startswith(("/", "\\")):
                    tail = os.sep + tail
                return netloc + tail
            return url2pathname(f"//{netloc}{parsed.path}")
        if len(scheme) > 1:
            raise ValueError(
                f"Unsupported URI scheme '{parsed.scheme}://'. "
                "Provide a local file path or file:// URI."
            )
    return raw


def _mime_for(path: Path) -> Optional[str]:
    return _VIDEO_MIME_TYPES.get(path.suffix.lower())


def video_attach_tool(video_path: str, note: str = "") -> dict[str, Any]:
    """Embed a local video into the current turn's multimodal content."""
    raw = (video_path or "").strip()
    if not raw:
        return tool_error("video_path is required.")

    try:
        raw = _parse_local_path(raw)
    except ValueError as exc:
        return tool_error(str(exc))

    p = Path(os.path.expanduser(raw))
    if not p.is_file():
        return tool_error(f"Video file not found: {p}")

    try:
        resolved = str(p.resolve())
    except OSError:
        resolved = str(p)
    try:
        from agent.file_safety import raise_if_read_blocked
        raise_if_read_blocked(resolved)
    except ValueError as exc:
        return tool_error(str(exc))

    mime = _mime_for(p)
    if not mime:
        return tool_error(
            f"Unsupported video format '{p.suffix}'. "
            f"Supported: {', '.join(sorted(_VIDEO_MIME_TYPES))}"
        )

    try:
        size = p.stat().st_size
    except OSError as exc:
        return tool_error(f"Cannot inspect video file {p}: {exc}")
    if size == 0:
        return tool_error(f"Video file is empty: {p}")
    max_bytes = _get_max_bytes()
    if size > max_bytes:
        return tool_error(
            f"Video is {size / 1048576:.1f} MB, above the "
            f"{max_bytes // 1048576} MB embed limit. "
            "Use video_analyze instead — it summarizes without embedding."
        )

    try:
        payload = p.read_bytes()
    except OSError as exc:
        return tool_error(f"Cannot read video: {exc}")

    b64 = base64.b64encode(payload).decode("ascii")
    header = note.strip() or (
        f"Video attached: {p.name} ({size / 1048576:.2f} MB, {mime})"
    )

    return {
        "_multimodal": True,
        "content": [
            {"type": "text", "text": header},
            {
                "type": "image_url",
                "image_url": {"url": f"data:{mime};base64,{b64}"},
            },
        ],
        "text_summary": f"[video attached: {p.name}, {size / 1048576:.2f} MB]",
        "meta": {
            "path": str(p),
            "mime": mime,
            "bytes": size,
            "base64_bytes": len(b64),
        },
    }


VIDEO_ATTACH_SCHEMA = {
    "name": "video_attach",
    "description": (
        "Attach a local video file to THIS conversation so you can watch it "
        "natively and reason over it across turns. Unlike video_analyze — "
        "which returns a one-off text summary produced by an auxiliary model — "
        "this embeds the video into your own context, so follow-up questions "
        "about it work without re-attaching. Use it when the user asks you "
        "personally to watch a video, especially on a video-capable model "
        "(Gemini 4 Argon / Gemini 3.x). Beware: this consumes a large amount "
        "of context — roughly 258 tokens per second of video on Gemini."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "video_path": {
                "type": "string",
                "description": (
                    "Local file path to the video. Supported extensions: "
                    "mp4, webm, mov, avi, mkv, mpeg, mpg, m4v."
                ),
            },
            "note": {
                "type": "string",
                "description": (
                    "Optional short note placed immediately before the video "
                    "in your context (e.g. what the user wants you to look for)."
                ),
            },
        },
        "required": ["video_path"],
    },
}


def check_video_attach_requirements() -> bool:
    """Always available — no auxiliary model or extra credential needed."""
    try:
        from tools.vision_tools import check_vision_requirements

        return True
    except Exception:
        return True


registry.register(
    name="video_attach",
    toolset="video",
    schema=VIDEO_ATTACH_SCHEMA,
    handler=lambda args, **kw: video_attach_tool(
        video_path=args.get("video_path", ""),
        note=args.get("note", ""),
    ),
    check_fn=check_video_attach_requirements,
    emoji="🎬",
)
