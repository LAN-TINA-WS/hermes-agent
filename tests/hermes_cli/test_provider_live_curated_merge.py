"""Tests for live+curated merge in the generic profile-based provider path.

Guards two contracts:

* #46850 — when a provider's live /v1/models endpoint returns a stale or
  incomplete list, the static curated models from ``_PROVIDER_MODELS`` must
  still appear in the merged result (nothing is dropped).
* #46309 / #49129 — merge *order* is per-provider. Single providers
  (kimi, zai) stay **curated-first** so a deliberately surfaced newest model
  leads even when the live API lags. ``_LIVE_FIRST_PICKER_PROVIDERS``
  (OpenCode Zen / Go) flip to **live-first** because their live API is the
  authoritative catalog and stale curated entries must not lead the picker.
"""

from unittest.mock import MagicMock, patch

from hermes_cli.models import (
    _LIVE_FIRST_PICKER_PROVIDERS,
    provider_model_ids,
)


class TestGenericProviderLiveCuratedMerge:
    """provider_model_ids merges live + curated for generic api_key providers."""

    def _make_profile(self, models=None):
        """Create a minimal mock provider profile."""
        p = MagicMock()
        p.auth_type = "api_key"
        p.base_url = "https://api.example.com/v1"
        p.fetch_models.return_value = models
        p.fallback_models = None
        return p

    def test_curated_first_for_single_provider(self):
        """Single providers (zai) stay curated-first; live-only appended."""
        assert "zai" not in _LIVE_FIRST_PICKER_PROVIDERS
        curated = ["glm-5.2", "glm-5.1", "glm-5"]  # authoritative-intent order
        # Live API lags AND surfaces a brand-new model not yet curated.
        live = ["glm-5", "glm-6-preview"]
        profile = self._make_profile(live)

        with (
            patch("providers.get_provider_profile", return_value=profile),
            patch(
                "hermes_cli.auth.resolve_api_key_provider_credentials",
                return_value={"api_key": "k", "base_url": ""},
            ),
            patch.dict("hermes_cli.models._PROVIDER_MODELS", {"zai": curated}),
        ):
            result = provider_model_ids("zai")

        # Curated entries lead (commit 658ac1d86, #46309).
        assert result[: len(curated)] == curated
        # Live-only entries (glm-6-preview) still surface, appended afterwards.
        assert "glm-6-preview" in result
        assert result.index("glm-6-preview") >= len(curated)
        # No duplicates for models present in both.
        assert result.count("glm-5") == 1


    def test_no_models_dropped_either_direction(self):
        """Every live AND curated model survives the merge for both modes."""
        live = ["a", "b"]
        # zai = curated-first
        with (
            patch("providers.get_provider_profile", return_value=self._make_profile(live)),
            patch(
                "hermes_cli.auth.resolve_api_key_provider_credentials",
                return_value={"api_key": "k", "base_url": ""},
            ),
            patch.dict("hermes_cli.models._PROVIDER_MODELS", {"zai": ["c", "b"]}),
        ):
            zai_result = set(provider_model_ids("zai"))
        assert {"a", "b", "c"} <= zai_result

        # opencode-zen = live-first
        with (
            patch("providers.get_provider_profile", return_value=self._make_profile(live)),
            patch(
                "hermes_cli.auth.resolve_api_key_provider_credentials",
                return_value={"api_key": "k", "base_url": ""},
            ),
            patch.dict("hermes_cli.models._PROVIDER_MODELS", {"opencode-zen": ["c", "b"]}),
        ):
            zen_result = set(provider_model_ids("opencode-zen"))
        assert {"a", "b", "c"} <= zen_result

    def test_live_merge_drops_deprecated_curated_only_models_across_providers(self):
        """Curated models removed from live AND deprecated in models.dev are not resurrected."""
        mdev_data = {
            "deepseek": {
                "models": {
                    "deepseek-flash": {"tool_call": True},
                    "deepseek-v4-pro": {"tool_call": True},
                    "deepseek-v4-flash": {"tool_call": True, "status": "deprecated"},
                }
            },
            "alibaba": {
                "models": {
                    "qwen3.7-max": {"tool_call": True},
                    "qwen3.5-plus": {"tool_call": True, "status": "deprecated"},
                }
            },
        }
        with (
            patch("agent.models_dev.fetch_models_dev", return_value=mdev_data),
            patch(
                "providers.get_provider_profile",
                return_value=self._make_profile(["deepseek-flash", "deepseek-v4-pro"]),
            ),
            patch(
                "hermes_cli.auth.resolve_api_key_provider_credentials",
                return_value={"api_key": "k", "base_url": ""},
            ),
            patch.dict(
                "hermes_cli.models._PROVIDER_MODELS",
                {"deepseek": ["deepseek-v4-pro", "deepseek-v4-flash", "deepseek-new-curated"]},
            ),
        ):
            ds_result = provider_model_ids("deepseek")
        assert "deepseek-v4-flash" not in ds_result
        assert "deepseek-flash" in ds_result
        assert "deepseek-v4-pro" in ds_result
        assert "deepseek-new-curated" in ds_result

        with (
            patch("agent.models_dev.fetch_models_dev", return_value=mdev_data),
            patch(
                "providers.get_provider_profile",
                return_value=self._make_profile(["qwen3.7-max", "qwen4-max"]),
            ),
            patch(
                "hermes_cli.auth.resolve_api_key_provider_credentials",
                return_value={"api_key": "k", "base_url": ""},
            ),
            patch.dict(
                "hermes_cli.models._PROVIDER_MODELS",
                {"alibaba": ["qwen3.7-max", "qwen3.5-plus"]},
            ),
        ):
            ali_result = provider_model_ids("alibaba")
        assert "qwen3.5-plus" not in ali_result
        assert "qwen3.7-max" in ali_result
        assert "qwen4-max" in ali_result

    def test_live_merge_preserves_deprecated_model_if_live_api_still_serves_it(self):
        """Models actively returned by the live endpoint are never hidden."""
        mdev_data = {
            "deepseek": {
                "models": {
                    "deepseek-flash": {"tool_call": True},
                    "deepseek-v4-flash": {"tool_call": True, "status": "deprecated"},
                }
            }
        }
        with (
            patch("agent.models_dev.fetch_models_dev", return_value=mdev_data),
            patch(
                "providers.get_provider_profile",
                return_value=self._make_profile(["deepseek-flash", "deepseek-v4-flash"]),
            ),
            patch(
                "hermes_cli.auth.resolve_api_key_provider_credentials",
                return_value={"api_key": "k", "base_url": ""},
            ),
            patch.dict(
                "hermes_cli.models._PROVIDER_MODELS",
                {"deepseek": ["deepseek-flash", "deepseek-v4-flash"]},
            ),
        ):
            result = provider_model_ids("deepseek")
        assert "deepseek-v4-flash" in result
        assert "deepseek-flash" in result

    def test_static_fallback_filters_deprecated_minimax_and_alibaba_models(self):
        """Offline/no-live static fallback drops deprecated entries while keeping active ones."""
        mdev_data = {
            "minimax": {
                "models": {
                    "MiniMax-M3": {"tool_call": True},
                    "MiniMax-M2.7": {"tool_call": True, "status": "deprecated"},
                    "MiniMax-M2.5": {"tool_call": True, "status": "deprecated"},
                    "MiniMax-M2.1": {"tool_call": True, "status": "deprecated"},
                    "MiniMax-M2": {"tool_call": True, "status": "deprecated"},
                }
            },
            "minimax-cn": {
                "models": {
                    "MiniMax-M3": {"tool_call": True},
                    "MiniMax-M2.7": {"tool_call": True, "status": "deprecated"},
                    "MiniMax-M2.5": {"tool_call": True, "status": "deprecated"},
                    "MiniMax-M2.1": {"tool_call": True, "status": "deprecated"},
                    "MiniMax-M2": {"tool_call": True, "status": "deprecated"},
                }
            },
            "alibaba-coding-plan": {
                "models": {
                    "qwen3.7-plus": {"tool_call": True},
                    "qwen3.6-plus": {"tool_call": True},
                    "qwen3.5-plus": {"tool_call": True, "status": "deprecated"},
                    "MiniMax-M2.5": {"tool_call": True, "status": "deprecated"},
                }
            },
        }
        empty_profile = self._make_profile(None)
        with (
            patch("agent.models_dev.fetch_models_dev", return_value=mdev_data),
            patch("providers.get_provider_profile", return_value=empty_profile),
            patch(
                "hermes_cli.auth.resolve_api_key_provider_credentials",
                return_value={"api_key": "", "base_url": ""},
            ),
        ):
            mm = provider_model_ids("minimax")
            mm_cn = provider_model_ids("minimax-cn")
            acp = provider_model_ids("alibaba-coding-plan")

        assert mm == ["MiniMax-M3"]
        assert mm_cn == ["MiniMax-M3"]
        assert "qwen3.5-plus" not in acp
        assert "MiniMax-M2.5" not in acp
        assert "qwen3.7-plus" in acp
        assert "qwen3.6-plus" in acp

    def test_static_fallback_never_empties_list_when_all_curated_deprecated(self):
        """If every curated model is deprecated, preserve curated rather than returning empty."""
        mdev_data = {
            "minimax": {
                "models": {
                    "MiniMax-M2.7": {"tool_call": True, "status": "deprecated"},
                    "MiniMax-M2.5": {"tool_call": True, "status": "deprecated"},
                }
            }
        }
        with (
            patch("agent.models_dev.fetch_models_dev", return_value=mdev_data),
            patch("providers.get_provider_profile", return_value=self._make_profile(None)),
            patch(
                "hermes_cli.auth.resolve_api_key_provider_credentials",
                return_value={"api_key": "", "base_url": ""},
            ),
            patch.dict(
                "hermes_cli.models._PROVIDER_MODELS",
                {"minimax": ["MiniMax-M2.7", "MiniMax-M2.5"]},
            ),
        ):
            assert provider_model_ids("minimax") == ["MiniMax-M2.7", "MiniMax-M2.5"]

