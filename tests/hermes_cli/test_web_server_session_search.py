import asyncio

from hermes_cli import web_server


class _FakeSessionDB:
    """Fake backing the /api/sessions/search endpoint.

    The endpoint surfaces direct session-id matches first, then FTS message
    matches, deduping both by compression lineage root. This fake has no
    compression chains (get_session returns no parent), so each session is its
    own lineage root.
    """

    closed = False
    opened_read_only = None
    requested_fields = None

    def __init__(self, *args, **kwargs):
        type(self).opened_read_only = kwargs.get("read_only")

    @staticmethod
    def _source_allowed(row, source=None, sources=None, exclude_sources=None):
        row_source = row.get("source")
        if source and row_source != source:
            return False
        if sources and row_source not in sources:
            return False
        if exclude_sources and row_source in exclude_sources:
            return False
        return True

    def search_sessions_by_id(
        self,
        query,
        limit=20,
        include_archived=True,
        source=None,
        sources=None,
        exclude_sources=None,
    ):
        assert query == "20260603"
        assert include_archived is True
        rows = [
            {
                "id": "20260603_090200_exact",
                "preview": "ID match preview",
                "source": "cli",
                "model": "claude",
                "started_at": 100,
            }
        ]
        return [
            row
            for row in rows
            if self._source_allowed(
                row, source=source, sources=sources, exclude_sources=exclude_sources
            )
        ][:limit]

    def search_messages(
        self,
        query,
        source_filter=None,
        exclude_sources=None,
        limit=20,
        fields=None,
    ):
        assert query == "20260603*"
        type(self).requested_fields = fields
        rows = [
            {
                "session_id": "20260603_090200_exact",
                "snippet": "duplicate content hit should not replace ID hit",
                "role": "user",
                "source": "cli",
                "model": "claude",
                "session_started": 100,
            },
            {
                "session_id": "content_session",
                "snippet": "content hit",
                "role": "assistant",
                "source": "desktop",
                "model": "gpt",
                "session_started": 200,
            },
        ]
        return [
            row
            for row in rows
            if self._source_allowed(
                row, sources=source_filter, exclude_sources=exclude_sources
            )
        ][:limit]

    def get_session(self, session_id):
        # No compression chains in this fixture — every session is its own root.
        return {"id": session_id, "parent_session_id": None}

    def get_compression_tip(self, session_id):
        return session_id

    def close(self):
        self.closed = True


def test_desktop_session_search_merges_id_matches_before_content_matches(monkeypatch):
    _FakeSessionDB.opened_read_only = None
    _FakeSessionDB.requested_fields = None
    monkeypatch.setattr("hermes_state.SessionDB", _FakeSessionDB)

    response = asyncio.run(web_server.search_sessions(q="20260603", limit=2))

    assert _FakeSessionDB.requested_fields is not None
    assert "context" not in _FakeSessionDB.requested_fields
    # ID match surfaces first; the content hit on the SAME session is deduped
    # by lineage root (not double-listed); the unrelated content hit follows.
    assert response == {
        "results": [
            {
                "id": "20260603_090200_exact",
                "session_id": "20260603_090200_exact",
                "lineage_root": "20260603_090200_exact",
                "snippet": "ID match preview",
                "role": None,
                "source": "cli",
                "model": "claude",
                "session_started": 100,
            },
            {
                "id": "content_session",
                "session_id": "content_session",
                "lineage_root": "content_session",
                "snippet": "content hit",
                "role": "assistant",
                "source": "desktop",
                "model": "gpt",
                "session_started": 200,
            },
        ]
    }
    assert _FakeSessionDB.opened_read_only is True


def test_desktop_session_search_preserves_boolean_operators_and_cjk(tmp_path, monkeypatch):
    """H-06: /api/sessions/search must not corrupt AND/OR/NOT into AND*/OR*/NOT*
    or append literal '*' to CJK terms."""
    from hermes_cli.web_routers import sessions as sessions_router
    from hermes_state import SessionDB

    db_path = tmp_path / "search_cjk.db"
    db = SessionDB(db_path=db_path)
    try:
        db.create_session("s_both", source="cli")
        db.append_message("s_both", role="user", content="茶 猫 both")
        db.create_session("s_tea", source="cli")
        db.append_message("s_tea", role="user", content="茶 tea")
        db.create_session("s_cat", source="cli")
        db.append_message("s_cat", role="user", content="猫 cat")
    finally:
        db.close()

    monkeypatch.setattr(
        sessions_router,
        "_open_session_db_for_profile",
        lambda _profile, read_only=True: SessionDB(db_path=db_path, read_only=read_only),
    )

    def _sids(query: str) -> set[str]:
        resp = asyncio.run(web_server.search_sessions(q=query, limit=10))
        return {r["session_id"] for r in resp["results"]}

    assert _sids("茶 AND 猫") == {"s_both"}
    assert _sids("茶 NOT 猫") == {"s_tea"}
    assert _sids("茶 OR 猫") == {"s_both", "s_tea", "s_cat"}
    assert _sids("tea OR cat") == {"s_tea", "s_cat"}
    assert _sids("tea NOT cat") == {"s_tea"}

