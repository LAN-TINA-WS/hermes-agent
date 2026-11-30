"""OpenAI-compatible facade over Google AI Studio's native Gemini API.

Hermes keeps ``api_mode='chat_completions'`` for the ``gemini`` provider so the
main agent loop can keep using its existing OpenAI-shaped message flow.
This adapter is the transport shim that converts those OpenAI-style
``messages[]`` / ``tools[]`` requests into Gemini's native
``models/{model}:generateContent`` schema and converts the responses back.

Why this exists
---------------
Google's OpenAI-compatible endpoint has been brittle for Hermes's multi-turn
agent/tool loop (auth churn, tool-call replay quirks, thought-signature
requirements).  The native Gemini API is the canonical path and avoids the
OpenAI-compat layer entirely.
"""

from __future__ import annotations

import asyncio
import base64
import gzip
import hashlib
import json
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Dict, Iterator, List, Optional, Set, Tuple

import httpx

from agent.bounded_response import read_streaming_error_body
from agent.gemini_schema import sanitize_gemini_tool_parameters

logger = logging.getLogger(__name__)

try:
    import hermes_cli as _hermes_cli

    _HERMES_VERSION = str(_hermes_cli.__version__)
except Exception:
    _HERMES_VERSION = "0.0.0"

DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"

# Published max output-token ceiling shared by modern Gemini text models
# (2.5 + 3.x + 4.x: 65,536). Used as the default when the caller passes
# max_tokens=None, because Gemini's native API otherwise applies a low
# internal default and truncates output (unlike OpenAI-compat endpoints where
# an omitted limit means full budget).
GEMINI_DEFAULT_MAX_OUTPUT_TOKENS = 65536


def bare_gemini_model_id(model: str) -> str:
    """Strip Gemini's own provider prefix from an aggregator-style model id."""
    name = (model or "").strip()
    lowered = name.lower()
    for prefix in ("google/", "gemini/"):
        if lowered.startswith(prefix):
            return name[len(prefix):].strip() or name
    return name


def _is_vertex_host(host: str) -> bool:
    """Vertex 主机判定：裸主机、单区域前缀、us/eu 多区域 rep 域名。"""
    host = (host or "").lower()
    return (
        host == "aiplatform.googleapis.com"
        or host.endswith("-aiplatform.googleapis.com")
        or (host.startswith("aiplatform.") and host.endswith(".rep.googleapis.com"))
    )


_CUSTOM_NATIVE_GEMINI_LOCK = threading.RLock()
_CUSTOM_NATIVE_GEMINI_CACHE: Tuple[
    Optional[str],
    Optional[int],
    Optional[int],
    frozenset,
    Dict[str, frozenset],
] = (
    None,
    None,
    None,
    frozenset(),
    {},
)


def _normalize_gemini_base_url(base_url: str) -> str:
    """Normalize a base URL for Gemini native matching while preserving path case.

    Lowercases only the scheme and network location (host/port) and strips any
    trailing slash on the path so case-sensitive relay paths (e.g. ``/v1Beta``
    or custom prefixes) are never mangled.
    """
    raw = str(base_url or "").strip()
    if not raw:
        return ""
    from urllib.parse import urlsplit, urlunsplit

    parsed = urlsplit(raw)
    if parsed.scheme and parsed.netloc:
        return urlunsplit((
            parsed.scheme.lower(),
            parsed.netloc.lower(),
            parsed.path.rstrip("/"),
            parsed.query,
            parsed.fragment,
        ))
    return raw.rstrip("/")


def _normalize_gemini_provider_slug(provider: str) -> str:
    """Normalize a provider identifier for provider-scoped ``gemini_native`` lookup."""
    slug = str(provider or "").strip().lower()
    if slug.startswith("custom:"):
        slug = slug.split(":", 1)[1].strip()
    return slug.replace("_", "-")


def _is_official_google_gemini_base_url(base_url: str) -> bool:
    """Return True only for official Google AI Studio or Vertex AI Gemini REST endpoints."""
    normalized = str(base_url or "").strip().rstrip("/").lower()
    if not normalized:
        return False
    from urllib.parse import urlsplit
    parsed = urlsplit(normalized)
    host = parsed.hostname or ""
    if host == "generativelanguage.googleapis.com":
        return not parsed.path.endswith("/openai")
    return (
        _is_vertex_host(host)
        and "/projects/" in parsed.path
        and "/locations/" in parsed.path
        and parsed.path.endswith("/publishers/google")
    )


def _custom_native_gemini_registry() -> Tuple[frozenset, Dict[str, frozenset]]:
    """Return ``(urls, provider_slug_to_urls)`` for custom providers declaring ``gemini_native: true``."""
    global _CUSTOM_NATIVE_GEMINI_CACHE
    try:
        from hermes_constants import get_hermes_home
        cfg_path = Path(get_hermes_home()) / "config.yaml"
        path_str = str(cfg_path)
        st = cfg_path.stat()
        mtime_ns = st.st_mtime_ns
        size = st.st_size
    except OSError:
        return frozenset(), {}
    except Exception:
        return frozenset(), {}

    with _CUSTOM_NATIVE_GEMINI_LOCK:
        cached_path, cached_mtime, cached_size, cached_urls, cached_providers = (
            _CUSTOM_NATIVE_GEMINI_CACHE
        )
        if cached_path == path_str and cached_mtime == mtime_ns and cached_size == size:
            return cached_urls, cached_providers

        urls: Set[str] = set()
        non_native_urls: Set[str] = set()
        provider_urls_mut: Dict[str, Set[str]] = {}
        try:
            import yaml
            data = yaml.safe_load(cfg_path.read_text(encoding="utf-8", errors="replace")) or {}
            if isinstance(data, dict):
                entries: List[Tuple[List[str], Dict[str, Any]]] = []
                providers_cfg = data.get("providers")
                if isinstance(providers_cfg, dict):
                    for key, entry in providers_cfg.items():
                        if isinstance(entry, dict):
                            slugs = [str(key or "")]
                            if entry.get("name"):
                                slugs.append(str(entry["name"]))
                            if entry.get("provider_key"):
                                slugs.append(str(entry["provider_key"]))
                            entries.append((slugs, entry))
                custom_list = data.get("custom_providers")
                if isinstance(custom_list, list):
                    for entry in custom_list:
                        if isinstance(entry, dict):
                            slugs = []
                            if entry.get("provider_key"):
                                slugs.append(str(entry["provider_key"]))
                            if entry.get("name"):
                                slugs.append(str(entry["name"]))
                            entries.append((slugs, entry))
                for raw_slugs, entry in entries:
                    if entry.get("enabled") is False:
                        continue
                    is_native_entry = entry.get("gemini_native") is True
                    for url_key in ("base_url", "url", "api"):
                        raw_url = entry.get(url_key)
                        if isinstance(raw_url, str) and raw_url.strip():
                            norm = _normalize_gemini_base_url(raw_url)
                            if norm and not norm.lower().endswith("/openai"):
                                if is_native_entry:
                                    urls.add(norm)
                                    for raw_slug in raw_slugs:
                                        slug = _normalize_gemini_provider_slug(raw_slug)
                                        if slug:
                                            provider_urls_mut.setdefault(slug, set()).add(norm)
                                else:
                                    non_native_urls.add(norm)
                            break
        except Exception:
            urls = set()
            non_native_urls = set()
            provider_urls_mut = {}

        # Only unambiguous URLs (not also configured by a non-native custom
        # provider) qualify for bare "custom" / empty-provider URL fallback.
        result_urls = frozenset(urls - non_native_urls)
        result_providers = {k: frozenset(v) for k, v in provider_urls_mut.items()}
        _CUSTOM_NATIVE_GEMINI_CACHE = (
            path_str,
            mtime_ns,
            size,
            result_urls,
            result_providers,
        )
        return result_urls, result_providers


def _custom_native_gemini_base_urls() -> frozenset:
    """Return normalized base URLs of custom providers explicitly declaring ``gemini_native: true``."""
    urls, _ = _custom_native_gemini_registry()
    return urls


def is_native_gemini_base_url(base_url: str, provider: str = "") -> bool:
    """Return True when the endpoint speaks Gemini's native REST API.

    Official Google AI Studio and Vertex AI endpoints always take the fast path
    unchanged. Third-party custom providers only opt in when their config block
    explicitly declares ``gemini_native: true``. When ``provider`` is given and
    is not bare ``"custom"``, matching is scoped strictly to that provider's
    configured URL so two custom providers sharing one relay URL never collide.
    """
    normalized = _normalize_gemini_base_url(base_url)
    if not normalized:
        return False
    if _is_official_google_gemini_base_url(base_url):
        return True
    if normalized.lower().endswith("/openai"):
        return False
    urls, provider_urls = _custom_native_gemini_registry()
    prov_raw = str(provider or "").strip().lower()
    if prov_raw and prov_raw != "custom":
        slug = _normalize_gemini_provider_slug(prov_raw)
        if not slug:
            return False
        matched_urls = provider_urls.get(slug)
        return bool(matched_urls and normalized in matched_urls)
    return normalized in urls


def probe_gemini_tier(
    api_key: str,
    base_url: str = DEFAULT_GEMINI_BASE_URL,
    *,
    model: str = "gemini-3.6-flash",
    timeout: float = 10.0,
) -> str:
    """Probe a Google AI Studio API key and return its tier.

    Returns one of:

    - ``"free"``    -- key is on the free tier (unusable with Hermes)
    - ``"paid"``    -- key is on a paid tier
    - ``"unknown"`` -- probe failed; callers should proceed without blocking.
    """
    key = (api_key or "").strip()
    if not key:
        return "unknown"

    normalized_base = str(base_url or DEFAULT_GEMINI_BASE_URL).strip().rstrip("/")
    if not normalized_base:
        normalized_base = DEFAULT_GEMINI_BASE_URL
    if normalized_base.lower().endswith("/openai"):
        normalized_base = normalized_base[: -len("/openai")]

    url = f"{normalized_base}/models/{model}:generateContent"
    payload = {
        "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
        "generationConfig": {"maxOutputTokens": 1},
    }

    try:
        with httpx.Client(timeout=timeout) as client:
            resp = client.post(
                url,
                params={"key": key},
                json=payload,
                headers={
                    "Content-Type": "application/json",
                    "X-Goog-Api-Client": f"hermes-agent/{_HERMES_VERSION}",
                },
            )
    except Exception as exc:
        logger.debug("probe_gemini_tier: network error: %s", exc)
        return "unknown"

    headers_lower = {k.lower(): v for k, v in resp.headers.items()}
    rpd_header = headers_lower.get("x-ratelimit-limit-requests-per-day")
    if rpd_header:
        try:
            rpd_val = int(rpd_header)
        except (TypeError, ValueError):
            rpd_val = None
        # Published free-tier daily caps (Dec 2025):
        #   gemini-2.5-pro: 100, gemini-2.5-flash: 250, flash-lite: 1000
        # Tier 1 starts at ~1500+ for Flash. We treat <= 1000 as free.
        if rpd_val is not None and rpd_val <= 1000:
            return "free"
        if rpd_val is not None and rpd_val > 1000:
            return "paid"

    if resp.status_code == 429:
        body_text = ""
        try:
            body_text = resp.text or ""
        except Exception:
            body_text = ""
        if "free_tier" in body_text.lower():
            return "free"
        return "paid"

    if 200 <= resp.status_code < 300:
        return "paid"

    return "unknown"


def is_free_tier_quota_error(error_message: str) -> bool:
    """Return True when a Gemini 429 message indicates free-tier exhaustion."""
    if not error_message:
        return False
    return "free_tier" in error_message.lower()


_FREE_TIER_GUIDANCE = (
    "\n\nYour Google API key is on the free tier (a few hundred requests/day "
    "for Gemini Flash models). Hermes typically makes 3-10 API calls per user turn, "
    "so the free tier is exhausted in a handful of messages and cannot sustain "
    "an agent session. Enable billing on your Google Cloud project and "
    "regenerate the key in a billing-enabled project: "
    "https://aistudio.google.com/apikey"
)


def is_standard_key_auth_error(
    status: int, error_message: str, reason: str = ""
) -> bool:
    """Return True when a Gemini 401 indicates Google rejected the key TYPE.

    Google began rejecting unrestricted legacy "Standard" Google Cloud API
    keys on the Gemini API on June 19, 2026, and ALL Standard keys stop
    working in September 2026. The rejection surfaces as a misleading 401
    telling the user to supply an OAuth 2 access token ("Request had invalid
    authentication credentials. Expected OAuth 2 access token, login cookie
    or other valid authentication credential."), optionally carrying
    ``google.rpc.ErrorInfo`` reason ``ACCESS_TOKEN_TYPE_UNSUPPORTED``.

    Scoped narrowly so a plain bad key (reason ``API_KEY_INVALID``,
    "API key not valid") keeps its existing message.
    """
    if status != 401:
        return False
    if reason == "ACCESS_TOKEN_TYPE_UNSUPPORTED":
        return True
    return "expected oauth 2 access token" in (error_message or "").lower()


_STANDARD_KEY_GUIDANCE = (
    "\n\nGoogle Gemini rejected this API key's type — you do NOT need OAuth. "
    "Google began rejecting legacy 'Standard' Google Cloud keys for the "
    "Gemini API on June 19, 2026, and all Standard keys stop working in "
    "September 2026. Open https://aistudio.google.com/api-keys, check the "
    "key's type and status, and create a replacement Gemini API key (or, as "
    "a temporary bridge, restrict the Standard key to "
    "generativelanguage.googleapis.com). Then update GEMINI_API_KEY / "
    "GOOGLE_API_KEY in ~/.hermes/.env and restart your session. "
    "Details: https://ai.google.dev/gemini-api/docs/api-key"
)


class GeminiAPIError(Exception):
    """Error shape compatible with Hermes retry/error classification."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "gemini_api_error",
        status_code: Optional[int] = None,
        response: Optional[httpx.Response] = None,
        retry_after: Optional[float] = None,
        details: Optional[Dict[str, Any]] = None,
        body: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.response = response
        self.retry_after = retry_after
        self.details = details or {}
        self.body = body


def _coerce_content_to_text(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        pieces: List[str] = []
        for part in content:
            if isinstance(part, str):
                pieces.append(part)
            elif isinstance(part, dict) and part.get("type") == "text":
                text = part.get("text")
                if isinstance(text, str):
                    pieces.append(text)
        return "\n".join(pieces)
    return str(content)


_INPUT_AUDIO_MIME_BY_FORMAT = {
    "mp3": "audio/mpeg",
    "wav": "audio/wav",
    "m4a": "audio/mp4",
    "aac": "audio/aac",
    "ogg": "audio/ogg",
    "oga": "audio/ogg",
    "opus": "audio/opus",
    "flac": "audio/flac",
    "webm": "audio/webm",
    "weba": "audio/webm",
}


def _decode_data_url_to_inline_data(url: str) -> Optional[Dict[str, Any]]:
    if not isinstance(url, str) or not url.startswith("data:"):
        return None
    try:
        header, encoded = url.split(",", 1)
        mime = header.split(":", 1)[1].split(";", 1)[0].strip()
        if not mime:
            return None
        if ";base64" in header.lower():
            # Reuse validated base64 directly without decode+re-encode copies
            # of multi-MB images/video on every conversation turn.
            cleaned = "".join(encoded.split())
            if not cleaned:
                return None
            base64.b64decode(cleaned, validate=True)
            b64_out = cleaned
        else:
            from urllib.parse import unquote_to_bytes

            raw = unquote_to_bytes(encoded)
            b64_out = base64.b64encode(raw).decode("ascii")
    except Exception:
        return None
    return {
        "inlineData": {
            "mimeType": mime,
            "data": b64_out,
        }
    }


def _url_to_file_data(url: str, fallback_mime: str = "") -> Optional[Dict[str, Any]]:
    if not isinstance(url, str):
        return None
    u = url.strip()
    if not u.startswith("gs://"):
        return None
    import mimetypes

    guessed, _ = mimetypes.guess_type(u)
    mime = fallback_mime or guessed or "application/octet-stream"
    return {"fileData": {"fileUri": u, "mimeType": mime}}


def _extract_multimodal_parts(content: Any) -> List[Dict[str, Any]]:
    if not isinstance(content, list):
        text = _coerce_content_to_text(content)
        return [{"text": text}] if text else []

    parts: List[Dict[str, Any]] = []
    for item in content:
        if isinstance(item, str):
            parts.append({"text": item})
            continue
        if not isinstance(item, dict):
            continue
        ptype = item.get("type")
        if ptype == "text":
            text = item.get("text")
            if isinstance(text, str) and text:
                parts.append({"text": text})
        elif ptype in {"image_url", "video_url", "audio_url"}:
            payload = item.get(ptype)
            if isinstance(payload, dict):
                url = payload.get("url") or ""
                explicit_mime = str(payload.get("mime_type") or payload.get("mimeType") or "").strip()
            elif isinstance(payload, str):
                url = payload
                explicit_mime = ""
            else:
                url = ""
                explicit_mime = ""
            inline = _decode_data_url_to_inline_data(url)
            if inline is not None:
                parts.append(inline)
            else:
                file_data = _url_to_file_data(url, fallback_mime=explicit_mime)
                if file_data is not None:
                    parts.append(file_data)
        elif ptype in {"file", "document"}:
            fobj = item.get(ptype) if isinstance(item.get(ptype), dict) else item
            src = fobj.get("source") if isinstance(fobj.get("source"), dict) else fobj
            file_data_raw = src.get("file_data") or src.get("data") or ""
            mime = str(src.get("mime_type") or src.get("media_type") or src.get("mimeType") or "").strip()
            if isinstance(file_data_raw, str) and file_data_raw.startswith("data:"):
                inline = _decode_data_url_to_inline_data(file_data_raw)
                if inline is not None:
                    parts.append(inline)
            elif isinstance(file_data_raw, str) and file_data_raw and mime:
                cleaned = "".join(file_data_raw.split())
                try:
                    base64.b64decode(cleaned, validate=True)
                    parts.append({"inlineData": {"mimeType": mime, "data": cleaned}})
                except Exception:
                    pass
            else:
                furi = src.get("url") or src.get("file_uri") or ""
                file_data = _url_to_file_data(str(furi), fallback_mime=mime)
                if file_data is not None:
                    parts.append(file_data)
        elif ptype == "input_audio":
            ia = item.get("input_audio") or {}
            if not isinstance(ia, dict):
                continue
            data = ia.get("data") or ""
            fmt = str(ia.get("format") or "wav").strip().lower()
            if not isinstance(data, str) or not data:
                continue
            mime = _INPUT_AUDIO_MIME_BY_FORMAT.get(
                fmt,
                fmt if "/" in fmt else f"audio/{fmt}",
            )
            cleaned = "".join(data.split())
            try:
                base64.b64decode(cleaned, validate=True)
            except Exception:
                continue
            parts.append(
                {
                    "inlineData": {
                        "mimeType": mime,
                        "data": cleaned,
                    }
                }
            )
    return parts


def _tool_call_extra_signature(tool_call: Dict[str, Any]) -> Optional[str]:
    extra = tool_call.get("extra_content") or {}
    if not isinstance(extra, dict):
        return None
    google = extra.get("google") or extra.get("thought_signature")
    if isinstance(google, dict):
        sig = google.get("thought_signature") or google.get("thoughtSignature")
        return str(sig) if isinstance(sig, str) and sig else None
    if isinstance(google, str) and google:
        return google
    return None


# Stands in for a model turn that never arrived (stream failure / interrupt /
# quota fallback) when history leaves a human user text turn directly after a
# tool-result turn. Interposed between the two user contents so the request
# stays alternation-valid while the user's message remains a turn of its own.
# Mirrors gemini-cli's INTERRUPTED_RESPONSE_PLACEHOLDER (gemini-cli#28700).
_INTERRUPTED_RESPONSE_PLACEHOLDER = (
    "[The previous response was interrupted before it completed.]"
)
_RESUMED_HISTORY_USER_PLACEHOLDER = "[Conversation history resumed.]"
_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator"

_REJECTED_SIGS_LOCK = threading.RLock()
_SESSION_REJECTED_SIGS: Dict[str, List[str]] = {}
_REJECTED_SIGS_LOADED_PATH: Optional[str] = None
_MAX_TRACKED_SESSIONS = 64
_MAX_SIGS_PER_SESSION = 512

_GZIP_MIN_BYTES = 16384
_GZIP_DISABLED_HOSTS: Set[str] = set()
_HTTPX_CLIENT_TYPE = httpx.Client


def _thought_signature_scope(base_url: str) -> str:
    """Group endpoints by incompatible thoughtSignature validation domains."""
    from urllib.parse import urlsplit

    parsed = urlsplit(str(base_url or "").strip().lower())
    host = parsed.hostname or ""
    if host == "generativelanguage.googleapis.com":
        return "aistudio"
    if _is_vertex_host(host):
        match = re.search(r"/projects/([^/]+)/", parsed.path)
        if match:
            return f"vertex:{match.group(1)}"
        return "vertex"
    return f"host:{host or 'unknown'}"


def _signature_fingerprint(scope: str, sig: str) -> str:
    raw = f"{scope}\n{sig}".encode("utf-8", errors="replace")
    return hashlib.sha256(raw).hexdigest()[:24]


def _rejected_sigs_cache_path() -> Optional[Path]:
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home()) / "cache" / "gemini_rejected_thought_sigs.json"
    except Exception:
        return None


def _ensure_rejected_sigs_loaded_locked() -> Optional[Path]:
    global _REJECTED_SIGS_LOADED_PATH
    cache_path = _rejected_sigs_cache_path()
    path_str = str(cache_path) if cache_path is not None else None
    if path_str == _REJECTED_SIGS_LOADED_PATH:
        return cache_path
    _SESSION_REJECTED_SIGS.clear()
    _REJECTED_SIGS_LOADED_PATH = path_str
    if cache_path is None or not cache_path.exists():
        return cache_path
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8", errors="replace"))
        if isinstance(data, dict):
            for sid, fps in list(data.items())[-_MAX_TRACKED_SESSIONS:]:
                if isinstance(sid, str) and sid.strip() and isinstance(fps, list):
                    cleaned = [str(fp) for fp in fps if isinstance(fp, str) and fp]
                    if cleaned:
                        _SESSION_REJECTED_SIGS[sid] = cleaned[-_MAX_SIGS_PER_SESSION:]
    except Exception:
        pass
    return cache_path


def _save_rejected_sigs_locked(cache_path: Optional[Path]) -> None:
    if cache_path is None:
        return
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = cache_path.with_suffix(".tmp")
        tmp_path.write_text(
            json.dumps(_SESSION_REJECTED_SIGS, ensure_ascii=False),
            encoding="utf-8",
        )
        os.replace(tmp_path, cache_path)
    except Exception:
        pass


def clear_rejected_thought_signatures_cache() -> None:
    """Clear in-memory rejected signature caches (primarily for unit tests)."""
    global _REJECTED_SIGS_LOADED_PATH, _CUSTOM_NATIVE_GEMINI_CACHE
    with _REJECTED_SIGS_LOCK:
        _SESSION_REJECTED_SIGS.clear()
        _REJECTED_SIGS_LOADED_PATH = None
    with _CUSTOM_NATIVE_GEMINI_LOCK:
        _CUSTOM_NATIVE_GEMINI_CACHE = (None, None, None, frozenset(), {})
    _GZIP_DISABLED_HOSTS.clear()


def _known_rejected_fingerprints(
    session_id: str, local_rejected: Optional[Set[str]]
) -> Set[str]:
    known: Set[str] = set(local_rejected or ())
    sid = str(session_id or "").strip()
    if not sid:
        return known
    with _REJECTED_SIGS_LOCK:
        _ensure_rejected_sigs_loaded_locked()
        known.update(_SESSION_REJECTED_SIGS.get(sid) or ())
    return known


def _record_rejected_signatures(
    base_url: str,
    stripped_sigs: List[str],
    *,
    local_rejected: Optional[Set[str]],
    session_id: str,
) -> None:
    if not stripped_sigs:
        return
    scope = _thought_signature_scope(base_url)
    fps = [_signature_fingerprint(scope, s) for s in stripped_sigs if s]
    if not fps:
        return
    if local_rejected is not None:
        local_rejected.update(fps)
    sid = str(session_id or "").strip()
    if not sid:
        return
    with _REJECTED_SIGS_LOCK:
        cache_path = _ensure_rejected_sigs_loaded_locked()
        existing = _SESSION_REJECTED_SIGS.pop(sid, [])
        seen = set(existing)
        for fp in fps:
            if fp not in seen:
                existing.append(fp)
                seen.add(fp)
        _SESSION_REJECTED_SIGS[sid] = existing[-_MAX_SIGS_PER_SESSION:]
        while len(_SESSION_REJECTED_SIGS) > _MAX_TRACKED_SESSIONS:
            oldest_sid = next(iter(_SESSION_REJECTED_SIGS))
            _SESSION_REJECTED_SIGS.pop(oldest_sid, None)
        _save_rejected_sigs_locked(cache_path)


def _prestrip_known_rejected_thought_signatures(
    request: Dict[str, Any],
    *,
    base_url: str,
    local_rejected: Optional[Set[str]],
    session_id: str,
) -> int:
    """Replace previously-rejected signatures before sending so turns avoid repeat HTTP 400s."""
    known = _known_rejected_fingerprints(session_id, local_rejected)
    if not known:
        return 0
    scope = _thought_signature_scope(base_url)
    replaced = 0
    for content in request.get("contents") or []:
        if not isinstance(content, dict):
            continue
        for part in content.get("parts") or []:
            if not isinstance(part, dict):
                continue
            sig = part.get("thoughtSignature")
            if isinstance(sig, str) and sig and sig != _SKIP_THOUGHT_SIGNATURE:
                if _signature_fingerprint(scope, sig) in known:
                    part["thoughtSignature"] = _SKIP_THOUGHT_SIGNATURE
                    replaced += 1
    if replaced:
        logger.debug(
            "Pre-stripped %d previously rejected thoughtSignature(s) for %s",
            replaced,
            scope,
        )
    return replaced


def _is_thought_signature_error(status_code: int, body_text: str) -> bool:
    if status_code != 400:
        return False
    low = (body_text or "").lower()
    return (
        "thought signature" in low
        or "thought_signature" in low
        or "thoughtsignature" in low
    )


def _strip_thought_signatures_for_retry(
    request: Dict[str, Any],
    *,
    stripped_out: Optional[List[str]] = None,
) -> bool:
    """Replace provider-specific thoughtSignature tokens with Google's bypass sentinel.

    Returns True if at least one non-sentinel signature was replaced so the caller
    can retry once when a session is switched across Vertex AI <-> AI Studio or
    across Gemini models with incompatible signing keys.
    """
    changed = False
    for content in request.get("contents") or []:
        if not isinstance(content, dict):
            continue
        for part in content.get("parts") or []:
            if not isinstance(part, dict):
                continue
            sig = part.get("thoughtSignature")
            if isinstance(sig, str) and sig and sig != _SKIP_THOUGHT_SIGNATURE:
                if stripped_out is not None:
                    stripped_out.append(sig)
                part["thoughtSignature"] = _SKIP_THOUGHT_SIGNATURE
                changed = True
    return changed

# Gemini 4 (Argon) leaked-thinking sentinel observed on Vertex native SSE and
# replayed history when prior un-thought-tagged turns trigger few-shot mimicry.
_LEAKED_THINKING_SENTINEL = "[::-1]Thinking Process:"
_PLAIN_THINKING_HEADER_RE = re.compile(r"^\s*Thinking Process:\s*\r?\n")
_TOP_OUTLINE_STEP_RE = re.compile(r"^\d+\.\s+(?:\*\*)?[A-Za-z\"'`(\[]")
_GLUED_REPLY_BOUNDARY_RE = re.compile(
    r"(?<![0-9.])([.!~?])"
    r"(?=(?:[《「【#\u4e00-\u9fff]"
    r"|\*\*[《「【\u4e00-\u9fff0-9A-Za-z]"
    r"|[0-9]{2,}[_A-Za-z0-9`]*\s+[\u4e00-\u9fff]))"
)


def _strip_leaked_trailing_bracket(text: str) -> str:
    """Strip the closing ']' appended to '[::-1]Thinking Process:...]' prose."""
    stripped = text.rstrip()
    if not stripped.endswith("]"):
        return text
    # Avoid touching legitimate Markdown links or array literals at end of prose.
    tail = stripped[:-1]
    if tail.endswith(("]", "`")) or tail.rfind("[") > tail.rfind("\n"):
        return text
    return tail


def _find_glued_reply_split(line: str) -> Optional[int]:
    """Return index inside the final outline bullet where glued CJK prose starts."""
    for match in _GLUED_REPLY_BOUNDARY_RE.finditer(line):
        split_at = match.end(1)
        # Never split inside inline code spans (`...`).
        if line[:split_at].count("`") % 2 != 0:
            continue
        return split_at
    return None


def _split_leaked_thinking_stop(text_without_rev_prefix: str) -> tuple[str, str]:
    """Split a leaked non-tool 'Thinking Process:...' body into (thought, visible).

    Designed strictly conservatively: only invoked when the unambiguous
    ``[::-1]Thinking Process:`` prefix was present, and falls back losslessly
    to returning the cleaned body as ``visible`` when no clear outline-to-reply
    boundary exists so user-facing answers are never discarded.
    """
    cleaned = _strip_leaked_trailing_bracket(text_without_rev_prefix)
    lines = cleaned.splitlines(keepends=True)
    if not lines:
        return "", cleaned.strip()

    first_non_outline_idx: Optional[int] = None
    last_outline_idx = 0
    for idx in range(1, len(lines)):
        ln = lines[idx]
        if not ln.strip():
            continue
        if ln.startswith((" ", "\t")) or _TOP_OUTLINE_STEP_RE.match(ln):
            last_outline_idx = idx
            continue
        first_non_outline_idx = idx
        break

    if last_outline_idx > 0:
        glue_at = _find_glued_reply_split(lines[last_outline_idx])
        if glue_at is not None:
            thought = "".join(lines[:last_outline_idx]) + lines[last_outline_idx][:glue_at]
            visible = lines[last_outline_idx][glue_at:] + "".join(lines[last_outline_idx + 1:])
            if visible.strip():
                return thought.strip(), visible.strip()

    if first_non_outline_idx is not None:
        thought = "".join(lines[:first_non_outline_idx]).strip()
        visible = "".join(lines[first_non_outline_idx:]).strip()
        if visible:
            return thought, visible

    # Lossless fallback: strip the leading "Thinking Process:" header while
    # keeping the rest as visible text so the user never receives an empty reply.
    fallback_visible = re.sub(r"^\s*Thinking Process:\s*", "", cleaned).strip()
    return "", (fallback_visible or cleaned.strip())


def _sanitize_replayed_assistant_text(text: str, *, has_tool_calls: bool) -> str:
    """Clean historical leaked-thinking prefixes before replaying to Gemini."""
    if not isinstance(text, str) or not text:
        return text
    stripped = text.lstrip()
    if has_tool_calls:
        if stripped.startswith(_LEAKED_THINKING_SENTINEL) or _PLAIN_THINKING_HEADER_RE.match(text):
            return ""
        return text
    if not stripped.startswith(_LEAKED_THINKING_SENTINEL):
        return text
    body = stripped[len("[::-1]"):]
    _, visible = _split_leaked_thinking_stop(body)
    return visible or "..."


class _GeminiLeakedThoughtFilter:
    """Per-response state machine catching '[::-1]Thinking Process:' on plain text."""

    def __init__(self) -> None:
        self._state: str = "init"  # "init" | "normal" | "leaked"
        self._init_buf: str = ""
        self._leaked_buf: List[str] = []
        self.finalized: bool = False

    def feed_text(self, text: str) -> tuple[str, str]:
        """Return ``(visible_content_delta, reasoning_delta)``."""
        if not text:
            return "", ""
        if self._state == "normal":
            return text, ""
        if self._state == "leaked":
            self._leaked_buf.append(text)
            return "", text

        self._init_buf += text
        cand = self._init_buf.lstrip()
        if not cand:
            return "", ""
        if cand.startswith(_LEAKED_THINKING_SENTINEL):
            self._state = "leaked"
            body = cand[len("[::-1]"):]
            self._init_buf = ""
            self._leaked_buf.append(body)
            return "", body
        if _LEAKED_THINKING_SENTINEL.startswith(cand):
            return "", ""

        self._state = "normal"
        flushed = self._init_buf
        self._init_buf = ""
        return flushed, ""

    def finalize(self, *, has_tool_calls: bool) -> tuple[str, Optional[str]]:
        """Flush buffered state at stream end -> ``(final_visible, replace_reasoning)``."""
        self.finalized = True
        if self._state == "init":
            flushed = self._init_buf
            self._init_buf = ""
            self._state = "normal"
            return flushed, None
        if self._state == "normal":
            return "", None

        full_leaked = "".join(self._leaked_buf)
        if has_tool_calls:
            # Tool-call leaked turns contain only internal reasoning before
            # functionCall parts; reasoning was already streamed via deltas.
            return "", None

        thought_part, visible_part = _split_leaked_thinking_stop(full_leaked)
        return visible_part, thought_part


def _translate_tool_call_to_gemini(
    tool_call: Dict[str, Any],
    *,
    allow_fallback_sentinel: bool = True,
) -> Dict[str, Any]:
    fn = tool_call.get("function") or {}
    args_raw = fn.get("arguments", "")
    try:
        args = json.loads(args_raw) if isinstance(args_raw, str) and args_raw else {}
    except json.JSONDecodeError:
        args = {"_raw": args_raw}
    if not isinstance(args, dict):
        args = {"_value": args}

    part: Dict[str, Any] = {
        "functionCall": {
            "name": str(fn.get("name") or ""),
            "args": args,
        }
    }
    thought_signature = _tool_call_extra_signature(tool_call)
    # Fallback sentinel for cross-provider tool_calls (e.g. fallback from
    # xAI/Anthropic to Gemini, where the original tool_call carries no
    # Gemini thoughtSignature). Mirrors gemini_cloudcode_adapter.py:106.
    # For Gemini parallel tool batches where call #1 already carries a real
    # signature, omit the sentinel on calls #2..N per Google's spec.
    if thought_signature:
        part["thoughtSignature"] = thought_signature
    elif allow_fallback_sentinel:
        part["thoughtSignature"] = "skip_thought_signature_validator"
    return part


def _translate_tool_result_to_gemini(
    message: Dict[str, Any],
    tool_name_by_call_id: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    tool_name_by_call_id = tool_name_by_call_id or {}
    tool_call_id = str(message.get("tool_call_id") or "")
    # A tool result can carry the unwrapped internal tool name (for example,
    # an MCP tool invoked through the `tool_call` bridge). Gemini requires
    # functionResponse.name to echo the matching functionCall.name, so the
    # call-id mapping must take precedence over the internal result name.
    name = str(
        tool_name_by_call_id.get(tool_call_id)
        or message.get("name")
        or tool_call_id
        or "tool"
    )
    content = _coerce_content_to_text(message.get("content"))
    try:
        parsed = json.loads(content) if content.strip().startswith(("{", "[")) else None
    except json.JSONDecodeError:
        parsed = None
    response = parsed if isinstance(parsed, dict) else {"output": content}
    # 实测（2026-11-18，gemini-3.8-flash）：把 inlineData 塞进与
    # functionResponse 同一个 Content 会被判 400「Requests ending with a
    # model turn are not supported」。必须让 functionResponse 独占一个
    # user Content，媒体另起独立的 user Content（见 _build_gemini_contents）。
    return {"functionResponse": {"name": name, "response": response}}


def _build_gemini_contents(messages: List[Dict[str, Any]]) -> tuple[List[Dict[str, Any]], Optional[Dict[str, Any]]]:
    system_text_parts: List[str] = []
    contents: List[Dict[str, Any]] = []
    tool_name_by_call_id: Dict[str, str] = {}
    pending_tool_media: List[Dict[str, Any]] = []

    def _flush_pending_tool_media() -> None:
        if pending_tool_media:
            contents.append(
                {"role": "user", "parts": list(pending_tool_media), "_is_tool_media": True}
            )
            pending_tool_media.clear()

    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user")

        if role == "system":
            system_text_parts.append(_coerce_content_to_text(msg.get("content")))
            continue

        if role in {"tool", "function"}:
            contents.append({
                "role": "user",
                "parts": [_translate_tool_result_to_gemini(msg, tool_name_by_call_id=tool_name_by_call_id)],
            })
            # 同一轮并行 tool 调用的全部 functionResponse 必须先合并进同一个 user
            # turn，再统一追加媒体 user turn；否则 functionResponse 会被媒体块打断导致 400。
            for media_part in _extract_multimodal_parts(msg.get("content")):
                if "inlineData" in media_part or "fileData" in media_part:
                    pending_tool_media.append(media_part)
            continue

        _flush_pending_tool_media()

        gemini_role = "model" if role == "assistant" else "user"
        parts: List[Dict[str, Any]] = []

        content_parts = _extract_multimodal_parts(msg.get("content"))
        tool_calls = msg.get("tool_calls") or []
        has_tool_calls = bool(isinstance(tool_calls, list) and tool_calls)
        if role == "assistant":
            sanitized_parts: List[Dict[str, Any]] = []
            for part in content_parts:
                if "text" in part:
                    cleaned_text = _sanitize_replayed_assistant_text(
                        part["text"], has_tool_calls=has_tool_calls
                    )
                    if cleaned_text:
                        sanitized_parts.append({**part, "text": cleaned_text})
                else:
                    sanitized_parts.append(part)
            parts.extend(sanitized_parts)
        else:
            parts.extend(content_parts)

        if isinstance(tool_calls, list):
            dict_tool_calls = [tc for tc in tool_calls if isinstance(tc, dict)]
            batch_has_real_sig = any(_tool_call_extra_signature(tc) for tc in dict_tool_calls)
            for tc_idx, tool_call in enumerate(dict_tool_calls):
                tool_call_id = str(tool_call.get("id") or tool_call.get("call_id") or "")
                tool_name = str(((tool_call.get("function") or {}).get("name") or ""))
                if tool_call_id and tool_name:
                    tool_name_by_call_id[tool_call_id] = tool_name
                parts.append(
                    _translate_tool_call_to_gemini(
                        tool_call,
                        allow_fallback_sentinel=(not batch_has_real_sig and tc_idx == 0),
                    )
                )

        if parts:
            contents.append({"role": gemini_role, "parts": parts})

    _flush_pending_tool_media()

    # Compatibility contract for native Gemini generateContent:
    # 1) Same-role adjacent contents still merge in general (strict user/model
    #    alternation for ordinary text turns and parallel tool-result grouping;
    #    consecutive same-role contents are rejected with HTTP 400 "Please
    #    ensure that multiturn requests alternate between user and model").
    # 2) Exception: do NOT fuse a human user text turn into a preceding user
    #    content that only carries functionResponse parts (or vice versa).
    #    Gemini 3 accepts that fold with HTTP 200 but then reads the trailing
    #    text as a continuation of the tool result — it returns an empty
    #    candidate or "finishes the user's sentence" instead of answering
    #    (same defect gemini-cli fixed in google-gemini/gemini-cli#28700).
    # 3) Because rule 1's HTTP 400 makes two consecutive user contents unsafe
    #    to emit (#55125 — the reason this merge exists), the split pair is
    #    kept API-valid by interposing a placeholder model turn between the
    #    functionResponse content and the human text content, mirroring
    #    gemini-cli's INTERRUPTED_RESPONSE_PLACEHOLDER repair.
    # 4) Parallel tool results (functionResponse + functionResponse) still
    #    merge into one user content — only mixed functionResponse/text is
    #    kept apart.
    merged_contents: List[Dict[str, Any]] = []
    for content in contents:
        is_tool_media = bool(content.pop("_is_tool_media", False))
        same_role = bool(
            merged_contents and merged_contents[-1]["role"] == content["role"]
        )
        if same_role and content["role"] == "user":
            previous_has_function_response = any(
                isinstance(part, dict) and "functionResponse" in part
                for part in merged_contents[-1].get("parts", [])
            )
            current_has_function_response = any(
                isinstance(part, dict) and "functionResponse" in part
                for part in content.get("parts", [])
            )
            if previous_has_function_response != current_has_function_response:
                same_role = False
                bridge_text = (
                    "[Tool media attached below.]"
                    if is_tool_media
                    else _INTERRUPTED_RESPONSE_PLACEHOLDER
                )
                merged_contents.append(
                    {
                        "role": "model",
                        "parts": [{"text": bridge_text}],
                    }
                )

        if same_role:
            merged_contents[-1]["parts"].extend(content["parts"])
        else:
            merged_contents.append(content)
    contents = merged_contents

    # Gemini native generateContent strictly requires `contents` to start with a
    # normal `user` turn (never a `model` turn or an orphan `functionResponse`).
    # After context compaction, history can begin with an `assistant(tool_calls)`
    # message before the compaction summary, which Gemini rejects with HTTP 400:
    # "Please ensure that function call turn comes immediately after a user turn
    # or after a function response turn."
    if contents:
        if contents[0]["role"] != "user":
            contents.insert(
                0,
                {
                    "role": "user",
                    "parts": [{"text": _RESUMED_HISTORY_USER_PLACEHOLDER}],
                },
            )
        elif any(
            isinstance(part, dict) and "functionResponse" in part
            for part in contents[0].get("parts", [])
        ):
            sanitized_leading_parts: List[Dict[str, Any]] = []
            for part in contents[0].get("parts", []):
                if isinstance(part, dict) and "functionResponse" in part:
                    fr = part["functionResponse"] or {}
                    fr_name = str(fr.get("name") or "tool")
                    fr_resp = fr.get("response")
                    sanitized_leading_parts.append(
                        {
                            "text": (
                                f"[Previous tool result ({fr_name}): "
                                f"{json.dumps(fr_resp, ensure_ascii=False)}]"
                            )
                        }
                    )
                else:
                    sanitized_leading_parts.append(part)
            contents[0] = {"role": "user", "parts": sanitized_leading_parts}

    system_instruction = None
    joined_system = "\n".join(part for part in system_text_parts if part).strip()
    if joined_system:
        system_instruction = {"role": "system", "parts": [{"text": joined_system}]}
    return contents, system_instruction


def _translate_tools_to_gemini(tools: Any) -> List[Dict[str, Any]]:
    if not isinstance(tools, list):
        return []
    declarations: List[Dict[str, Any]] = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        fn = tool.get("function") or {}
        if not isinstance(fn, dict):
            continue
        name = fn.get("name")
        if not isinstance(name, str) or not name:
            continue
        decl: Dict[str, Any] = {"name": name}
        description = fn.get("description")
        if isinstance(description, str) and description:
            decl["description"] = description
        parameters = fn.get("parameters")
        if isinstance(parameters, dict):
            decl["parameters"] = sanitize_gemini_tool_parameters(parameters)
        declarations.append(decl)
    return [{"functionDeclarations": declarations}] if declarations else []


def _translate_tool_choice_to_gemini(tool_choice: Any) -> Optional[Dict[str, Any]]:
    if tool_choice is None:
        return None
    if isinstance(tool_choice, str):
        if tool_choice == "auto":
            return {"functionCallingConfig": {"mode": "AUTO"}}
        if tool_choice == "required":
            return {"functionCallingConfig": {"mode": "ANY"}}
        if tool_choice == "none":
            return {"functionCallingConfig": {"mode": "NONE"}}
    if isinstance(tool_choice, dict):
        fn = tool_choice.get("function") or {}
        name = fn.get("name")
        if isinstance(name, str) and name:
            return {"functionCallingConfig": {"mode": "ANY", "allowedFunctionNames": [name]}}
    return None


def _normalize_thinking_config(config: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(config, dict) or not config:
        return None
    budget = config.get("thinkingBudget", config.get("thinking_budget"))
    include = config.get("includeThoughts", config.get("include_thoughts"))
    level = config.get("thinkingLevel", config.get("thinking_level"))
    normalized: Dict[str, Any] = {}
    if isinstance(budget, (int, float)):
        normalized["thinkingBudget"] = int(budget)
    if isinstance(include, bool):
        normalized["includeThoughts"] = include
    if isinstance(level, str) and level.strip():
        normalized["thinkingLevel"] = level.strip().lower()
    return normalized or None


def build_gemini_request(
    *,
    messages: List[Dict[str, Any]],
    tools: Any = None,
    tool_choice: Any = None,
    temperature: Optional[float] = None,
    max_tokens: Optional[int] = None,
    top_p: Optional[float] = None,
    stop: Any = None,
    thinking_config: Any = None,
    model: str = "",
) -> Dict[str, Any]:
    contents, system_instruction = _build_gemini_contents(messages)
    request: Dict[str, Any] = {"contents": contents}
    if system_instruction:
        request["systemInstruction"] = system_instruction

    gemini_tools = _translate_tools_to_gemini(tools)
    if gemini_tools:
        request["tools"] = gemini_tools

    tool_config = _translate_tool_choice_to_gemini(tool_choice)
    if tool_config and gemini_tools:
        request["toolConfig"] = tool_config

    generation_config: Dict[str, Any] = {}
    gemini4 = bare_gemini_model_id(model).lower().startswith("gemini-4")
    if temperature is not None and not gemini4:
        generation_config["temperature"] = temperature
    if max_tokens is not None:
        # Clamp synchronous generateContent maxOutputTokens to the documented
        # 65,536 hard ceiling so retry boosts never emit an HTTP 400 cap.
        generation_config["maxOutputTokens"] = min(int(max_tokens), GEMINI_DEFAULT_MAX_OUTPUT_TOKENS)
    else:
        # Gemini's native generateContent does NOT treat an omitted
        # maxOutputTokens as "use the model's full output budget" — it applies
        # a low internal default and the model stops early with
        # finishReason=MAX_TOKENS, truncating tool calls mid-stream (Hermes
        # then retries 3× and refuses the incomplete call). Every current
        # Gemini text model (2.5 + 3.x, flash / flash-lite / pro) caps at
        # 65,535 output tokens, so default to that ceiling when the caller
        # passes None ("unlimited"). See the OpenAI-compat path where omitting
        # the field genuinely means full budget — that assumption does not
        # hold on the native API.
        generation_config["maxOutputTokens"] = GEMINI_DEFAULT_MAX_OUTPUT_TOKENS
    if top_p is not None and not gemini4:
        generation_config["topP"] = top_p
    if stop:
        generation_config["stopSequences"] = stop if isinstance(stop, list) else [str(stop)]
    normalized_thinking = _normalize_thinking_config(thinking_config)
    if normalized_thinking:
        generation_config["thinkingConfig"] = normalized_thinking
    if generation_config:
        request["generationConfig"] = generation_config

    return request


_GEMINI_CONTENT_FILTER_REASONS = frozenset({
    "SAFETY",
    "RECITATION",
    "PROHIBITED_CONTENT",
    "BLOCKLIST",
    "SPII",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
    "MODEL_ARMOR",
    "ESCALATION",
    "PUP_LIMITED_DISABLED",
})

_GEMINI_ABNORMAL_TOOL_FINISH_REASONS = frozenset({
    "MALFORMED_FUNCTION_CALL",
    "UNEXPECTED_TOOL_CALL",
    "TOO_MANY_TOOL_CALLS",
    "MISSING_THOUGHT_SIGNATURE",
})

_GEMINI_ABNORMAL_ABORT_FINISH_REASONS = frozenset({
    "MALFORMED_RESPONSE",
    "OTHER",
    "UNEXPECTED_ERROR",
})

_GEMINI_PASSTHROUGH_FINISH_REASONS = (
    _GEMINI_ABNORMAL_TOOL_FINISH_REASONS | _GEMINI_ABNORMAL_ABORT_FINISH_REASONS
)


def _map_gemini_finish_reason(reason: str) -> str:
    normalized = str(reason or "").strip().upper()
    if normalized in _GEMINI_CONTENT_FILTER_REASONS:
        return "content_filter"
    if normalized in {"MAX_TOKENS", "CONTINUATION"}:
        return "length"
    if normalized in {"MALFORMED_RESPONSE", "UNEXPECTED_ERROR"}:
        return "error"
    if normalized in {"", "STOP", "OTHER"}:
        return "stop"
    return "stop"


def _format_gemini_finish_refusal(reason_raw: str, finish_message: str = "") -> str:
    reason = str(reason_raw or "").strip().upper()
    msg = str(finish_message or "").strip()
    if reason and msg:
        return f"[{reason}] {msg}"
    if msg:
        return msg
    return f"Gemini blocked generation (reason={reason or 'content_filter'})."


_GEMINI_USAGE_COUNT_KEYS = (
    "promptTokenCount",
    "candidatesTokenCount",
    "thoughtsTokenCount",
    "totalTokenCount",
    "cachedContentTokenCount",
)


def _build_usage_namespace(usage_meta: Any) -> Optional[SimpleNamespace]:
    if not isinstance(usage_meta, dict) or not usage_meta:
        return None
    if not any(
        k in usage_meta and usage_meta.get(k) is not None
        for k in _GEMINI_USAGE_COUNT_KEYS
    ):
        return None
    return SimpleNamespace(
        prompt_tokens=int(usage_meta.get("promptTokenCount") or 0),
        completion_tokens=int(usage_meta.get("candidatesTokenCount") or 0) + int(usage_meta.get("thoughtsTokenCount") or 0),
        completion_tokens_details=SimpleNamespace(reasoning_tokens=int(usage_meta.get("thoughtsTokenCount") or 0)),
        total_tokens=int(usage_meta.get("totalTokenCount") or 0),
        prompt_tokens_details=SimpleNamespace(
            cached_tokens=int(usage_meta.get("cachedContentTokenCount") or 0),
        ),
    )


def _tool_call_extra_from_part(part: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    sig = part.get("thoughtSignature")
    if isinstance(sig, str) and sig:
        return {"google": {"thought_signature": sig}}
    return None


def _empty_response(
    model: str,
    *,
    finish_reason: str = "stop",
    refusal: Optional[str] = None,
    usage_meta: Any = None,
) -> SimpleNamespace:
    message = SimpleNamespace(
        role="assistant",
        content="",
        tool_calls=None,
        reasoning=None,
        reasoning_content=None,
        reasoning_details=None,
        refusal=refusal,
    )
    choice = SimpleNamespace(index=0, message=message, finish_reason=finish_reason)
    usage = _build_usage_namespace(usage_meta)
    return SimpleNamespace(
        id=f"chatcmpl-{uuid.uuid4().hex[:12]}",
        object="chat.completion",
        created=int(time.time()),
        model=model,
        choices=[choice],
        usage=usage,
    )


def translate_gemini_response(resp: Dict[str, Any], model: str) -> SimpleNamespace:
    candidates = resp.get("candidates") or []
    if not isinstance(candidates, list) or not candidates:
        prompt_feedback = resp.get("promptFeedback") or {}
        block_reason = str(prompt_feedback.get("blockReason") or "").strip() if isinstance(prompt_feedback, dict) else ""
        if block_reason:
            refusal_text = _format_gemini_finish_refusal(
                block_reason,
                str(prompt_feedback.get("blockReasonMessage") or ""),
            )
            logger.warning("Gemini prompt blocked on %s (%s): %s", model, block_reason, refusal_text)
            return _empty_response(
                model,
                finish_reason="content_filter",
                refusal=refusal_text,
                usage_meta=resp.get("usageMetadata"),
            )
        return _empty_response(model, usage_meta=resp.get("usageMetadata"))

    cand = candidates[0] if isinstance(candidates[0], dict) else {}
    content_obj = cand.get("content") if isinstance(cand, dict) else {}
    parts = content_obj.get("parts") if isinstance(content_obj, dict) else []

    text_pieces: List[str] = []
    reasoning_pieces: List[str] = []
    tool_calls: List[SimpleNamespace] = []

    for index, part in enumerate(parts or []):
        if not isinstance(part, dict):
            continue
        if part.get("thought") is True and isinstance(part.get("text"), str):
            reasoning_pieces.append(part["text"])
            continue
        if isinstance(part.get("text"), str):
            text_pieces.append(part["text"])
            continue
        fc = part.get("functionCall")
        if isinstance(fc, dict) and fc.get("name"):
            try:
                args_str = json.dumps(fc.get("args") or {}, ensure_ascii=False)
            except (TypeError, ValueError):
                args_str = "{}"
            tool_call = SimpleNamespace(
                id=str(fc.get("id") or f"call_{uuid.uuid4().hex[:12]}"),
                type="function",
                index=index,
                function=SimpleNamespace(name=str(fc["name"]), arguments=args_str),
            )
            extra_content = _tool_call_extra_from_part(part)
            if extra_content:
                tool_call.extra_content = extra_content
            tool_calls.append(tool_call)

    raw_finish_reason = str(cand.get("finishReason") or "")
    raw_finish_upper = raw_finish_reason.strip().upper()
    finish_msg = str(cand.get("finishMessage") or "")
    mapped_finish = _map_gemini_finish_reason(raw_finish_reason)
    finish_reason = "content_filter" if mapped_finish == "content_filter" else ("tool_calls" if tool_calls else mapped_finish)
    refusal: Optional[str] = None
    if finish_reason == "content_filter":
        refusal = _format_gemini_finish_refusal(
            raw_finish_reason,
            finish_msg,
        )
        logger.warning("Gemini response blocked on %s (%s): %s", model, raw_finish_reason, refusal)
    elif raw_finish_upper in _GEMINI_PASSTHROUGH_FINISH_REASONS:
        logger.warning(
            "Gemini response abnormal finish on %s (%s): %s",
            model,
            raw_finish_reason,
            finish_msg,
        )
    if text_pieces:
        raw_joined = "".join(text_pieces)
        if raw_joined.lstrip().startswith(_LEAKED_THINKING_SENTINEL):
            body = raw_joined.lstrip()[len("[::-1]"):]
            if tool_calls:
                reasoning_pieces.append(body)
                text_pieces = []
            else:
                thought_part, visible_part = _split_leaked_thinking_stop(body)
                if thought_part:
                    reasoning_pieces.append(thought_part)
                text_pieces = [visible_part] if visible_part else []
    usage = _build_usage_namespace(resp.get("usageMetadata"))
    reasoning = "".join(reasoning_pieces) or None
    message = SimpleNamespace(
        role="assistant",
        content="".join(text_pieces) if text_pieces else None,
        tool_calls=tool_calls or None,
        reasoning=reasoning,
        reasoning_content=reasoning,
        reasoning_details=None,
        refusal=refusal,
    )
    choice = SimpleNamespace(index=0, message=message, finish_reason=finish_reason)
    if raw_finish_upper in _GEMINI_PASSTHROUGH_FINISH_REASONS:
        message.provider_finish_reason = raw_finish_upper
        choice.provider_finish_reason = raw_finish_upper
        if finish_msg:
            message.provider_finish_message = finish_msg
            choice.provider_finish_message = finish_msg
    return SimpleNamespace(
        id=f"chatcmpl-{uuid.uuid4().hex[:12]}",
        object="chat.completion",
        created=int(time.time()),
        model=model,
        choices=[choice],
        usage=usage,
    )


class _GeminiStreamChunk(SimpleNamespace):
    pass


def _make_stream_chunk(
    *,
    model: str,
    content: str = "",
    tool_call_delta: Optional[Dict[str, Any]] = None,
    finish_reason: Optional[str] = None,
    reasoning: str = "",
    refusal: Optional[str] = None,
) -> _GeminiStreamChunk:
    delta_kwargs: Dict[str, Any] = {
        "role": "assistant",
        "content": None,
        "tool_calls": None,
        "reasoning": None,
        "reasoning_content": None,
        "refusal": None,
    }
    if content:
        delta_kwargs["content"] = content
    if tool_call_delta is not None:
        tool_delta = SimpleNamespace(
            index=tool_call_delta.get("index", 0),
            id=tool_call_delta.get("id") or f"call_{uuid.uuid4().hex[:12]}",
            type="function",
            function=SimpleNamespace(
                name=tool_call_delta.get("name") or "",
                arguments=tool_call_delta.get("arguments") or "",
            ),
        )
        extra_content = tool_call_delta.get("extra_content")
        if isinstance(extra_content, dict):
            tool_delta.extra_content = extra_content
        delta_kwargs["tool_calls"] = [tool_delta]
    if reasoning:
        delta_kwargs["reasoning"] = reasoning
        delta_kwargs["reasoning_content"] = reasoning
    if refusal:
        delta_kwargs["refusal"] = refusal
    delta = SimpleNamespace(**delta_kwargs)
    choice = SimpleNamespace(index=0, delta=delta, finish_reason=finish_reason)
    return _GeminiStreamChunk(
        id=f"chatcmpl-{uuid.uuid4().hex[:12]}",
        object="chat.completion.chunk",
        created=int(time.time()),
        model=model,
        choices=[choice],
        usage=None,
    )


def _iter_sse_events(response: httpx.Response) -> Iterator[Dict[str, Any]]:
    buffer = ""
    for chunk in response.iter_text():
        if not chunk:
            continue
        buffer += chunk
        while "\n" in buffer:
            line, buffer = buffer.split("\n", 1)
            line = line.rstrip("\r")
            if not line or not line.startswith("data:"):
                continue
            data = line[6:] if line.startswith("data: ") else line[5:]
            if data == "[DONE]":
                return
            try:
                payload = json.loads(data)
            except json.JSONDecodeError:
                logger.debug("Non-JSON Gemini SSE line: %s", data[:200])
                continue
            if isinstance(payload, dict):
                yield payload
    trailing = buffer.strip()
    if trailing.startswith("data:"):
        data = trailing[6:] if trailing.startswith("data: ") else trailing[5:]
        if data != "[DONE]":
            try:
                payload = json.loads(data)
            except json.JSONDecodeError:
                logger.debug("Non-JSON Gemini trailing SSE line: %s", data[:200])
            else:
                if isinstance(payload, dict):
                    yield payload


def _append_leak_finalize_chunks(
    chunks: List[_GeminiStreamChunk],
    leak_filter: _GeminiLeakedThoughtFilter,
    *,
    model: str,
    has_tool_calls: bool,
) -> None:
    final_vis, replace_reas = leak_filter.finalize(has_tool_calls=has_tool_calls)
    if replace_reas is not None:
        snap_chunk = _make_stream_chunk(model=model)
        snap_chunk.choices[0].delta._replace_reasoning = replace_reas
        chunks.append(snap_chunk)
    if final_vis:
        chunks.append(_make_stream_chunk(model=model, content=final_vis))


def translate_stream_event(
    event: Dict[str, Any],
    model: str,
    tool_call_indices: Dict[str, Dict[str, Any]],
    *,
    leak_filter: Optional[_GeminiLeakedThoughtFilter] = None,
) -> List[_GeminiStreamChunk]:
    candidates = event.get("candidates") or []
    usage_meta = event.get("usageMetadata") or {}
    if not candidates:
        prompt_feedback = event.get("promptFeedback") or {}
        block_reason = (
            str(prompt_feedback.get("blockReason") or "").strip()
            if isinstance(prompt_feedback, dict)
            else ""
        )
        if not block_reason:
            usage_ns = _build_usage_namespace(usage_meta)
            if usage_ns is not None:
                usage_chunk = _make_stream_chunk(model=model)
                usage_chunk.choices = []
                usage_chunk.usage = usage_ns
                return [usage_chunk]
            return []
        refusal_text = _format_gemini_finish_refusal(
            block_reason,
            str(prompt_feedback.get("blockReasonMessage") or ""),
        )
        logger.warning("Gemini streaming prompt blocked on %s (%s): %s", model, block_reason, refusal_text)
        blocked_chunk = _make_stream_chunk(
            model=model,
            finish_reason="content_filter",
            refusal=refusal_text,
        )
        usage_ns = _build_usage_namespace(usage_meta)
        if usage_ns is not None:
            blocked_chunk.usage = usage_ns
        return [blocked_chunk]
    cand = candidates[0] if isinstance(candidates[0], dict) else {}
    parts = ((cand.get("content") or {}).get("parts") or []) if isinstance(cand, dict) else []
    chunks: List[_GeminiStreamChunk] = []

    for part_index, part in enumerate(parts):
        if not isinstance(part, dict):
            continue
        if part.get("thought") is True and isinstance(part.get("text"), str):
            chunks.append(_make_stream_chunk(model=model, reasoning=part["text"]))
            continue
        if isinstance(part.get("text"), str) and part["text"]:
            if leak_filter is not None:
                vis_text, reas_text = leak_filter.feed_text(part["text"])
                if reas_text:
                    chunks.append(_make_stream_chunk(model=model, reasoning=reas_text))
                if vis_text:
                    chunks.append(_make_stream_chunk(model=model, content=vis_text))
            else:
                chunks.append(_make_stream_chunk(model=model, content=part["text"]))
        fc = part.get("functionCall")
        if isinstance(fc, dict) and fc.get("name"):
            name = str(fc["name"])
            try:
                args_str = json.dumps(fc.get("args") or {}, ensure_ascii=False, sort_keys=True)
            except (TypeError, ValueError):
                args_str = "{}"
            thought_signature = part.get("thoughtSignature") if isinstance(part.get("thoughtSignature"), str) else ""
            fc_id = str(fc.get("id") or "")
            base_key = json.dumps(
                {
                    "part_index": part_index,
                    "name": name,
                    "thought_signature": thought_signature,
                    "call_id": fc_id,
                },
                sort_keys=True,
            )
            # Match against the most recent slot for this (part_index, name,
            # thought_signature, call_id). Parallel tool calls to the SAME tool
            # arrive across consecutive SSE chunks with part_index=0 and often
            # without thoughtSignature (""); reusing the same slot index when the
            # args represent a distinct JSON object glues {...}{...} together in
            # stream_chat_completions and triggers a false truncation error.
            slot = None
            latest_seq = -1
            for existing in tool_call_indices.values():
                if existing.get("base_key") == base_key:
                    seq_val = int(existing.get("seq", 0))
                    if seq_val > latest_seq:
                        latest_seq = seq_val
                        slot = existing

            if slot is not None:
                prev_args = str(slot.get("last_arguments") or "")
                is_same_or_extended = bool(fc_id) or (
                    bool(prev_args)
                    and len(args_str) > len(prev_args)
                    and args_str.startswith(prev_args)
                )
                if not is_same_or_extended and prev_args:
                    slot = None

            if slot is None:
                seq = latest_seq + 1
                call_key = f"{base_key}#{seq}"
                slot = {
                    "index": len(tool_call_indices),
                    "id": fc_id or f"call_{uuid.uuid4().hex[:12]}",
                    "name": name,
                    "last_arguments": "",
                    "pending_arguments": "",
                    "extra_content": None,
                    "base_key": base_key,
                    "seq": seq,
                }
                tool_call_indices[call_key] = slot

            extra_content = _tool_call_extra_from_part(part)
            if extra_content is not None:
                slot["extra_content"] = extra_content
            slot["name"] = name

            will_continue = bool(fc.get("willContinue"))
            last_arguments = str(slot.get("last_arguments") or "")
            if will_continue and not last_arguments:
                # Gemini partial function-call streaming: hold cumulative JSON
                # until the final chunk so we don't emit premature JSON onto
                # downstream `+=` accumulators.
                slot["pending_arguments"] = args_str
                emitted_arguments = ""
            elif last_arguments:
                if args_str == last_arguments:
                    emitted_arguments = ""
                elif args_str.startswith(last_arguments):
                    emitted_arguments = args_str[len(last_arguments):]
                    slot["last_arguments"] = args_str
                else:
                    # Complete JSON was already emitted for this fc_id on an
                    # append-only `+=` stream; re-emitting full JSON would glue
                    # `{...}{...}` into invalid JSON.
                    logger.debug(
                        "Ignoring non-additive functionCall args update for already-emitted id=%s name=%s",
                        slot["id"],
                        name,
                    )
                    emitted_arguments = ""
            else:
                emitted_arguments = args_str
                slot["last_arguments"] = args_str
                slot["pending_arguments"] = ""

            chunks.append(
                _make_stream_chunk(
                    model=model,
                    tool_call_delta={
                        "index": slot["index"],
                        "id": slot["id"],
                        "name": name,
                        "arguments": emitted_arguments,
                        "extra_content": extra_content,
                    },
                )
            )

    finish_reason_raw = str(cand.get("finishReason") or "")
    if finish_reason_raw:
        # Flush any buffered willContinue tool-call arguments before finish.
        for slot in tool_call_indices.values():
            pending_args = str(slot.get("pending_arguments") or "")
            if pending_args and not slot.get("last_arguments"):
                slot["last_arguments"] = pending_args
                slot["pending_arguments"] = ""
                chunks.append(
                    _make_stream_chunk(
                        model=model,
                        tool_call_delta={
                            "index": slot["index"],
                            "id": slot["id"],
                            "name": slot.get("name", ""),
                            "arguments": pending_args,
                            "extra_content": slot.get("extra_content"),
                        },
                    )
                )
        if leak_filter is not None and not leak_filter.finalized:
            _append_leak_finalize_chunks(
                chunks, leak_filter, model=model, has_tool_calls=bool(tool_call_indices)
            )
        raw_finish_upper = finish_reason_raw.strip().upper()
        finish_msg = str(cand.get("finishMessage") or "")
        mapped_raw = _map_gemini_finish_reason(finish_reason_raw)
        mapped = (
            "content_filter"
            if mapped_raw == "content_filter"
            else ("tool_calls" if tool_call_indices else mapped_raw)
        )
        refusal_text: Optional[str] = None
        if mapped == "content_filter":
            refusal_text = _format_gemini_finish_refusal(
                finish_reason_raw,
                finish_msg,
            )
            logger.warning(
                "Gemini streaming blocked on %s (%s): %s",
                model,
                finish_reason_raw,
                refusal_text,
            )
        elif raw_finish_upper in _GEMINI_PASSTHROUGH_FINISH_REASONS:
            logger.warning(
                "Gemini streaming abnormal finish on %s (%s): %s",
                model,
                finish_reason_raw,
                finish_msg,
            )
        finish_chunk = _make_stream_chunk(
            model=model,
            finish_reason=mapped,
            refusal=refusal_text,
        )
        if raw_finish_upper in _GEMINI_PASSTHROUGH_FINISH_REASONS:
            finish_chunk.choices[0].provider_finish_reason = raw_finish_upper
            if finish_msg:
                finish_chunk.choices[0].provider_finish_message = finish_msg
        # Attach usage from this event's usageMetadata so the streaming
        # loop in run_agent.py can record token counts (mirrors the
        # non-streaming path in translate_gemini_response).
        usage_ns = _build_usage_namespace(usage_meta)
        if usage_ns is not None:
            finish_chunk.usage = usage_ns
        chunks.append(finish_chunk)
    elif isinstance(usage_meta, dict) and usage_meta:
        usage_ns = _build_usage_namespace(usage_meta)
        if usage_ns is not None:
            if chunks:
                chunks[-1].usage = usage_ns
            else:
                usage_chunk = _make_stream_chunk(model=model)
                usage_chunk.choices = []
                usage_chunk.usage = usage_ns
                chunks.append(usage_chunk)
    return chunks


def gemini_http_error(
    response: httpx.Response, *, body_text: Optional[str] = None
) -> GeminiAPIError:
    status = response.status_code
    body_json: Dict[str, Any] = {}
    if body_text is None:
        try:
            body_text = response.text
        except Exception:
            body_text = ""
    body_text = body_text or ""
    if body_text:
        try:
            parsed = json.loads(body_text)
            if isinstance(parsed, list) and parsed and isinstance(parsed[0], dict):
                parsed = parsed[0]
            if isinstance(parsed, dict):
                body_json = parsed
        except (ValueError, TypeError):
            body_json = {}

    err_obj = body_json.get("error") if isinstance(body_json, dict) else None
    if not isinstance(err_obj, dict):
        err_obj = {}
    err_status = str(err_obj.get("status") or "").strip()
    err_message = str(err_obj.get("message") or "").strip()
    _raw_details = err_obj.get("details")
    details_list = _raw_details if isinstance(_raw_details, list) else []

    reason = ""
    retry_after: Optional[float] = None
    metadata: Dict[str, Any] = {}
    for detail in details_list:
        if not isinstance(detail, dict):
            continue
        type_url = str(detail.get("@type") or "")
        if not reason and type_url.endswith("/google.rpc.ErrorInfo"):
            reason_value = detail.get("reason")
            if isinstance(reason_value, str):
                reason = reason_value
            md = detail.get("metadata")
            if isinstance(md, dict):
                metadata = md
        elif retry_after is None and type_url.endswith("/google.rpc.RetryInfo"):
            delay_raw = str(detail.get("retryDelay") or "").strip().lower()
            if delay_raw.endswith("s"):
                try:
                    retry_after = min(max(float(delay_raw[:-1]), 0.5), 600.0)
                except (TypeError, ValueError):
                    pass
    header_retry = response.headers.get("Retry-After") or response.headers.get("retry-after")
    if header_retry:
        try:
            from agent.retry_utils import parse_retry_after_seconds

            parsed_header_retry = parse_retry_after_seconds(header_retry)
        except Exception:
            parsed_header_retry = None
        if parsed_header_retry is not None and (parsed_header_retry > 0 or retry_after is None):
            retry_after = parsed_header_retry
        elif retry_after is None:
            try:
                retry_after = float(header_retry)
            except (TypeError, ValueError):
                pass
    if retry_after is None and err_message:
        m_retry = re.search(
            r"please\s+retry\s+in\s+([0-9]+(?:\.[0-9]+)?)\s*s",
            err_message,
            re.IGNORECASE,
        )
        if m_retry:
            try:
                retry_after = min(max(float(m_retry.group(1)) + 0.25, 0.5), 600.0)
            except (TypeError, ValueError):
                pass

    code = f"gemini_http_{status}"
    if status == 401:
        code = "gemini_unauthorized"
    elif status == 429:
        code = "gemini_rate_limited"
    elif status == 404:
        code = "gemini_model_not_found"

    if err_message:
        message = f"Gemini HTTP {status} ({err_status or 'error'}): {err_message}"
    else:
        message = f"Gemini returned HTTP {status}: {body_text[:500]}"

    # Free-tier quota exhaustion -> append actionable guidance so users who
    # bypassed the setup wizard (direct GOOGLE_API_KEY in .env) still learn
    # that the free tier cannot sustain an agent session.
    if status == 429 and is_free_tier_quota_error(err_message or body_text):
        message = message + _FREE_TIER_GUIDANCE

    # Legacy "Standard" Google Cloud key rejection (June 19, 2026 onward) ->
    # Google's raw 401 misleadingly tells the user to use OAuth. Append the
    # actual fix (mint a new Gemini API key in AI Studio).
    if is_standard_key_auth_error(status, err_message or body_text, reason):
        message = message + _STANDARD_KEY_GUIDANCE

    structured_body: Optional[Dict[str, Any]] = (
        body_json
        if body_json
        else (
            {
                "error": {
                    "code": status,
                    "status": err_status,
                    "reason": reason,
                    "message": err_message or body_text[:500],
                }
            }
            if (err_message or err_status or reason or body_text)
            else None
        )
    )

    return GeminiAPIError(
        message,
        code=code,
        status_code=status,
        response=response,
        retry_after=retry_after,
        details={
            "status": err_status,
            "reason": reason,
            "metadata": metadata,
            "message": err_message,
        },
        body=structured_body,
    )


class _GeminiChatCompletions:
    def __init__(self, client: "GeminiNativeClient"):
        self._client = client

    def create(self, **kwargs: Any) -> Any:
        return self._client._create_chat_completion(**kwargs)


class _AsyncGeminiChatCompletions:
    def __init__(self, client: "AsyncGeminiNativeClient"):
        self._client = client

    async def create(self, **kwargs: Any) -> Any:
        return await self._client._create_chat_completion(**kwargs)


class _GeminiChatNamespace:
    def __init__(self, client: "GeminiNativeClient"):
        self.completions = _GeminiChatCompletions(client)


_VERTEX_FAILOVER_STATUS_CODES = (404, 429, 500, 502, 503, 504, 529)


def _vertex_failover_cooldown(status_code: Optional[int]) -> float:
    """Return regional deprioritization duration (seconds) after a Vertex failure."""
    if status_code == 404:
        return 300.0
    if status_code == 429:
        return 90.0
    return 60.0


def _record_vertex_region_failure(
    region: Optional[str],
    model: str,
    *,
    status_code: Optional[int] = None,
    allow_failover: Optional[Any] = None,
    retry_attempt: int = 0,
) -> None:
    """Record a transient/regional failure so subsequent turns prefer healthy regions."""
    if region is None:
        return
    try:
        from agent.vertex_adapter import (
            get_vertex_region_failover_mode,
            mark_vertex_region_throttled,
        )

        mode = get_vertex_region_failover_mode(allow_failover)
        if mode == "off":
            return
        # In 'staged' mode, do not cool down the preferred region on its very
        # first 429 — let outer retry #1 try the preferred region once more to
        # preserve implicit prompt cache. Mark it throttled once attempt >= 1
        # fails so attempt >= 2 jumps straight to healthy fallback regions.
        if mode == "staged" and status_code == 429 and retry_attempt < 1:
            return
        mark_vertex_region_throttled(
            region, model, cooldown_sec=_vertex_failover_cooldown(status_code)
        )
    except Exception:
        pass


def _attach_tried_regions(err: GeminiAPIError, tried_regions: List[str]) -> GeminiAPIError:
    """Annotate terminal Vertex errors with every region attempted in this call."""
    unique = list(dict.fromkeys(r for r in tried_regions if r))
    if len(unique) <= 1:
        return err
    err.details["tried_regions"] = unique
    marker = f"[Vertex regions tried: {' -> '.join(unique)}]"
    base_msg = str(err)
    if marker not in base_msg:
        err.args = (f"{base_msg} {marker}", *err.args[1:])
    return err


def _vertex_candidate_targets(
    base_url: str,
    bare_model: str,
    suffix: str,
    *,
    allow_failover: Optional[Any] = None,
    retry_attempt: int = 0,
) -> list[tuple[Optional[str], str]]:
    """Return ordered ``[(region_or_none, endpoint_url), ...]`` targets for Gemini requests."""
    from urllib.parse import urlsplit
    host = urlsplit(base_url).hostname or ""
    if is_native_gemini_base_url(base_url) and _is_vertex_host(host):
        from agent.vertex_adapter import ordered_vertex_base_urls_for_model

        ordered = ordered_vertex_base_urls_for_model(
            base_url,
            bare_model,
            allow_failover=allow_failover,
            retry_attempt=retry_attempt,
        )
        if ordered:
            return [(reg, f"{b}/models/{bare_model}{suffix}") for reg, b in ordered]
    return [(None, f"{base_url}/models/{bare_model}{suffix}")]


class _AsyncGeminiChatNamespace:
    def __init__(self, client: "AsyncGeminiNativeClient"):
        self.completions = _AsyncGeminiChatCompletions(client)


class GeminiNativeClient:
    """Minimal OpenAI-SDK-compatible facade over Gemini's native REST API."""

    def __init__(
        self,
        *,
        api_key: str,
        base_url: Optional[str] = None,
        default_headers: Optional[Dict[str, str]] = None,
        timeout: Any = None,
        http_client: Optional[httpx.Client] = None,
        **extra_kwargs: Any,
    ) -> None:
        if not callable(api_key) and not (api_key or "").strip():
            raise RuntimeError(
                "Gemini native client requires an API key, but none was provided. "
                "Set GOOGLE_API_KEY or GEMINI_API_KEY in your environment / ~/.hermes/.env "
                "(get one at https://aistudio.google.com/app/apikey), or run `hermes setup` "
                "to configure the Google provider."
            )
        self.api_key = api_key
        normalized_base = (base_url or DEFAULT_GEMINI_BASE_URL).rstrip("/")
        if normalized_base.endswith("/openai"):
            normalized_base = normalized_base[: -len("/openai")]
        self.base_url = normalized_base
        self._default_headers = dict(default_headers or {})
        self.chat = _GeminiChatNamespace(self)
        self.is_closed = False
        self._rejected_thought_sigs: Set[str] = set()
        self._disable_gzip: bool = False
        self._hermes_session_id: str = str(extra_kwargs.get("session_id") or "")
        _raw_failover = extra_kwargs.get("auto_region_failover")
        self._auto_region_failover: Optional[Any] = (
            _raw_failover
            if isinstance(_raw_failover, (bool, str))
            else None
        )
        self._vertex_retry_attempt: int = 0
        self._status_callback: Optional[Callable[[str], None]] = None
        self._http = http_client or httpx.Client(
            timeout=timeout or httpx.Timeout(connect=15.0, read=600.0, write=180.0, pool=30.0)
        )

    def close(self) -> None:
        self.is_closed = True
        try:
            self._http.close()
        except Exception:
            pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.close()

    def _emit_status(self, message: str) -> None:
        cb = getattr(self, "_status_callback", None)
        if callable(cb) and message:
            try:
                cb(message)
            except Exception:
                pass

    def _is_mock_transport(self) -> bool:
        transport = getattr(self._http, "_transport", None)
        return isinstance(httpx.MockTransport, type) and isinstance(transport, httpx.MockTransport)

    def _prepare_request_body(
        self,
        request: Dict[str, Any],
        headers: Dict[str, str],
        *,
        force_plain: bool = False,
    ) -> Tuple[Optional[bytes], Optional[Dict[str, Any]], Dict[str, str], bool]:
        """Serialize real/large requests as compact UTF-8 JSON (and gzip >= 16KB)."""
        out_headers = dict(headers)
        if not isinstance(self._http, _HTTPX_CLIENT_TYPE):
            # Lightweight test doubles (e.g. DummyHTTP.post(url, json=..., headers=...))
            # expect `json=` rather than `content=`.
            return None, request, out_headers, False

        force_gzip_for_test = bool(getattr(self, "_force_gzip_for_test", False))
        is_mock = self._is_mock_transport()
        if is_mock and not force_gzip_for_test and not force_plain:
            return None, request, out_headers, False

        raw_bytes = json.dumps(
            request, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        gzip_env = os.environ.get("HERMES_GEMINI_GZIP", "1").strip().lower()
        gzip_enabled = gzip_env not in {"0", "false", "no", "off"}
        from urllib.parse import urlsplit

        host = (urlsplit(self.base_url).hostname or "").lower()
        can_gzip = (
            not force_plain
            and not self._disable_gzip
            and host not in _GZIP_DISABLED_HOSTS
            and gzip_enabled
            and _is_official_google_gemini_base_url(self.base_url)
            and (force_gzip_for_test or (len(raw_bytes) >= _GZIP_MIN_BYTES and not is_mock))
        )
        if can_gzip:
            compressed = gzip.compress(raw_bytes, compresslevel=1)
            if force_gzip_for_test or len(compressed) < len(raw_bytes):
                out_headers["Content-Encoding"] = "gzip"
                return compressed, None, out_headers, True
        return raw_bytes, None, out_headers, False

    def _should_retry_without_gzip(
        self, status_code: int, body_text: str, used_gzip: bool
    ) -> bool:
        if not used_gzip or status_code not in {400, 415}:
            return False
        low = (body_text or "").lower()
        if status_code == 415 or any(
            marker in low
            for marker in (
                "gzip",
                "content-encoding",
                "content encoding",
                "decompress",
                "invalid character",
                "invalid json",
                "utf-8",
            )
        ):
            from urllib.parse import urlsplit

            self._disable_gzip = True
            host = (urlsplit(self.base_url).hostname or "").lower()
            if host:
                _GZIP_DISABLED_HOSTS.add(host)
            logger.warning(
                "Gemini endpoint rejected gzip request body (HTTP %s); disabling gzip for %s and retrying uncompressed",
                status_code,
                host or self.base_url,
            )
            return True
        return False

    def _record_stripped_signatures(self, stripped_sigs: List[str]) -> None:
        _record_rejected_signatures(
            self.base_url,
            stripped_sigs,
            local_rejected=self._rejected_thought_sigs,
            session_id=self._hermes_session_id,
        )

    @staticmethod
    def _should_retry_transient_transport(
        exc: httpx.HTTPError,
        *,
        yielded_any: bool,
        cand_region: Optional[str],
        transport_retries: int,
    ) -> bool:
        return (
            not yielded_any
            and cand_region is None
            and transport_retries < 1
            and isinstance(
                exc,
                (httpx.RemoteProtocolError, httpx.ReadError, httpx.ConnectError, httpx.WriteError),
            )
        )

    def _headers(self) -> Dict[str, str]:
        key = self.api_key() if callable(self.api_key) else self.api_key
        key = str(key or "").strip()
        if not key:
            raise RuntimeError("Google 认证令牌为空")
        from urllib.parse import urlsplit
        host = urlsplit(self.base_url).hostname or ""
        vertex_oauth = _is_vertex_host(host) and "/projects/" in self.base_url and not key.startswith(("AIza", "AQ."))
        auth = {"Authorization": f"Bearer {key}"} if vertex_oauth else {"x-goog-api-key": key}
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            **auth,
            # Include Hermes client context following Gemini's partner
            # integration guidance.
            # See https://ai.google.dev/gemini-api/docs/partner-integration
            "User-Agent": f"hermes-agent/{_HERMES_VERSION} (gemini-native)",
            "X-Goog-Api-Client": f"hermes-agent/{_HERMES_VERSION}",
        }
        headers.update(self._default_headers)
        return headers

    @staticmethod
    def _advance_stream_iterator(iterator: Iterator[_GeminiStreamChunk]) -> tuple[bool, Optional[_GeminiStreamChunk]]:
        try:
            return False, next(iterator)
        except StopIteration:
            return True, None

    def _create_chat_completion(
        self,
        *,
        model: str = "gemini-3.6-flash",
        messages: Optional[List[Dict[str, Any]]] = None,
        stream: bool = False,
        tools: Any = None,
        tool_choice: Any = None,
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
        top_p: Optional[float] = None,
        stop: Any = None,
        extra_body: Optional[Dict[str, Any]] = None,
        timeout: Any = None,
        **_: Any,
    ) -> Any:
        thinking_config = None
        if isinstance(extra_body, dict):
            thinking_config = extra_body.get("thinking_config") or extra_body.get("thinkingConfig")

        request = build_gemini_request(
            messages=messages or [],
            tools=tools,
            tool_choice=tool_choice,
            temperature=temperature,
            max_tokens=max_tokens,
            top_p=top_p,
            stop=stop,
            thinking_config=thinking_config,
            model=model,
        )
        _prestrip_known_rejected_thought_signatures(
            request,
            base_url=self.base_url,
            local_rejected=self._rejected_thought_sigs,
            session_id=self._hermes_session_id,
        )

        model = bare_gemini_model_id(model)
        if stream:
            return self._stream_completion(model=model, request=request, timeout=timeout)

        candidates = _vertex_candidate_targets(
            self.base_url,
            model,
            ":generateContent",
            allow_failover=self._auto_region_failover,
            retry_attempt=int(getattr(self, "_vertex_retry_attempt", 0) or 0),
        )
        tried_regions: List[str] = []
        response = None
        for idx, (cand_region, url) in enumerate(candidates):
            if cand_region and cand_region not in tried_regions:
                tried_regions.append(cand_region)
            force_plain = False
            sig_retried = False
            gzip_retried = False
            transport_retries = 0
            move_to_next_region = False
            while True:
                body_bytes, json_body, req_headers, used_gzip = self._prepare_request_body(
                    request, self._headers(), force_plain=force_plain
                )
                req_kw: Dict[str, Any] = {"headers": req_headers}
                if timeout is not None:
                    req_kw["timeout"] = timeout
                if body_bytes is not None:
                    req_kw["content"] = body_bytes
                else:
                    req_kw["json"] = json_body
                try:
                    response = self._http.post(url, **req_kw)
                except httpx.HTTPError as exc:
                    _record_vertex_region_failure(
                        cand_region,
                        model,
                        status_code=None,
                        allow_failover=self._auto_region_failover,
                    )
                    if self._should_retry_transient_transport(
                        exc,
                        yielded_any=False,
                        cand_region=cand_region,
                        transport_retries=transport_retries,
                    ):
                        transport_retries += 1
                        self._emit_status(
                            f"↻ Gemini 连接意外中断 ({type(exc).__name__})，正立即重建连接重试..."
                        )
                        time.sleep(0.25)
                        continue
                    if cand_region is not None and idx + 1 < len(candidates):
                        next_region = candidates[idx + 1][0]
                        logger.warning(
                            "Vertex region %s transport error (%s) for %s; failing over to %s",
                            cand_region,
                            exc,
                            model,
                            next_region,
                        )
                        self._emit_status(
                            f"↻ Vertex 节点 {cand_region} 连接异常 ({type(exc).__name__})，秒切 {next_region}..."
                        )
                        move_to_next_region = True
                        break
                    raise _attach_tried_regions(
                        GeminiAPIError(
                            f"Gemini request failed: {exc}",
                            code="gemini_stream_error",
                        ),
                        tried_regions,
                    ) from exc

                if response.status_code == 200:
                    if idx > 0:
                        logger.info(
                            "Vertex regional failover succeeded on region=%s for model=%s",
                            cand_region,
                            model,
                        )
                    break
                if (
                    not gzip_retried
                    and self._should_retry_without_gzip(
                        response.status_code, response.text, used_gzip
                    )
                ):
                    gzip_retried = True
                    force_plain = True
                    continue
                stripped_sigs: List[str] = []
                if (
                    not sig_retried
                    and _is_thought_signature_error(response.status_code, response.text)
                    and _strip_thought_signatures_for_retry(request, stripped_out=stripped_sigs)
                ):
                    sig_retried = True
                    self._record_stripped_signatures(stripped_sigs)
                    logger.warning(
                        "Gemini rejected thoughtSignature on %s (HTTP 400); retrying once with %s",
                        model,
                        _SKIP_THOUGHT_SIGNATURE,
                    )
                    self._emit_status(
                        "⚡ 检测到历史不兼容签名 (HTTP 400)，正跳过验签重发并记住此会话..."
                    )
                    continue
                if response.status_code in _VERTEX_FAILOVER_STATUS_CODES:
                    _record_vertex_region_failure(
                        cand_region,
                        model,
                        status_code=response.status_code,
                        allow_failover=self._auto_region_failover,
                        retry_attempt=int(getattr(self, "_vertex_retry_attempt", 0) or 0),
                    )
                if (
                    cand_region is not None
                    and idx + 1 < len(candidates)
                    and response.status_code in _VERTEX_FAILOVER_STATUS_CODES
                ):
                    next_region = candidates[idx + 1][0]
                    logger.warning(
                        "Vertex region %s returned HTTP %s for %s; failing over to %s",
                        cand_region,
                        response.status_code,
                        model,
                        next_region,
                    )
                    self._emit_status(
                        f"↻ Vertex 节点 {cand_region} 返回 {response.status_code}，自动切至 {next_region}..."
                    )
                    move_to_next_region = True
                    break
                raise _attach_tried_regions(gemini_http_error(response), tried_regions)
            if not move_to_next_region:
                break

        assert response is not None
        try:
            payload = response.json()
        except ValueError as exc:
            raise GeminiAPIError(
                f"Invalid JSON from Gemini native API: {exc}",
                code="gemini_invalid_json",
                status_code=response.status_code,
                response=response,
            ) from exc
        return translate_gemini_response(payload, model=model)

    def _stream_completion(self, *, model: str, request: Dict[str, Any], timeout: Any = None) -> Iterator[_GeminiStreamChunk]:
        _attempt = int(getattr(self, "_vertex_retry_attempt", 0) or 0)
        candidates = _vertex_candidate_targets(
            self.base_url,
            model,
            ":streamGenerateContent?alt=sse",
            allow_failover=self._auto_region_failover,
            retry_attempt=_attempt,
        )

        def _generator() -> Iterator[_GeminiStreamChunk]:
            tried_regions: List[str] = []
            for idx, (cand_region, url) in enumerate(candidates):
                if cand_region and cand_region not in tried_regions:
                    tried_regions.append(cand_region)
                yielded_any = False
                force_plain = False
                sig_retried = False
                gzip_retried = False
                transport_retries = 0
                while True:
                    retry_same_region = False
                    stream_headers = dict(self._headers())
                    stream_headers["Accept"] = "text/event-stream"
                    body_bytes, json_body, req_headers, used_gzip = self._prepare_request_body(
                        request, stream_headers, force_plain=force_plain
                    )
                    stream_kw: Dict[str, Any] = {"headers": req_headers}
                    if timeout is not None:
                        stream_kw["timeout"] = timeout
                    if body_bytes is not None:
                        stream_kw["content"] = body_bytes
                    else:
                        stream_kw["json"] = json_body
                    try:
                        with self._http.stream("POST", url, **stream_kw) as response:
                            if response.status_code != 200:
                                body_text = read_streaming_error_body(response)
                                stripped_sigs: List[str] = []
                                if (
                                    not yielded_any
                                    and not gzip_retried
                                    and self._should_retry_without_gzip(
                                        response.status_code, body_text, used_gzip
                                    )
                                ):
                                    gzip_retried = True
                                    force_plain = True
                                    retry_same_region = True
                                elif (
                                    not yielded_any
                                    and not sig_retried
                                    and _is_thought_signature_error(response.status_code, body_text)
                                    and _strip_thought_signatures_for_retry(
                                        request, stripped_out=stripped_sigs
                                    )
                                ):
                                    sig_retried = True
                                    self._record_stripped_signatures(stripped_sigs)
                                    logger.warning(
                                        "Gemini streaming rejected thoughtSignature on %s (HTTP 400); retrying once with %s",
                                        model,
                                        _SKIP_THOUGHT_SIGNATURE,
                                    )
                                    self._emit_status(
                                        "⚡ 检测到历史不兼容签名 (HTTP 400)，正跳过验签重发并记住此会话..."
                                    )
                                    retry_same_region = True
                                else:
                                    if response.status_code in _VERTEX_FAILOVER_STATUS_CODES:
                                        _record_vertex_region_failure(
                                            cand_region,
                                            model,
                                            status_code=response.status_code,
                                            allow_failover=self._auto_region_failover,
                                            retry_attempt=_attempt,
                                        )
                                    if (
                                        cand_region is not None
                                        and idx + 1 < len(candidates)
                                        and response.status_code in _VERTEX_FAILOVER_STATUS_CODES
                                    ):
                                        next_region = candidates[idx + 1][0]
                                        logger.warning(
                                            "Vertex streaming region %s returned HTTP %s for %s; failing over to %s",
                                            cand_region,
                                            response.status_code,
                                            model,
                                            next_region,
                                        )
                                        self._emit_status(
                                            f"↻ Vertex 节点 {cand_region} 返回 {response.status_code}，自动切至 {next_region}..."
                                        )
                                        break
                                    raise _attach_tried_regions(
                                        gemini_http_error(response, body_text=body_text),
                                        tried_regions,
                                    )
                            else:
                                if idx > 0:
                                    logger.info(
                                        "Vertex streaming regional failover succeeded on region=%s for model=%s",
                                        cand_region,
                                        model,
                                    )
                                tool_call_indices: Dict[str, Dict[str, Any]] = {}
                                leak_filter = _GeminiLeakedThoughtFilter()
                                for event in _iter_sse_events(response):
                                    for chunk in translate_stream_event(
                                        event, model, tool_call_indices, leak_filter=leak_filter
                                    ):
                                        yielded_any = True
                                        yield chunk
                                if not leak_filter.finalized:
                                    tail_chunks: List[_GeminiStreamChunk] = []
                                    _append_leak_finalize_chunks(
                                        tail_chunks, leak_filter, model=model, has_tool_calls=bool(tool_call_indices)
                                    )
                                    for chunk in tail_chunks:
                                        yielded_any = True
                                        yield chunk
                                return
                    except httpx.HTTPError as exc:
                        if not yielded_any:
                            _record_vertex_region_failure(
                                cand_region,
                                model,
                                status_code=None,
                                allow_failover=self._auto_region_failover,
                            )
                        if self._should_retry_transient_transport(
                            exc,
                            yielded_any=yielded_any,
                            cand_region=cand_region,
                            transport_retries=transport_retries,
                        ):
                            transport_retries += 1
                            self._emit_status(
                                f"↻ Gemini 流连接意外中断 ({type(exc).__name__})，正立即重建连接重试..."
                            )
                            time.sleep(0.25)
                            continue
                        if not yielded_any and cand_region is not None and idx + 1 < len(candidates):
                            next_region = candidates[idx + 1][0]
                            logger.warning(
                                "Vertex streaming region %s transport error (%s) for %s; failing over to %s",
                                cand_region,
                                exc,
                                model,
                                next_region,
                            )
                            self._emit_status(
                                f"↻ Vertex 节点 {cand_region} 连接异常 ({type(exc).__name__})，秒切 {next_region}..."
                            )
                            break
                        raise _attach_tried_regions(
                            GeminiAPIError(
                                f"Gemini streaming request failed: {exc}",
                                code="gemini_stream_error",
                            ),
                            tried_regions,
                        ) from exc
                    if not retry_same_region:
                        break

        return _generator()


class AsyncGeminiNativeClient:
    """Async wrapper used by auxiliary_client for native Gemini calls."""

    def __init__(self, sync_client: GeminiNativeClient):
        self._sync = sync_client
        self.api_key = sync_client.api_key
        self.base_url = sync_client.base_url
        self.chat = _AsyncGeminiChatNamespace(self)
        # Expose the underlying sync client as _real_client so the auxiliary
        # cache's eviction-by-leaf-client helper (#23482) can find and drop
        # this async entry when the sync GeminiNativeClient is poisoned.
        # GeminiNativeClient is itself the leaf (no OpenAI client beneath
        # it), so we point at the sync_client directly.
        self._real_client = sync_client

    async def _create_chat_completion(self, **kwargs: Any) -> Any:
        stream = bool(kwargs.get("stream"))
        result = await asyncio.to_thread(self._sync.chat.completions.create, **kwargs)
        if not stream:
            return result

        async def _async_stream() -> Any:
            try:
                while True:
                    done, chunk = await asyncio.to_thread(self._sync._advance_stream_iterator, result)
                    if done:
                        break
                    yield chunk
            finally:
                close_fn = getattr(result, "close", None)
                if callable(close_fn):
                    try:
                        await asyncio.shield(asyncio.to_thread(close_fn))
                    except BaseException:
                        try:
                            close_fn()
                        except Exception:
                            pass

        return _async_stream()

    async def close(self) -> None:
        await asyncio.to_thread(self._sync.close)

    async def aclose(self) -> None:
        await self.close()
