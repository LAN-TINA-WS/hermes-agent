"""Regression: #71671 — gateway must survive faulthandler.enable() with sys.stderr=None."""

from __future__ import annotations

import gc
import sys
from types import SimpleNamespace

import pytest

import gateway.run  # noqa: F401  # preload before home_io_guard activates during tests
import gateway.run_startup as run_startup_mod
from gateway.run_startup import GatewayStartupMixin


_SIGUSR2_CHILD = """
import os, signal, sys, time
from types import SimpleNamespace
sys.path.insert(0, sys.argv[2])
from gateway.run_startup import GatewayStartupMixin
runner = object.__new__(GatewayStartupMixin)
runner.config = SimpleNamespace(log_dir=sys.argv[1])
runner._start_install_faulthandler()
print("ready", flush=True)
time.sleep(30)
"""


@pytest.mark.skipif(not hasattr(__import__("signal"), "SIGUSR2"), reason="POSIX-only signal")
def test_sigusr2_stack_dump_leaves_the_gateway_running(tmp_path):
    """#110437 — SIGUSR2 must dump stacks to the log and return; chaining to the
    signal's default disposition (terminate) killed the process being inspected."""
    import os
    import signal
    import subprocess
    import time

    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    child = subprocess.Popen(
        [sys.executable, "-c", _SIGUSR2_CHILD, str(tmp_path), repo_root],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True,
    )
    try:
        assert child.stdout.readline().strip() == "ready"
        child.send_signal(signal.SIGUSR2)
        time.sleep(0.5)
        assert child.poll() is None, f"gateway died on SIGUSR2 (rc={child.returncode})"
    finally:
        child.kill()
        child.wait()
    dump = (tmp_path / "gateway_faulthandler.log").read_text(encoding="utf-8")
    assert "Thread 0x" in dump or "Current thread" in dump


def test_faulthandler_fallback_retains_open_log_file_handle(tmp_path, monkeypatch):
    """faulthandler.enable() only keeps the raw fd; the Python file object must stay referenced."""
    recorded_calls = []

    def fake_enable(*, file=None, all_threads=True):
        if file is None:
            raise RuntimeError("sys.stderr is None")
        # Mirror CPython's C implementation: store only the integer fd, not a reference to `file`.
        recorded_calls.append({"fd": file.fileno(), "all_threads": all_threads})

    monkeypatch.setattr(run_startup_mod.faulthandler, "enable", fake_enable)

    runner = object.__new__(GatewayStartupMixin)
    runner.config = SimpleNamespace(log_dir=str(tmp_path))
    try:
        runner._start_install_faulthandler()
        gc.collect()

        assert len(recorded_calls) == 1
        assert recorded_calls[0]["all_threads"] is True
        log_file = getattr(runner, "_faulthandler_log_file", None)
        assert log_file is not None
        assert not log_file.closed
        assert log_file.fileno() == recorded_calls[0]["fd"]
    finally:
        for attr in ("_faulthandler_log_file", "_faulthandler_sigusr2_file"):
            fh = getattr(runner, attr, None)
            if fh is not None and not fh.closed:
                fh.close()


def test_faulthandler_sigusr2_retains_open_log_file_handle(tmp_path, monkeypatch):
    """faulthandler.register() only keeps the raw fd; the SIGUSR2 log file must stay referenced."""
    recorded_calls = []

    def fake_enable(*, file=None, all_threads=True):
        pass

    def fake_register(signum, *, file=None, all_threads=True, chain=True):
        recorded_calls.append(
            {"signum": signum, "fd": file.fileno(), "all_threads": all_threads, "chain": chain}
        )

    monkeypatch.setattr(run_startup_mod.faulthandler, "enable", fake_enable)
    monkeypatch.setattr(run_startup_mod.signal, "SIGUSR2", 31, raising=False)
    monkeypatch.setattr(run_startup_mod.faulthandler, "register", fake_register, raising=False)

    runner = object.__new__(GatewayStartupMixin)
    runner.config = SimpleNamespace(log_dir=str(tmp_path))
    try:
        runner._start_install_faulthandler()
        gc.collect()

        assert len(recorded_calls) == 1
        assert recorded_calls[0]["signum"] == 31
        assert recorded_calls[0]["all_threads"] is True
        assert recorded_calls[0]["chain"] is False
        sigusr2_file = getattr(runner, "_faulthandler_sigusr2_file", None)
        assert sigusr2_file is not None
        assert not sigusr2_file.closed
        assert sigusr2_file.fileno() == recorded_calls[0]["fd"]
    finally:
        for attr in ("_faulthandler_log_file", "_faulthandler_sigusr2_file"):
            fh = getattr(runner, attr, None)
            if fh is not None and not fh.closed:
                fh.close()
