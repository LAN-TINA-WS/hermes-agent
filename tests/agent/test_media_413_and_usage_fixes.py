"""Regression tests for Track 2: proactive media sizing, 413 recovery,
multi-media follow-up bundling, usage accounting, metrics, prompt anchor,
one-shot /moa, and chat completion helpers.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest


# ---------------------------------------------------------------------------
# 1. Proactive ingest-time image sizing (tools/vision_tools.py & agent/image_routing.py)
# ---------------------------------------------------------------------------


def _make_noisy_image(width: int, height: int, *, mode: str = "RGB", alpha_pixel: int = 255) -> bytes:
    Image = pytest.importorskip("PIL.Image")
    import random

    rng = random.Random(42)
    # Deterministic noisy image that compresses poorly as PNG (~>500 KB)
    raw_bytes = bytes(rng.getrandbits(8) for _ in range(width * height * (4 if mode == "RGBA" else 3)))
    im = Image.frombytes(mode, (width, height), raw_bytes)
    if mode == "RGBA":
        # Make fully opaque except optionally one pixel
        alpha = Image.new("L", (width, height), 255)
        if alpha_pixel < 255:
            alpha.putpixel((0, 0), alpha_pixel)
        im.putalpha(alpha)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


class TestProactiveImageSizing:
    def test_vision_embed_defaults_updated(self):
        from tools.vision_tools import _EMBED_MAX_DIMENSION, _EMBED_TARGET_BYTES

        assert _EMBED_TARGET_BYTES == 1_200_000
        assert _EMBED_MAX_DIMENSION == 2048

    def test_vision_opaque_large_png_converted_to_jpeg_and_capped(self, tmp_path: Path):
        Image = pytest.importorskip("PIL.Image")
        from tools.vision_tools import (
            _EMBED_MAX_DIMENSION,
            _EMBED_TARGET_BYTES,
            _resize_image_for_vision,
            _vision_analyze_native,
        )

        # 2400x1200 opaque RGBA PNG (all alpha=255), > 400 KB and > 2048 px
        png_bytes = _make_noisy_image(2400, 1200, mode="RGBA", alpha_pixel=255)
        assert len(png_bytes) > 400_000
        img_path = tmp_path / "opaque_hidpi.png"
        img_path.write_bytes(png_bytes)

        data_url = _resize_image_for_vision(
            img_path,
            mime_type="image/png",
            max_base64_bytes=_EMBED_TARGET_BYTES,
            max_dimension=_EMBED_MAX_DIMENSION,
        )
        assert data_url.startswith("data:image/jpeg;base64,")
        assert len(data_url) <= _EMBED_TARGET_BYTES

        decoded = base64.b64decode(data_url.split(",", 1)[1])
        with Image.open(io.BytesIO(decoded)) as out_im:
            assert max(out_im.size) <= _EMBED_MAX_DIMENSION

        # _vision_analyze_native must NOT eagerly base64-encode the raw giant file first.
        with patch(
            "tools.vision_tools._image_to_base64_data_url",
            side_effect=AssertionError("should not eagerly base64-encode oversized/large PNG"),
        ):
            result = asyncio.run(_vision_analyze_native(str(img_path), "describe"))
        assert isinstance(result, dict) and result.get("_multimodal") is True
        url = next(p["image_url"]["url"] for p in result["content"] if p.get("type") == "image_url")
        assert url.startswith("data:image/jpeg;base64,")
        assert len(url) <= _EMBED_TARGET_BYTES

    def test_vision_transparent_png_preserves_png_format(self, tmp_path: Path):
        Image = pytest.importorskip("PIL.Image")
        from tools.vision_tools import _EMBED_MAX_DIMENSION, _EMBED_TARGET_BYTES, _resize_image_for_vision

        # Genuine transparent pixel (alpha=0) with dimensions > 2048px
        im = Image.new("RGBA", (2400, 800), (40, 120, 200, 255))
        im.putpixel((10, 10), (40, 120, 200, 0))
        img_path = tmp_path / "transparent.png"
        im.save(img_path, format="PNG")

        data_url = _resize_image_for_vision(
            img_path,
            mime_type="image/png",
            max_base64_bytes=_EMBED_TARGET_BYTES,
            max_dimension=_EMBED_MAX_DIMENSION,
        )
        assert data_url.startswith("data:image/png;base64,")
        decoded = base64.b64decode(data_url.split(",", 1)[1])
        with Image.open(io.BytesIO(decoded)) as out_im:
            assert max(out_im.size) <= _EMBED_MAX_DIMENSION

    def test_image_routing_proactive_sizing_opaque_vs_transparent_vs_small(self, tmp_path: Path):
        Image = pytest.importorskip("PIL.Image")
        from agent.image_routing import _ATTACH_MAX_DIMENSION, _ATTACH_TARGET_BYTES, _file_to_data_url

        # 1) Large opaque PNG (> 400 KB) -> JPEG, <= 2048px, <= 1.2 MB base64
        opaque_path = tmp_path / "screen.png"
        opaque_path.write_bytes(_make_noisy_image(2200, 900, mode="RGB"))
        assert opaque_path.stat().st_size > 400_000
        url = _file_to_data_url(opaque_path)
        assert url is not None
        assert url.startswith("data:image/jpeg;base64,")
        assert len(url) <= _ATTACH_TARGET_BYTES
        with Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1]))) as out_im:
            assert max(out_im.size) <= _ATTACH_MAX_DIMENSION

        # 2) Transparent PNG > 2048px -> stays PNG with optimize=True and capped dims
        trans_im = Image.new("RGBA", (2400, 600), (10, 20, 30, 255))
        trans_im.putpixel((0, 0), (10, 20, 30, 0))
        trans_path = tmp_path / "overlay.png"
        trans_im.save(trans_path, format="PNG")
        trans_url = _file_to_data_url(trans_path)
        assert trans_url is not None
        assert trans_url.startswith("data:image/png;base64,")
        with Image.open(io.BytesIO(base64.b64decode(trans_url.split(",", 1)[1]))) as out_im:
            assert max(out_im.size) <= _ATTACH_MAX_DIMENSION

        # 3) Large noisy opaque BMP (> 400 KB) -> transcoded & converted to JPEG
        bmp_path = tmp_path / "large.bmp"
        import random
        rng = random.Random(7)
        noisy_rgb = bytes(rng.getrandbits(8) for _ in range(700 * 700 * 3))
        Image.frombytes("RGB", (700, 700), noisy_rgb).save(bmp_path, format="BMP")
        assert bmp_path.stat().st_size > 400_000
        bmp_url = _file_to_data_url(bmp_path)
        assert bmp_url is not None
        assert bmp_url.startswith("data:image/jpeg;base64,")


# ---------------------------------------------------------------------------
# 2. Bundle parallel media follow-ups into ONE role="user" message
# ---------------------------------------------------------------------------


def test_parallel_media_followups_bundled_into_single_user_message():
    from agent.tool_executor import _append_media_followups, _split_multimodal_for_tool_message

    followups = []
    for i in range(3):
        tool_text, media_msg = _split_multimodal_for_tool_message(
            "vision_analyze",
            [
                {"type": "text", "text": f"image {i}"},
                {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,IMG{i}"}},
            ],
            f"call_{i}",
        )
        assert f'ref_id="call_{i}"' in tool_text
        assert media_msg is not None
        followups.append(media_msg)

    messages = [{"role": "assistant", "content": None, "tool_calls": []}]
    agent = SimpleNamespace(_session_db=None, session_id=None)
    _append_media_followups(agent, messages, followups)

    user_msgs = [m for m in messages if m.get("role") == "user"]
    assert len(user_msgs) == 1, "Multiple media follow-ups must be bundled into ONE role='user' message"
    parts = user_msgs[0]["content"]
    assert len(parts) == 6
    assert parts[0]["type"] == "text" and 'ref_id="call_0"' in parts[0]["text"]
    assert parts[1]["image_url"]["url"] == "data:image/jpeg;base64,IMG0"
    assert parts[2]["type"] == "text" and 'ref_id="call_1"' in parts[2]["text"]
    assert parts[3]["image_url"]["url"] == "data:image/jpeg;base64,IMG1"
    assert parts[4]["type"] == "text" and 'ref_id="call_2"' in parts[4]["text"]
    assert parts[5]["image_url"]["url"] == "data:image/jpeg;base64,IMG2"


# ---------------------------------------------------------------------------
# 3. Media byte estimation, tools-aware preflight, single-msg shrink, 413 recovery
# ---------------------------------------------------------------------------


class TestMediaPruningAnd413Recovery:
    def test_inline_media_part_bytes_covers_anthropic_audio_and_file(self):
        from agent.conversation_loop import _inline_media_part_bytes

        ant_img = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "A" * 5000}}
        audio = {"type": "input_audio", "input_audio": {"data": "B" * 4000, "format": "wav"}}
        file_part = {"type": "file", "file": {"file_data": "data:application/pdf;base64," + "C" * 3000}}
        url_part = {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}}

        assert _inline_media_part_bytes(ant_img) == 5000
        assert _inline_media_part_bytes(audio) == 4000
        assert _inline_media_part_bytes(file_part) == len("data:application/pdf;base64,") + 3000
        assert _inline_media_part_bytes(url_part) == 0

    def test_tools_overhead_triggers_api_messages_prune_and_replays_keys_for_cache_stability(self):
        from agent.conversation_loop import (
            _OMITTED_INLINE_MEDIA_PLACEHOLDER,
            _apply_cached_media_transforms,
            _prune_inline_media_to_byte_budget,
        )

        old_img = "data:image/png;base64," + ("A" * 8_000_000)
        new_img = "data:image/png;base64," + ("B" * 7_500_000)
        # Raw messages total ~15.5 MB (< 16.5 MB trigger alone),
        # but + 2 MB tools JSON overhead = 17.5 MB (> 16.5 MB trigger!).
        orig_messages = [
            {"role": "user", "content": [{"type": "text", "text": "t1"}, {"type": "image_url", "image_url": {"url": old_img}}]},
            {"role": "assistant", "content": "ok"},
            {"role": "user", "content": [{"type": "text", "text": "t2"}, {"type": "image_url", "image_url": {"url": new_img}}]},
        ]
        api_messages = [m.copy() for m in orig_messages]
        pruned_keys: set = set()

        removed, saved = _prune_inline_media_to_byte_budget(
            api_messages,
            extra_overhead_bytes=2_000_000,
            record_pruned_keys=pruned_keys,
        )
        assert removed == 1
        assert saved >= 8_000_000
        assert len(pruned_keys) == 1
        # Original messages untouched!
        assert orig_messages[0]["content"][1]["image_url"]["url"] == old_img
        # api_messages pruned oldest, preserved newest!
        assert api_messages[0]["content"][1] == {"type": "text", "text": _OMITTED_INLINE_MEDIA_PLACEHOLDER}
        assert api_messages[2]["content"][1]["image_url"]["url"] == new_img

        # Next turn: rebuilding api_messages from orig_messages and replaying pruned_keys
        # produces the exact same pruned prefix (byte-stable for prompt cache!).
        next_api_messages = [m.copy() for m in orig_messages] + [
            {"role": "assistant", "content": "done"},
            {"role": "user", "content": "follow up question"},
        ]
        mutated = _apply_cached_media_transforms(
            next_api_messages,
            pruned_keys=pruned_keys,
            keep_last_media_msg=True,
        )
        assert mutated is True
        assert next_api_messages[0]["content"][1] == {"type": "text", "text": _OMITTED_INLINE_MEDIA_PLACEHOLDER}
        assert next_api_messages[2]["content"][1]["image_url"]["url"] == new_img
        assert orig_messages[0]["content"][1]["image_url"]["url"] == old_img

    def test_single_message_over_budget_shrinks_images_and_caches_without_mutating_history(self):
        pytest.importorskip("PIL.Image")
        from agent.conversation_loop import (
            _apply_cached_media_transforms,
            _shrink_inline_media_in_last_message_to_budget,
        )

        # Build a single message with two large noisy PNGs exceeding a tight target budget
        png1 = _make_noisy_image(1200, 900, mode="RGB")
        png2 = _make_noisy_image(1200, 900, mode="RGB")
        url1 = "data:image/png;base64," + base64.b64encode(png1).decode("ascii")
        url2 = "data:image/png;base64," + base64.b64encode(png2).decode("ascii")
        total_orig = len(url1) + len(url2)
        assert total_orig > 1_000_000

        orig_messages = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "compare"},
                    {"type": "image_url", "image_url": {"url": url1}},
                    {"type": "image_url", "image_url": {"url": url2}},
                ],
            }
        ]
        api_messages = [m.copy() for m in orig_messages]
        shrunk_cache: dict = {}

        shrunk_n, saved = _shrink_inline_media_in_last_message_to_budget(
            api_messages,
            target_bytes=400_000,
            shrunk_cache=shrunk_cache,
        )
        assert shrunk_n == 2
        assert saved > 0
        # Original history untouched!
        assert orig_messages[0]["content"][1]["image_url"]["url"] == url1
        assert orig_messages[0]["content"][2]["image_url"]["url"] == url2
        # Shrunk api_messages fit well under original size and converted opaque PNGs to JPEG
        new_url1 = api_messages[0]["content"][1]["image_url"]["url"]
        new_url2 = api_messages[0]["content"][2]["image_url"]["url"]
        assert new_url1.startswith("data:image/jpeg;base64,")
        assert len(new_url1) + len(new_url2) <= 450_000
        assert len(shrunk_cache) >= 1

        # Next turn replays cached shrunk URLs deterministically
        turn2_api = [m.copy() for m in orig_messages]
        assert _apply_cached_media_transforms(turn2_api, shrunk_cache=shrunk_cache) is True
        assert turn2_api[0]["content"][1]["image_url"]["url"] == new_url1


# ---------------------------------------------------------------------------
# 4. Turn metrics, stored prompt Platform: anchor, zero-usage guard, one-shot /moa
# ---------------------------------------------------------------------------


def test_update_last_completed_turn_metrics_fresh_per_turn_and_multi_call_aggregate():
    from agent.conversation_loop import _update_last_completed_turn_metrics

    agent = SimpleNamespace()
    # Turn 1: 2 API calls with mixed cache hits + output TPS
    _update_last_completed_turn_metrics(
        agent,
        prompt_tokens=110_000,
        cache_read_tokens=100_000,
        cache_write_tokens=0,
        turn_output_tokens=1_000,
        turn_api_duration_s=10.0,
        turn_api_calls=2,
        turn_prompt_tokens=210_000,  # Call 1 (100k, 50k hit) + Call 2 (110k, 100k hit)
        turn_cache_read_tokens=150_000,
        turn_cache_write_tokens=10_000,
    )
    m1 = agent._last_completed_turn_metrics
    assert m1["turn_prompt_tokens"] == 210_000
    assert m1["turn_cache_read_tokens"] == 150_000
    assert m1["turn_cache_write_tokens"] == 10_000
    assert m1["latest_prompt_tokens"] == 110_000
    assert m1["cache_hit_percent"] == round(150_000 / 210_000 * 100)
    assert m1["tps"] == 100.0

    # Turn 2: prompt-only update (no output/duration yet) MUST NOT leak stale Turn 1 TPS!
    _update_last_completed_turn_metrics(
        agent,
        prompt_tokens=50_000,
        cache_read_tokens=0,
        cache_write_tokens=0,
        turn_output_tokens=0,
        turn_api_duration_s=0.0,
        turn_api_calls=1,
    )
    m2 = agent._last_completed_turn_metrics
    assert m2["cache_hit_percent"] == 0
    assert "tps" not in m2
    assert "output_tokens" not in m2
    assert "latency_s" not in m2


def test_stored_prompt_platform_anchor_ignores_embedded_agents_md():
    from agent.conversation_loop import _stored_prompt_matches_runtime

    agent = SimpleNamespace(
        model="google/gemini-4-hydrogen",
        provider="openrouter",
        platform="desktop",
    )
    # AGENTS.md mentions "Platform: Windows", footer omits Platform: -> MUST reuse (True)
    stored_without_footer_platform = (
        "Host: Windows\n"
        "User home directory: /home/u\n"
        "Current working directory: /proj\n\n"
        "# AGENTS.md\n"
        "Platform: Windows\n"
        "Model: decoy/model\n"
        "Provider: decoy\n\n"
        "Conversation started: Wednesday, November 25, 2026\n"
        "Model: google/gemini-4-hydrogen\n"
        "Provider: openrouter\n"
    )
    with patch("agent.conversation_loop.resolve_agent_cwd", return_value="/proj"):
        assert _stored_prompt_matches_runtime(agent, stored_without_footer_platform) is True

    # Footer explicitly says Platform: cli while runtime is desktop -> MUST rebuild (False)
    stored_with_mismatched_footer_platform = (
        stored_without_footer_platform + "Platform: cli\n"
    )
    with patch("agent.conversation_loop.resolve_agent_cwd", return_value="/proj"):
        assert _stored_prompt_matches_runtime(agent, stored_with_mismatched_footer_platform) is False

    # Footer explicitly says Platform: desktop -> MUST reuse even with AGENTS.md decoy
    stored_with_matching_footer_platform = (
        stored_without_footer_platform + "Platform: desktop\n"
    )
    with patch("agent.conversation_loop.resolve_agent_cwd", return_value="/proj"):
        assert _stored_prompt_matches_runtime(agent, stored_with_matching_footer_platform) is True


def _make_minimal_loop_agent(tmp_path: Path, *, base_url: str, responses: list, tools=None):
    """Build a lightweight AIAgent stub sufficient to exercise run_conversation()."""
    from agent.iteration_budget import IterationBudget
    from agent.transports.chat_completions import ChatCompletionsTransport
    from hermes_state import SessionDB
    from run_agent import AIAgent

    tmp_path.mkdir(parents=True, exist_ok=True)
    db = SessionDB(db_path=tmp_path / "state.db")
    call_log: list[dict] = []
    resp_iter = iter(responses)

    class _FakeCompressor:
        context_length = 1_000_000
        threshold_tokens = 800_000
        awaiting_real_usage_after_compression = False
        _context_probed = False
        _context_probe_persistable = False

        def should_compress(self, _tokens: int) -> bool:
            return False

        def should_defer_preflight_to_real_usage(self, _tokens: int) -> bool:
            return False

        def get_active_compression_failure_cooldown(self):
            return None

        def update_from_response(self, _usage: dict) -> None:
            pass

    agent = AIAgent.__new__(AIAgent)
    agent.model = "google/gemini-4-hydrogen"
    agent.provider = "openrouter"
    agent.base_url = base_url
    agent.api_key = "test-key"
    agent.api_mode = "chat_completions"
    agent.platform = "cli"
    agent.session_id = "sess-track2"
    agent._session_db = db
    agent._session_db_created = False
    agent.quiet_mode = True
    agent.verbose_logging = False
    agent.log_prefix = ""
    agent.max_iterations = 5
    agent.iteration_budget = IterationBudget(max_total=10)
    agent._budget_grace_call = False
    agent._api_max_retries = 1
    agent.max_retries = 1
    agent.max_tokens = 1024
    agent.tools = tools or []
    agent.valid_tool_names = set()
    agent.ephemeral_system_prompt = None
    agent.prefill_messages = None
    agent._use_prompt_caching = False
    agent._use_native_cache_layout = False
    agent._cache_ttl = "5m"
    agent._force_ascii_payload = False
    agent._interrupt_requested = False
    agent._is_user_initiated_turn = False
    agent._is_anthropic_oauth = False
    agent.compression_enabled = True
    agent.max_compression_attempts = 3
    agent.context_compressor = _FakeCompressor()
    agent.step_callback = None
    agent.thinking_callback = None
    agent.stream_delta_callback = None
    agent.tool_progress_callback = None
    agent.tool_start_callback = None
    agent.tool_complete_callback = None
    agent.reasoning_callback = None
    agent.clarify_callback = None
    agent.read_terminal_callback = None
    agent.read_preview_callback = None
    agent._fallback_activated = False
    agent._stream_deltas_sent = False
    agent._verification_gate_enabled = False
    agent._skill_nudge_interval = 0
    agent._iters_since_skill = 0
    agent.providers_allowed = None
    agent.client = None
    agent._fallback_chain = []
    agent._fallback_index = 0
    agent._credential_pool = None
    agent._rate_limit_state = None
    agent._cached_system_prompt = "sys prompt"
    agent._cached_system_prompt_static = None
    agent._cached_system_prompt_restored = True
    agent._session_messages = []
    agent.session_prompt_tokens = 0
    agent.session_completion_tokens = 0
    agent.session_total_tokens = 0
    agent.session_api_calls = 0
    agent.session_input_tokens = 0
    agent.session_output_tokens = 0
    agent.session_cache_read_tokens = 0
    agent.session_cache_write_tokens = 0
    agent.session_reasoning_tokens = 0
    agent.session_estimated_cost_usd = 0.0
    agent.session_actual_cost_usd = 0.0
    agent.session_cost_status = "unknown"
    agent.session_cost_source = "none"
    agent._last_turn_usage = None
    agent._last_completed_turn_metrics = None
    agent._checkpoint_mgr = SimpleNamespace(new_turn=lambda: None)
    agent._empty_content_retries = 0
    agent._thinking_prefill_retries = 0
    agent._malformed_tool_retries = 0
    agent._last_content_with_tools = None
    agent._last_content_tools_all_housekeeping = False
    agent._mute_post_response = False
    agent._api_call_count = 0
    agent._persist_user_message_idx = 0
    agent._current_api_request_id = None
    agent._current_streamed_assistant_text = ""
    agent._vision_supported = True
    agent.save_trajectories = False
    agent.skip_memory = True
    agent._memory_store = None
    agent._memory_manager = None
    agent._honcho_manager = None
    agent._plugin_manager = None
    agent._todo_store = None
    agent._status_buffer = []

    transport = ChatCompletionsTransport()
    agent._get_transport = lambda: transport
    agent._try_refresh_env_client_credentials = lambda: None
    agent._drain_pending_redirect = lambda: None
    agent._drain_pending_steer = lambda: None
    agent._touch_activity = lambda *_a, **_kw: None
    agent._sanitize_tool_call_arguments = lambda *_a, **_kw: 0
    agent._copy_reasoning_content_for_api = lambda _m, _am: None
    agent._should_sanitize_tool_calls = lambda: False
    agent._sanitize_api_messages = lambda msgs: msgs
    agent._drop_thinking_only_and_merge_users = lambda msgs, **_kw: msgs
    agent._direct_native_anthropic_tool_cache_capability = lambda: False
    agent._reapply_reasoning_echo_for_provider = lambda _msgs: None
    agent._reset_stream_delivery_tracking = lambda: None
    agent._has_stream_consumers = lambda: False
    agent._should_start_quiet_spinner = lambda: False
    agent._is_copilot_url = lambda: False
    agent._is_openrouter_url = lambda: "openrouter.ai" in agent.base_url
    agent._vprint = lambda *_a, **_kw: None
    agent._safe_print = lambda *_a, **_kw: None
    agent._buffer_vprint = lambda *_a, **_kw: None
    agent._buffer_status = lambda *_a, **_kw: None
    agent._emit_status = lambda *_a, **_kw: None
    agent._flush_status_buffer = lambda: None
    agent._clear_status_buffer = lambda: None
    agent._emit_pending_fallback_notice = lambda: None
    agent._client_log_context = lambda: ""
    agent._summarize_api_error = lambda e: str(e)
    agent._clean_error_message = lambda s: s
    agent._has_pending_fallback = lambda: False
    agent._try_activate_fallback = lambda **_kw: False
    agent._invoke_api_request_error_hook = lambda **_kw: None
    agent._cleanup_task_resources = lambda *_a, **_kw: None
    agent._persist_session = lambda *_a, **_kw: None
    agent._ensure_db_session = lambda: (
        db.create_session(agent.session_id, "cli", model=agent.model),
        setattr(agent, "_session_db_created", True),
    )
    agent._strip_think_blocks = lambda s: s
    agent._extract_reasoning = lambda _r: None
    agent._build_assistant_message = lambda msg, _fr: {"role": "assistant", "content": msg.content}
    agent._extract_response_content = lambda msg: msg.content
    agent._check_tool_calls_valid = lambda _tcs: (True, None)
    agent._compress_context = MagicMock(side_effect=lambda msgs, sp, **_kw: (msgs, sp))
    agent._try_strip_image_parts_from_tool_messages = lambda *_a, **_kw: False
    agent._finalize_turn_response = lambda **kw: {
        "final_response": kw.get("final_response"),
        "messages": kw.get("messages"),
        "completed": True,
        "api_calls": kw.get("api_call_count", 0),
    }

    def _build_api_kwargs(api_msgs, tools_for_api=None):
        return {"model": agent.model, "messages": api_msgs, "tools": tools_for_api or agent.tools}

    def _interruptible_api_call(api_kwargs, **_kw):
        call_log.append(api_kwargs)
        item = next(resp_iter)
        if isinstance(item, Exception):
            raise item
        return item

    agent._should_treat_stop_as_truncated = lambda *_a, **_kw: False
    agent._recover_with_credential_pool = lambda **_kw: (False, False)
    agent._build_api_kwargs = _build_api_kwargs
    agent._interruptible_api_call = _interruptible_api_call
    agent._interruptible_streaming_api_call = _interruptible_api_call
    agent._has_pending_redirect = lambda: False
    agent._extract_api_error_context = lambda _e: {}
    agent._should_stream = lambda: False
    agent._is_azure_openai_url = lambda _u=None: False
    agent._call_log = call_log
    return agent, db


def _chat_resp(text: str = "ok", *, usage=None, tool_calls=None, finish_reason="stop"):
    msg = SimpleNamespace(role="assistant", content=text, tool_calls=tool_calls)
    choice = SimpleNamespace(index=0, message=msg, finish_reason=finish_reason)
    return SimpleNamespace(id="resp-1", model="google/gemini-4-hydrogen", choices=[choice], usage=usage)


def test_zero_usage_guard_skips_compressor_metrics_and_db(tmp_path: Path):
    from agent.conversation_loop import run_conversation

    zero_usage = SimpleNamespace(prompt_tokens=0, completion_tokens=0, total_tokens=0)
    agent, db = _make_minimal_loop_agent(
        tmp_path,
        base_url="https://openrouter.ai/api/v1",
        responses=[_chat_resp("hello", usage=zero_usage)],
    )
    agent.context_compressor.update_from_response = MagicMock()
    prev_usage = {"prompt_tokens": 5000, "completion_tokens": 100, "total_tokens": 5100}
    agent._last_turn_usage = dict(prev_usage)

    # Patch build_turn_context so we don't depend on full AIAgent prologue hooks
    def _fake_build_turn_context(ag, user_message, *_a, **_kw):
        return SimpleNamespace(
            user_message=user_message,
            original_user_message=user_message,
            messages=[{"role": "user", "content": user_message}],
            conversation_history=[],
            active_system_prompt="sys",
            effective_task_id="t1",
            turn_id="turn1",
            current_turn_user_idx=0,
            should_review_memory=False,
            plugin_user_context=None,
            ext_prefetch_cache=None,
            preflight_compression_blocked=False,
        )

    with patch("agent.conversation_loop.build_turn_context", side_effect=_fake_build_turn_context), \
         patch("agent.agent_runtime_helpers.repair_message_sequence_with_cursor", return_value=0), \
         patch("agent.turn_finalizer.finalize_turn", side_effect=lambda ag, **kw: {"final_response": kw["final_response"], "completed": True}):
        res = run_conversation(agent, "hi")

    assert res["completed"] is True
    agent.context_compressor.update_from_response.assert_not_called()
    assert agent._last_turn_usage is None  # reset at turn start and NOT overwritten with zeros
    assert agent.session_api_calls == 0
    assert agent._last_completed_turn_metrics is None
    db.flush_token_counts()
    assert db.get_session(agent.session_id) is None
    db.close()


def test_openrouter_usage_cost_threaded_to_session_db_actual_cost(tmp_path: Path):
    from agent.conversation_loop import run_conversation

    or_usage = SimpleNamespace(
        prompt_tokens=1000,
        completion_tokens=200,
        total_tokens=1200,
        cost=0.01234,
    )
    agent, db = _make_minimal_loop_agent(
        tmp_path,
        base_url="https://openrouter.ai/api/v1",
        responses=[_chat_resp("done", usage=or_usage)],
    )

    def _fake_build_turn_context(ag, user_message, *_a, **_kw):
        return SimpleNamespace(
            user_message=user_message,
            original_user_message=user_message,
            messages=[{"role": "user", "content": user_message}],
            conversation_history=[],
            active_system_prompt="sys",
            effective_task_id="t1",
            turn_id="turn1",
            current_turn_user_idx=0,
            should_review_memory=False,
            plugin_user_context=None,
            ext_prefetch_cache=None,
            preflight_compression_blocked=False,
        )

    with patch("agent.conversation_loop.build_turn_context", side_effect=_fake_build_turn_context), \
         patch("agent.agent_runtime_helpers.repair_message_sequence_with_cursor", return_value=0), \
         patch("agent.turn_finalizer.finalize_turn", side_effect=lambda ag, **kw: {"final_response": kw["final_response"], "completed": True}):
        run_conversation(agent, "hi")

    db.flush_token_counts()
    row = db.get_session(agent.session_id)
    assert row is not None
    assert row["actual_cost_usd"] == pytest.approx(0.01234, rel=1e-6)
    assert row["cost_status"] == "actual"
    assert row["cost_source"] == "provider_cost_api"
    assert agent.session_actual_cost_usd == pytest.approx(0.01234, rel=1e-6)
    db.close()


def test_413_unshrinkable_single_video_fails_fast_without_text_compression(tmp_path: Path):
    from agent.conversation_loop import run_conversation

    err_413 = Exception("Error code: 413 - Request payload too large")
    err_413.status_code = 413

    agent, db = _make_minimal_loop_agent(
        tmp_path,
        base_url="https://openrouter.ai/api/v1",
        responses=[err_413],
    )
    giant_video = "data:video/mp4;base64," + ("V" * 24_000_000)

    def _fake_build_turn_context(ag, user_message, *_a, **_kw):
        return SimpleNamespace(
            user_message=user_message,
            original_user_message=user_message,
            messages=[
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "watch this"},
                        {"type": "video_url", "video_url": {"url": giant_video}},
                    ],
                }
            ],
            conversation_history=[],
            active_system_prompt="sys",
            effective_task_id="t1",
            turn_id="turn1",
            current_turn_user_idx=0,
            should_review_memory=False,
            plugin_user_context=None,
            ext_prefetch_cache=None,
            preflight_compression_blocked=False,
        )

    with patch("agent.conversation_loop.build_turn_context", side_effect=_fake_build_turn_context), \
         patch("agent.agent_runtime_helpers.repair_message_sequence_with_cursor", return_value=0):
        res = run_conversation(agent, "watch this")

    assert res["failed"] is True
    assert res.get("oversized_media") is True
    assert "MB" in res["final_response"]
    agent._compress_context.assert_not_called()
    db.close()


def test_413_media_recovery_refunds_retry_count_and_succeeds_even_with_max_retries_1(tmp_path: Path):
    from agent.conversation_loop import _OMITTED_INLINE_MEDIA_PLACEHOLDER, run_conversation

    err_413 = Exception("Error code: 413 - Payload Too Large")
    err_413.status_code = 413
    ok_resp = _chat_resp(
        "recovered!",
        usage=SimpleNamespace(prompt_tokens=100, completion_tokens=10, total_tokens=110),
    )

    agent, db = _make_minimal_loop_agent(
        tmp_path,
        base_url="https://custom.example.com/v1",  # Not preflight-trimmed so 413 path runs!
        responses=[err_413, ok_resp],
    )
    agent._api_max_retries = 1  # Previously retry_count=1 == max_retries exited before retrying!

    old_img = "data:image/png;base64," + ("A" * 8_000_000)
    new_img = "data:image/png;base64," + ("B" * 4_000_000)
    orig_msgs = [
        {"role": "user", "content": [{"type": "text", "text": "old"}, {"type": "image_url", "image_url": {"url": old_img}}]},
        {"role": "assistant", "content": "seen"},
        {"role": "user", "content": [{"type": "text", "text": "new"}, {"type": "image_url", "image_url": {"url": new_img}}]},
    ]

    def _fake_build_turn_context(ag, user_message, *_a, **_kw):
        return SimpleNamespace(
            user_message=user_message,
            original_user_message=user_message,
            messages=orig_msgs,
            conversation_history=[],
            active_system_prompt="sys",
            effective_task_id="t1",
            turn_id="turn1",
            current_turn_user_idx=2,
            should_review_memory=False,
            plugin_user_context=None,
            ext_prefetch_cache=None,
            preflight_compression_blocked=False,
        )

    with patch("agent.conversation_loop.build_turn_context", side_effect=_fake_build_turn_context), \
         patch("agent.agent_runtime_helpers.repair_message_sequence_with_cursor", return_value=0), \
         patch("agent.turn_finalizer.finalize_turn", side_effect=lambda ag, **kw: {"final_response": kw["final_response"], "completed": True}):
        res = run_conversation(agent, "new")

    assert res["completed"] is True
    assert res["final_response"] == "recovered!"
    assert len(agent._call_log) == 2
    # Second call sent pruned api_messages, while orig_msgs remained completely untouched!
    sent_second = agent._call_log[1]["messages"]
    assert sent_second[1]["content"][1] == {"type": "text", "text": _OMITTED_INLINE_MEDIA_PLACEHOLDER}
    assert sent_second[3]["content"][1]["image_url"]["url"] == new_img
    assert orig_msgs[0]["content"][1]["image_url"]["url"] == old_img
    db.close()


def test_one_shot_moa_runs_only_once_across_multi_iteration_tool_turn(tmp_path: Path):
    from agent.conversation_loop import run_conversation

    tc = SimpleNamespace(
        id="tc_1",
        type="function",
        function=SimpleNamespace(name="dummy_tool", arguments="{}"),
    )
    resp1 = _chat_resp(
        "",
        usage=SimpleNamespace(prompt_tokens=100, completion_tokens=20, total_tokens=120),
        tool_calls=[tc],
        finish_reason="tool_calls",
    )
    resp2 = _chat_resp(
        "final answer",
        usage=SimpleNamespace(prompt_tokens=150, completion_tokens=30, total_tokens=180),
        finish_reason="stop",
    )

    agent, db = _make_minimal_loop_agent(
        tmp_path,
        base_url="https://openrouter.ai/api/v1",
        responses=[resp1, resp2],
    )
    agent.valid_tool_names = {"dummy_tool"}

    def _fake_exec_tools(ag, assistant_msg, msgs, *_a, **_kw):
        msgs.append({"role": "tool", "tool_call_id": "tc_1", "name": "dummy_tool", "content": "tool-ok"})

    agent._execute_tool_calls_sequential = _fake_exec_tools
    agent._execute_tool_calls_concurrent = _fake_exec_tools
    agent._execute_tool_calls_segmented = _fake_exec_tools
    agent._plan_tool_batch_segments = lambda tcs, **_kw: [("sequential", list(tcs))]
    agent._should_use_parallel_tool_calls = lambda *_a, **_kw: False
    agent._record_assistant_message = lambda msgs, am, fr: msgs.append(
        {"role": "assistant", "content": am.content, "tool_calls": [{"id": "tc_1", "type": "function", "function": {"name": "dummy_tool", "arguments": "{}"}}]}
    )

    def _fake_build_turn_context(ag, user_message, *_a, **_kw):
        return SimpleNamespace(
            user_message=user_message,
            original_user_message=user_message,
            messages=[{"role": "user", "content": user_message}],
            conversation_history=[],
            active_system_prompt="sys",
            effective_task_id="t1",
            turn_id="turn1",
            current_turn_user_idx=0,
            should_review_memory=False,
            plugin_user_context=None,
            ext_prefetch_cache=None,
            preflight_compression_blocked=False,
        )

    moa_spy = MagicMock(return_value="[MoA synthesized notes]")
    with patch("agent.conversation_loop.build_turn_context", side_effect=_fake_build_turn_context), \
         patch("agent.agent_runtime_helpers.repair_message_sequence_with_cursor", return_value=0), \
         patch("agent.moa_loop.aggregate_moa_context", moa_spy), \
         patch("agent.turn_finalizer.finalize_turn", side_effect=lambda ag, **kw: {"final_response": kw["final_response"], "completed": True}):
        res = run_conversation(
            agent,
            "solve this",
            moa_config={"reference_models": [{"model": "m1"}], "aggregator": {"model": "m2"}},
        )

    assert res["completed"] is True
    assert moa_spy.call_count == 1, f"Expected one-shot MoA aggregation once, got {moa_spy.call_count}"
    # Iteration 1 injected MoA context; iteration 2 did not re-run or mutate
    assert "[MoA synthesized notes]" in agent._call_log[0]["messages"][1]["content"]
    assert "[MoA synthesized notes]" not in agent._call_log[1]["messages"][1]["content"]
    db.close()


# ---------------------------------------------------------------------------
# 5. chat_completion_helpers: streaming usage guard, handle_max_iterations, fallback extra_body
# ---------------------------------------------------------------------------


def test_streaming_usage_guard_preserves_nonzero_and_drops_all_zero():
    from agent.chat_completion_helpers import _usage_has_nonzero_tokens

    assert _usage_has_nonzero_tokens(None) is False
    assert _usage_has_nonzero_tokens(SimpleNamespace(prompt_tokens=0, completion_tokens=0, total_tokens=0)) is False
    assert _usage_has_nonzero_tokens(SimpleNamespace(prompt_tokens=120, completion_tokens=0, total_tokens=120)) is True
    assert _usage_has_nonzero_tokens(SimpleNamespace(input_tokens=50, output_tokens=10)) is True


def test_handle_max_iterations_merges_request_overrides_and_openrouter_session_id():
    from agent.chat_completion_helpers import handle_max_iterations

    captured = {}

    class _FakeCompletions:
        def create(self, **kwargs):
            captured.update(kwargs)
            return _chat_resp("summary text")

    fake_client = SimpleNamespace(chat=SimpleNamespace(completions=_FakeCompletions()))
    agent = SimpleNamespace(
        model="google/gemini-4-hydrogen",
        provider="openrouter",
        base_url="https://openrouter.ai/api/v1",
        _base_url_lower="https://openrouter.ai/api/v1",
        api_mode="chat_completions",
        session_id="sess-sticky-42",
        max_tokens=1024,
        max_iterations=5,
        reasoning_config=None,
        request_overrides={"extra_body": {"service_tier": "flex", "custom_flag": True}},
        openrouter_min_coding_score=None,
        providers_allowed=None,
        providers_ignored=None,
        providers_order=None,
        provider_sort=None,
        provider_require_parameters=False,
        provider_data_collection=None,
        quiet_mode=True,
        log_prefix="",
        _session_db=None,
        _sanitize_api_messages=lambda m: m,
        _drop_thinking_only_and_merge_users=lambda m: m,
        _supports_reasoning_extra_body=lambda: False,
        _max_tokens_param=lambda n: {"max_tokens": n},
        _is_openrouter_url=lambda: True,
        _ensure_primary_openai_client=lambda **_kw: fake_client,
        _get_transport=lambda: SimpleNamespace(
            normalize_response=lambda r: SimpleNamespace(content=r.choices[0].message.content)
        ),
        _vprint=lambda *_a, **_kw: None,
        _cleanup_task_resources=lambda *_a, **_kw: None,
        _persist_session=lambda *_a, **_kw: None,
    )

    agent._should_sanitize_tool_calls = lambda: False
    agent._copy_reasoning_content_for_api = lambda _m, _am: None
    agent._cached_system_prompt = "sys"
    agent.ephemeral_system_prompt = None
    agent.prefill_messages = None

    out = handle_max_iterations(
        agent,
        messages=[{"role": "user", "content": "hi"}],
        api_call_count=5,
    )
    assert out == "summary text"
    eb = captured.get("extra_body") or {}
    assert eb.get("service_tier") == "flex"
    assert eb.get("custom_flag") is True
    assert eb.get("session_id") == "sess-sticky-42"


def test_try_activate_fallback_refreshes_custom_provider_extra_body():
    from agent.chat_completion_helpers import try_activate_fallback

    fb_client = SimpleNamespace(
        api_key="fb-key",
        base_url="https://b.example.com/v1",
        _custom_headers=None,
        default_headers=None,
    )
    agent = SimpleNamespace(
        model="primary-model",
        provider="custom-a",
        requested_provider="custom-a",
        base_url="https://a.example.com/v1",
        api_mode="chat_completions",
        api_key="a-key",
        client=None,
        _client_kwargs={},
        _fallback_chain=[{"provider": "custom-b", "model": "fallback-model", "base_url": "https://b.example.com/v1"}],
        _fallback_index=0,
        _fallback_unavailable=set(),
        _fallback_activated=False,
        _credential_pool=None,
        _credential_pool_entry_id=None,
        _custom_providers=[
            {
                "name": "custom-a",
                "base_url": "https://a.example.com/v1",
                "extra_body": {"service_tier": "flex"},
            },
            {
                "name": "custom-b",
                "base_url": "https://b.example.com/v1",
                "extra_body": {"route_mode": "standard"},
            },
        ],
        _custom_provider_extra_body_keys={"service_tier"},
        request_overrides={"extra_body": {"service_tier": "flex", "user_pinned": 1}},
        _cached_system_prompt="",
        _use_prompt_caching=False,
        _use_native_cache_layout=False,
        _anthropic_prompt_cache_policy=lambda **_kw: (False, False),
        _ensure_lmstudio_runtime_loaded=lambda: None,
        _is_azure_openai_url=lambda _u=None: False,
        _is_direct_openai_url=lambda _u=None: False,
        _provider_model_requires_responses_api=lambda *_a, **_kw: False,
        _buffer_status=lambda *_a, **_kw: None,
        _vision_supported=True,
    )

    with patch(
        "agent.auxiliary_client.resolve_provider_client",
        return_value=(fb_client, "fallback-model"),
    ), patch("agent.chat_completion_helpers.get_provider_request_timeout", return_value=None), \
       patch("agent.agent_runtime_helpers.sync_credential_pool_entry_id"), \
       patch("agent.chat_completion_helpers.rewrite_prompt_model_identity"):
        ok = try_activate_fallback(agent)

    assert ok is True
    eb = (agent.request_overrides or {}).get("extra_body") or {}
    assert "service_tier" not in eb, "Stale primary custom-provider extra_body key must be scrubbed on fallback"
    assert eb.get("route_mode") == "standard"
    assert eb.get("user_pinned") == 1


def test_preflight_covers_google_ai_studio_only_over_16_5mb_and_skips_redundant_redecorate(tmp_path: Path):
    from agent.conversation_loop import _OMITTED_INLINE_MEDIA_PLACEHOLDER, run_conversation

    ok_resp = _chat_resp("ok", usage=SimpleNamespace(prompt_tokens=100, completion_tokens=10, total_tokens=110))

    # Case A: Normal request (<< 16.5 MB) on generativelanguage.googleapis.com -> untouched & skips redundant redecorate
    agent_small, db_small = _make_minimal_loop_agent(
        tmp_path / "small",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        responses=[ok_resp],
    )
    agent_small.provider = "gemini"
    small_img = "data:image/png;base64," + ("X" * 100_000)
    small_msgs = [
        {"role": "user", "content": [{"type": "text", "text": "a"}, {"type": "image_url", "image_url": {"url": small_img}}]},
        {"role": "assistant", "content": "b"},
        {"role": "user", "content": [{"type": "text", "text": "c"}, {"type": "image_url", "image_url": {"url": small_img}}]},
    ]

    def _ctx_small(ag, user_message, *_a, **_kw):
        return SimpleNamespace(
            user_message=user_message,
            original_user_message=user_message,
            messages=small_msgs,
            conversation_history=[],
            active_system_prompt="sys",
            effective_task_id="t1",
            turn_id="turn1",
            current_turn_user_idx=2,
            should_review_memory=False,
            plugin_user_context=None,
            ext_prefetch_cache=None,
            preflight_compression_blocked=False,
        )

    redecorate_spy = MagicMock()
    with patch("agent.conversation_loop.build_turn_context", side_effect=_ctx_small), \
         patch("agent.agent_runtime_helpers.repair_message_sequence_with_cursor", return_value=0), \
         patch("agent.conversation_loop._redecorate_prompt_cache_for_provider", redecorate_spy), \
         patch("agent.turn_finalizer.finalize_turn", side_effect=lambda ag, **kw: {"final_response": kw["final_response"], "completed": True}):
        run_conversation(agent_small, "c")

    # Normal first attempt unchanged -> skipped redundant second deepcopy/redecorate!
    redecorate_spy.assert_not_called()
    # Both small images intact on official Google AI Studio!
    assert agent_small._call_log[0]["messages"][1]["content"][1]["image_url"]["url"] == small_img
    db_small.close()

    # Case B: Oversized (> 16.5 MB) request on openrouter.ai -> preflight trims older media (while official Google channels stay untouched)!
    agent_big, db_big = _make_minimal_loop_agent(
        tmp_path / "big",
        base_url="https://openrouter.ai/api/v1",
        responses=[ok_resp],
    )
    agent_big.provider = "openrouter_flex"
    old_big = "data:image/png;base64," + ("A" * 10_000_000)
    new_big = "data:image/png;base64," + ("B" * 8_000_000)
    big_msgs = [
        {"role": "user", "content": [{"type": "text", "text": "a"}, {"type": "image_url", "image_url": {"url": old_big}}]},
        {"role": "assistant", "content": "b"},
        {"role": "user", "content": [{"type": "text", "text": "c"}, {"type": "image_url", "image_url": {"url": new_big}}]},
    ]

    def _ctx_big(ag, user_message, *_a, **_kw):
        return SimpleNamespace(
            user_message=user_message,
            original_user_message=user_message,
            messages=big_msgs,
            conversation_history=[],
            active_system_prompt="sys",
            effective_task_id="t1",
            turn_id="turn1",
            current_turn_user_idx=2,
            should_review_memory=False,
            plugin_user_context=None,
            ext_prefetch_cache=None,
            preflight_compression_blocked=False,
        )

    with patch("agent.conversation_loop.build_turn_context", side_effect=_ctx_big), \
         patch("agent.agent_runtime_helpers.repair_message_sequence_with_cursor", return_value=0), \
         patch("agent.turn_finalizer.finalize_turn", side_effect=lambda ag, **kw: {"final_response": kw["final_response"], "completed": True}):
        run_conversation(agent_big, "c")

    sent = agent_big._call_log[0]["messages"]
    assert sent[1]["content"][1] == {"type": "text", "text": _OMITTED_INLINE_MEDIA_PLACEHOLDER}
    assert sent[3]["content"][1]["image_url"]["url"] == new_big
    assert big_msgs[0]["content"][1]["image_url"]["url"] == old_big  # history untouched!
    db_big.close()


# ---------------------------------------------------------------------------
# 6. usage_pricing.py & hermes_state.py
# ---------------------------------------------------------------------------


class TestUsagePricingAndStateFixes:
    def test_normalize_usage_extracts_openrouter_cost_and_handles_anthropic_chat_completions(self):
        from agent.usage_pricing import normalize_usage

        # OpenRouter usage with cost
        u_or = SimpleNamespace(
            prompt_tokens=1000,
            completion_tokens=200,
            total_tokens=1200,
            cost=0.0045,
        )
        c_or = normalize_usage(u_or, provider="openrouter", api_mode="chat_completions")
        assert c_or.actual_cost_usd == pytest.approx(0.0045)

        # Pydantic-style model_extra cost
        u_extra = SimpleNamespace(
            prompt_tokens=100,
            completion_tokens=50,
            model_extra={"cost": "0.0012"},
        )
        c_extra = normalize_usage(u_extra, provider="openrouter", api_mode="chat_completions")
        assert c_extra.actual_cost_usd == pytest.approx(0.0012)

        # Invalid/negative cost ignored
        u_neg = SimpleNamespace(prompt_tokens=100, completion_tokens=50, cost=-1.0)
        assert normalize_usage(u_neg, provider="openrouter").actual_cost_usd is None

        # provider="anthropic" routed over chat_completions MUST read prompt_tokens/completion_tokens
        u_ant_oai = SimpleNamespace(
            prompt_tokens=800,
            completion_tokens=150,
            prompt_tokens_details=SimpleNamespace(cached_tokens=300),
        )
        c_ant = normalize_usage(u_ant_oai, provider="anthropic", api_mode="chat_completions")
        assert c_ant.input_tokens == 500
        assert c_ant.cache_read_tokens == 300
        assert c_ant.output_tokens == 150
        assert c_ant.prompt_tokens == 800

    def test_estimate_usage_cost_missing_cache_write_falls_back_to_input_rate(self, monkeypatch):
        from agent.usage_pricing import CanonicalUsage, PricingEntry, estimate_usage_cost

        entry_no_cache_write = PricingEntry(
            input_cost_per_million=Decimal("2.00"),
            output_cost_per_million=Decimal("8.00"),
            cache_read_cost_per_million=Decimal("0.20"),
            cache_write_cost_per_million=None,
            source="provider_models_api",
        )
        monkeypatch.setattr(
            "agent.usage_pricing.get_pricing_entry",
            lambda *_a, **_kw: entry_no_cache_write,
        )

        usage = CanonicalUsage(
            input_tokens=500_000,
            output_tokens=100_000,
            cache_read_tokens=1_000_000,
            cache_write_tokens=500_000,
        )
        result = estimate_usage_cost("google/gemini-4-hydrogen", usage, provider="openrouter")
        assert result.status == "estimated"
        assert result.amount_usd is not None
        # 0.5M * $2 + 0.1M * $8 + 1.0M * $0.20 + 0.5M * $2 (fallback) = $1 + $0.8 + $0.2 + $1 = $3.00
        assert float(result.amount_usd) == pytest.approx(3.00, rel=1e-6)

    def test_pricing_entry_from_metadata_strips_openrouter_variant_suffixes(self):
        from agent.usage_pricing import _pricing_entry_from_metadata

        metadata = {
            "anthropic/claude-sonnet-4.6": {
                "pricing": {"prompt": "0.000003", "completion": "0.000015"}
            },
            "meta-llama/llama-3:free": {
                "pricing": {"prompt": "0", "completion": "0"}
            },
        }
        for suffix in (":nitro", ":floor", ":exacto", ":online", ":thinking"):
            entry = _pricing_entry_from_metadata(
                metadata,
                f"anthropic/claude-sonnet-4.6{suffix}",
                source_url="https://openrouter.ai/api/v1/models",
                pricing_version="test",
            )
            assert entry is not None, suffix
            assert entry.input_cost_per_million == Decimal("3")

        # Missing :free entry must NOT fall back to paid base-model pricing
        assert (
            _pricing_entry_from_metadata(
                metadata,
                "anthropic/claude-sonnet-4.6:free",
                source_url="https://openrouter.ai/api/v1/models",
                pricing_version="test",
            )
            is None
        )

        # Exact match for explicit :free entry still wins
        free_entry = _pricing_entry_from_metadata(
            metadata,
            "meta-llama/llama-3:free",
            source_url="https://openrouter.ai/api/v1/models",
            pricing_version="test",
        )
        assert free_entry is not None
        assert free_entry.input_cost_per_million == Decimal("0")

    def test_gemini_4_hydrogen_official_pricing_updated(self):
        from agent.usage_pricing import get_pricing_entry

        entry = get_pricing_entry("gemini-4-hydrogen", provider="gemini")
        assert entry is not None
        assert entry.input_cost_per_million == Decimal("1.50")
        assert entry.output_cost_per_million == Decimal("7.50")
        assert entry.cache_read_cost_per_million == Decimal("0.075")

    def test_hermes_state_records_model_usage_when_only_actual_cost_provided(self, tmp_path: Path):
        from hermes_state import SessionDB

        db = SessionDB(db_path=tmp_path / "state.db")
        db.create_session("s-actual", "cli", model="google/gemini-4-hydrogen")
        db.update_token_counts(
            "s-actual",
            actual_cost_usd=0.05,
            cost_status="actual",
            cost_source="provider_cost_api",
            billing_provider="openrouter",
            model="google/gemini-4-hydrogen",
        )
        row = db._conn.execute(
            "SELECT actual_cost_usd FROM session_model_usage WHERE session_id = ?",
            ("s-actual",),
        ).fetchone()
        assert row is not None
        assert float(row["actual_cost_usd"]) == pytest.approx(0.05)
        db.close()
