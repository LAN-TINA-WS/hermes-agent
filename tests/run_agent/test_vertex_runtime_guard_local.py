"""Vertex 不跨模型回退及凭据刷新回归。使用真实函数体隔离外部依赖。"""
import ast
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
import pytest

ROOT = Path(__file__).resolve().parents[2]

def load_function(path, name, namespace):
    tree = ast.parse((ROOT / path).read_text(encoding='utf-8'))
    node = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == name)
    node.decorator_list = []
    exec(compile(ast.fix_missing_locations(ast.Module(body=[node], type_ignores=[])), str(path), 'exec'), namespace)
    return namespace[name]

@pytest.mark.parametrize('provider', ['vertex', 'custom:vertex'])
def test_vertex_429_never_enters_fallback(provider):
    fn = load_function('agent/chat_completion_helpers.py', 'try_activate_fallback', {'FailoverReason': SimpleNamespace()})
    agent = SimpleNamespace(provider=provider, model='google/gemini-4-argon')
    assert fn(agent, reason='429') is False
    assert agent.model == 'google/gemini-4-argon'


def test_auto_model_fallback_disabled_blocks_non_vertex_fallback():
    fn = load_function('agent/chat_completion_helpers.py', 'try_activate_fallback', {'FailoverReason': SimpleNamespace()})
    agent = SimpleNamespace(
        provider='gemini',
        model='gemini-4-hydrogen',
        _auto_model_fallback=False,
        _fallback_chain=[{'provider': 'deepseek', 'model': 'deepseek-flash'}],
        _fallback_index=0,
    )
    assert fn(agent, reason=None) is False
    assert agent.provider == 'gemini'
    assert agent.model == 'gemini-4-hydrogen'

@pytest.mark.parametrize('provider', ['vertex', 'custom:vertex'])
def test_request_stops_before_client_creation_on_refresh_failure(provider):
    fn = load_function('run_agent.py', '_create_request_openai_client', {'Optional': __import__('typing').Optional, 'Any': object})
    agent = SimpleNamespace(provider=provider, api_mode='chat_completions',
        _try_refresh_vertex_client_credentials=Mock(return_value=False),
        _ensure_primary_openai_client=Mock())
    with pytest.raises(RuntimeError, match='Vertex'):
        fn(agent, reason='test')
    agent._ensure_primary_openai_client.assert_not_called()

def test_unchanged_token_does_not_rebuild_client(monkeypatch):
    import agent.vertex_adapter as adapter
    monkeypatch.setattr(adapter, 'get_vertex_config', lambda: ('fresh', 'https://example.invalid/v1'))
    fn = load_function('run_agent.py', '_try_refresh_vertex_client_credentials', {})
    agent = SimpleNamespace(provider='custom:vertex', api_mode='chat_completions',
        api_key='fresh', base_url='https://example.invalid/v1', _replace_primary_openai_client=Mock())
    assert fn(agent) is True
    agent._replace_primary_openai_client.assert_not_called()

def test_rotated_token_updates_client(monkeypatch):
    import agent.vertex_adapter as adapter
    monkeypatch.setattr(adapter, 'get_vertex_config', lambda: ('fresh', 'https://example.invalid/v1'))
    fn = load_function('run_agent.py', '_try_refresh_vertex_client_credentials', {'logger': Mock()})
    agent = SimpleNamespace(provider='vertex', api_mode='chat_completions',
        api_key='expired', base_url='https://example.invalid/v1', _client_kwargs={},
        _replace_primary_openai_client=Mock(return_value=True))
    assert fn(agent) is True
    assert agent._client_kwargs['api_key'] == 'fresh'
    agent._replace_primary_openai_client.assert_called_once()


def test_vertex_credential_refresh_does_not_hijack_region_while_throttled(monkeypatch):
    import agent.vertex_adapter as adapter

    adapter.clear_vertex_region_throttles()
    try:
        eu_base = 'https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/lan-tian/locations/eu/publishers/google'
        adapter.mark_vertex_region_throttled('eu', 'google/gemini-4-hydrogen', cooldown_sec=90.0)
        adapter.mark_vertex_region_throttled('us', 'google/gemini-4-hydrogen', cooldown_sec=90.0)
        monkeypatch.setattr(adapter, 'get_vertex_config', lambda **_: ('fresh-tok', eu_base))
        fn = load_function('run_agent.py', '_try_refresh_vertex_client_credentials', {'logger': Mock()})
        agent = SimpleNamespace(
            provider='vertex',
            model='google/gemini-4-hydrogen',
            api_mode='chat_completions',
            api_key='old-tok',
            base_url=eu_base,
            _client_kwargs={'api_key': 'old-tok', 'base_url': eu_base},
            _replace_primary_openai_client=Mock(return_value=True),
        )
        assert fn(agent) is True
        assert agent.base_url == eu_base
        assert agent._client_kwargs['base_url'] == eu_base
        assert agent.api_key == 'fresh-tok'
        agent._replace_primary_openai_client.assert_called_once()
    finally:
        adapter.clear_vertex_region_throttles()
