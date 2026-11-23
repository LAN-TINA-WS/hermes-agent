"""Vertex thought 官方协议分流回归；不访问真实账号。"""
import ast
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from agent.vertex_thinking import VertexThoughtSplitter, google_thought, is_vertex_route, split_vertex_message


def consume(chunks):
    parser = VertexThoughtSplitter()
    body, thoughts = [], []
    for chunk in chunks:
        text, reasoning = parser.feed(chunk)
        body.append(text)
        thoughts.append(reasoning)
    text, reasoning = parser.flush()
    return ''.join(body) + text, ''.join(thoughts) + reasoning


@pytest.mark.parametrize('boundary', range(len('<think>公开摘要</think>中文答案') + 1))
def test_every_boundary(boundary):
    s = '<think>公开摘要</think>中文答案'
    assert consume([s[:boundary], s[boundary:]]) == ('中文答案', '公开摘要')


def test_character_chunks():
    assert consume(list('<think>公开摘要</think>中文答案')) == ('中文答案', '公开摘要')


def test_structured_untagged():
    p = VertexThoughtSplitter()
    assert p.feed('公开摘要一', True) == ('', '公开摘要一')
    assert p.feed('公开摘要二', True) == ('', '公开摘要二')
    assert p.feed('中文答案', False) == ('中文答案', '')


def test_close_and_answer_in_thought_chunk():
    p = VertexThoughtSplitter()
    assert p.feed('<think>公开摘要</think>中文答案', True) == ('中文答案', '公开摘要')


def test_no_thought_and_literal_example():
    body = '正文引用 <think>示例</think> 和 ]'
    assert consume([body]) == (body, '')
    assert consume(['普通回答']) == ('普通回答', '')


def test_unterminated_and_reset():
    assert consume(['<think>公开摘要']) == ('', '公开摘要')
    assert consume(['新响应正文']) == ('新响应正文', '')


def test_metadata_and_routes():
    assert google_thought(SimpleNamespace(extra_content={'google': {'thought': True}})) is True
    assert google_thought(SimpleNamespace(extra_content={'google': {'thought_signature': 'opaque'}})) is None
    assert is_vertex_route('custom:vertex')
    assert is_vertex_route('', 'https://us-central1-aiplatform.googleapis.com/v1/')
    assert not is_vertex_route('custom', 'https://not-google.example/v1')


def test_non_stream_same_rules():
    assert split_vertex_message(SimpleNamespace(content='<think>公开摘要</think>中文答案')) == ('中文答案', '公开摘要')


def test_profile_requests_official_marker():
    from providers import get_provider_profile
    profile = get_provider_profile('vertex')
    extra = profile.build_extra_body(model='google/gemini-4-argon', reasoning_config={'enabled': True, 'effort': 'max'})
    assert extra['extra_body']['google']['thought_tag_marker'] == 'think'
    extra = profile.build_extra_body(model='google/gemini-4-argon', reasoning_config={'enabled': False})
    assert 'thought_tag_marker' not in extra['extra_body']['google']


def test_stream_split_happens_before_tools_bypass():
    source = Path(__file__).resolve().parents[2] / 'agent/chat_completion_helpers.py'
    tree = ast.parse(source.read_text(encoding='utf-8'))
    # 执行真实 stream 循环中从 Vertex 分流到正文工具分支的节点。
    loop = next(n for n in ast.walk(tree) if isinstance(n, ast.For) and ast.unparse(n.target) == 'chunk' and ast.unparse(n.iter) == 'stream')
    start = next(i for i,n in enumerate(loop.body) if isinstance(n,ast.If) and 'vertex_splitter is not None' in ast.unparse(n.test))
    end = next(i for i in range(start,len(loop.body)) if isinstance(loop.body[i],ast.If) and ast.unparse(loop.body[i].test) == 'delta and delta.content')
    code = compile(ast.fix_missing_locations(ast.Module(body=loop.body[start:end+1], type_ignores=[])), str(source), 'exec')
    reason, body = [], []
    a = SimpleNamespace(_fire_reasoning_delta=reason.append, _fire_stream_delta=body.append, stream_delta_callback=body.append, _record_streamed_assistant_text=lambda _: None)
    scope = dict(vertex_splitter=VertexThoughtSplitter(), google_thought=google_thought, reasoning_parts=[], content_parts=[], tool_calls_acc={0: {}}, _fire_first_delta=lambda: None, agent=a, deltas_were_sent={})
    for text, flag in [('<think>公开摘要',True), ('</think>中文答案',None)]:
        scope['delta'] = SimpleNamespace(content=text, reasoning_content=None, reasoning=None, extra_content={'google':{'thought':flag}})
        exec(code, scope)
    assert ''.join(reason) == '公开摘要'
    assert ''.join(body) == '中文答案'
    assert ''.join(scope['content_parts']) == '中文答案'
    assert ''.join(scope['reasoning_parts']) == '公开摘要'


def test_normalized_complete_response_preserves_both_channels():
    from agent.transports.chat_completions import ChatCompletionsTransport
    msg = SimpleNamespace(content='<think>公开摘要</think>中文答案', tool_calls=None)
    response = SimpleNamespace(model='google/gemini-4-argon', choices=[SimpleNamespace(message=msg, finish_reason='stop')], usage=None)
    normalized = ChatCompletionsTransport().normalize_response(response)
    assert normalized.content == '中文答案'
    assert normalized.reasoning_content == '公开摘要'


def test_real_stream_loop_and_tool_interim():
    from unittest.mock import MagicMock, patch
    from run_agent import AIAgent
    from tests.run_agent.test_streaming import _make_stream_chunk, _make_tool_call_delta
    chunks = [
        _make_stream_chunk(tool_calls=[_make_tool_call_delta(index=0, tc_id='test', name='test_tool', arguments='{}')]),
        _make_stream_chunk(content='<thi'),
        _make_stream_chunk(content='nk>公开摘要'),
        _make_stream_chunk(content='</th'),
        _make_stream_chunk(content='ink>中文答案', finish_reason='tool_calls', model='google/gemini-4-argon'),
    ]
    with patch('run_agent.AIAgent._create_request_openai_client') as create, patch('run_agent.AIAgent._close_request_openai_client'):
        client = MagicMock()
        client.chat.completions.create.return_value = iter(chunks)
        create.return_value = client
        agent = AIAgent(api_key='test-key', base_url='https://openrouter.ai/api/v1', model='test/model', quiet_mode=True, skip_context_files=True, skip_memory=True)
        agent.provider = 'vertex'
        agent.model = 'google/gemini-4-argon'
        agent.api_mode = 'chat_completions'
        agent._interrupt_requested = False
        body, thoughts = [], []
        agent.stream_delta_callback = body.append
        agent.reasoning_callback = thoughts.append
        response = agent._interruptible_streaming_api_call({})
        assert response.choices[0].message.content == '中文答案'
        assert response.choices[0].message.reasoning_content == '公开摘要'
        assert ''.join(thoughts) == '公开摘要'
        assert ''.join(body) == '中文答案'
        normalized = agent._get_transport().normalize_response(response)
        stored = agent._build_assistant_message(normalized, 'tool_calls')
        assert stored['content'] == '中文答案'
        assert stored['reasoning_content'] == '公开摘要'
        assert stored['reasoning'] == '公开摘要'


def test_stream_chunk_with_none_delta_does_not_crash():
    """Vertex 会发出 delta=None 的 chunk（usage/role 帧）。

    历史 bug：splitter 分支直接写 delta.content，导致整条流在投递前
    AttributeError 崩掉，表现为「Gemini 4 完全不可用」。
    """
    from unittest.mock import MagicMock, patch
    from run_agent import AIAgent
    from tests.run_agent.test_streaming import _make_stream_chunk

    chunks = [
        _make_stream_chunk(content='前半'),
        _make_stream_chunk(finish_reason=None),      # delta 为 None 的帧由下方替换
        _make_stream_chunk(content='后半', finish_reason='stop', model='google/gemini-4-argon'),
    ]
    # 手工把中间那帧的 delta 置为 None，模拟真实 chunk 形状
    chunks[1].choices[0].delta = None

    with patch('run_agent.AIAgent._create_request_openai_client') as create, \
         patch('run_agent.AIAgent._close_request_openai_client'):
        client = MagicMock()
        client.chat.completions.create.return_value = iter(chunks)
        create.return_value = client
        agent = AIAgent(api_key='test-key', base_url='https://openrouter.ai/api/v1',
                        model='test/model', quiet_mode=True,
                        skip_context_files=True, skip_memory=True)
        agent.provider = 'vertex'
        agent.model = 'google/gemini-4-argon'
        agent.api_mode = 'chat_completions'
        agent._interrupt_requested = False
        body, thoughts = [], []
        agent.stream_delta_callback = body.append
        agent.reasoning_callback = thoughts.append

        response = agent._interruptible_streaming_api_call({})   # 不应抛异常

    assert response.choices[0].message.content == '前半后半'
    assert ''.join(body) == '前半后半'
