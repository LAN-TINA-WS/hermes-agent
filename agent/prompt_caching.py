"""Anthropic prompt caching strategy.

The default layout uses 4 cache_control breakpoints: the static system
prefix, the end of the system prompt, and the last 2 non-system messages.
When a static system prefix is unavailable, it falls back to one system
breakpoint plus the last 3 messages. All markers use the same TTL (5m or 1h).
This preserves intra-session caching while allowing new sessions to reuse the
stable system-prompt prefix.

Pure functions -- no class state, no AIAgent dependency.
"""

import copy
from dataclasses import dataclass
from typing import Any, Dict, List


@dataclass(frozen=True)
class PromptCachePlan:
    """Request-local message and tool sections with their cache markers."""

    messages: List[Dict[str, Any]]
    tools: List[Dict[str, Any]]

    @property
    def marker_count(self) -> int:
        """Wire-visible cache markers in this plan (computed on demand).

        Only tests consume this; keeping it lazy avoids walking every
        message part and tool schema on the per-request hot path.
        """
        return _count_cache_markers(self.messages, self.tools)


_NATIVE_ANTHROPIC_CACHEABLE_PART_TYPES = frozenset({
    "text",
    "tool_use",
    "tool_result",
    "image",
    "document",
})


def _is_eligible_cache_part(part: Any, *, native_anthropic: bool) -> bool:
    """Return True if a single content part can legally carry ``cache_control``.

    OpenAI-compatible media parts (``image_url``, ``video_url``, ``audio_url``,
    ``input_audio``, ``input_image``) must NEVER receive ``cache_control`` —
    providers either reject them with HTTP 400 or silently drop the breakpoint.
    On ``native_anthropic=False`` (OpenRouter / OpenAI-wire proxies), only
    non-empty ``type == "text"`` parts may carry markers. On
    ``native_anthropic=True``, Anthropic's native cacheable block types
    (``text``, ``tool_use``, ``tool_result``, ``image``, ``document``) are
    accepted (with ``text`` still requiring non-empty text).
    """
    if not isinstance(part, dict):
        return False
    ptype = part.get("type")
    if native_anthropic:
        if ptype not in _NATIVE_ANTHROPIC_CACHEABLE_PART_TYPES:
            return False
        if ptype == "text":
            return bool(part.get("text"))
        return True
    return ptype == "text" and bool(part.get("text"))


def _find_cacheable_part(content: list, *, native_anthropic: bool) -> dict | None:
    """Walk ``content`` backwards and return the last eligible cacheable part."""
    if not content or not isinstance(content[-1], dict):
        return None
    for part in reversed(content):
        if _is_eligible_cache_part(part, native_anthropic=native_anthropic):
            return part
    return None


def _apply_cache_marker(msg: dict, cache_marker: dict, native_anthropic: bool = False) -> None:
    """Add cache_control to a single message, handling all format variations."""
    role = msg.get("role", "")
    content = msg.get("content")

    if role == "tool" and native_anthropic:
        # Native Anthropic layout: top-level marker; the adapter moves it
        # inside the tool_result block.
        msg["cache_control"] = cache_marker
        return

    if content is None or content == "":
        if role == "tool" and not native_anthropic:
            # OpenRouter rejects top-level cache_control on role:tool (silent
            # hang) and an empty message has no content part to carry the
            # marker — skip. Non-empty tool content falls through below and
            # gets the marker on a content part, which OpenRouter honors.
            return
        if role == "assistant" and not native_anthropic:
            # Empty assistant turns are pure tool_calls. A top-level marker
            # here is ignored on the envelope layout, so skip.
            return
        msg["cache_control"] = cache_marker
        return

    if isinstance(content, str):
        msg["content"] = [
            {"type": "text", "text": content, "cache_control": cache_marker}
        ]
        return

    if isinstance(content, list) and content:
        target = _find_cacheable_part(content, native_anthropic=native_anthropic)
        if target is not None:
            target["cache_control"] = cache_marker


def _can_carry_marker(msg: dict, native_anthropic: bool) -> bool:
    """True if a marker on this message is actually honored by the provider.

    On the native Anthropic layout, ``role="tool"`` and string/empty messages
    work via top-level or text markers, while list content requires at least
    one eligible Anthropic block (never OpenAI-compat ``image_url``/``video_url``/
    ``audio_url``/``input_audio``). On the envelope layout (OpenRouter et al.)
    only markers inside non-empty ``type == "text"`` content parts are honored:
    empty-content messages and media-only list messages would waste one of the
    four breakpoints (or 400 on media parts), so skip them.
    """
    role = msg.get("role", "")
    content = msg.get("content")
    if native_anthropic:
        if role == "tool":
            return True
        if isinstance(content, list):
            return _find_cacheable_part(content, native_anthropic=True) is not None
        return True
    if content is None or content == "":
        return False
    if isinstance(content, list):
        return _find_cacheable_part(content, native_anthropic=False) is not None
    return isinstance(content, str)


def _build_marker(ttl: str, *, model: str | None = None) -> Dict[str, str]:
    """Build a cache_control marker dict for the given TTL ('5m' or '1h').

    Only Claude models support the ``1h`` TTL tier. When ``model`` is supplied
    and is not a Claude model, ``1h`` is clamped to ``5m`` (bare ``ephemeral``).
    """
    effective_ttl = ttl
    if effective_ttl == "1h" and model and "claude" not in str(model).lower():
        effective_ttl = "5m"
    marker: Dict[str, str] = {"type": "ephemeral"}
    if effective_ttl == "1h":
        marker["ttl"] = "1h"
    return marker


def _apply_system_cache_markers(
    message: dict,
    cache_marker: dict,
    static_system_prefix: str | None,
    *,
    native_anthropic: bool,
    mark_suffix: bool = True,
    fallback_to_whole: bool = True,
) -> int:
    """Mark the static system prefix (and optionally the full prompt).

    The system prompt remains one stored string. Splitting it only in the
    outgoing request keeps session persistence and non-Anthropic transports
    unchanged while making the stable prefix independently cacheable.

    ``mark_suffix=False`` is the tool-cache-plan layout: only the static
    prefix carries a marker, the volatile suffix rides unmarked (its
    breakpoint budget is spent on the tools array instead).

    ``fallback_to_whole=False`` skips marking entirely when the prefix
    split is not possible (no prefix, mismatched prefix, non-string
    content) instead of marking the whole message.

    When the prompt IS exactly the static prefix (empty suffix), the whole
    message is marked as a single block — never a two-part split with an
    empty text block, which Anthropic rejects.

    Returns the number of markers applied (0, 1, or 2).
    """
    content = message.get("content")
    if (
        isinstance(static_system_prefix, str)
        and static_system_prefix
        and isinstance(content, str)
        and content.startswith(static_system_prefix)
    ):
        suffix = content[len(static_system_prefix):]
        if suffix:
            suffix_part: dict = {"type": "text", "text": suffix}
            if mark_suffix:
                suffix_part["cache_control"] = cache_marker
            message["content"] = [
                {
                    "type": "text",
                    "text": static_system_prefix,
                    "cache_control": cache_marker,
                },
                suffix_part,
            ]
            return 2 if mark_suffix else 1
        # Empty suffix: the stored prompt IS the static prefix. Mark it as
        # one whole block — a [marked-prefix, ""] split would put an empty
        # text block on the wire (HTTP 400 on native Anthropic).
        _apply_cache_marker(message, cache_marker, native_anthropic=native_anthropic)
        return 1

    if not fallback_to_whole:
        return 0
    _apply_cache_marker(message, cache_marker, native_anthropic=native_anthropic)
    return 1


def strip_anthropic_cache_control(
    api_messages: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Remove ``cache_control`` markers and undo decoration-produced list shapes.

    Used before re-applying decoration after a mid-turn provider failover so
    the mutated, undecorated shape (image shrink / ASCII cleanup / etc.) is
    preserved while markers match the *new* provider's cache policy (#72626).

    Flattening back to a plain string is restricted to the exact shapes
    :func:`apply_anthropic_cache_control` produces from string content —
    a single ``{"type": "text"}`` part, or the two-part ``[static, volatile]``
    system split — so the ``""``-join is provably byte-exact. Organic
    multi-part text (merged user turns, imported transcripts) and parts
    carrying extra keys (``citations`` etc.) keep their structure; only
    per-part markers are removed. Marker removal is copy-on-write on the
    part dicts: content parts may alias the persistent conversation history
    (the per-call copy is shallow), and stripping must never rewrite the
    stored transcript.

    Mutates the top-level message dicts of ``api_messages`` in place and
    returns the same list.
    """
    for msg in api_messages:
        if not isinstance(msg, dict):
            continue
        msg.pop("cache_control", None)
        content = msg.get("content")
        if not isinstance(content, list):
            continue
        if any(isinstance(part, dict) and "cache_control" in part for part in content):
            content = [
                {k: v for k, v in part.items() if k != "cache_control"}
                if isinstance(part, dict) and "cache_control" in part
                else part
                for part in content
            ]
            msg["content"] = content
        decoration_shape = content and all(
            isinstance(part, dict)
            and part.get("type", "text") == "text"
            and isinstance(part.get("text"), str)
            and set(part.keys()) <= {"type", "text"}
            for part in content
        ) and (
            len(content) == 1
            or (msg.get("role") == "system" and len(content) == 2)
        )
        if decoration_shape:
            msg["content"] = "".join(part["text"] for part in content)
    return api_messages


def strip_anthropic_tool_cache_control(tools: List[Dict[str, Any]] | None) -> List[Dict[str, Any]]:
    """Return tools without request-local Anthropic cache markers (top-level COW).

    ``cache_control`` is strictly a top-level key on each tool definition dict,
    so only dicts that actually carry ``cache_control`` are shallow-copied;
    unmarked nested JSON tool schemas stay shared without ``copy.deepcopy``.
    """
    if not tools:
        return []
    cleaned: List[Dict[str, Any]] = []
    for tool in tools:
        if isinstance(tool, dict) and "cache_control" in tool:
            copied = dict(tool)
            copied.pop("cache_control", None)
            cleaned.append(copied)
        else:
            cleaned.append(tool)
    return cleaned


def _count_cache_markers(messages: List[Dict[str, Any]], tools: List[Dict[str, Any]]) -> int:
    """Count the wire-visible cache markers in a request-local plan."""
    count = sum(
        1
        for message in messages
        if isinstance(message, dict) and "cache_control" in message
    )
    count += sum(
        1
        for message in messages
        if isinstance(message, dict) and isinstance(message.get("content"), list)
        for part in message["content"]
        if isinstance(part, dict) and "cache_control" in part
    )
    return count + sum(
        1 for tool in tools if isinstance(tool, dict) and "cache_control" in tool
    )


def _completed_transaction_endpoint_indexes(
    messages: List[Dict[str, Any]], *, native_anthropic: bool,
) -> List[int]:
    """Select legal ends of completed tool runs and ordinary turns."""
    endpoints: List[int] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        if not isinstance(message, dict) or message.get("role") == "system":
            index += 1
            continue

        if message.get("role") == "assistant" and message.get("tool_calls"):
            result_start = index + 1
            result_end = result_start
            while result_end < len(messages):
                result = messages[result_end]
                if not isinstance(result, dict) or result.get("role") != "tool":
                    break
                result_end += 1
            if result_end > result_start:
                endpoint = result_end - 1
                if _can_carry_marker(messages[endpoint], native_anthropic):
                    endpoints.append(endpoint)
            index = result_end
            continue

        if message.get("role") == "tool":
            while index < len(messages):
                result = messages[index]
                if not isinstance(result, dict) or result.get("role") != "tool":
                    break
                index += 1
            continue

        if message.get("role") == "user" and index + 1 < len(messages):
            index += 1
            continue

        if (
            message.get("role") == "assistant"
            and message.get("content") in (None, "")
        ):
            index += 1
            continue

        if _can_carry_marker(message, native_anthropic):
            endpoints.append(index)
        index += 1
    return endpoints


def _strip_cache_control_cow(
    api_messages: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Copy-on-write variant of :func:`strip_anthropic_cache_control`.

    Returns a shallow-copied message list where ONLY messages carrying
    existing ``cache_control`` markers or decoration-produced text lists are
    copied and normalized; unmarked messages (including multi-MB base64 media
    payloads) are kept as shared references without ``copy.deepcopy``.
    """
    messages = list(api_messages or [])
    for idx, msg in enumerate(messages):
        if not isinstance(msg, dict):
            continue
        has_top_marker = "cache_control" in msg
        content = msg.get("content")
        is_list = isinstance(content, list)
        has_part_marker = is_list and any(
            isinstance(part, dict) and "cache_control" in part for part in content
        )
        cleaned_content = content
        if has_part_marker:
            cleaned_content = [
                {k: v for k, v in part.items() if k != "cache_control"}
                if isinstance(part, dict) and "cache_control" in part
                else part
                for part in content
            ]
        decoration_shape = bool(
            is_list
            and cleaned_content
            and all(
                isinstance(part, dict)
                and part.get("type", "text") == "text"
                and isinstance(part.get("text"), str)
                and set(part.keys()) <= {"type", "text"}
                for part in cleaned_content
            )
            and (
                len(cleaned_content) == 1
                or (msg.get("role") == "system" and len(cleaned_content) == 2)
            )
        )
        if not has_top_marker and not has_part_marker and not decoration_shape:
            continue
        copied = dict(msg)
        copied.pop("cache_control", None)
        if decoration_shape:
            copied["content"] = "".join(part["text"] for part in cleaned_content)
        elif has_part_marker:
            copied["content"] = cleaned_content
        messages[idx] = copied
    return messages


def build_prompt_cache_plan(
    api_messages: List[Dict[str, Any]],
    tools: List[Dict[str, Any]] | None,
    *,
    cache_ttl: str = "5m",
    native_anthropic: bool = False,
    static_system_prefix: str | None = None,
    direct_native_tool_cache: bool = False,
    model: str | None = None,
) -> PromptCachePlan:
    """Build isolated cache sections for one resolved request destination."""
    messages = _strip_cache_control_cow(api_messages or [])
    planned_tools = strip_anthropic_tool_cache_control(tools)

    if not direct_native_tool_cache or not planned_tools:
        planned_messages = apply_anthropic_cache_control(
            messages,
            cache_ttl=cache_ttl,
            native_anthropic=native_anthropic,
            static_system_prefix=static_system_prefix,
            model=model,
        )
        return PromptCachePlan(messages=planned_messages, tools=planned_tools)

    marker = _build_marker(cache_ttl, model=model)
    if (
        messages
        and isinstance(messages[0], dict)
        and messages[0].get("role") == "system"
    ):
        # Tool-cache layout: only the static prefix carries a system-side
        # marker; the volatile suffix's budget is spent on the tools array.
        # Fall back to marking the whole system message when static_system_prefix
        # is absent or mismatched so direct native Anthropic never emits 0
        # system cache markers.
        messages[0] = copy.deepcopy(messages[0])
        _apply_system_cache_markers(
            messages[0],
            marker,
            static_system_prefix,
            native_anthropic=True,
            mark_suffix=False,
            fallback_to_whole=True,
        )
    if isinstance(planned_tools[-1], dict):
        planned_tools[-1] = dict(planned_tools[-1])
    planned_tools[-1]["cache_control"] = dict(marker)
    for endpoint in _completed_transaction_endpoint_indexes(
        messages,
        native_anthropic=True,
    )[-2:]:
        messages[endpoint] = copy.deepcopy(messages[endpoint])
        _apply_cache_marker(messages[endpoint], marker, native_anthropic=True)

    return PromptCachePlan(messages=messages, tools=planned_tools)


def apply_anthropic_cache_control(
    api_messages: List[Dict[str, Any]],
    cache_ttl: str = "5m",
    native_anthropic: bool = False,
    static_system_prefix: str | None = None,
    model: str | None = None,
) -> List[Dict[str, Any]]:
    """Apply Anthropic cache-control markers to API messages.

    When ``static_system_prefix`` exactly matches the beginning of a string
    system prompt, it receives an early marker and the full system prompt gets
    a trailing marker. The remaining two markers target the latest cacheable
    non-system messages. Without that prefix, the legacy system-and-3 layout
    is retained.

    Returns:
        Shallow copy of message list with selective deep copies of modified messages.
    """
    if not api_messages:
        return list(api_messages) if isinstance(api_messages, list) else api_messages

    messages = list(api_messages)
    marker = _build_marker(cache_ttl, model=model)

    breakpoints_used = 0

    if messages[0].get("role") == "system":
        messages[0] = copy.deepcopy(messages[0])
        breakpoints_used = _apply_system_cache_markers(
            messages[0],
            marker,
            static_system_prefix,
            native_anthropic=native_anthropic,
        )

    remaining = 4 - breakpoints_used
    non_sys = [
        i
        for i in range(len(messages))
        if messages[i].get("role") != "system"
        and _can_carry_marker(messages[i], native_anthropic=native_anthropic)
    ]
    for idx in non_sys[-remaining:]:
        messages[idx] = copy.deepcopy(messages[idx])
        _apply_cache_marker(messages[idx], marker, native_anthropic=native_anthropic)

    return messages
