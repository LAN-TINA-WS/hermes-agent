"""Vertex AI (Google Cloud) adapter for Hermes Agent.

Provides authentication and configuration for Vertex AI's OpenAI-compatible
endpoint. This allows Hermes to use Gemini models via Google Cloud with
enterprise-grade rate limits and quotas.

Requires: pip install google-auth

Environment variables honored (all optional):
  GOOGLE_APPLICATION_CREDENTIALS — path to a service account JSON file (secret).
  VERTEX_CREDENTIALS_PATH        — alias, takes precedence if set (secret).
  VERTEX_PROJECT_ID              — override the project_id embedded in creds.
  VERTEX_REGION                  — override default region ("global" unless set).
  VERTEX_AUTO_REGION_FAILOVER    — allow/disallow cross-region Vertex failover (1/0).

Non-secret routing settings (project_id, region) also live in config.yaml
under the ``vertex:`` section; env vars take precedence over config.yaml.
"""

from datetime import timezone
import logging
import os
import re
import threading
import time
from typing import Any, Optional, Tuple

from agent.secret_scope import get_secret as _get_secret, is_multiplex_active

# Ensure google-auth is installed before importing. The [vertex] extra is no
# longer in [all] per the lazy-install policy added 2026-05-12 — lazy_deps
# handles on-demand installation so the Vertex provider still works for users
# who installed plain `hermes-agent` and only later selected a Gemini model.
try:
    from tools.lazy_deps import ensure as _lazy_ensure
    _lazy_ensure("provider.vertex", prompt=False)
except Exception:
    pass  # lazy_deps unavailable or install failed — fall through to the real ImportError below

try:
    import google.auth
    import google.auth.transport.requests
    from google.oauth2 import service_account
except ImportError:
    google = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

DEFAULT_REGION = "global"

_creds_cache: dict = {}
_creds_lock = threading.RLock()
_creds_key_locks: dict[str, threading.RLock] = {}


def _get_creds_lock(cache_key: str) -> threading.RLock:
    """Per-credential-source lock so a slow network refresh for one key never
    blocks callers using a different service account / ADC source.  The
    module-global ``_creds_lock`` only guards the dict lookups (never held
    across network I/O)."""
    with _creds_lock:
        lock = _creds_key_locks.get(cache_key)
        if lock is None:
            lock = threading.RLock()
            _creds_key_locks[cache_key] = lock
        return lock


_region_429_until: dict[tuple[str, str], float] = {}
_region_lock = threading.Lock()
_VERTEX_NATIVE_BASE_RE = re.compile(
    r"^https://[^/]+/v1beta1/projects/([^/]+)/locations/([^/]+)/publishers/google$"
)
_GLOBAL_ONLY_MODELS = {
    "gemini-3.1-pro-preview",
    "gemini-3.1-pro-preview-customtools",
    "gemini-3-pro-preview",
    "gemini-3-flash-preview",
    "gemini-3.1-flash-lite-preview",
    "gemini-3.1-flash-lite",
}
_MULTI_REGION_ONLY_PREFIXES = (
    "gemini-4-carbon",
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gemini-3.8-",
    "gemini-3.7-flash",
    "gemini-3.6-",
    "gemini-3.5-",
)
_ARGON_ALLOWED_REGIONS = ("eu", "us", "asia-southeast1", "global", "europe-west2")


def _expiry_epoch(expiry) -> Optional[float]:
    """Convert google-auth expiry (often naive UTC) to a POSIX UTC timestamp."""
    if expiry is None:
        return None
    if getattr(expiry, "tzinfo", None) is None:
        return expiry.replace(tzinfo=timezone.utc).timestamp()
    return expiry.timestamp()


def _vertex_config() -> dict:
    """Return the ``vertex:`` section of config.yaml, or {} on any failure.

    Non-secret routing settings (project_id, region) live in config.yaml per
    the .env-secrets-only rule. Env vars still take precedence — they are read
    directly at the call sites below, with config.yaml as the fallback.
    """
    try:
        from hermes_cli.config import load_config

        section = load_config().get("vertex")
        return section if isinstance(section, dict) else {}
    except Exception:
        return {}


def _resolve_region(explicit: Optional[str] = None) -> str:
    """Region precedence: explicit arg > VERTEX_REGION / GOOGLE_CLOUD_LOCATION env > config.yaml > default."""
    if explicit:
        return explicit
    for env_var in ("VERTEX_REGION", "GOOGLE_CLOUD_LOCATION"):
        env_region = (_get_secret(env_var) or "").strip()
        if env_region:
            return env_region
    cfg_region = str(_vertex_config().get("region") or "").strip()
    return cfg_region or DEFAULT_REGION


def _resolve_project_override() -> Optional[str]:
    """Project-ID override precedence: VERTEX_PROJECT_ID / GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT env > config.yaml.

    Returns None when neither is set (the credentials' embedded project_id
    is used in that case).
    """
    for env_var in ("VERTEX_PROJECT_ID", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"):
        env_project = (_get_secret(env_var) or "").strip()
        if env_project:
            return env_project
    cfg_project = str(_vertex_config().get("project_id") or "").strip()
    return cfg_project or None


def _resolve_credentials_path(explicit: Optional[str]) -> Optional[str]:
    if explicit:
        expanded = os.path.expanduser(str(explicit).strip())
        if expanded and os.path.exists(expanded):
            return expanded
    # Routed through get_secret (not a raw os.environ read): in a multiplex
    # gateway serving several profiles from one process, os.environ reflects
    # whichever profile's .env happened to be loaded at boot, not the profile
    # the current turn belongs to. Reading it directly here would let one
    # profile mint Vertex tokens from — and get billed against — a different
    # profile's service-account file. See agent/secret_scope.py.
    for env_var in ("VERTEX_CREDENTIALS_PATH", "GOOGLE_APPLICATION_CREDENTIALS"):
        path = _get_secret(env_var)
        if path:
            expanded = os.path.expanduser(str(path).strip())
            if expanded and os.path.exists(expanded):
                return expanded
    return None


def _refresh_credentials(creds) -> None:
    delays = (0.8, 1.8)
    last_exc: Optional[Exception] = None
    for attempt in range(len(delays) + 1):
        session = None
        try:
            base_cls = google.auth.transport.requests.Request
            if isinstance(base_cls, type):
                import requests as _requests

                session = _requests.Session()

                class _TimeoutRequest(base_cls):
                    def __call__(self, url, method="GET", body=None, headers=None, timeout=20, **kwargs):
                        effective = 20 if (timeout is None or timeout == 120) else timeout
                        return super().__call__(
                            url,
                            method=method,
                            body=body,
                            headers=headers,
                            timeout=effective,
                            **kwargs,
                        )

                try:
                    auth_req = _TimeoutRequest(session=session)
                except TypeError:
                    # Non-standard / stubbed Request class without a
                    # ``session`` kwarg: fall back to its default ctor.
                    try:
                        session.close()
                    except Exception:
                        pass
                    session = None
                    auth_req = base_cls()
            else:
                auth_req = base_cls()
            creds.refresh(auth_req)
            return
        except Exception as exc:
            last_exc = exc
            if attempt < len(delays):
                logger.warning(
                    "Vertex token refresh attempt %d/%d failed (%s); retrying in %.1fs",
                    attempt + 1,
                    len(delays) + 1,
                    exc,
                    delays[attempt],
                )
                time.sleep(delays[attempt])
        finally:
            if session is not None:
                try:
                    session.close()
                except Exception:
                    pass
    assert last_exc is not None
    raise last_exc


def get_vertex_credentials(
    credentials_path: Optional[str] = None,
    *,
    force_refresh: bool = False,
) -> Tuple[Optional[str], Optional[str]]:
    """Return a (fresh access_token, project_id) pair or (None, None) on failure.

    Caches the underlying Credentials object and refreshes it when within
    5 minutes of expiry, so repeated calls don't thrash the token endpoint.
    """
    if google is None:
        logger.warning("google-auth package not installed. Cannot use Vertex AI.")
        return None, None

    resolved_path = _resolve_credentials_path(credentials_path)
    cache_key = resolved_path or "__adc__"
    key_lock = _get_creds_lock(cache_key)

    try:
        with key_lock:
            try:
                with _creds_lock:
                    cached = _creds_cache.get(cache_key)
                if cached is None:
                    if resolved_path:
                        creds = service_account.Credentials.from_service_account_file(
                            resolved_path,
                            scopes=["https://www.googleapis.com/auth/cloud-platform"],
                        )
                        project_id = creds.project_id
                    else:
                        # google.auth.default() reads GOOGLE_APPLICATION_CREDENTIALS
                        # straight from os.environ internally — it has no notion of
                        # the profile secret scope. _resolve_credentials_path already
                        # confirmed (via get_secret) that *this* profile doesn't
                        # define the var, but python-dotenv's load_dotenv() mutates
                        # os.environ at boot for whichever profile happened to load
                        # first, so a raw os.environ read here can still pick up a
                        # different profile's service-account path. Refuse rather
                        # than silently authenticating under a stranger's identity.
                        if is_multiplex_active() and os.environ.get("GOOGLE_APPLICATION_CREDENTIALS"):
                            logger.warning(
                                "Vertex ADC skipped for this profile: "
                                "GOOGLE_APPLICATION_CREDENTIALS is set in the process "
                                "environment (from another profile's .env) but not in "
                                "this profile's own config. Set VERTEX_CREDENTIALS_PATH "
                                "in this profile's .env instead of relying on ADC."
                            )
                            return None, None
                        creds, project_id = google.auth.default(
                            scopes=["https://www.googleapis.com/auth/cloud-platform"]
                        )
                    with _creds_lock:
                        _creds_cache[cache_key] = (creds, project_id)
                else:
                    creds, project_id = cached

                exp_ts = _expiry_epoch(getattr(creds, "expiry", None))
                now = time.time()
                needs_refresh = (
                    force_refresh
                    or not getattr(creds, "token", None)
                    or getattr(creds, "expired", False)
                    or (exp_ts is not None and (exp_ts - now) < 300)
                )
                if needs_refresh:
                    try:
                        _refresh_credentials(creds)
                    except Exception as refresh_exc:
                        remaining = (exp_ts - time.time()) if exp_ts is not None else -1.0
                        if (
                            not force_refresh
                            and getattr(creds, "token", None)
                            and not getattr(creds, "expired", False)
                            and remaining > 15
                        ):
                            logger.warning(
                                "Transient Vertex token refresh error (%s); reusing still-valid cached token (%.0fs left)",
                                refresh_exc,
                                remaining,
                            )
                        else:
                            raise

                override_project = _resolve_project_override()
                if override_project:
                    project_id = override_project

                return creds.token, project_id
            except Exception:
                with _creds_lock:
                    _creds_cache.pop(cache_key, None)
                raise
    except Exception as e:
        logger.error(f"Failed to resolve Vertex AI credentials: {e}")

        # If ADC failed (e.g. expired refresh token), try the SA file
        # before giving up — it may have been added after initial startup.
        if cache_key == "__adc__":
            sa_path = _resolve_credentials_path(credentials_path)
            if sa_path:
                logger.info("ADC failed, retrying with service account: %s", sa_path)
                return get_vertex_credentials(sa_path, force_refresh=force_refresh)

        return None, None


def build_vertex_base_url(project_id: str, region: str = DEFAULT_REGION) -> str:
    """Build the native Google publisher base URL for Vertex Gemini.

    The `global` location uses a bare `aiplatform.googleapis.com` hostname,
    while regional locations use `{region}-aiplatform.googleapis.com`.
    Gemini 3.x preview models are only served via the global endpoint at
    the time of writing.
    """
    # global 用裸主机；us/eu 是多区域（rep 域名）；其余是单区域前缀。
    if region == "global":
        host = "aiplatform.googleapis.com"
    elif region in {"us", "eu"}:
        host = f"aiplatform.{region}.rep.googleapis.com"
    else:
        host = f"{region}-aiplatform.googleapis.com"
    return f"https://{host}/v1beta1/projects/{project_id}/locations/{region}/publishers/google"


def _fallback_multi_region(region: str) -> str:
    """Map a single Vertex region to its nearest multi-region endpoint."""
    norm = (region or "").strip().lower()
    if norm == "us" or norm.startswith("us-"):
        return "us"
    if norm == "eu" or norm.startswith("europe-"):
        return "eu"
    return "global"


def resolve_vertex_regions_for_model(
    model: Optional[str],
    preferred_region: Optional[str] = None,
) -> list[str]:
    """Return ordered valid Vertex regions for *model*, prioritizing *preferred_region* if valid."""
    from agent.gemini_native_adapter import bare_gemini_model_id

    bare = bare_gemini_model_id(model or "").lower()
    if bare in _GLOBAL_ONLY_MODELS:
        return ["global"]

    if bare.startswith("gemini-4-argon"):
        allowed: Optional[list[str]] = list(_ARGON_ALLOWED_REGIONS)
        fallbacks = ["eu", "us", "asia-southeast1", "global"]
    elif any(bare.startswith(prefix) for prefix in _MULTI_REGION_ONLY_PREFIXES):
        allowed = ["eu", "us", "global"]
        fallbacks = ["eu", "us", "global"]
    else:
        allowed = None
        fallbacks = ["eu", "us", "global"]

    ordered: list[str] = []
    pref = (preferred_region or "").strip().lower()
    if pref:
        if allowed is None or pref in allowed:
            ordered.append(pref)
        mapped = _fallback_multi_region(pref)
        if (allowed is None or mapped in allowed) and mapped not in ordered:
            ordered.append(mapped)
    for r in fallbacks:
        if r not in ordered:
            ordered.append(r)
    if allowed:
        for r in allowed:
            if r not in ordered:
                ordered.append(r)
    return ordered


def mark_vertex_region_throttled(
    region: str,
    model: Optional[str],
    cooldown_sec: float = 90.0,
) -> None:
    """Deprioritize a (region, bare_model) pair temporarily after DSQ HTTP 429."""
    from agent.gemini_native_adapter import bare_gemini_model_id

    reg = (region or "").strip()
    bare = bare_gemini_model_id(model or "").lower()
    if reg and bare:
        with _region_lock:
            _region_429_until[(reg, bare)] = time.time() + cooldown_sec


def extract_vertex_region(base_url: str) -> Optional[str]:
    """Return the Vertex location segment from a publisher base URL, or None."""
    m = _VERTEX_NATIVE_BASE_RE.match(str(base_url or "").strip().rstrip("/"))
    return m.group(2) if m else None


def clear_vertex_region_throttles() -> None:
    """Clear tracked DSQ regional throttle cooldowns (used by tests)."""
    with _region_lock:
        _region_429_until.clear()


def get_vertex_region_failover_mode(explicit: Optional[Any] = None) -> str:
    """Return normalized Vertex cross-region failover mode: 'off', 'staged', or 'immediate'.

    - ``'off'``: strictly pinned to the single preferred region (never switches).
    - ``'staged'``: cache-preserving sticky failover — keeps retries 1-2 on the
      preferred region (unless already cooling down from a recent sustained 429)
      so transient DSQ blips preserve 95%-97% implicit prompt cache, then unlocks
      cross-region failover to healthy regions on attempt 3+.
    - ``'immediate'``: switches to the next healthy region immediately on the first
      429/5xx response.
    """
    def _parse_mode(val: Any) -> Optional[str]:
        if isinstance(val, bool):
            return "immediate" if val else "off"
        if isinstance(val, str):
            norm = val.strip().lower()
            if norm in {"0", "false", "no", "off"}:
                return "off"
            if norm in {"staged", "sticky", "cache_first", "cache-first"}:
                return "staged"
            if norm in {"1", "true", "yes", "on", "immediate"}:
                return "immediate"
        return None

    parsed = _parse_mode(explicit)
    if parsed is not None:
        return parsed

    env_mode = _parse_mode(_get_secret("VERTEX_AUTO_REGION_FAILOVER") or "")
    if env_mode is not None:
        return env_mode

    cfg: dict = {}
    try:
        from hermes_cli.config import load_config

        loaded = load_config()
        if isinstance(loaded, dict):
            cfg = loaded
    except Exception:
        cfg = {}

    v_cfg = cfg.get("vertex")
    raw = v_cfg.get("auto_region_failover") if isinstance(v_cfg, dict) else None
    cfg_mode = _parse_mode(raw)
    if cfg_mode is not None:
        return cfg_mode

    try:
        from hermes_cli.fallback_config import is_auto_model_fallback_enabled

        return "immediate" if is_auto_model_fallback_enabled(cfg) else "off"
    except Exception:
        return "immediate"


def is_vertex_region_failover_enabled(explicit: Optional[Any] = None) -> bool:
    """Return whether Vertex may cross-failover across regions (e.g. eu -> us -> global)."""
    return get_vertex_region_failover_mode(explicit) != "off"


def ordered_vertex_base_urls_for_model(
    base_url: str,
    model: Optional[str],
    *,
    respect_throttles: bool = True,
    allow_failover: Optional[Any] = None,
    retry_attempt: int = 0,
) -> list[tuple[str, str]]:
    """Return ordered ``[(region, base_url), ...]`` candidates for *model*.

    When failover is enabled and ``respect_throttles`` is True:
      - In ``'staged'`` mode, attempts 0 and 1 stay pinned to the preferred region
        while it is not in cooldown (preserving implicit prompt cache across brief
        DSQ hiccups), unlocking healthy fallback regions on attempt >= 2 (or while
        the preferred region is actively cooling down from a sustained 429).
      - Regions currently in 429 cooldown are skipped whenever healthy regions
        remain; if every region is in cooldown, only the single earliest-expiring
        region is returned (preventing 3x-5x retry amplification storms).
    """
    from urllib.parse import urlsplit
    from agent.gemini_native_adapter import _is_vertex_host, bare_gemini_model_id

    base = str(base_url or "").strip().rstrip("/")
    host = (urlsplit(base).hostname or "").lower()
    if not _is_vertex_host(host):
        return []
    m = _VERTEX_NATIVE_BASE_RE.match(base)
    if not m:
        return []
    project_id, cur_region = m.group(1), m.group(2)
    regions = resolve_vertex_regions_for_model(model, preferred_region=cur_region)
    if not regions:
        return []

    mode = get_vertex_region_failover_mode(allow_failover)
    if mode == "off":
        pinned = regions[0]
        return [(pinned, build_vertex_base_url(project_id, pinned))]

    if not respect_throttles:
        return [(reg, build_vertex_base_url(project_id, reg)) for reg in regions]

    bare = bare_gemini_model_id(model or "").lower()
    now = time.time()
    with _region_lock:
        throttle_snapshot = dict(_region_429_until)

    pinned = regions[0]
    pinned_throttled = throttle_snapshot.get((pinned, bare), 0.0) > now
    if mode == "staged" and retry_attempt < 2 and not pinned_throttled:
        return [(pinned, build_vertex_base_url(project_id, pinned))]

    healthy: list[str] = []
    throttled: list[tuple[float, int, str]] = []
    for orig_idx, reg in enumerate(regions):
        until = throttle_snapshot.get((reg, bare), 0.0)
        if until > now:
            throttled.append((until, orig_idx, reg))
        else:
            healthy.append(reg)

    throttled.sort(key=lambda item: (item[0], item[1]))
    if retry_attempt >= 1:
        # On outer retries, skip regions already known to be in cooldown when
        # healthy alternatives remain; if every region is cooling down, probe
        # only the single earliest-expiring region to prevent 3x-5x storms.
        if healthy:
            return [(reg, build_vertex_base_url(project_id, reg)) for reg in healthy]
        earliest_reg = throttled[0][2]
        return [(earliest_reg, build_vertex_base_url(project_id, earliest_reg))]
    return [(reg, build_vertex_base_url(project_id, reg)) for reg in (healthy + [r for _, _, r in throttled])]


def vertex_base_url_for_model(base_url: str, model: Optional[str]) -> str:
    """Gemini 使用原生 Google publisher API；其他 Model Garden 保留兼容端点。"""
    from urllib.parse import urlsplit
    from agent.gemini_native_adapter import _is_vertex_host, bare_gemini_model_id
    base = str(base_url or "").strip().rstrip("/")
    host = (urlsplit(base).hostname or "").lower()
    if not _is_vertex_host(host):
        return base
    if not model or bare_gemini_model_id(model).lower().startswith("gemini"):
        if base.endswith("/endpoints/openapi"):
            base = base[:-len("/endpoints/openapi")] + "/publishers/google"
        if model:
            # Resolve strictly by model/region compatibility (ignoring transient
            # 429 cooldowns) so credential refresh never permanently hijacks
            # self.base_url away from the user's configured region.
            ordered = ordered_vertex_base_urls_for_model(
                base, model, respect_throttles=False, allow_failover=True
            )
            if ordered:
                return ordered[0][1]
    elif base.endswith("/publishers/google"):
        return base[:-len("/publishers/google")] + "/endpoints/openapi"
    return base


def get_vertex_config(
    credentials_path: Optional[str] = None,
    region: Optional[str] = None,
    *,
    force_refresh: bool = False,
) -> Tuple[Optional[str], Optional[str]]:
    """Resolve (access_token, base_url) for Vertex AI, or (None, None) on failure."""
    token, project_id = (
        get_vertex_credentials(credentials_path, force_refresh=True)
        if force_refresh
        else get_vertex_credentials(credentials_path)
    )
    if not token or not project_id:
        return None, None

    effective_region = _resolve_region(region)
    base_url = build_vertex_base_url(project_id, effective_region)
    return token, base_url


def has_vertex_credentials() -> bool:
    """Fast check for whether Vertex credentials appear configured.

    No network calls and no google-auth import — safe for provider
    auto-detection and setup-status display. True when either a service
    account JSON path is resolvable, an explicit project ID is configured
    (env or config.yaml, implying ADC is intended), or a default gcloud ADC
    file is present on disk.
    """
    if _resolve_credentials_path(None):
        return True
    if _resolve_project_override():
        return True
    appdata = os.environ.get("APPDATA", "").strip()
    candidates = []
    if appdata:
        candidates.append(os.path.join(appdata, "gcloud", "application_default_credentials.json"))
    candidates.append(os.path.expanduser("~/.config/gcloud/application_default_credentials.json"))
    for adc_path in candidates:
        if adc_path and os.path.isfile(adc_path):
            return True
    return False
