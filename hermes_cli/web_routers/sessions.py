"""Session dashboard routes (extracted verbatim from web_server.py).

Three routers because the original registration points are far apart and
global route order matters: ``list_router`` (GET /api/sessions) was registered
before the profiles ``sessions_router`` include, ``search_router``
(GET /api/sessions/search) right after it, and ``manage_router`` (the
mutation/detail endpoints) thousands of lines later - each is mounted at its
original registration point so the app's route table is byte-identical.

Handler bodies are byte-identical; web_server-owned helpers are reached via
the late-binding seam in :mod:`hermes_cli.web_deps` so tests that
``monkeypatch.setattr(web_server, "_helper", ...)`` keep working.
"""

import asyncio  # noqa: F401 — used by handlers
import contextlib
import json
import logging
import sys
import time  # noqa: F401
from typing import Any, Callable, Dict, List, Optional, Set  # noqa: F401

from fastapi import APIRouter, HTTPException, Query, Request, Response  # noqa: F401

from hermes_cli.web_deps import late
from hermes_cli.web_models import (
    BulkDeleteSessions,
    SessionImport,
    SessionPrune,
    SessionRename,
)

# Same logger the handlers used before extraction (identical logger object).
_log = logging.getLogger("hermes_cli.web_server")

list_router = APIRouter()
search_router = APIRouter()
manage_router = APIRouter()

# Late-bound web_server helpers (resolved at call time; cycle-safe,
# monkeypatch-transparent).
_cron_default_profile = late("_cron_default_profile")
_cron_profile_home = late("_cron_profile_home")
_import_sessions_for_profile = late("_import_sessions_for_profile")
_maybe_auto_archive_for_profile = late("_maybe_auto_archive_for_profile")
_open_session_db_for_profile = late("_open_session_db_for_profile")
_prune_sessions = late("_prune_sessions")
_read_session_import_body = late("_read_session_import_body")
_session_latest_descendant = late("_session_latest_descendant")
_strip_session_list_rows = late("_strip_session_list_rows")


@list_router.get("/api/sessions")
def get_sessions(
    # ``le=100`` caps the page size (idea from #39200): an unbounded limit
    # lets one request drag every session row (plus correlated-subquery
    # preview work) out of SQLite in a single hit.
    limit: int = Query(20, ge=0, le=100),
    offset: int = Query(0, ge=0),
    min_messages: int = 0,
    archived: str = "exclude",
    order: str = "created",
    source: str = None,
    sources: str = None,
    exclude_sources: str = None,
    cwd_prefix: str = None,
    full: bool = False,
    profile: Optional[str] = None,
):
    """List sessions.

    ``archived`` controls how soft-archived sessions are treated:
    ``exclude`` (default) hides them, ``only`` returns just the archived ones
    (used by the desktop "Archived sessions" settings panel), and ``include``
    returns both.

    ``order`` controls pagination order: ``created`` (default, by original
    start time) or ``recent`` (by latest activity across the compression
    chain). ``recent`` keeps a long-running conversation on the first page
    after it auto-compresses into a fresh continuation id.

    Rows omit ``system_prompt``/``model_config`` (the payload-dominating
    fields no list UI reads) unless ``full=1`` is passed.
    """
    if archived not in ("exclude", "only", "include"):
        raise HTTPException(
            status_code=400,
            detail="archived must be one of: exclude, only, include",
        )
    if order not in ("created", "recent"):
        raise HTTPException(
            status_code=400,
            detail="order must be one of: created, recent",
        )
    profile_name: Optional[str] = None
    if profile:
        profile_name, _ = _cron_profile_home(profile)
    try:
        # Auto-archive is the only configured write on this GET path. Run it
        # through a dedicated maintenance connection, close that writer, then
        # open the listing connection read-only.
        _maybe_auto_archive_for_profile(profile_name or profile)
        db = _open_session_db_for_profile(profile, read_only=True)
        try:
            min_message_count = max(0, min_messages)
            archived_only = archived == "only"
            include_archived = archived == "include"
            # Optional source scoping: ``source`` includes a single class,
            # ``sources`` includes any of several comma-separated classes, and
            # ``exclude_sources`` (comma-separated) drops classes. The desktop
            # uses these to split recents (exclude=cron) from the cron-jobs
            # section (source=cron) into two independent lists.
            source_list = [s.strip() for s in (sources or "").split(",") if s.strip()]
            exclude_list = [s.strip() for s in (exclude_sources or "").split(",") if s.strip()]
            sessions = db.list_sessions_rich(
                source=source or None,
                sources=source_list or None,
                exclude_sources=exclude_list or None,
                cwd_prefix=(cwd_prefix or None),
                limit=limit,
                offset=offset,
                min_message_count=min_message_count,
                include_archived=include_archived,
                archived_only=archived_only,
                order_by_last_active=order == "recent",
                # SQL-level projection: when the caller didn't ask for full
                # rows, skip the system_prompt blob inside SQLite too (pairs
                # with the API-level _strip_session_list_rows below).
                compact_rows=not full,
                include_pinned=True,
            )
            total = db.session_count(
                source=source or None,
                sources=source_list or None,
                cwd_prefix=(cwd_prefix or None),
                exclude_sources=exclude_list or None,
                min_message_count=min_message_count,
                include_archived=include_archived,
                archived_only=archived_only,
                exclude_children=True,
            )
            now = time.time()
            # Same ownership contract as get_session_detail: rows are stamped
            # with the serving profile even when the request wasn't explicitly
            # scoped, so default-profile rows never circulate unowned.
            row_profile = profile_name or _cron_default_profile()
            for s in sessions:
                s["is_active"] = (
                    s.get("ended_at") is None
                    and (now - s.get("last_active", s.get("started_at", 0))) < 300
                )
                s["profile"] = row_profile
                s["is_default_profile"] = row_profile == "default"
                # SQLite stores the flag as 0/1; expose a real JSON boolean.
                s["archived"] = bool(s.get("archived"))
                s["pinned"] = bool(s.get("pinned"))
            if not full:
                _strip_session_list_rows(sessions)
            return {"sessions": sessions, "total": total, "limit": limit, "offset": offset}
        finally:
            db.close()
    except HTTPException:
        raise
    except Exception:
        _log.exception("GET /api/sessions failed")
        raise HTTPException(status_code=500, detail="Internal server error")


@search_router.get("/api/sessions/search")
async def search_sessions(
    q: str = "",
    limit: int = 20,
    profile: Optional[str] = None,
    source: str = None,
    sources: str = None,
    exclude_sources: str = None,
):
    """Search sessions by ID plus full-text message content using FTS5.

    Direct session-id matches are surfaced first, then FTS message-content
    matches. Results are deduped by compression lineage, not by raw
    ``session_id``. Auto-compression rotates a conversation onto a fresh
    session id (and leaves the old segment's messages in the FTS index), so one
    logical chat can own many ``sessions`` rows that all match the same query.
    Branches also use ``parent_session_id``, but they are real alternate
    conversations; don't collapse branch-specific hits back into the parent.
    """
    if not q or not q.strip():
        return {"results": []}

    def _search():
        db = _open_session_db_for_profile(profile, read_only=True)
        try:
            safe_limit = max(1, min(int(limit or 20), 100))
            source_filter = source or None
            source_list = [s.strip() for s in (sources or "").split(",") if s.strip()]
            include_sources = [source_filter] if source_filter else (source_list or None)
            exclude_list = [s.strip() for s in (exclude_sources or "").split(",") if s.strip()]
            now = time.time()

            # Walk parent_session_id to the compression root, memoized so a
            # chain of compression segments only costs one walk. We deliberately
            # stop at branch/delegate edges: those sessions may diverge from the
            # parent and should remain searchable on their own.
            root_cache: dict = {}

            def compression_root(session_id: str) -> str:
                if not session_id:
                    return session_id
                if session_id in root_cache:
                    return root_cache[session_id]
                chain = []
                cur = session_id
                visited = set()
                root = session_id
                while cur and cur not in visited:
                    visited.add(cur)
                    chain.append(cur)
                    if cur in root_cache:
                        root = root_cache[cur]
                        break
                    try:
                        s = db.get_session(cur)
                    except Exception:
                        s = None
                    if not s:
                        root = cur
                        break
                    parent = s.get("parent_session_id") if isinstance(s, dict) else None
                    if not parent:
                        root = cur
                        break
                    try:
                        parent_session = db.get_session(parent)
                    except Exception:
                        parent_session = None
                    if not parent_session:
                        root = cur
                        break
                    parent_ended_at = parent_session.get("ended_at")
                    started_at = s.get("started_at")
                    is_compression_edge = (
                        parent_session.get("end_reason") == "compression"
                        and parent_ended_at is not None
                        and started_at is not None
                        and started_at >= parent_ended_at
                    )
                    if not is_compression_edge:
                        root = cur
                        break
                    cur = parent
                for node in chain:
                    root_cache[node] = root
                return root

            tip_cache: dict = {}

            def lineage_tip(root_id: str) -> str:
                if root_id in tip_cache:
                    return tip_cache[root_id]
                tip = root_id
                try:
                    resolved = db.get_compression_tip(root_id)
                    if resolved:
                        tip = resolved
                except Exception:
                    pass
                tip_cache[root_id] = tip
                return tip

            # Both ID matches and content matches share one keyspace, keyed by
            # compression lineage root, so an id-hit and a content-hit on the
            # same logical conversation collapse to a single result. The first
            # hit for a lineage wins; ID matches run first and take priority.
            seen: dict = {}

            def add_lineage_result(raw_sid: str, payload: dict) -> None:
                if not raw_sid:
                    return
                root = compression_root(raw_sid)
                if root in seen or len(seen) >= safe_limit:
                    return
                payload = dict(payload)
                sid = lineage_tip(root)
                payload["session_id"] = sid
                payload["lineage_root"] = root
                payload["id"] = sid
                seen[root] = payload

            # Direct ID matches first: users often paste a session id from CLI,
            # logs, or another Hermes surface. FTS can't find those unless the
            # id happens to appear in message text. search_sessions_by_id is
            # SQL-bounded, so this stays cheap even with thousands of sessions.
            for row in db.search_sessions_by_id(
                q,
                limit=safe_limit,
                include_archived=True,
                source=source_filter,
                sources=source_list or None,
                exclude_sources=exclude_list or None,
            ):
                sid = row.get("id")
                preview = (row.get("preview") or "").strip()
                snippet = preview or f"Session ID: {sid}"
                add_lineage_result(
                    sid,
                    {
                        "snippet": snippet,
                        "role": None,
                        "source": row.get("source"),
                        "model": row.get("model"),
                        "session_started": row.get("started_at"),
                    },
                )

            # Auto-add prefix wildcards so partial words match
            # e.g. "nimb" → "nimb*" matches "nimby"
            # Preserve quoted phrases, existing wildcards, FTS5 boolean
            # operators (AND/OR/NOT), and CJK tokens as-is.
            import re
            from hermes_state_search import SessionSearchMixin

            terms = []
            for token in re.findall(r'"[^"]*"|\S+', q.strip()):
                if (
                    token.startswith('"')
                    or token.endswith("*")
                    or token in {"AND", "OR", "NOT"}
                    or SessionSearchMixin._contains_cjk(token)
                ):
                    terms.append(token)
                else:
                    terms.append(token + "*")
            prefix_query = " ".join(terms)
            # Over-fetch so lineage dedup can still surface `limit` distinct
            # conversations even when several hits collapse onto one root.
            fetch_limit = max(safe_limit * 5, 50)
            matches = db.search_messages(
                query=prefix_query,
                source_filter=include_sources,
                exclude_sources=exclude_list or None,
                limit=fetch_limit,
                fields=(
                    "session_id",
                    "role",
                    "snippet",
                    "source",
                    "model",
                    "session_started",
                ),
            )

            for m in matches:
                if len(seen) >= safe_limit:
                    break
                add_lineage_result(
                    m["session_id"],
                    {
                        "snippet": m.get("snippet", ""),
                        "role": m.get("role"),
                        "source": m.get("source"),
                        "model": m.get("model"),
                        "session_started": m.get("session_started"),
                    },
                )

            # Batch-hydrate matched sessions with compact_rows=True (skips
            # the system_prompts blob join and replaces N+1 queries with 1).
            matched_sids = [
                p["session_id"] for p in seen.values() if p.get("session_id")
            ]
            rich_rows: Dict[str, Dict[str, Any]] = {}
            if matched_sids:
                batch_fn = getattr(db, "_get_session_rich_rows_batch", None)
                if callable(batch_fn):
                    try:
                        rich_rows = batch_fn(matched_sids, compact_rows=True) or {}
                    except TypeError:
                        try:
                            rich_rows = batch_fn(matched_sids) or {}
                        except Exception:
                            rich_rows = {}
                    except Exception:
                        rich_rows = {}
                else:
                    single_fn = getattr(db, "get_session_rich_row", None)
                    if callable(single_fn):
                        for sid in matched_sids:
                            try:
                                row = single_fn(sid, compact_rows=True)
                            except TypeError:
                                try:
                                    row = single_fn(sid)
                                except Exception:
                                    row = None
                            except Exception:
                                row = None
                            if row:
                                rich_rows[sid] = row

            for payload in seen.values():
                sid = payload["session_id"]
                row = rich_rows.get(sid)
                if row:
                    payload.update(
                        {
                            "id": row.get("id") or sid,
                            "source": row.get("source"),
                            "model": row.get("model"),
                            "title": row.get("title"),
                            "started_at": row.get("started_at"),
                            "ended_at": row.get("ended_at"),
                            "last_active": row.get("last_active") or row.get("started_at"),
                            "is_active": (
                                row.get("ended_at") is None
                                and (now - (row.get("last_active") or row.get("started_at") or 0)) < 300
                            ),
                            "message_count": row.get("message_count") or 0,
                            "tool_call_count": row.get("tool_call_count") or 0,
                            "input_tokens": row.get("input_tokens") or 0,
                            "output_tokens": row.get("output_tokens") or 0,
                            "preview": row.get("preview"),
                            "parent_session_id": row.get("parent_session_id"),
                            "archived": bool(row.get("archived")),
                        }
                    )
            return {"results": list(seen.values())}
        finally:
            db.close()

    try:
        return await asyncio.to_thread(_search)
    except HTTPException:
        raise
    except Exception:
        _log.exception("GET /api/sessions/search failed")
        raise HTTPException(status_code=500, detail="Search failed")


def _close_short_lived_writable_db(db: Any) -> None:
    """Close a short-lived writable SessionDB with non-blocking PASSIVE WAL
    checkpointing so quick dashboard mutations never stall active readers or
    writers behind ``PRAGMA wal_checkpoint(TRUNCATE)``."""
    close_fn = getattr(db, "close", None)
    if not callable(close_fn):
        return
    try:
        close_fn(checkpoint_mode="PASSIVE")
    except TypeError:
        close_fn()


def _collect_session_lineage_ids(db: Any, session_id: str) -> Set[str]:
    """Collect *session_id* plus its compression-chain ancestors and descendants."""
    ids: Set[str] = {str(session_id)}
    # Walk ancestors via parent_session_id (bounded to avoid cycles).
    cur: Optional[str] = str(session_id)
    for _ in range(64):
        if not cur:
            break
        try:
            row = db.get_session(cur)
        except Exception:
            break
        if not isinstance(row, dict):
            break
        parent = row.get("parent_session_id")
        if not parent or str(parent) in ids:
            break
        ids.add(str(parent))
        cur = str(parent)

    # Walk descendants via _session_latest_descendant / resolve_resume_session_id.
    try:
        latest, path = _session_latest_descendant(session_id, db)
        if latest:
            ids.add(str(latest))
        for p in path or ():
            if p:
                ids.add(str(p))
    except Exception:
        pass
    try:
        resumed = db.resolve_resume_session_id(session_id)
        if resumed:
            ids.add(str(resumed))
    except Exception:
        pass
    return ids


def _run_with_live_session_delete_guard(
    db: Any,
    target_ids: List[str],
    delete_fn: Callable[[], Any],
) -> Any:
    """Check in-process ``tui_gateway.server._sessions`` under canonical lock
    order (``_session_resume_lock`` -> ``_sessions_lock``) before deleting any
    session row, raising HTTP 409 if any target (or its compression lineage) is
    currently live."""
    tg_server = sys.modules.get("tui_gateway.server")
    if tg_server is None:
        return delete_fn()

    resume_lock = getattr(tg_server, "_session_resume_lock", None)
    sessions_lock = getattr(tg_server, "_sessions_lock", None)
    sessions_map = getattr(tg_server, "_sessions", None)

    resume_ctx = resume_lock if resume_lock is not None else contextlib.nullcontext()
    with resume_ctx:
        sessions_ctx = sessions_lock if sessions_lock is not None else contextlib.nullcontext()
        try:
            with sessions_ctx:
                snapshot = (
                    list(sessions_map.values())
                    if isinstance(sessions_map, dict)
                    else []
                )
        except Exception as exc:
            # Fail closed if active sessions cannot be enumerated safely.
            raise HTTPException(
                status_code=503,
                detail=f"Could not verify active sessions: {exc}",
            ) from exc

        active_seeds: Set[str] = set()
        for sess in snapshot:
            if not isinstance(sess, dict) or sess.get("_finalized"):
                continue
            skey = sess.get("session_key")
            if skey:
                active_seeds.add(str(skey))
            agent = sess.get("agent")
            asid = getattr(agent, "session_id", None) if agent is not None else None
            if asid:
                active_seeds.add(str(asid))

        if active_seeds and target_ids:
            active_ids: Set[str] = set(active_seeds)
            for seed in list(active_seeds):
                try:
                    active_ids.update(_collect_session_lineage_ids(db, seed))
                except Exception:
                    pass

            for tid in target_ids:
                if not tid:
                    continue
                target_lineage = _collect_session_lineage_ids(db, str(tid))
                if target_lineage & active_ids:
                    raise HTTPException(
                        status_code=409,
                        detail="Cannot delete an active session",
                    )

        return delete_fn()


@manage_router.post("/api/sessions/bulk-delete")
async def bulk_delete_sessions_endpoint(body: BulkDeleteSessions):
    """Delete every session in ``body.ids`` in a single DB transaction.

    Backs the dashboard's bulk-select-and-delete flow on the sessions
    page. POST (not DELETE) because most HTTP clients refuse to send a
    request body on DELETE and a body is the natural shape for a list
    of IDs — Starlette accepts both, but POSTing a list keeps proxies,
    curl, and the browser ``fetch`` API consistent.

    Per-row contract matches :meth:`SessionDB.delete_sessions`:

    * Unknown IDs are silently skipped (the response ``deleted`` count
      reflects what really happened, not the input length). This is
      deliberate — UI selection state can race against another tab's
      delete, and we'd rather succeed-on-the-rest than fail-the-whole-
      batch.
    * Children of every deleted parent are orphaned, not cascade-
      deleted.
    * Live in-process TUI sessions (and their compression lineages) are
      protected with HTTP 409 so a running agent's rows are never yanked
      out from under it.
    * Like the other session-delete endpoints, this does NOT pass a
      ``sessions_dir`` through; on-disk transcript / request-dump
      cleanup runs at the CLI/agent layer on the next prune pass.

    The response carries the actual deleted count, so the dashboard
    can surface it in a toast. The IDs that were removed are not
    echoed back because the client already knows what it asked to
    delete (unknown IDs are silently skipped — see contract above)
    and can prune its in-memory list directly from the request.
    """
    # Enforce a hard cap so a runaway/typo'd selection can't lock the
    # DB writer for an extended window. The dashboard pages 20 rows
    # at a time; 500 covers a "select all on every page in a
    # reasonable scrollback" worst case without opening the door to
    # multi-thousand-row transactions.
    if len(body.ids) > 500:
        raise HTTPException(
            status_code=400,
            detail="ids must contain at most 500 entries",
        )
    def _delete() -> int:
        db = _open_session_db_for_profile(body.profile, read_only=False)
        try:
            resolved_targets: List[str] = []
            for raw_id in body.ids:
                if not raw_id:
                    continue
                sid = db.resolve_session_id(raw_id)
                resolved_targets.append(sid or str(raw_id))
            return _run_with_live_session_delete_guard(
                db,
                resolved_targets,
                lambda: db.delete_sessions(body.ids),
            )
        finally:
            _close_short_lived_writable_db(db)

    deleted = await asyncio.to_thread(_delete)
    return {"ok": True, "deleted": deleted}


@manage_router.post("/api/sessions/import")
async def import_sessions_endpoint(request: Request):
    """Import one or more sessions exported from the dashboard or CLI.

    This is intentionally separate from ``/api/ops/import``: that endpoint
    restores a whole Hermes backup archive, while this endpoint is scoped to
    session rows/messages and is safe to use from the Sessions page.
    """
    try:
        raw_body = await _read_session_import_body(request)
        body = SessionImport.model_validate_json(raw_body)
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid session import payload") from exc

    try:
        result = await asyncio.to_thread(_import_sessions_for_profile, body.profile, body.sessions)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not result.get("ok", False):
        raise HTTPException(status_code=400, detail=result)
    return result


@manage_router.get("/api/sessions/empty/count")
async def count_empty_sessions_endpoint(profile: Optional[str] = None):
    """Return the number of empty, ended, non-archived sessions.

    Drives the dashboard's "Delete empty (N)" button — when N is 0 the
    UI hides the affordance so users aren't presented with a button
    that does nothing. Cheap, single-COUNT query.
    """
    def _count() -> int:
        db = _open_session_db_for_profile(profile, read_only=True)
        try:
            return db.count_empty_sessions()
        finally:
            db.close()

    return {"count": await asyncio.to_thread(_count)}


@manage_router.delete("/api/sessions/empty")
async def delete_empty_sessions_endpoint(profile: Optional[str] = None):
    """Delete every empty (``message_count == 0``), ended,
    non-archived session in a single transaction.

    Safety contract mirrors :meth:`SessionDB.delete_empty_sessions`:

    * Active sessions are skipped (``ended_at IS NULL``) so a live
      agent isn't yanked mid-handshake.
    * Archived sessions are skipped — the user explicitly chose to
      keep those rows.
    * Children of deleted parents are orphaned, not cascade-deleted.

    Like the single-session ``DELETE /api/sessions/{id}`` endpoint
    below, this doesn't pass a ``sessions_dir`` through — the on-disk
    transcript / request-dump cleanup is wired at the CLI/agent layer
    but the web server historically leaves file cleanup to the next
    prune-on-startup pass. Matching that pre-existing trade-off keeps
    the two delete endpoints' DB-vs-disk behaviour consistent.
    """
    def _delete() -> int:
        db = _open_session_db_for_profile(profile, read_only=False)
        try:
            return db.delete_empty_sessions()
        finally:
            _close_short_lived_writable_db(db)

    deleted = await asyncio.to_thread(_delete)
    return {"ok": True, "deleted": deleted}


@manage_router.get("/api/sessions/stats")
async def get_session_stats(profile: Optional[str] = None):
    """Session-store statistics for the Sessions page (mirrors `hermes sessions stats`).

    Registered before ``/api/sessions/{session_id}`` so the literal ``stats``
    path isn't captured as a session id by the parameterized route.
    """
    def _stats():
        db = _open_session_db_for_profile(profile, read_only=True)
        try:
            total = db.session_count(include_archived=True)
            active_store = db.session_count(include_archived=False)
            archived = db.session_count(archived_only=True)
            messages = db.message_count()
            by_source: Dict[str, int] = {}
            try:
                by_source = db.session_count_by_source(
                    include_archived=True,
                    exclude_children=True,
                )
            except Exception:
                pass
            return {
                "total": total,
                "active_store": active_store,
                "archived": archived,
                "messages": messages,
                "by_source": by_source,
            }
        finally:
            db.close()

    return await asyncio.to_thread(_stats)


@manage_router.get("/api/sessions/{session_id}")
async def get_session_detail(session_id: str, profile: Optional[str] = None):
    def _detail():
        db = _open_session_db_for_profile(profile, read_only=True)
        try:
            sid = db.resolve_session_id(session_id)
            session = db.get_session(sid) if sid else None
            if not session:
                return None
            # Always stamp the owning profile — the serving profile is known even
            # when the request carries no ``?profile=`` (it's this process's own
            # profile). Stamping only on explicit ``?profile=`` left rows for the
            # default/primary profile systematically unowned, so multi-profile
            # clients resolved them to whichever gateway happened to be active
            # (cross-profile open asymmetry, #67603 family).
            session["profile"] = (
                _cron_profile_home(profile)[0] if profile else _cron_default_profile()
            )
            session["is_default_profile"] = session["profile"] == "default"
            return session
        finally:
            db.close()

    session = await asyncio.to_thread(_detail)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    return session


@manage_router.get("/api/sessions/{session_id}/latest-descendant")
async def get_session_latest_descendant(
    session_id: str,
    profile: Optional[str] = None,
):
    def _lookup():
        db = _open_session_db_for_profile(profile, read_only=True)
        try:
            return _session_latest_descendant(session_id, db)
        finally:
            db.close()

    latest, path = await asyncio.to_thread(_lookup)
    if not latest:
        raise HTTPException(status_code=404, detail="Session not found")
    return {
        "requested_session_id": path[0] if path else session_id,
        "session_id": latest,
        "path": path,
        "changed": bool(path and latest != path[0]),
    }


_LARGE_MESSAGES_JSON_MSG_THRESHOLD = 20
_LARGE_MESSAGES_JSON_BYTES_THRESHOLD = 32_768


def _is_large_messages_payload(messages: Any) -> bool:
    if not isinstance(messages, list):
        return False
    if len(messages) >= _LARGE_MESSAGES_JSON_MSG_THRESHOLD:
        return True
    est = 0
    for m in messages:
        if isinstance(m, dict):
            content = m.get("content")
            if isinstance(content, str):
                est += len(content)
            elif content is not None:
                est += len(str(content))
            tc = m.get("tool_calls")
            if tc:
                est += len(str(tc))
            if est >= _LARGE_MESSAGES_JSON_BYTES_THRESHOLD:
                return True
    return False


_SESSION_MESSAGES_DEFAULT_LIMIT = 500
_SESSION_MESSAGES_MAX_LIMIT = 500


@manage_router.get("/api/sessions/{session_id}/messages")
async def get_session_messages(
    session_id: str,
    profile: Optional[str] = None,
    limit: Optional[int] = Query(None, ge=0),
    offset: int = Query(0, ge=0),
):
    def _read():
        db = _open_session_db_for_profile(profile, read_only=True)
        try:
            sid = db.resolve_session_id(session_id)
            if not sid:
                return None
            sid = db.resolve_resume_session_id(sid)
            # Enforce a sane default & hard cap (500 per page) so omitting
            # ``limit`` never materializes entire multi-segment histories in
            # one JSON response.
            _limit = (
                min(limit, _SESSION_MESSAGES_MAX_LIMIT)
                if limit is not None
                else _SESSION_MESSAGES_DEFAULT_LIMIT
            )
            if _limit == 0:
                messages = []
                has_more = False
            else:
                fetch_limit = _limit + 1
                try:
                    fetched = db.get_messages(
                        sid,
                        limit=fetch_limit,
                        offset=offset,
                        include_ancestors=True,
                        sanitize_display=True,
                    )
                except TypeError:
                    fetched = db.get_messages(sid, limit=fetch_limit, offset=offset)
                has_more = len(fetched) > _limit
                messages = fetched[:_limit]
            payload = {
                "session_id": sid,
                "messages": messages,
                "pagination": {
                    "limit": _limit,
                    "offset": offset,
                    "returned": len(messages),
                    "has_more": has_more,
                },
            }
            # Serialize large transcripts inside the worker thread so multi-MB
            # json.dumps() never blocks the asyncio event loop.
            if _is_large_messages_payload(messages):
                payload_bytes = json.dumps(
                    payload,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    default=str,
                ).encode("utf-8")
                return ("bytes", payload_bytes)
            return ("dict", payload)
        finally:
            db.close()

    result = await asyncio.to_thread(_read)
    if result is None:
        raise HTTPException(status_code=404, detail="Session not found")
    kind, data = result
    if kind == "bytes":
        return Response(content=data, media_type="application/json")
    return data


@manage_router.delete("/api/sessions/{session_id}")
async def delete_session_endpoint(session_id: str, profile: Optional[str] = None):
    # ``profile`` deletes a session belonging to another (local) profile by
    # opening its state.db directly. Remote profiles never reach here — the
    # desktop routes their DELETE to the remote backend. Omit for current/default.
    def _delete():
        db = _open_session_db_for_profile(profile, read_only=False)
        try:
            # Resolve exact ids / unique prefixes like every other session endpoint
            # (detail, messages, rename, export all do). A session that no longer
            # exists is an idempotent success: DELETE's contract is "ensure it's
            # gone", and the desktop optimistically removes the row then RESTORES it
            # on any error — so a 404 on an already-absent row resurrected a ghost
            # row and surfaced "session not found". /goal + auto-compression churn
            # leaves transient empty rows (reaped by empty-session hygiene) that
            # race the sidebar snapshot, which is exactly when this fired. Mirrors
            # the bulk-delete endpoint, which already treats ghost ids as success.
            sid = db.resolve_session_id(session_id)
            if not sid:
                return {"ok": True, "already_absent": True}
            _run_with_live_session_delete_guard(
                db,
                [sid],
                lambda: db.delete_session(sid),
            )
            return {"ok": True}
        finally:
            _close_short_lived_writable_db(db)

    return await asyncio.to_thread(_delete)


@manage_router.patch("/api/sessions/{session_id}")
async def rename_session_endpoint(
    session_id: str,
    body: SessionRename,
    profile: Optional[str] = None,
):
    """Update a session: rename, archive, and/or pin it.

    ``title`` renames (empty/null clears the title); ``archived`` soft-hides or
    restores the session; ``pinned`` sets the durable keep flag (exempts the
    session from the auto-archive sweep). Any field may be omitted. ``profile``
    targets another profile's session (accepting either ``body.profile`` or
    the ``?profile=`` query parameter).
    """
    target_profile = body.profile or profile

    def _rename():
        db = _open_session_db_for_profile(target_profile, read_only=False)
        try:
            sid = db.resolve_session_id(session_id)
            if not sid:
                raise HTTPException(status_code=404, detail="Session not found")
            if body.title is None and body.archived is None and body.pinned is None:
                raise HTTPException(
                    status_code=400,
                    detail="Nothing to update; provide 'title', 'archived', and/or 'pinned'.",
                )
            if body.title is not None:
                try:
                    db.set_session_title(sid, body.title or "")
                except ValueError as e:
                    # Title too long, invalid characters, or already in use.
                    raise HTTPException(status_code=400, detail=str(e))
            if body.archived is not None:
                db.set_session_archived(sid, body.archived)
            if body.pinned is not None:
                db.set_session_pinned(sid, body.pinned)
            result = {"ok": True, "title": db.get_session_title(sid) or ""}
            if body.archived is not None:
                result["archived"] = bool(body.archived)
            if body.pinned is not None:
                result["pinned"] = bool(body.pinned)
            return result
        finally:
            _close_short_lived_writable_db(db)

    return await asyncio.to_thread(_rename)


@manage_router.get("/api/sessions/{session_id}/export")
async def export_session_endpoint(session_id: str, profile: Optional[str] = None):
    """Export a single session (metadata + messages) as JSON."""
    def _export():
        db = _open_session_db_for_profile(profile, read_only=True)
        try:
            sid = db.resolve_session_id(session_id)
            return db.export_session(sid) if sid else None
        finally:
            db.close()

    data = await asyncio.to_thread(_export)
    if data is None:
        raise HTTPException(status_code=404, detail="Session not found")
    return data


@manage_router.post("/api/sessions/prune")
async def prune_sessions_endpoint(body: SessionPrune):
    """Delete ended sessions matching filters without blocking the event loop."""
    return await asyncio.to_thread(_prune_sessions, body)
