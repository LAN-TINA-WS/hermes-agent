"""Tests for PortAudio device listing, Chinese Sherpa KWS, and wake.devices / restart."""

from __future__ import annotations

import sys
import types
from pathlib import Path

from tools import wake_word
from tui_gateway import server


def test_list_input_devices_ranks_wasapi_16k_and_disambiguates_duplicates(monkeypatch):
    fake_hostapis = [
        {"name": "MME"},
        {"name": "Windows WASAPI"},
        {"name": "Windows WDM-KS"},
    ]
    fake_devices = [
        {"name": "Headset (P3 PRO)", "max_input_channels": 1, "default_samplerate": 44100.0, "hostapi": 0},
        {"name": "ToDesk Virtual Audio", "max_input_channels": 2, "default_samplerate": 44100.0, "hostapi": 0},
        {"name": "Speakers Only", "max_input_channels": 0, "default_samplerate": 48000.0, "hostapi": 1},
        {"name": "Headset (P3 PRO)", "max_input_channels": 1, "default_samplerate": 16000.0, "hostapi": 1},
        {"name": "Broken\r\n@System32\\drivers\\bt.sys", "max_input_channels": 1, "default_samplerate": 8000.0, "hostapi": 2},
        {"name": "WDM Noise", "max_input_channels": 2, "default_samplerate": 48000.0, "hostapi": 2},
    ]

    class _FakeSD:
        default = types.SimpleNamespace(device=(1, 2))

        @staticmethod
        def query_devices():
            return fake_devices

        @staticmethod
        def query_hostapis():
            return fake_hostapis

    monkeypatch.setattr(wake_word, "_import_audio", lambda: (_FakeSD(), None))

    devices = wake_word.list_input_devices()
    # WDM-KS, broken newline/@System32, and output-only devices are filtered out.
    assert len(devices) == 3
    # WASAPI 16 kHz headset ranks #1 and carries hostapi suffix to avoid duplicate collision.
    assert devices[0]["selector"] == "Headset (P3 PRO), Windows WASAPI"
    assert devices[0]["recommended_16k"] is True
    assert devices[1]["selector"] == "ToDesk Virtual Audio"
    assert devices[1]["is_default"] is True
    assert devices[2]["selector"] == "Headset (P3 PRO), MME"


def test_sherpa_language_auto_detects_chinese_and_english():
    assert wake_word._resolve_sherpa_language({}, ["你好星猫"]) == "zh"
    assert wake_word._resolve_sherpa_language({}, ["hey star cat"]) == "en"
    assert wake_word._resolve_sherpa_language({"sherpa": {"language": "zh"}}, ["hey hermes"]) == "zh"
    assert wake_word._resolve_sherpa_language({"sherpa": {"language": "en"}}, ["你好星猫"]) == "en"


def test_sherpa_kws_uses_ppinyin_for_chinese_phrase(tmp_path: Path, monkeypatch):
    model_dir = tmp_path / "sherpa-zh"
    model_dir.mkdir()
    (model_dir / "tokens.txt").write_text("n 1\ni 2\n", encoding="utf-8")
    (model_dir / "encoder-epoch-12.onnx").write_bytes(b"e")
    (model_dir / "decoder-epoch-12.onnx").write_bytes(b"d")
    (model_dir / "joiner-epoch-12.onnx").write_bytes(b"j")

    captured = {}

    def fake_text2token(texts, **kwargs):
        captured["texts"] = list(texts)
        captured["kwargs"] = dict(kwargs)
        return [["n", "i3", "h", "ao3", "x", "ing1", "m", "ao1"] for _ in texts]

    class _FakeSpotter:
        def __init__(self, **kwargs):
            captured["spotter_kwargs"] = dict(kwargs)

        def create_stream(self):
            return object()

    fake_sherpa = types.ModuleType("sherpa_onnx")
    fake_sherpa.text2token = fake_text2token
    fake_sherpa.KeywordSpotter = _FakeSpotter

    monkeypatch.setitem(sys.modules, "sherpa_onnx", fake_sherpa)
    monkeypatch.setattr("tools.lazy_deps.ensure", lambda name, prompt=False: captured.setdefault("deps", []).append(name))
    monkeypatch.setattr(wake_word, "enrolled_profile_phrases", lambda: {"en_prof": "hey hermes"})

    engine = wake_word._SherpaKwsEngine(
        {
            "phrase": "你好星猫",
            "profile_routing": True,
            "sherpa": {"language": "auto", "model_dir": str(model_dir)},
        }
    )
    try:
        assert "wake.sherpa.zh" in captured["deps"]
        assert captured["texts"] == ["你好星猫"]
        assert captured["kwargs"]["tokens_type"] == "ppinyin"
        assert "bpe_model" not in captured["kwargs"]
        kw_content = Path(engine._keywords_file).read_text(encoding="utf-8")
        assert "@你好星猫" in kw_content
    finally:
        engine.close()


def test_wake_devices_rpc_returns_devices_and_current(monkeypatch):
    monkeypatch.setattr(
        wake_word,
        "list_input_devices",
        lambda: [
            {
                "index": 67,
                "name": "Headset (P3 PRO)",
                "hostapi": "Windows WASAPI",
                "selector": "Headset (P3 PRO), Windows WASAPI",
                "channels": 1,
                "default_samplerate": 16000,
                "is_default": False,
                "recommended_16k": True,
            }
        ],
    )
    monkeypatch.setattr(
        wake_word,
        "get_input_device_status",
        lambda _cfg: {"name": "ToDesk Virtual Audio", "hostapi": "MME", "selector": None},
    )
    monkeypatch.setattr(wake_word, "load_wake_word_config", lambda: {"input_device": None})

    resp = server.handle_request({"id": "1", "method": "wake.devices", "params": {}})
    result = resp.get("result") or {}
    assert len(result["devices"]) == 1
    assert result["devices"][0]["selector"] == "Headset (P3 PRO), Windows WASAPI"
    assert result["current"]["name"] == "ToDesk Virtual Audio"
