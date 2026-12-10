"""Tests for H-03 Windows detached gateway restart without login-install prompting."""

from __future__ import annotations

from hermes_cli import gateway_windows


def test_windows_restart_calls_start_without_prompt_install(monkeypatch):
    seen: list[dict] = []
    monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
    monkeypatch.setattr(gateway_windows, "stop", lambda: None)
    monkeypatch.setattr(gateway_windows, "_wait_for_gateway_absent", lambda timeout_s=30.0: True)
    monkeypatch.setattr(gateway_windows, "_mark_planned_restart", lambda: None)
    monkeypatch.setattr(gateway_windows, "_wait_for_gateway_ready", lambda timeout_s=15.0: True)
    monkeypatch.setattr("hermes_cli.gateway._wait_for_api_server_port_free", lambda: None)
    monkeypatch.setattr(gateway_windows, "start", lambda *, prompt_install=True: seen.append({"prompt_install": prompt_install}))

    gateway_windows.restart()
    assert seen == [{"prompt_install": False}]


def test_windows_start_prompt_install_false_skips_prompt_and_spawns_detached(monkeypatch, capsys):
    prompted = []
    spawned = []
    monkeypatch.setattr(gateway_windows, "_assert_windows", lambda: None)
    monkeypatch.setattr(gateway_windows, "_print_start_attestation_warning", lambda: None)
    monkeypatch.setattr(gateway_windows, "_gateway_pids", list)
    monkeypatch.setattr(gateway_windows, "is_task_registered", lambda: False)
    monkeypatch.setattr(gateway_windows, "is_startup_entry_installed", lambda: False)
    monkeypatch.setattr(gateway_windows, "_console_can_answer", lambda: True)
    monkeypatch.setattr(
        "hermes_cli.setup.prompt_yes_no",
        lambda *a, **kw: prompted.append(a) or True,
    )
    monkeypatch.setattr(gateway_windows, "_spawn_detached", lambda: spawned.append(True) or 43210)
    monkeypatch.setattr(gateway_windows, "_report_gateway_start", lambda detail: None)

    gateway_windows.start(prompt_install=False)
    assert prompted == []
    assert spawned == [True]
    assert "detached background" in capsys.readouterr().out.lower()
