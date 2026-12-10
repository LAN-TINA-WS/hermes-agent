"""R2-11 regression tests: FTS5 boolean precedence parity in LIKE fallback search.

Verifies ``_compile_like_boolean_query`` and ``_tokenize_search_query`` on the
canonical-table LIKE path (used for explicit ``role_filter=['tool']`` queries
and stale-FTS fallback) match SQLite FTS5 precedence:

    implicit-AND  >  NOT  >  explicit AND  >  OR

without disturbing the upstream v1.0.0 ``_search_cjk`` cross-backend contract.
"""

from __future__ import annotations

import itertools

import pytest

from persistence.sqlite.conversation._store.search import (
    _compile_like_boolean_query,
    _tokenize_search_query,
)
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_seed import seed_messages, seed_session


class TestTokenizerAndCompilerEdgeCases:
    def test_quoted_operators_stay_literal_terms(self):
        tokens = _tokenize_search_query('"AND" NOT "OR"')
        assert tokens == [("TERM", "AND"), ("OP", "NOT"), ("TERM", "OR")]

    def test_lowercase_words_are_not_operators(self):
        tokens = _tokenize_search_query("file not found and or")
        assert tokens == [
            ("TERM", "file"),
            ("TERM", "not"),
            ("TERM", "found"),
            ("TERM", "and"),
            ("TERM", "or"),
        ]

    def test_trailing_wildcard_stripped_on_unquoted_terms_only(self):
        tokens = _tokenize_search_query('dep* "keep*"')
        assert tokens == [("TERM", "dep"), ("TERM", "keep*")]

    def test_pure_negation_drops_unsafe_full_scan(self):
        predicate, params, snippet = _compile_like_boolean_query("NOT alpha")
        assert predicate == ""
        assert params == []
        assert snippet is None

    def test_mixed_or_drops_pure_negative_branch(self):
        predicate, params, snippet = _compile_like_boolean_query("alpha OR NOT beta")
        assert snippet == "alpha"
        assert "NOT" not in predicate
        assert params == ["%alpha%"] * 3


class TestFts5LikePrecedenceParity:
    def test_implicit_and_binds_tighter_than_not_vs_explicit_and(self, tmp_path):
        """A NOT B C == A AND NOT (B AND C), while A NOT B AND C == (A AND NOT B) AND C."""
        with open_persistence(profile_scope(home=tmp_path)) as db:
            seed_session(db, "s1", "cli", model="m1")
            ids = seed_messages(
                db,
                "s1",
                {"role": "tool", "content": "alpha beta gamma", "tool_name": "sh"},
                {"role": "tool", "content": "alpha beta", "tool_name": "sh"},
                {"role": "tool", "content": "alpha gamma", "tool_name": "sh"},
                {"role": "tool", "content": "alpha", "tool_name": "sh"},
                {"role": "tool", "content": "beta gamma", "tool_name": "sh"},
            )
            # A NOT B C: excludes ONLY rows having BOTH beta AND gamma (ids[0]).
            hits_implicit = {
                hit.message_id
                for hit in db.search.search_messages("alpha NOT beta gamma", role_filter=["tool"])
            }
            assert hits_implicit == {ids[1], ids[2], ids[3]}

            # A NOT B AND C: requires alpha AND (NOT beta) AND gamma -> ONLY ids[2].
            hits_explicit = {
                hit.message_id
                for hit in db.search.search_messages("alpha NOT beta AND gamma", role_filter=["tool"])
            }
            assert hits_explicit == {ids[2]}

            # A AND NOT B: explicit AND before NOT behaves like A NOT B.
            hits_and_not = {
                hit.message_id
                for hit in db.search.search_messages("alpha AND NOT beta", role_filter=["tool"])
            }
            assert hits_and_not == {ids[2], ids[3]}

    def test_not_handles_null_tool_columns_safely(self, tmp_path):
        """COALESCE guards NOT (...) when tool_name and tool_calls are NULL."""
        with open_persistence(profile_scope(home=tmp_path)) as db:
            seed_session(db, "s1", "cli", model="m1")
            user_keep, user_drop = seed_messages(
                db,
                "s1",
                {"role": "user", "content": "alpha only"},
                {"role": "user", "content": "alpha beta"},
            )
            hits = {
                hit.message_id
                for hit in db.search.search_messages("alpha NOT beta", role_filter=["tool", "user"])
            }
            assert hits == {user_keep}
            assert user_drop not in hits

    @pytest.mark.parametrize(
        "query",
        [
            "alpha NOT beta gamma",
            "alpha NOT beta AND gamma",
            "alpha beta NOT gamma",
            "alpha OR beta NOT gamma",
            "alpha NOT beta OR gamma",
            "alpha NOT beta gamma OR delta",
            "alpha OR beta NOT gamma delta",
            "alpha NOT beta NOT gamma",
            "alpha AND beta OR gamma NOT delta",
            "alpha NOT beta AND gamma OR delta",
        ],
    )
    def test_exhaustive_fts5_vs_like_parity_over_all_16_truth_assignments(self, tmp_path, query):
        """Compare live FTS5 results against tool-role LIKE fallback on all 16 subsets of {alpha, beta, gamma, delta}."""
        vocab = ("alpha", "beta", "gamma", "delta")
        with open_persistence(profile_scope(home=tmp_path)) as db:
            seed_session(db, "s1", "cli", model="m1")
            fts_by_mask: dict[int, int] = {}
            like_by_mask: dict[int, int] = {}
            for mask in range(1, 16):
                words = [vocab[i] for i in range(4) if mask & (1 << i)]
                body = " ".join(words)
                user_id, tool_id = seed_messages(
                    db,
                    "s1",
                    {"role": "user", "content": body},
                    {"role": "tool", "content": body, "tool_name": "probe"},
                )
                fts_by_mask[user_id] = mask
                like_by_mask[tool_id] = mask

            fts_masks = {
                fts_by_mask[hit.message_id]
                for hit in db.search.search_messages(query, role_filter=["user"], limit=50)
            }
            like_masks = {
                like_by_mask[hit.message_id]
                for hit in db.search.search_messages(query, role_filter=["tool"], limit=50)
            }
            assert like_masks == fts_masks, (
                f"Precedence mismatch for {query!r}: LIKE={sorted(like_masks)} vs FTS5={sorted(fts_masks)}"
            )

    def test_two_and_three_term_operator_combinations_match_fts5(self, tmp_path):
        """Exhaustively compare all 2- and 3-term combinations of {space, AND, OR, NOT}."""
        vocab = ("alpha", "beta", "gamma")
        ops = (" ", " AND ", " OR ", " NOT ")
        queries = [f"{vocab[0]}{op}{vocab[1]}" for op in ops] + [
            f"{vocab[0]}{op1}{vocab[1]}{op2}{vocab[2]}"
            for op1, op2 in itertools.product(ops, repeat=2)
        ]
        with open_persistence(profile_scope(home=tmp_path)) as db:
            seed_session(db, "s1", "cli", model="m1")
            fts_by_mask: dict[int, int] = {}
            like_by_mask: dict[int, int] = {}
            for mask in range(1, 8):
                body = " ".join(vocab[i] for i in range(3) if mask & (1 << i))
                user_id, tool_id = seed_messages(
                    db,
                    "s1",
                    {"role": "user", "content": body},
                    {"role": "tool", "content": body, "tool_name": "probe"},
                )
                fts_by_mask[user_id] = mask
                like_by_mask[tool_id] = mask

            for query in queries:
                fts_masks = {
                    fts_by_mask[hit.message_id]
                    for hit in db.search.search_messages(query, role_filter=["user"], limit=50)
                }
                like_masks = {
                    like_by_mask[hit.message_id]
                    for hit in db.search.search_messages(query, role_filter=["tool"], limit=50)
                }
                assert like_masks == fts_masks, (
                    f"Mismatch for {query!r}: LIKE={sorted(like_masks)} vs FTS5={sorted(fts_masks)}"
                )
