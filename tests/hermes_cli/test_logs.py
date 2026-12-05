"""Tests for hermes_cli.logs — log viewing and filtering."""

from datetime import datetime, timedelta


from hermes_cli.logs import (
    LOG_FILES,
    _extract_level,
    _extract_logger_name,
    _line_matches_component,
    _matches_filters,
    _parse_line_timestamp,
    _parse_since,
    _read_last_n_lines,
    _read_tail,
)


# ---------------------------------------------------------------------------
# Timestamp parsing
# ---------------------------------------------------------------------------

class TestParseSince:
    def test_hours(self):
        cutoff = _parse_since("2h")
        assert cutoff is not None
        assert abs((datetime.now() - cutoff).total_seconds() - 7200) < 2


    def test_invalid_returns_none(self):
        assert _parse_since("abc") is None
        assert _parse_since("") is None
        assert _parse_since("10x") is None

    def test_whitespace_tolerance(self):
        cutoff = _parse_since("  5m  ")
        assert cutoff is not None


class TestParseLineTimestamp:
    def test_standard_format(self):
        ts = _parse_line_timestamp("2026-04-11 10:23:45 INFO gateway.run: msg")
        assert ts == datetime(2026, 4, 11, 10, 23, 45)


class TestExtractLevel:
    def test_info(self):
        assert _extract_level("2026-01-01 00:00:00 INFO gateway.run: msg") == "INFO"


# ---------------------------------------------------------------------------
# Logger name extraction (new for component filtering)
# ---------------------------------------------------------------------------

class TestExtractLoggerName:
    def test_standard_line(self):
        line = "2026-04-11 10:23:45 INFO gateway.run: Starting gateway"
        assert _extract_logger_name(line) == "gateway.run"


    def test_no_match(self):
        assert _extract_logger_name("random text") is None


class TestLineMatchesComponent:

    def test_gateway_nested(self):
        # Migrated platform adapters log under plugins.platforms.* (#41112) and
        # must still resolve to the gateway component. Use the real expanded
        # gateway prefixes (COMPONENT_PREFIXES["gateway"]) the CLI passes, not a
        # bare ("gateway",), since the logger name no longer literally starts
        # with "gateway".
        from hermes_logging import COMPONENT_PREFIXES
        line = "2026-04-11 10:23:45 INFO plugins.platforms.telegram.adapter: msg"
        assert _line_matches_component(line, COMPONENT_PREFIXES["gateway"])





    def test_unparseable_line(self):
        assert not _line_matches_component("random text", ("gateway",))


# ---------------------------------------------------------------------------
# Combined filter
# ---------------------------------------------------------------------------

class TestMatchesFilters:

    def test_level_filter(self):
        assert _matches_filters(
            "2026-01-01 00:00:00 WARNING x: msg", min_level="WARNING")
        assert not _matches_filters(
            "2026-01-01 00:00:00 INFO x: msg", min_level="WARNING")


    def test_combined_filters(self):
        """All filters must pass for a line to match."""
        line = "2026-04-11 10:00:00 WARNING [sess_1] gateway.run: connection lost"
        assert _matches_filters(
            line,
            min_level="WARNING",
            session_filter="sess_1",
            component_prefixes=("gateway",),
        )
        # Fails component filter
        assert not _matches_filters(
            line,
            min_level="WARNING",
            session_filter="sess_1",
            component_prefixes=("tools",),
        )

    def test_since_filter(self):
        # Line with a very old timestamp should be filtered out
        assert not _matches_filters(
            "2020-01-01 00:00:00 INFO x: old msg",
            since=datetime.now() - timedelta(hours=1))
        # Line with a recent timestamp should pass
        recent = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        assert _matches_filters(
            f"{recent} INFO x: recent msg",
            since=datetime.now() - timedelta(hours=1))


# ---------------------------------------------------------------------------
# File reading
# ---------------------------------------------------------------------------

class TestReadTail:
    def test_read_small_file(self, tmp_path):
        log_file = tmp_path / "test.log"
        lines = [f"2026-01-01 00:00:0{i} INFO x: line {i}\n" for i in range(10)]
        log_file.write_text("".join(lines))

        result = _read_last_n_lines(log_file, 5)
        assert len(result) == 5
        assert "line 9" in result[-1]

    def test_filtered_tail_finds_matches_older_than_2000_lines(self, tmp_path):
        """R2-12: Low-density matches older than 2000 lines must still be found."""
        log_file = tmp_path / "agent.log"
        lines = [
            f"2026-12-05 10:00:0{i} INFO [sess_target] agent.loop: match {i}\n"
            for i in range(3)
        ]
        lines.extend(
            f"2026-12-05 10:01:00 INFO [sess_other] agent.loop: noise {i}\n"
            for i in range(2500)
        )
        log_file.write_text("".join(lines), encoding="utf-8", newline="\n")

        result = _read_tail(
            log_file, 3, has_filters=True, session_filter="sess_target"
        )
        assert len(result) == 3
        assert [line.strip().split()[-1] for line in result] == ["0", "1", "2"]

    def test_filtered_tail_returns_last_n_in_chronological_order(self, tmp_path):
        """When more than N matches exist across >2000 lines, return last N in order."""
        log_file = tmp_path / "agent.log"
        lines = []
        for idx in range(6):
            lines.append(
                f"2026-12-05 10:0{idx}:00 INFO [sess_sparse] agent.loop: hit-{idx}\n"
            )
            lines.extend(
                f"2026-12-05 10:0{idx}:01 INFO [sess_noise] agent.loop: filler-{idx}-{j}\n"
                for j in range(500)
            )
        log_file.write_text("".join(lines), encoding="utf-8", newline="\n")

        result = _read_tail(
            log_file, 3, has_filters=True, session_filter="sess_sparse"
        )
        assert len(result) == 3
        assert "hit-3" in result[0]
        assert "hit-4" in result[1]
        assert "hit-5" in result[2]

    def test_filtered_tail_handles_utf8_and_crlf_across_tiny_chunks(self, tmp_path):
        """Reverse chunk boundaries mid-UTF-8 or mid-CRLF must decode cleanly."""
        from hermes_cli.logs import _read_filtered_tail_chunks

        log_file = tmp_path / "utf8.log"
        raw = (
            "2026-12-05 10:00:01 INFO [sess_cn] agent: 第一条中文日志\r\n"
            "2026-12-05 10:00:02 INFO [sess_other] agent: 干扰内容\r\n"
            "2026-12-05 10:00:03 INFO [sess_cn] agent: 第二条中文日志\r\n"
        ).encode("utf-8")
        log_file.write_bytes(raw)

        matches, truncated = _read_filtered_tail_chunks(
            log_file, 2, session_filter="sess_cn", chunk_size=13
        )
        assert truncated is False
        assert matches == [
            "2026-12-05 10:00:01 INFO [sess_cn] agent: 第一条中文日志\n",
            "2026-12-05 10:00:03 INFO [sess_cn] agent: 第二条中文日志\n",
        ]

    def test_tail_log_emits_notice_when_scan_limit_hit(self, tmp_path, monkeypatch, capsys):
        """When safety scan bound stops before BOF, tail_log emits a clear notice."""
        import hermes_cli.logs as logs_mod

        logs_dir = tmp_path / "logs"
        logs_dir.mkdir()
        agent_log = logs_dir / "agent.log"
        lines = [
            "2026-12-05 10:00:00 INFO [sess_ancient] agent: match 1\n",
            "2026-12-05 10:00:01 INFO [sess_ancient] agent: match 2\n",
        ]
        lines.extend(
            f"2026-12-05 10:01:00 INFO [sess_other] agent: filler line {i:04d} padding text\n"
            for i in range(400)
        )
        agent_log.write_text("".join(lines), encoding="utf-8", newline="\n")

        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        monkeypatch.setattr(logs_mod, "_MAX_FILTER_SCAN_BYTES", 2048)

        logs_mod.tail_log("agent", num_lines=3, session="sess_ancient")
        out = capsys.readouterr().out
        assert "notice:" in out.lower()
        assert "older matches may exist" in out.lower()

    def test_zero_num_lines_returns_empty(self, tmp_path):
        log_file = tmp_path / "test.log"
        log_file.write_text("2026-01-01 00:00:00 INFO x: line 0\n", encoding="utf-8")
        assert _read_last_n_lines(log_file, 0) == []
        assert _read_tail(log_file, 0, has_filters=True, session_filter="x") == []


# ---------------------------------------------------------------------------
# LOG_FILES registry
# ---------------------------------------------------------------------------

class TestLogFiles:
    def test_known_log_files(self):
        assert "agent" in LOG_FILES
        assert "errors" in LOG_FILES
        assert "gateway" in LOG_FILES
        assert "gui" in LOG_FILES
