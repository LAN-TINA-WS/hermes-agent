"""Tests for gateway/profile_routing.py — profile-based routing."""

import pytest
from gateway.profile_routing import (
    ProfileRoute,
    parse_profile_routes,
    match_profile_route,
)


class TestProfileRoute:
    def test_specificity_thread(self):
        r = ProfileRoute(name="t", platform="discord", profile="p",
                         guild_id="g", chat_id="c", thread_id="t")
        assert r.specificity == 14  # 2 + 4 + 8


    def test_frozen(self):
        r = ProfileRoute(name="x", platform="discord", profile="p")
        with pytest.raises(AttributeError):
            r.name = "y"


class TestProfileRouteMatching:
    def test_exact_thread_match(self):
        r = ProfileRoute(name="t", platform="discord", profile="trader",
                         guild_id="111", chat_id="222", thread_id="333")
        assert r.matches("discord", guild_id="111", chat_id="222", thread_id="333")
        assert not r.matches("discord", guild_id="111", chat_id="222", thread_id="444")


    def test_guild_and_chat_are_conjunctive(self):
        # A route declaring BOTH guild_id and chat_id requires both to match.
        # Regression guard: previously chat_id was checked first and returned
        # True before guild_id was ever consulted.
        r = ProfileRoute(name="gc", platform="discord", profile="scoped",
                         guild_id="111", chat_id="222")
        # Both match (direct channel) -> match
        assert r.matches("discord", guild_id="111", chat_id="222")
        # Both match via parent (thread inside the channel) -> match
        assert r.matches("discord", guild_id="111", chat_id="333", parent_chat_id="222")
        # chat matches but guild differs -> NO match (the bug this guards)
        assert not r.matches("discord", guild_id="999", chat_id="222")
        # guild matches but chat differs -> NO match
        assert not r.matches("discord", guild_id="111", chat_id="333")


class TestParseProfileRoutes:
    def test_empty(self):
        assert parse_profile_routes(None) == []
        assert parse_profile_routes([]) == []


class TestMatchProfileRoute:


    def test_no_match_returns_none(self):
        routes = [
            ProfileRoute(name="r", platform="telegram", profile="p"),
        ]
        assert match_profile_route(routes, "discord") is None


class TestSessionKeyIntegration:
    def test_default_profile_key(self):
        from gateway.session import build_session_key, SessionSource, Platform
        src = SessionSource(platform=Platform.DISCORD, chat_id="123",
                            chat_type="channel", user_id="456")
        key = build_session_key(src)
        assert key.startswith("agent:main:")


class TestParentChatIdMatching:
    """Thread messages carry thread_id as chat_id; parent_chat_id is the channel."""

    def test_channel_route_matches_via_parent_chat_id(self):
        r = ProfileRoute(name="ch", platform="discord", profile="trader",
                         chat_id="222")
        assert r.matches("discord", chat_id="333", parent_chat_id="222")


    def test_match_profile_route_with_parent_chat_id(self):
        routes = [
            ProfileRoute(name="ch", platform="discord", profile="trader",
                         chat_id="222"),
        ]
        m = match_profile_route(routes, "discord", chat_id="333", parent_chat_id="222")
        assert m is not None
        assert m.profile == "trader"


class TestForumPostMatching:
    """Test that forum posts match via parent_chat_id (direct parent)."""


    def test_forum_post_comment_matches_channel_not_thread_id(self):
        """Verify that thread_id matching is distinct from parent_chat_id matching."""
        routes = [
            ProfileRoute(name="forum", platform="discord", profile="forum_profile",
                         chat_id="forum_channel_123"),
            ProfileRoute(name="post", platform="discord", profile="post_profile",
                         thread_id="post_thread_456"),
        ]
        # A comment on the forum post should match the forum channel route, not the thread route
        m = match_profile_route(routes, "discord", chat_id="post_thread_456", 
                                 parent_chat_id="forum_channel_123")
        assert m is not None
        assert m.profile == "forum_profile"


class TestNumericAndInvalidRouteIds:
    """H-12: bare YAML integer IDs must normalize to str; booleans must be rejected."""

    def test_bare_yaml_integer_ids_normalize_and_match_inbound_strings(self):
        import yaml

        raw_cfg = yaml.safe_load(
            """
            profile_routes:
              - name: bare-int-channel
                platform: telegram
                chat_id: 1234567890
                profile: tg-bare
              - name: negative-supergroup
                platform: telegram
                chat_id: -1001234567890
                profile: tg-group
              - name: discord-numeric-thread
                platform: discord
                guild_id: 111222333
                chat_id: 444555666
                thread_id: 777888999
                profile: disc-thread
            """
        )
        routes = parse_profile_routes(raw_cfg["profile_routes"])
        assert len(routes) == 3

        by_name = {r.name: r for r in routes}
        assert by_name["bare-int-channel"].chat_id == "1234567890"
        assert isinstance(by_name["bare-int-channel"].chat_id, str)
        assert by_name["negative-supergroup"].chat_id == "-1001234567890"
        assert by_name["discord-numeric-thread"].guild_id == "111222333"
        assert by_name["discord-numeric-thread"].chat_id == "444555666"
        assert by_name["discord-numeric-thread"].thread_id == "777888999"
        assert by_name["discord-numeric-thread"].specificity == 14

        matched = match_profile_route(routes, "telegram", chat_id="1234567890")
        assert matched is not None
        assert matched.profile == "tg-bare"

        matched_group = match_profile_route(routes, "telegram", chat_id="-1001234567890")
        assert matched_group is not None
        assert matched_group.profile == "tg-group"

        matched_thread = match_profile_route(
            routes,
            "discord",
            guild_id="111222333",
            chat_id="444555666",
            thread_id="777888999",
        )
        assert matched_thread is not None
        assert matched_thread.profile == "disc-thread"

    def test_zero_int_chat_id_normalizes_to_string_zero(self):
        routes = parse_profile_routes([
            {"name": "zero", "platform": "telegram", "chat_id": 0, "profile": "p-zero"},
        ])
        assert len(routes) == 1
        assert routes[0].chat_id == "0"
        assert routes[0].specificity == 4
        assert match_profile_route(routes, "telegram", chat_id="0") is not None

    def test_boolean_and_unsupported_route_ids_are_rejected(self):
        routes = parse_profile_routes([
            {"name": "bool-true", "platform": "telegram", "chat_id": True, "profile": "bad-1"},
            {"name": "bool-false", "platform": "telegram", "chat_id": False, "profile": "bad-2"},
            {"name": "bool-guild", "platform": "discord", "guild_id": True, "profile": "bad-3"},
            {"name": "bool-thread", "platform": "discord", "thread_id": False, "profile": "bad-4"},
            {"name": "float-chat", "platform": "telegram", "chat_id": 123.45, "profile": "bad-5"},
            {"name": "list-chat", "platform": "telegram", "chat_id": ["123"], "profile": "bad-6"},
            {"name": "valid", "platform": "telegram", "chat_id": 1234567890, "profile": "good"},
        ])
        assert [r.name for r in routes] == ["valid"]

        with pytest.raises(ValueError, match="boolean"):
            ProfileRoute(name="b", platform="telegram", profile="p", chat_id=True)  # type: ignore[arg-type]

        with pytest.raises(ValueError, match="boolean"):
            ProfileRoute(name="b", platform="discord", profile="p", guild_id=False)  # type: ignore[arg-type]

        # Inbound bool must never match a string route ID like "1" or "True"
        r = ProfileRoute(name="one", platform="telegram", profile="p", chat_id="1")
        assert not r.matches("telegram", chat_id=True)  # type: ignore[arg-type]

    def test_gateway_config_and_runner_match_bare_int_yaml_chat_id(self):
        import yaml
        from types import SimpleNamespace
        from gateway.config import GatewayConfig, Platform
        from gateway.run import GatewayRunner
        from gateway.session import SessionSource

        raw = yaml.safe_load(
            """
            multiplex_profiles: true
            profile_routes:
              - name: bare-int
                platform: telegram
                chat_id: 1234567890
                profile: routed-profile
            """
        )
        cfg = GatewayConfig.from_dict(raw)
        fake_runner = SimpleNamespace(config=cfg)
        source = SessionSource(platform=Platform.TELEGRAM, chat_id="1234567890")
        resolved = GatewayRunner._profile_name_for_source(fake_runner, source)
        assert resolved == "routed-profile"
