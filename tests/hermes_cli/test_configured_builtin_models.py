"""Configured models extend built-in picker rows."""

from unittest.mock import patch

from hermes_cli.model_switch import list_authenticated_providers


def _provider_row(
    configured_models,
    *,
    max_models=None,
    provider_extra=None,
    discovered=None,
    mdev_models=None,
    current_provider="deepseek",
    current_model="",
):
    provider_cfg = {"models": configured_models}
    if provider_extra:
        provider_cfg.update(provider_extra)
    mdev_entry = {"env": ["DEEPSEEK_API_KEY"], "name": "DeepSeek"}
    if mdev_models is not None:
        mdev_entry["models"] = mdev_models
    with (
        patch(
            "agent.models_dev.fetch_models_dev",
            return_value={"deepseek": mdev_entry},
        ),
        patch(
            "agent.models_dev.PROVIDER_TO_MODELS_DEV",
            {"deepseek": "deepseek"},
        ),
        patch(
            "hermes_cli.models.cached_provider_model_ids",
            return_value=["live-a", "shared"] if discovered is None else discovered,
        ),
        patch("hermes_cli.providers.HERMES_OVERLAYS", {}),
        patch.dict("os.environ", {"DEEPSEEK_API_KEY": "test-key"}),
    ):
        rows = list_authenticated_providers(
            current_provider=current_provider,
            current_model=current_model,
            user_providers={"deepseek": provider_cfg},
            max_models=max_models,
        )
    return next(row for row in rows if row["slug"] == "deepseek")


def test_configured_models_precede_and_deduplicate_discovered_models():
    row = _provider_row(
        {"configured-x": {"context_length": 256000}, "shared": {}}
    )

    assert row["models"] == ["configured-x", "shared", "live-a"]
    assert row["total_models"] == 3


def test_builtin_drops_empty_placeholder_and_deprecated_ghost_entries():
    row = _provider_row(
        {
            "deepseek-v4.1-flash-expires-on-0910": {},
            "deepseek-v4-flash-vision-exp": {"supports_vision": True},
            "deepseek-new-preview": {"context_length": 256000},
            "qwen3-vl-plus": {"base_url": "https://proxy.example/v1"},
            "shared": {},
        },
        discovered=["deepseek-flash", "deepseek-v4-pro", "shared"],
        mdev_models={
            "deepseek-flash": {"tool_call": True},
            "deepseek-v4-pro": {"tool_call": True},
            "deepseek-v4-flash-vision-exp": {
                "tool_call": True,
                "status": "deprecated",
            },
            "qwen3-vl-plus": {
                "tool_call": True,
                "status": "deprecated",
            },
        },
    )

    assert "deepseek-v4.1-flash-expires-on-0910" not in row["models"]
    assert "deepseek-v4-flash-vision-exp" not in row["models"]
    assert "deepseek-new-preview" in row["models"]
    assert "qwen3-vl-plus" in row["models"]
    assert "shared" in row["models"]
    assert "deepseek-flash" in row["models"]
    assert "deepseek-v4-pro" in row["models"]


def test_builtin_keeps_active_current_model_even_if_empty_or_deprecated():
    row = _provider_row(
        {
            "deepseek-v4-flash-vision-exp": {"supports_vision": True},
            "stale-empty": {},
        },
        discovered=["deepseek-flash"],
        mdev_models={
            "deepseek-flash": {"tool_call": True},
            "deepseek-v4-flash-vision-exp": {
                "tool_call": True,
                "status": "deprecated",
            },
        },
        current_provider="deepseek",
        current_model="deepseek-v4-flash-vision-exp",
    )

    assert "deepseek-v4-flash-vision-exp" in row["models"]
    assert "stale-empty" not in row["models"]


def test_builtin_with_provider_level_base_url_preserves_all_declared_models():
    row = _provider_row(
        {
            "custom-proxy-empty": {},
            "deepseek-v4-flash-vision-exp": {"supports_vision": True},
        },
        provider_extra={"base_url": "https://custom-proxy.example/v1"},
        discovered=["deepseek-flash"],
        mdev_models={
            "deepseek-v4-flash-vision-exp": {
                "tool_call": True,
                "status": "deprecated",
            },
        },
    )

    assert row["models"] == [
        "custom-proxy-empty",
        "deepseek-v4-flash-vision-exp",
        "deepseek-flash",
    ]


def test_overlay_section2_builtin_also_filters_ghost_entries():
    from hermes_cli.providers import HermesOverlay

    overlay = HermesOverlay(
        transport="anthropic_messages",
        auth_type="api_key",
        extra_env_vars=("MINIMAX_API_KEY",),
    )
    with (
        patch(
            "agent.models_dev.fetch_models_dev",
            return_value={
                "minimax": {
                    "models": {
                        "MiniMax-M3": {"tool_call": True},
                        "MiniMax-M2.5": {"tool_call": True, "status": "deprecated"},
                    }
                }
            },
        ),
        patch("agent.models_dev.PROVIDER_TO_MODELS_DEV", {}),
        patch("hermes_cli.providers.HERMES_OVERLAYS", {"minimax": overlay}),
        patch(
            "hermes_cli.models.cached_provider_model_ids",
            return_value=["MiniMax-M3"],
        ),
        patch.dict("os.environ", {"MINIMAX_API_KEY": "test-key"}),
    ):
        rows = list_authenticated_providers(
            current_provider="minimax",
            user_providers={
                "minimax": {
                    "models": {
                        "MiniMax-M2.5": {"supports_vision": True},
                        "stale-placeholder": {},
                        "MiniMax-M4-preview": {"context_length": 256000},
                    }
                }
            },
        )
    row = next(r for r in rows if r["slug"] == "minimax")
    assert row["models"] == ["MiniMax-M4-preview", "MiniMax-M3"]


