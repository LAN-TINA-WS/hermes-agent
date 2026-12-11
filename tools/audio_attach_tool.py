#!/usr/bin/env python3
"""Attach a local audio file directly into the conversation context.

Companion to ``video_attach``. Embeds the clip as an ``image_url`` content
part inside a multimodal tool result, so the main model listens to it
natively and can answer follow-up questions across turns.

Encoding note: OpenAI-compatible relays commonly drop the standard
``input_audio`` part type but forward ``image_url`` payloads verbatim —
the same behaviour already observed for video on tokenshop. Gemini then
decodes by the data-URL MIME type, so ``data:audio/wav;base64,...`` works.
"""

import base64
import os
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import unquote, urlparse
from urllib.request import url2pathname

from tools.registry import registry, tool_error

_AUDIO_MIME_TYPES = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/opus",
    ".flac": "audio/flac",
    ".weba": "audio/webm",
}

# Raw-file ceiling. base64 inflates ~4/3, so 20 MB raw is ~26.7 MB on the wire —
# keeping active-turn payloads bounded while allowing env override via
# HERMES_AUDIO_ATTACH_MAX_BYTES.
_MAX_BYTES = 20 * 1024 * 1024


def _get_max_bytes() -> int:
    """Return configured raw-file embed limit in bytes, falling back to _MAX_BYTES."""
    raw_env = os.environ.get("HERMES_AUDIO_ATTACH_MAX_BYTES")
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
    return _AUDIO_MIME_TYPES.get(path.suffix.lower())


def audio_attach_tool(audio_path: str, note: str = "") -> dict[str, Any]:
    """Embed a local audio clip into the current turn's multimodal content."""
    raw = (audio_path or "").strip()
    if not raw:
        return tool_error("audio_path is required.")

    try:
        raw = _parse_local_path(raw)
    except ValueError as exc:
        return tool_error(str(exc))

    p = Path(os.path.expanduser(raw))
    if not p.is_file():
        return tool_error(f"Audio file not found: {p}")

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
            f"Unsupported audio format '{p.suffix}'. "
            f"Supported: {', '.join(sorted(_AUDIO_MIME_TYPES))}"
        )

    try:
        size = p.stat().st_size
    except OSError as exc:
        return tool_error(f"Cannot inspect audio file {p}: {exc}")
    if size == 0:
        return tool_error(f"Audio file is empty: {p}")
    max_bytes = _get_max_bytes()
    if size > max_bytes:
        return tool_error(
            f"Audio is {size / 1048576:.1f} MB, above the "
            f"{max_bytes // 1048576} MB embed limit."
        )

    try:
        payload = p.read_bytes()
    except OSError as exc:
        return tool_error(f"Cannot read audio: {exc}")

    b64 = base64.b64encode(payload).decode("ascii")
    header = note.strip() or (
        f"Audio attached: {p.name} ({size / 1048576:.2f} MB, {mime})"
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
        "text_summary": f"[audio attached: {p.name}, {size / 1048576:.2f} MB]",
        "meta": {
            "path": str(p),
            "mime": mime,
            "bytes": size,
            "base64_bytes": len(b64),
        },
    }


AUDIO_ATTACH_SCHEMA = {
    "name": "audio_attach",
    "description": (
        "Attach a local audio file to THIS conversation so you can listen to "
        "it natively and reason over it across turns — speech, music, sound "
        "effects, or raw tones. Follow-up questions work without re-attaching. "
        "Use it when the user asks you personally to listen to something, on an "
        "audio-capable model (Gemini 4 / Gemini 3.x). Context cost is modest "
        "compared with video: roughly 32 tokens per second of audio on Gemini."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "audio_path": {
                "type": "string",
                "description": (
                    "Local file path to the audio. Supported extensions: "
                    "wav, mp3, m4a, aac, ogg, oga, opus, flac, weba."
                ),
            },
            "note": {
                "type": "string",
                "description": (
                    "Optional short note placed immediately before the audio "
                    "in your context (e.g. what the user wants you to listen for)."
                ),
            },
        },
        "required": ["audio_path"],
    },
}


def check_audio_attach_requirements() -> bool:
    """Always available — no auxiliary model or extra credential needed."""
    return True


registry.register(
    name="audio_attach",
    toolset="video",
    schema=AUDIO_ATTACH_SCHEMA,
    handler=lambda args, **kw: audio_attach_tool(
        audio_path=args.get("audio_path", ""),
        note=args.get("note", ""),
    ),
    check_fn=check_audio_attach_requirements,
    emoji="🎧",
)
