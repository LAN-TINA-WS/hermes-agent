"""Custom / Ollama (local) provider profile.

Covers any endpoint registered as provider="custom", including local
Ollama instances and OpenAI-compatible reasoning endpoints (GLM-5.2 on
Volcengine ARK, vLLM, llama.cpp). Key quirks:
  - ollama_num_ctx → extra_body.options.num_ctx (local context window)
  - reasoning_config disabled → top-level reasoning_effort="none"
    (Ollama /v1/chat/completions ignores think=False — ollama#14820)
    + extra_body.think = False for /api/chat and proxies
  - reasoning_config enabled + effort → top-level reasoning_effort
    (the native OpenAI-compatible format GLM/ARK expect; unset omits it
    so the endpoint's server default applies)
"""

import sys
from typing import Any

from providers import register_provider
from providers.base import ProviderProfile

_ANTHROPIC_REASONING_OPTIONAL_SUBSTRINGS = (
    "claude-3",
    "claude-opus-4-0", "claude-opus-4.0", "claude-opus-4-1", "claude-opus-4.1",
    "claude-sonnet-4-0", "claude-sonnet-4.0",
    "claude-opus-4-2025", "claude-sonnet-4-2025",
    "claude-opus-4-5", "claude-opus-4.5",
    "claude-sonnet-4-5", "claude-sonnet-4.5",
    "claude-haiku-4-5", "claude-haiku-4.5",
)


def _is_openrouter_base_url(base_url: str | None) -> bool:
    if not base_url:
        return False
    from utils import base_url_host_matches
    return base_url_host_matches(str(base_url), "openrouter.ai")


def _anthropic_reasoning_is_mandatory(model: str | None) -> bool:
    try:
        from providers import get_provider_profile
        or_profile = get_provider_profile("openrouter")
        if or_profile is not None:
            mod = sys.modules.get(type(or_profile).__module__)
            fn = getattr(mod, "_anthropic_reasoning_is_mandatory", None)
            if callable(fn):
                return bool(fn(model))
    except Exception:
        pass
    m = (model or "").lower()
    if not m.startswith(("anthropic/", "claude")) and "claude" not in m:
        return False
    return not any(sub in m for sub in _ANTHROPIC_REASONING_OPTIONAL_SUBSTRINGS)


class CustomProfile(ProviderProfile):
    """Custom/Ollama local provider — think=false and num_ctx support."""

    def get_max_tokens(
        self, model: str | None, *, base_url: str | None = None
    ) -> int | None:
        # OpenRouter manages per-model output ceilings natively (and Claude
        # models get _ANTHROPIC_OUTPUT_LIMITS in the transport); do NOT inject
        # the local-Ollama 65536 floor on openrouter.ai endpoints.
        if _is_openrouter_base_url(base_url):
            return None
        return super().get_max_tokens(model)

    def build_api_kwargs_extras(
        self,
        *,
        reasoning_config: dict | None = None,
        ollama_num_ctx: int | None = None,
        supports_reasoning: bool = False,
        model: str | None = None,
        base_url: str | None = None,
        **ctx: Any,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        extra_body: dict[str, Any] = {}
        top_level: dict[str, Any] = {}

        if _is_openrouter_base_url(base_url):
            # Custom providers pointing at openrouter.ai (e.g. openrouter_flex)
            # must follow OpenRouter's wire contract: never inject Ollama-only
            # extra_body["think"] = False or top-level reasoning_effort
            # alongside extra_body["reasoning"].
            if supports_reasoning:
                if _anthropic_reasoning_is_mandatory(model):
                    cfg = reasoning_config or {}
                    effort = cfg.get("effort")
                    if cfg.get("enabled", True) is not False and effort and effort != "none":
                        top_level["verbosity"] = effort
                elif reasoning_config is not None and isinstance(reasoning_config, dict):
                    extra_body["reasoning"] = dict(reasoning_config)
                else:
                    extra_body["reasoning"] = {"enabled": True, "effort": "medium"}
            return extra_body, top_level

        # Ollama context window
        if ollama_num_ctx:
            options = extra_body.get("options", {})
            options["num_ctx"] = ollama_num_ctx
            extra_body["options"] = options

        # Reasoning / thinking control for custom OpenAI-compatible endpoints
        # (GLM-5.2 on Volcengine ARK, vLLM, Ollama, llama.cpp, …).
        #
        #   - disabled  → extra_body.think = False (Ollama's thinking-off flag)
        #   - enabled + effort set → TOP-LEVEL reasoning_effort string, the
        #     format GLM-5.2/ARK and other OpenAI-compatible reasoning APIs
        #     expect (GLM documents "high" and "max"; "max" is its default).
        #   - enabled + no effort  → omit both, so the endpoint applies its own
        #     server-side default (do NOT force a level the user didn't pick).
        #
        # We deliberately do NOT emit ``think=True`` on enable: it is an
        # Ollama-only flag and thinking is already server-default-on for these
        # backends, so forcing it risks a 400 on GLM/vLLM endpoints that don't
        # recognize it. Mirrors the DeepSeek/Zai profile precedent.
        if reasoning_config and isinstance(reasoning_config, dict):
            _effort = (reasoning_config.get("effort") or "").strip().lower()
            _enabled = reasoning_config.get("enabled", True)
            if _effort == "none" or _enabled is False:
                # Ollama's /v1/chat/completions silently ignores
                # extra_body.think (only /api/chat honours it — ollama#14820)
                # but respects the top-level reasoning_effort field, so both
                # are needed to actually stop a thinking-capable model from
                # reasoning (#25758). Endpoints that recognize neither simply
                # ignore them.
                top_level["reasoning_effort"] = "none"
                extra_body["think"] = False
            elif _effort:
                top_level["reasoning_effort"] = _effort

        return extra_body, top_level

    def fetch_models(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 8.0,
    ) -> list[str] | None:
        """Custom/Ollama: base_url is user-configured; fetch if set."""
        if not (base_url or self.base_url):
            return None
        return super().fetch_models(api_key=api_key, base_url=base_url, timeout=timeout)


custom = CustomProfile(
    name="custom",
    aliases=(
        "ollama",
        "local",
        "vllm",
        "llamacpp",
        "llama.cpp",
        "llama-cpp",
    ),
    env_vars=(),  # No fixed key — custom endpoint
    base_url="",  # User-configured
    # Without this, no max_tokens is sent and Ollama falls back to its internal
    # num_predict=128, truncating responses after a few tokens (#39281). This is
    # only a floor used when the user hasn't set model.max_tokens — they can
    # override per-model — so we set it generously rather than lowballing it.
    default_max_tokens=65536,
)

register_provider(custom)
