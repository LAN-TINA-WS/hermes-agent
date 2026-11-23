"""Regression tests for utils.atomic_replace (T2-P1-5) using regular files only."""

import errno
import os
import shutil
from pathlib import Path

import pytest

import utils


def _win_perm_error(winerror: int, msg: str = "sharing violation") -> PermissionError:
    err = PermissionError(errno.EACCES, msg)
    err.winerror = winerror  # type: ignore[attr-defined]
    return err


def test_atomic_replace_retries_winerror_5_and_32_then_succeeds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "target.json"
    target.write_text("old", encoding="utf-8")
    tmp = tmp_path / ".tmp_target"
    tmp.write_text("new", encoding="utf-8")

    real_replace = os.replace
    attempts = {"n": 0}
    sleeps: list[float] = []

    def flaky_replace(src: str, dst: str) -> None:
        attempts["n"] += 1
        if attempts["n"] == 1:
            raise _win_perm_error(32, "being used by another process")
        if attempts["n"] == 2:
            raise _win_perm_error(5, "access denied")
        real_replace(src, dst)

    monkeypatch.setattr("utils.os.replace", flaky_replace)
    monkeypatch.setattr("utils.time.sleep", lambda d: sleeps.append(d))

    out = utils.atomic_replace(tmp, target)
    assert Path(out) == target
    assert target.read_text(encoding="utf-8") == "new"
    assert not tmp.exists()
    assert attempts["n"] == 3
    assert sleeps == list(utils._ATOMIC_REPLACE_RETRY_DELAYS[:2])


def test_atomic_replace_exhausted_permission_error_reraises_without_copyfile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "target.json"
    target.write_text("precious-original", encoding="utf-8")
    tmp = tmp_path / ".tmp_target"
    tmp.write_text("new-content", encoding="utf-8")

    sleeps: list[float] = []
    copy_calls: list[tuple[str, str]] = []

    def always_locked(src: str, dst: str) -> None:
        raise _win_perm_error(32, "still locked")

    monkeypatch.setattr("utils.os.replace", always_locked)
    monkeypatch.setattr("utils.time.sleep", lambda d: sleeps.append(d))
    monkeypatch.setattr(
        "utils.shutil.copyfile",
        lambda src, dst: copy_calls.append((src, dst)),
    )

    with pytest.raises(PermissionError):
        utils.atomic_replace(tmp, target)

    assert sleeps == list(utils._ATOMIC_REPLACE_RETRY_DELAYS)
    assert copy_calls == []
    assert target.read_text(encoding="utf-8") == "precious-original"
    assert tmp.exists()


def test_atomic_replace_does_not_retry_non_retryable_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "target.txt"
    tmp = tmp_path / ".tmp_target"
    tmp.write_text("data", encoding="utf-8")

    sleeps: list[float] = []
    calls = {"n": 0}

    def missing_replace(src: str, dst: str) -> None:
        calls["n"] += 1
        raise FileNotFoundError(errno.ENOENT, "missing", src)

    monkeypatch.setattr("utils.os.replace", missing_replace)
    monkeypatch.setattr("utils.time.sleep", lambda d: sleeps.append(d))

    with pytest.raises(FileNotFoundError):
        utils.atomic_replace(tmp, target)

    assert calls["n"] == 1
    assert sleeps == []

    # On POSIX, PermissionError with winerror=None must NOT retry either.
    monkeypatch.setattr("utils.os.name", "posix")
    calls["n"] = 0

    def posix_eacces(src: str, dst: str) -> None:
        calls["n"] += 1
        err = PermissionError(errno.EACCES, "permission denied")
        raise err

    monkeypatch.setattr("utils.os.replace", posix_eacces)
    with pytest.raises(PermissionError):
        utils.atomic_replace(tmp, target)
    assert calls["n"] == 1
    assert sleeps == []


def test_atomic_replace_retries_transient_ebusy_without_copyfile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "busy.txt"
    target.write_text("old", encoding="utf-8")
    tmp = tmp_path / ".tmp_busy"
    tmp.write_text("new", encoding="utf-8")

    real_replace = os.replace
    attempts = {"n": 0}
    sleeps: list[float] = []
    copy_calls: list[tuple[str, str]] = []

    def transient_ebusy(src: str, dst: str) -> None:
        attempts["n"] += 1
        if attempts["n"] <= 2:
            raise OSError(errno.EBUSY, "device busy", src, None, dst)
        real_replace(src, dst)

    monkeypatch.setattr("utils.os.replace", transient_ebusy)
    monkeypatch.setattr("utils.time.sleep", lambda d: sleeps.append(d))
    monkeypatch.setattr(
        "utils.shutil.copyfile",
        lambda src, dst: copy_calls.append((src, dst)),
    )

    utils.atomic_replace(tmp, target)
    assert target.read_text(encoding="utf-8") == "new"
    assert copy_calls == []
    assert sleeps == list(utils._ATOMIC_REPLACE_RETRY_DELAYS[:2])


def test_atomic_replace_exdev_stages_in_target_dir_without_copyfile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src_dir = tmp_path / "src"
    dst_dir = tmp_path / "dst"
    src_dir.mkdir()
    dst_dir.mkdir()
    target = dst_dir / "config.yaml"
    target.write_text("old: 1\n", encoding="utf-8")
    tmp = src_dir / "source.tmp"
    tmp.write_text("new: 2\n", encoding="utf-8")

    real_replace = os.replace
    copy_calls: list[tuple[str, str]] = []

    def exdev_on_cross_dir(src: str, dst: str) -> None:
        if Path(src).parent.resolve() != Path(dst).parent.resolve():
            raise OSError(errno.EXDEV, "cross-device link", src, None, dst)
        real_replace(src, dst)

    monkeypatch.setattr("utils.os.replace", exdev_on_cross_dir)
    monkeypatch.setattr(
        "utils.shutil.copyfile",
        lambda src, dst: copy_calls.append((src, dst)),
    )

    out = utils.atomic_replace(tmp, target)
    assert Path(out) == target
    assert target.read_text(encoding="utf-8") == "new: 2\n"
    assert not tmp.exists()
    assert copy_calls == []
    assert [p.name for p in dst_dir.iterdir()] == ["config.yaml"]


def test_atomic_replace_exdev_cleans_staged_tmp_on_permission_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src_dir = tmp_path / "src"
    dst_dir = tmp_path / "dst"
    src_dir.mkdir()
    dst_dir.mkdir()
    target = dst_dir / "config.yaml"
    target.write_text("keep-me", encoding="utf-8")
    tmp = src_dir / "source.tmp"
    tmp.write_text("new-data", encoding="utf-8")

    def exdev_then_perm_error(src: str, dst: str) -> None:
        if Path(src).parent.resolve() != Path(dst).parent.resolve():
            raise OSError(errno.EXDEV, "cross-device", src, None, dst)
        raise _win_perm_error(32, "target locked")

    monkeypatch.setattr("utils.os.replace", exdev_then_perm_error)
    monkeypatch.setattr("utils.time.sleep", lambda _d: None)

    with pytest.raises(PermissionError):
        utils.atomic_replace(tmp, target)

    assert target.read_text(encoding="utf-8") == "keep-me"
    assert tmp.exists()
    assert [p.name for p in dst_dir.iterdir()] == ["config.yaml"]
