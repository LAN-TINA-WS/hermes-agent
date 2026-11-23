"""Vertex 原生协议行为回归。"""
import base64
import json
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import Mock

import httpx
import pytest

from agent.gemini_native_adapter import GeminiNativeClient, is_native_gemini_base_url, build_gemini_request, translate_gemini_response
from agent.vertex_adapter import build_vertex_base_url, vertex_base_url_for_model

BASE='https://aiplatform.googleapis.com/v1beta1/projects/test-project/locations/global/publishers/google'


def test_route_native_and_model_garden_roundtrip():
    assert build_vertex_base_url('test-project')==BASE
    compat=BASE.replace('/publishers/google','/endpoints/openapi')
    assert vertex_base_url_for_model(compat,'google/gemini-4-argon')==BASE
    assert vertex_base_url_for_model(BASE,'meta/llama')==compat
    assert is_native_gemini_base_url(BASE)
    assert not is_native_gemini_base_url(compat)
    assert not is_native_gemini_base_url(BASE.replace('aiplatform.googleapis.com','aiplatform.googleapis.com.evil.example'))


def test_bearer_native_video_and_structured_reasoning():
    requests=[]
    def handler(req):
        requests.append(req)
        return httpx.Response(200,json={'candidates':[{'content':{'parts':[{'thought':True,'text':'公开思考摘要'},{'text':'正文'}]},'finishReason':'STOP'}], 'usageMetadata':{'promptTokenCount':20,'candidatesTokenCount':2,'thoughtsTokenCount':4,'totalTokenCount':26}})
    with GeminiNativeClient(api_key='test-oauth-token',base_url=BASE,http_client=httpx.Client(transport=httpx.MockTransport(handler))) as c:
        response=c.chat.completions.create(model='google/gemini-4-argon',messages=[{'role':'user','content':'hello'}],max_tokens=128)
    req=requests[0]
    assert req.url.path.endswith('/publishers/google/models/gemini-4-argon:generateContent')
    assert req.headers['authorization']=='Bearer test-oauth-token'
    assert 'x-goog-api-key' not in req.headers
    assert 'contents' in json.loads(req.content) and 'messages' not in json.loads(req.content)
    assert response.choices[0].message.reasoning_content=='公开思考摘要'
    assert response.choices[0].message.content=='正文'
    assert response.usage.completion_tokens==6
    assert response.usage.completion_tokens_details.reasoning_tokens==4


def test_tool_video_not_dropped_and_signature_preserved():
    data=base64.b64encode(b'fake video bytes').decode()
    messages=[{'role':'user','content':'看附件'}, {'role':'assistant','tool_calls':[{'id':'c1','function':{'name':'video_attach','arguments':'{}'},'extra_content':{'google':{'thought_signature':'opaque-signature'}}}]}, {'role':'tool','tool_call_id':'c1','name':'video_attach','content':[{'type':'text','text':'已附视频'},{'type':'image_url','image_url':{'url':'data:video/mp4;base64,'+data}}]}]
    wire=build_gemini_request(messages=messages,max_tokens=1024,model='google/gemini-4-argon',temperature=0.8,top_p=0.9)
    parts=[p for c in wire['contents'] for p in c['parts']]
    call=next(p for p in parts if 'functionCall' in p)
    result=next(p['functionResponse'] for p in parts if 'functionResponse' in p)
    assert call['thoughtSignature']=='opaque-signature'
    assert result['name']=='video_attach'
    assert 'parts' not in result
    # 媒体必须另起 user Content，不能与 functionResponse 同 Content。
    video_parts=[p for c in wire['contents'] for p in c['parts'] if 'inlineData' in p]
    assert video_parts[0]['inlineData']=={'mimeType':'video/mp4','data':data}
    for c in wire['contents']:
        if any('functionResponse' in p for p in c['parts']):
            assert not any('inlineData' in p for p in c['parts'])
        if any('inlineData' in p for p in c['parts']):
            assert not any('functionResponse' in p for p in c['parts'])
    assert 'temperature' not in wire['generationConfig'] and 'topP' not in wire['generationConfig']


def test_ai_studio_key_auth_unchanged():
    with GeminiNativeClient(api_key='test-ai-studio-key') as client:
        assert client._headers()['x-goog-api-key']=='test-ai-studio-key'
        assert 'Authorization' not in client._headers()


def test_profile_thinking_native_and_compat():
    from providers import get_provider_profile
    p=get_provider_profile('vertex')
    config={'enabled':True,'effort':'high'}
    native=p.build_extra_body(model='google/gemini-4-argon',base_url=BASE,reasoning_config=config)
    assert 'thinking_config' in native
    assert 'extra_body' not in native
    old=p.build_extra_body(model='google/gemini-4-argon',base_url=BASE.replace('/publishers/google','/endpoints/openapi'),reasoning_config=config)
    assert old['extra_body']['google']['thought_tag_marker']=='think'


def test_full_stream_tool_executor_replay_preserves_video_and_signature(tmp_path, monkeypatch):
    from run_agent import AIAgent
    from tools.video_attach_tool import VIDEO_ATTACH_SCHEMA
    from agent.vertex_adapter import vertex_base_url_for_model
    video=tmp_path/'sample.mp4'
    video.write_bytes(b'not-a-decoded-video-unit-fixture')
    calls=[]
    def handler(request):
        payload=json.loads(request.content)
        calls.append(payload)
        assert request.headers['authorization']=='Bearer unit-token'
        assert request.url.path.endswith(':streamGenerateContent')
        if len(calls)==1:
            event={'candidates':[{'content':{'parts':[{'functionCall':{'name':'video_attach','args':{'video_path':str(video),'note':'说明视频'}},'thoughtSignature':'server-signature'}]},'finishReason':'STOP'}]}
        else:
            parts=[p for c in payload['contents'] for p in c['parts']]
            assert next(p for p in parts if 'functionCall' in p)['thoughtSignature']=='server-signature'
            result=next(p['functionResponse'] for p in parts if 'functionResponse' in p)
            media=next(p['inlineData'] for p in parts if 'inlineData' in p)
            assert media['mimeType']=='video/mp4'
            assert base64.b64decode(media['data'])==video.read_bytes()
            event={'candidates':[{'content':{'parts':[{'thought':True,'text':'摘要'},{'text':'识别完成'}]},'finishReason':'STOP'}], 'usageMetadata':{'promptTokenCount':10,'candidatesTokenCount':4,'thoughtsTokenCount':2,'totalTokenCount':16}}
        return httpx.Response(200,headers={'content-type':'text/event-stream'},text='data: '+json.dumps(event)+'\n\n')
    # refresh依然走正式函数，仅把外部token mint替成确定的测试令牌。
    monkeypatch.setattr('agent.vertex_adapter.get_vertex_config',lambda:('unit-token',BASE))
    # 测试HERMES_HOME按真实配置显式声明视觉能力，不依赖外部models.dev探测。
    import yaml
    home=Path(__import__('os').environ['HERMES_HOME'])
    config=home/'config.yaml'
    config.write_text(yaml.safe_dump({'providers':{'vertex':{'models':{'google/gemini-4-argon':{'supports_vision':True}}}}}),encoding='utf-8')
    a=AIAgent(api_key='unit-token',base_url=BASE,provider='vertex',model='google/gemini-4-argon',quiet_mode=True,skip_context_files=True,skip_memory=True,session_db=None,checkpoints_enabled=False,enabled_toolsets=['video'])
    a._client_kwargs['http_client']=httpx.Client(transport=httpx.MockTransport(handler))
    a._interrupt_requested=False
    visible=[]; thoughts=[]
    a.stream_delta_callback=visible.append
    a.reasoning_callback=thoughts.append
    messages=[{'role':'user','content':'请调用video_attach观看附件'}]
    kwargs={'model':a.model,'messages':messages,'tools':[{'type':'function','function':VIDEO_ATTACH_SCHEMA}],'max_tokens':2048}
    response=a._interruptible_streaming_api_call(kwargs)
    message=a._get_transport().normalize_response(response)
    messages.append(a._build_assistant_message(message,'tool_calls'))
    a._execute_tool_calls(message,messages,effective_task_id='unit-native-media',api_call_count=1)
    assert any(isinstance(m.get('content'),list) for m in messages if m['role']=='tool')
    response=a._interruptible_streaming_api_call(kwargs)
    assert response.choices[0].message.content=='识别完成'
    assert ''.join(thoughts)=='摘要'
    assert ''.join(visible)=='识别完成'
    assert len(calls)==2


def test_naive_utc_expiry_does_not_thrash_and_resilient_refresh(monkeypatch):
    from datetime import datetime, timedelta, timezone
    import agent.vertex_adapter as va

    va._creds_cache.clear()
    monkeypatch.setattr(va, "is_multiplex_active", lambda: False)
    monkeypatch.setattr(va, "_resolve_credentials_path", lambda explicit: None)
    monkeypatch.setattr(va, "_resolve_project_override", lambda: "test-proj")

    class _FakeCreds:
        def __init__(self):
            self.token = "tok-1"
            self.expired = False
            # Naive UTC 55m in future (matches google-auth behavior)
            self.expiry = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(minutes=55)
            self.refresh_calls = 0

        def refresh(self, req):
            self.refresh_calls += 1
            if getattr(self, "fail_refresh", False):
                raise OSError("SSLEOFError simulated")
            self.token = f"tok-{self.refresh_calls + 1}"
            self.expiry = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(minutes=60)
            self.expired = False

    fake_creds = _FakeCreds()
    monkeypatch.setattr(va.google.auth, "default", lambda scopes=None: (fake_creds, "test-proj"))
    monkeypatch.setattr(va.time, "sleep", lambda *_: None)

    # 1. Verify _expiry_epoch treats naive datetime as UTC regardless of host TZ
    naive_now = datetime.now(timezone.utc).replace(tzinfo=None)
    assert abs(va._expiry_epoch(naive_now) - va.time.time()) < 5

    # 2. With 55m left, two calls reuse tok-1 with ZERO refreshes
    t1, p1 = va.get_vertex_credentials()
    t2, p2 = va.get_vertex_credentials()
    assert (t1, p1) == ("tok-1", "test-proj")
    assert (t2, p2) == ("tok-1", "test-proj")
    assert fake_creds.refresh_calls == 0

    # 3. Within <5m window (e.g. 4m left), refresh fails transiently -> still reuses tok-1
    fake_creds.expiry = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(minutes=4)
    fake_creds.fail_refresh = True
    t3, _ = va.get_vertex_credentials()
    assert t3 == "tok-1"
    assert fake_creds.refresh_calls == 3  # 1 initial + 2 retries

    # 4. Recovery succeeds when endpoint returns
    fake_creds.fail_refresh = False
    t4, _ = va.get_vertex_credentials()
    assert t4 == "tok-5"

    # 5. force_refresh=True forces refresh even with ~60m left
    t5, _ = va.get_vertex_credentials(force_refresh=True)
    assert t5 == "tok-6"
    va._creds_cache.clear()


def test_vertex_model_region_routing_and_429_failover():
    import agent.vertex_adapter as va

    va.clear_vertex_region_throttles()
    eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
    global_base = "https://aiplatform.googleapis.com/v1beta1/projects/p1/locations/global/publishers/google"

    # 3.1-pro-preview always resolves to global even when config is eu
    assert va.vertex_base_url_for_model(eu_base, "google/gemini-3.1-pro-preview") == global_base
    # carbon/hydrogen restrict to eu/us/global (continent-preserving fallback for asia-southeast1 -> global)
    assert va.resolve_vertex_regions_for_model("google/gemini-4-hydrogen", "asia-southeast1") == ["global", "eu", "us"]

    seen_urls = []
    def handler(req):
        seen_urls.append(str(req.url))
        if req.url.host == "aiplatform.googleapis.com":
            return httpx.Response(429, json={"error": {"code": 429, "message": "Resource exhausted", "status": "RESOURCE_EXHAUSTED"}})
        if req.url.path.endswith(":streamGenerateContent"):
            event = {"candidates": [{"content": {"parts": [{"text": "stream ok"}]}, "finishReason": "STOP"}]}
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text="data: " + json.dumps(event) + "\n\n")
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "sync ok"}]}, "finishReason": "STOP"}]})

    # Non-stream failover: global 429 -> eu 200
    with GeminiNativeClient(api_key="tok", base_url=global_base, http_client=httpx.Client(transport=httpx.MockTransport(handler))) as c:
        resp = c.chat.completions.create(model="google/gemini-4-hydrogen", messages=[{"role": "user", "content": "hi"}])
    assert resp.choices[0].message.content == "sync ok"
    assert "aiplatform.googleapis.com" in seen_urls[0]
    assert "aiplatform.eu.rep.googleapis.com" in seen_urls[1]

    # Reset throttles and test SSE stream failover: global 429 -> eu 200
    va.clear_vertex_region_throttles()
    seen_urls.clear()
    with GeminiNativeClient(api_key="tok", base_url=global_base, http_client=httpx.Client(transport=httpx.MockTransport(handler))) as c:
        chunks = list(c.chat.completions.create(model="google/gemini-4-carbon", messages=[{"role": "user", "content": "hi"}], stream=True))
    assert "".join(ch.choices[0].delta.content or "" for ch in chunks if ch.choices) == "stream ok"
    assert "aiplatform.googleapis.com" in seen_urls[0]
    assert "aiplatform.eu.rep.googleapis.com" in seen_urls[1]
    va.clear_vertex_region_throttles()


def test_iter_pool_sockets_discovers_gemini_native_http_client():
    from agent.agent_runtime_helpers import _iter_pool_sockets

    sentinel_sock = object()
    fake_conn = SimpleNamespace(_network_stream=SimpleNamespace(_sock=sentinel_sock))
    fake_pool = SimpleNamespace(_connections=[fake_conn])
    fake_http = SimpleNamespace(_transport=SimpleNamespace(_pool=fake_pool), _mounts={})
    c = GeminiNativeClient(api_key="tok", http_client=fake_http)
    assert list(_iter_pool_sockets(c)) == [sentinel_sock]


def test_gemini_4_neon_multi_region_routing():
    import agent.vertex_adapter as va

    va.clear_vertex_region_throttles()
    eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
    assert va.resolve_vertex_regions_for_model("google/gemini-4-neon", "asia-southeast1") == ["global", "eu", "us"]
    assert va.vertex_base_url_for_model(eu_base.replace("/publishers/google", "/endpoints/openapi"), "google/gemini-4-neon") == eu_base


def test_vertex_models_dev_capabilities_and_prefix_fallback(monkeypatch):
    import agent.models_dev as md

    fake_registry = {
        "google-vertex": {
            "models": {
                "gemini-4-neon": {
                    "name": "Gemini 4 Neon",
                    "tool_call": True,
                    "reasoning": True,
                    "modalities": {"input": ["text", "image", "video", "audio", "pdf"], "output": ["text"]},
                    "limit": {"context": 1048576, "output": 65536},
                },
                "gemini-4-argon": {
                    "name": "Gemini 4 Argon",
                    "tool_call": True,
                    "reasoning": True,
                    "modalities": {"input": ["text", "image", "video", "audio", "pdf"], "output": ["text"]},
                    "limit": {"context": 1048576, "output": 65536},
                },
            }
        }
    }
    monkeypatch.setattr(md, "fetch_models_dev", lambda *a, **kw: fake_registry)

    caps_neon = md.get_model_capabilities("vertex", "google/gemini-4-neon")
    assert caps_neon is not None
    assert caps_neon.supports_vision is True
    assert caps_neon.supports_reasoning is True
    assert caps_neon.supports_tools is True
    assert caps_neon.context_window == 1048576

    caps_argon = md.get_model_capabilities("custom:vertex", "google/gemini-4-argon")
    assert caps_argon is not None and caps_argon.supports_vision is True and caps_argon.context_window == 1048576

    assert md.lookup_models_dev_context("vertex", "google/gemini-4-neon") == 1048576
    info = md.get_model_info("vertex", "google/gemini-4-neon")
    assert info is not None
    assert info.supports_vision() is True
    assert info.supports_audio_input() is True
    assert "video" in info.input_modalities


def test_extract_multimodal_parts_supports_video_and_audio_shapes():
    from agent.gemini_native_adapter import _extract_multimodal_parts

    vid = base64.b64encode(b"video-bytes").decode("ascii")
    aud = base64.b64encode(b"audio-bytes").decode("ascii")
    mp3 = base64.b64encode(b"mp3-bytes").decode("ascii")

    parts = _extract_multimodal_parts([
        {"type": "text", "text": "inspect media"},
        {"type": "image_url", "image_url": {"url": f"data:video/mp4;base64,{vid}"}},
        {"type": "image_url", "image_url": {"url": f"data:audio/wav;base64,{aud}"}},
        {"type": "video_url", "video_url": {"url": f"data:video/mp4;base64,{vid}"}},
        {"type": "input_audio", "input_audio": {"data": mp3, "format": "mp3"}},
    ])
    assert parts[0] == {"text": "inspect media"}
    assert parts[1]["inlineData"] == {"mimeType": "video/mp4", "data": vid}
    assert parts[2]["inlineData"] == {"mimeType": "audio/wav", "data": aud}
    assert parts[3]["inlineData"] == {"mimeType": "video/mp4", "data": vid}
    assert parts[4]["inlineData"] == {"mimeType": "audio/mpeg", "data": mp3}


def test_parallel_tool_calls_with_media_group_all_function_responses_before_media():
    vid = base64.b64encode(b"video-bytes").decode("ascii")
    aud = base64.b64encode(b"audio-bytes").decode("ascii")

    # Case 1: [video_attach, read_file] in one turn
    msgs_1 = [
        {"role": "user", "content": "watch video and read file"},
        {"role": "assistant", "tool_calls": [
            {"id": "c1", "function": {"name": "video_attach", "arguments": "{}"}},
            {"id": "c2", "function": {"name": "read_file", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "c1", "name": "video_attach", "content": [
            {"type": "text", "text": "Video attached"},
            {"type": "image_url", "image_url": {"url": f"data:video/mp4;base64,{vid}"}},
        ]},
        {"role": "tool", "tool_call_id": "c2", "name": "read_file", "content": "file body"},
    ]
    wire_1 = build_gemini_request(messages=msgs_1, model="google/gemini-4-argon")["contents"]
    assert wire_1[1]["role"] == "model"
    assert [p["functionCall"]["name"] for p in wire_1[1]["parts"]] == ["video_attach", "read_file"]
    assert wire_1[2]["role"] == "user"
    assert [p["functionResponse"]["name"] for p in wire_1[2]["parts"]] == ["video_attach", "read_file"]
    assert wire_1[3]["role"] == "model"
    assert wire_1[4]["role"] == "user"
    assert wire_1[4]["parts"][0]["inlineData"] == {"mimeType": "video/mp4", "data": vid}

    # Case 2: [video_attach, audio_attach] in one turn
    msgs_2 = [
        {"role": "user", "content": "watch and listen"},
        {"role": "assistant", "tool_calls": [
            {"id": "p1", "function": {"name": "video_attach", "arguments": "{}"}},
            {"id": "p2", "function": {"name": "audio_attach", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "p1", "name": "video_attach", "content": [
            {"type": "text", "text": "Video attached"},
            {"type": "image_url", "image_url": {"url": f"data:video/mp4;base64,{vid}"}},
        ]},
        {"role": "tool", "tool_call_id": "p2", "name": "audio_attach", "content": [
            {"type": "text", "text": "Audio attached"},
            {"type": "image_url", "image_url": {"url": f"data:audio/wav;base64,{aud}"}},
        ]},
    ]
    wire_2 = build_gemini_request(messages=msgs_2, model="google/gemini-4-argon")["contents"]
    assert wire_2[2]["role"] == "user"
    assert [p["functionResponse"]["name"] for p in wire_2[2]["parts"]] == ["video_attach", "audio_attach"]
    assert wire_2[3]["role"] == "model"
    assert wire_2[4]["role"] == "user"
    assert [p["inlineData"]["mimeType"] for p in wire_2[4]["parts"]] == ["video/mp4", "audio/wav"]


def test_try_shrink_image_parts_ignores_video_and_audio_data_urls():
    from agent.conversation_compression import try_shrink_image_parts_in_messages

    # > 4 MB base64 payloads for video and audio inside image_url
    big_vid = f"data:video/mp4;base64,{'A' * (4 * 1024 * 1024 + 512)}"
    big_aud = f"data:audio/wav;base64,{'B' * (4 * 1024 * 1024 + 512)}"
    msgs = [
        {
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": big_vid}},
                {"type": "image_url", "image_url": {"url": big_aud}},
            ],
        }
    ]
    assert try_shrink_image_parts_in_messages(msgs) is False
    assert msgs[0]["content"][0]["image_url"]["url"] == big_vid
    assert msgs[0]["content"][1]["image_url"]["url"] == big_aud


def test_keepalive_http_client_uses_long_write_timeout_for_native_gemini():
    from run_agent import AIAgent

    c_vertex = AIAgent._build_keepalive_http_client(BASE)
    c_studio = AIAgent._build_keepalive_http_client("https://generativelanguage.googleapis.com/v1beta")
    c_openai = AIAgent._build_keepalive_http_client("https://api.openai.com/v1")
    try:
        assert c_vertex.timeout.write == 180.0
        assert c_studio.timeout.write == 180.0
        assert c_openai.timeout.write == 15.0
    finally:
        c_vertex.close()
        c_studio.close()
        c_openai.close()


def test_coerce_message_text_does_not_dump_video_or_audio_base64():
    from tui_gateway.server import _coerce_message_text

    vid = "data:video/mp4;base64,AAAA"
    aud = "data:audio/wav;base64,BBBB"
    img = "data:image/png;base64,CCCC"

    rendered_list = _coerce_message_text([
        {"type": "text", "text": "hello"},
        {"type": "image_url", "image_url": {"url": vid}},
        {"type": "image_url", "image_url": {"url": aud}},
        {"type": "image_url", "image_url": {"url": img}},
    ])
    assert "[video]" in rendered_list
    assert "[audio]" in rendered_list
    assert vid not in rendered_list
    assert aud not in rendered_list
    assert img in rendered_list

    assert _coerce_message_text({"type": "image_url", "image_url": {"url": vid}}) == "[video]"
    assert _coerce_message_text({"type": "image_url", "image_url": {"url": aud}}) == "[audio]"
    assert _coerce_message_text({"type": "image_url", "image_url": {"url": img}}) == img


@pytest.mark.parametrize(
    "model_name",
    [
        "google/gemini-4-argon",
        "google/gemini-4-carbon",
        "google/gemini-4-hydrogen",
        "google/gemini-4-neon",
    ],
)
def test_gemini4_thinking_config_emits_thinking_level(model_name):
    from agent.transports.chat_completions import _build_gemini_thinking_config
    from providers import get_provider_profile

    assert _build_gemini_thinking_config(model_name, {"enabled": True, "effort": "minimal"}) == {
        "includeThoughts": True,
        "thinkingLevel": "low",
    }
    assert _build_gemini_thinking_config(model_name, {"enabled": True, "effort": "low"}) == {
        "includeThoughts": True,
        "thinkingLevel": "low",
    }
    assert _build_gemini_thinking_config(model_name, {"enabled": True, "effort": "medium"}) == {
        "includeThoughts": True,
        "thinkingLevel": "medium",
    }
    assert _build_gemini_thinking_config(model_name, {"enabled": True, "effort": "high"}) == {
        "includeThoughts": True,
        "thinkingLevel": "high",
    }
    assert _build_gemini_thinking_config(model_name, {"enabled": True, "effort": "max"}) == {
        "includeThoughts": True,
        "thinkingLevel": "high",
    }
    assert _build_gemini_thinking_config(model_name, {"enabled": False}) == {
        "includeThoughts": False,
    }
    assert _build_gemini_thinking_config(model_name, {"enabled": True, "effort": "none"}) == {
        "includeThoughts": False,
    }

    profile = get_provider_profile("vertex")
    native_extra = profile.build_extra_body(
        model=model_name,
        base_url=BASE,
        reasoning_config={"enabled": True, "effort": "high"},
    )
    assert native_extra == {
        "thinking_config": {"includeThoughts": True, "thinkingLevel": "high"}
    }


def test_build_gemini_contents_sanitizes_replayed_leaked_thinking():
    uuid_sig = base64.b64encode(b"e24830a7-5cd6-42fe-998b-ee539e72b9c3").decode("ascii")
    messages = [
        {"role": "user", "content": "check seg1"},
        {
            "role": "assistant",
            "content": "[::-1]Thinking Process:\n\n1.  **Inspect seg1**:\n    *   Call execute_code now!",
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "execute_code", "arguments": "{}"},
                    "extra_content": {"google": {"thought_signature": uuid_sig}},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_1", "name": "execute_code", "content": '{"ok": true}'},
        {
            "role": "assistant",
            "content": (
                "[::-1]Thinking Process:\n\n"
                "1.  **Summarize Result**:\n"
                "    *   Present the conclusion clearly right away!第一段检测全部通过，没有任何跳帧！"
            ),
        },
        {"role": "user", "content": "check seg2"},
        {
            "role": "assistant",
            "content": "Thinking Process:\n\n1.  **Check seg2**:\n    *   Run execute_code.",
            "tool_calls": [
                {
                    "id": "call_2",
                    "type": "function",
                    "function": {"name": "execute_code", "arguments": "{}"},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_2", "name": "execute_code", "content": '{"ok": true}'},
        {
            "role": "assistant",
            "content": (
                "[::-1]Thinking Process:\n\n"
                "1.  **Plan Reply**:\n"
                "    *   Deliver options cleanly.\n\n"
                "## 三个方案\n\n第 2 段也通过啦！哦~!]"
            ),
        },
        {"role": "user", "content": "also check prose"},
        {
            "role": "assistant",
            "content": "[Shot 1] The normal prompt starts with brackets and mentions Thinking Process: later on.",
        },
    ]

    wire = build_gemini_request(messages=messages, model="google/gemini-4-argon")["contents"]
    # Tool-call leaked turns keep only functionCall (text part removed).
    assert [k for k in wire[1]["parts"][0]] == ["functionCall", "thoughtSignature"]
    assert len(wire[1]["parts"]) == 1
    assert wire[5]["parts"][0]["functionCall"]["name"] == "execute_code"
    assert len(wire[5]["parts"]) == 1

    # Non-tool stop leaked turns strip [::-1]Thinking Process: and stray ']'.
    assert wire[3]["parts"] == [{"text": "第一段检测全部通过，没有任何跳帧！"}]
    assert wire[7]["parts"] == [{"text": "## 三个方案\n\n第 2 段也通过啦！哦~!"}]

    # Unrelated prose mentioning brackets / Thinking Process mid-string stays intact.
    assert wire[9]["parts"] == [
        {"text": "[Shot 1] The normal prompt starts with brackets and mentions Thinking Process: later on."}
    ]


def test_native_stream_intercepts_leaked_thinking_on_tool_call_and_stop(tmp_path, monkeypatch):
    from run_agent import AIAgent

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    tool_sse = (
        'data: {"candidates":[{"content":{"parts":[{"text":"["}]}}]}\n\n'
        'data: {"candidates":[{"content":{"parts":[{"text":"::-1]Thinking Process:\\n\\n1.  **Inspect**:\\n    *   Check frame."}]}}]}\n\n'
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"a.txt"}},"thoughtSignature":"sig-1"}]},"finishReason":"STOP"}]}\n\n'
    )
    stop_glued_sse = (
        'data: {"candidates":[{"content":{"parts":[{"text":"[::"}]}}]}\n\n'
        'data: {"candidates":[{"content":{"parts":[{"text":"-1]Thinking Process:\\n\\n1.  **Reply**:\\n    *   Answer user right away!"}]}}]}\n\n'
        'data: {"candidates":[{"content":{"parts":[{"text":"现在前 4 集已经全部完成啦~!]"}]},"finishReason":"STOP"}]}\n\n'
    )
    stop_unsplit_sse = (
        'data: {"candidates":[{"content":{"parts":[{"text":"[::-1]Thinking Process:\\n\\n1.  **Only Outline**:\\n    *   Pure outline line."}]},"finishReason":"STOP"}]}\n\n'
    )
    normal_sse = (
        'data: {"candidates":[{"content":{"parts":[{"text":"[Shot 1] "}]}}]}\n\n'
        'data: {"candidates":[{"content":{"parts":[{"text":"正常中文回复"}]},"finishReason":"STOP"}]}\n\n'
    )

    payloads = iter([tool_sse, stop_glued_sse, stop_unsplit_sse, normal_sse])

    def handler(request):
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=next(payloads),
        )

    agent = AIAgent(
        api_key="unit-token",
        base_url=BASE,
        provider="vertex",
        model="google/gemini-4-argon",
        quiet_mode=True,
        skip_context_files=True,
        skip_memory=True,
        session_db=None,
        checkpoints_enabled=False,
    )
    agent._client_kwargs["http_client"] = httpx.Client(transport=httpx.MockTransport(handler))
    agent._interrupt_requested = False

    def _run_once():
        visible, thoughts = [], []
        agent.stream_delta_callback = visible.append
        agent.reasoning_callback = thoughts.append
        resp = agent._interruptible_streaming_api_call(
            {"model": agent.model, "messages": [{"role": "user", "content": "hi"}]}
        )
        norm = agent._get_transport().normalize_response(resp)
        stored = agent._build_assistant_message(norm, resp.choices[0].finish_reason)
        return resp, stored, "".join(visible), "".join(thoughts)

    # 1. Tool-call leak: zero visible text streamed, 100% routed into reasoning.
    r1, s1, v1, t1 = _run_once()
    assert v1 == ""
    assert t1 == "Thinking Process:\n\n1.  **Inspect**:\n    *   Check frame."
    assert s1["content"] == ""
    assert s1["reasoning"] == t1
    assert s1["reasoning_content"] == t1
    assert s1["tool_calls"][0]["function"]["name"] == "read_file"

    # 2. Stop glued leak: visible reply separated cleanly, reasoning snapshot stripped of answer suffix.
    r2, s2, v2, _ = _run_once()
    assert v2 == "现在前 4 集已经全部完成啦~!"
    assert s2["content"] == "现在前 4 集已经全部完成啦~!"
    assert s2["reasoning"] == "Thinking Process:\n\n1.  **Reply**:\n    *   Answer user right away!"
    assert "现在前 4 集" not in s2["reasoning"]

    # 3. Unsplit outline fallback: never delivers an empty reply.
    r3, s3, v3, _ = _run_once()
    assert "Pure outline line." in v3
    assert s3["content"] == v3
    assert "[::-1]" not in s3["content"]

    # 4. Normal response starting with '[' passes through untouched.
    r4, s4, v4, t4 = _run_once()
    assert v4 == "[Shot 1] 正常中文回复"
    assert s4["content"] == "[Shot 1] 正常中文回复"
    assert t4 == ""


def test_non_stream_translate_gemini_response_handles_leaked_thinking():
    tc_resp = translate_gemini_response(
        {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"text": "[::-1]Thinking Process:\n\n1.  **Step**:\n    *   Call tool."},
                            {"functionCall": {"name": "terminal", "args": {"command": "ls"}}, "thoughtSignature": "s1"},
                        ]
                    },
                    "finishReason": "STOP",
                }
            ]
        },
        model="google/gemini-4-argon",
    )
    assert tc_resp.choices[0].message.content is None
    assert tc_resp.choices[0].message.reasoning_content == "Thinking Process:\n\n1.  **Step**:\n    *   Call tool."
    assert tc_resp.choices[0].message.tool_calls[0].function.name == "terminal"

    stop_resp = translate_gemini_response(
        {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {
                                "text": (
                                    "[::-1]Thinking Process:\n\n"
                                    "1.  **Draft**:\n"
                                    "    *   Answer cleanly!中文正文在这里~]"
                                )
                            }
                        ]
                    },
                    "finishReason": "STOP",
                }
            ]
        },
        model="google/gemini-4-argon",
    )
    assert stop_resp.choices[0].message.content == "中文正文在这里~"
    assert stop_resp.choices[0].message.reasoning_content == (
        "Thinking Process:\n\n1.  **Draft**:\n    *   Answer cleanly!"
    )


def test_build_gemini_contents_guards_leading_model_and_orphan_tool_turns():
    from agent.gemini_native_adapter import (
        _RESUMED_HISTORY_USER_PLACEHOLDER,
        _build_gemini_contents,
    )

    # Compacted session starting with assistant(tool_calls) before summary.
    messages = [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "execute_code", "arguments": "{}"},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_1", "content": "done"},
        {"role": "user", "content": "continue"},
    ]
    contents, _ = _build_gemini_contents(messages)
    assert contents[0] == {
        "role": "user",
        "parts": [{"text": _RESUMED_HISTORY_USER_PLACEHOLDER}],
    }
    assert contents[1]["role"] == "model"
    assert "functionCall" in contents[1]["parts"][0]
    assert contents[2]["role"] == "user"
    assert "functionResponse" in contents[2]["parts"][0]

    # Leading orphan tool response must not emit functionResponse at index 0.
    orphan_msgs = [
        {"role": "tool", "tool_call_id": "call_orphan", "name": "read_file", "content": "ok"},
        {"role": "assistant", "content": "summary"},
        {"role": "user", "content": "next"},
    ]
    orphan_contents, _ = _build_gemini_contents(orphan_msgs)
    assert orphan_contents[0]["role"] == "user"
    assert all("functionResponse" not in p for p in orphan_contents[0]["parts"])
    assert "read_file" in orphan_contents[0]["parts"][0]["text"]


def test_corrupted_thought_signature_retries_once_non_stream_and_stream():
    from agent.gemini_native_adapter import GeminiAPIError, _SKIP_THOUGHT_SIGNATURE

    ai_studio_base = "https://generativelanguage.googleapis.com/v1beta"
    history = [
        {"role": "user", "content": "run"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_v",
                    "type": "function",
                    "function": {"name": "terminal", "arguments": '{"cmd":"ls"}'},
                    "extra_content": {"google": {"thought_signature": "AY89a1vertexSig"}},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_v", "content": "ok"},
        {"role": "user", "content": "reply"},
    ]

    # 1) Non-streaming retry succeeds on 2nd attempt with skip sentinel.
    seen_non_stream = []

    def handler_non_stream(req):
        payload = json.loads(req.content)
        seen_non_stream.append(payload)
        if len(seen_non_stream) == 1:
            return httpx.Response(
                400,
                json={"error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "Corrupted thought signature."}},
            )
        return httpx.Response(
            200,
            json={
                "candidates": [{"content": {"parts": [{"text": "recovered-sync"}]}, "finishReason": "STOP"}],
                "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2, "totalTokenCount": 7},
            },
        )

    with GeminiNativeClient(
        api_key="AIza-test",
        base_url=ai_studio_base,
        http_client=httpx.Client(transport=httpx.MockTransport(handler_non_stream)),
    ) as client:
        resp = client.chat.completions.create(model="gemini-4-hydrogen", messages=history, stream=False)
    assert resp.choices[0].message.content == "recovered-sync"
    assert len(seen_non_stream) == 2
    assert seen_non_stream[0]["contents"][1]["parts"][0]["thoughtSignature"] == "AY89a1vertexSig"
    assert seen_non_stream[1]["contents"][1]["parts"][0]["thoughtSignature"] == _SKIP_THOUGHT_SIGNATURE

    # 2) Streaming retry succeeds on 2nd attempt with skip sentinel.
    seen_stream = []

    def handler_stream(req):
        payload = json.loads(req.content)
        seen_stream.append(payload)
        if len(seen_stream) == 1:
            return httpx.Response(
                400,
                json={"error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "Corrupted thought signature."}},
            )
        event = {
            "candidates": [{"content": {"parts": [{"text": "recovered-sse"}]}, "finishReason": "STOP"}],
            "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2, "totalTokenCount": 7},
        }
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="data: " + json.dumps(event) + "\n\n",
        )

    with GeminiNativeClient(
        api_key="AIza-test",
        base_url=ai_studio_base,
        http_client=httpx.Client(transport=httpx.MockTransport(handler_stream)),
    ) as client:
        chunks = list(client.chat.completions.create(model="gemini-4-hydrogen", messages=history, stream=True))
    assert "".join(c.choices[0].delta.content or "" for c in chunks if c.choices) == "recovered-sse"
    assert len(seen_stream) == 2
    assert seen_stream[1]["contents"][1]["parts"][0]["thoughtSignature"] == _SKIP_THOUGHT_SIGNATURE

    # 3) Non-signature 400 must NOT retry.
    bad_calls = []

    def handler_other_400(req):
        bad_calls.append(req)
        return httpx.Response(
            400,
            json={"error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "Invalid model parameter."}},
        )

    with GeminiNativeClient(
        api_key="AIza-test",
        base_url=ai_studio_base,
        http_client=httpx.Client(transport=httpx.MockTransport(handler_other_400)),
    ) as client:
        with pytest.raises(GeminiAPIError):
            client.chat.completions.create(model="gemini-4-hydrogen", messages=history, stream=False)
    assert len(bad_calls) == 1


def test_vertex_throttled_region_order_and_exhausted_regions_annotation():
    import agent.vertex_adapter as va
    from agent.gemini_native_adapter import GeminiAPIError

    va.clear_vertex_region_throttles()
    try:
        eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
        va.mark_vertex_region_throttled("eu", "google/gemini-4-hydrogen", cooldown_sec=60.0)
        va.mark_vertex_region_throttled("us", "google/gemini-4-hydrogen", cooldown_sec=90.0)
        va.mark_vertex_region_throttled("global", "google/gemini-4-hydrogen", cooldown_sec=30.0)
        ordered = va.ordered_vertex_base_urls_for_model(eu_base, "google/gemini-4-hydrogen")
        assert [reg for reg, _ in ordered] == ["global", "eu", "us"]

        va.clear_vertex_region_throttles()
        seen_regions = []

        def all_429_handler(req):
            if "locations/eu/" in str(req.url):
                seen_regions.append("eu")
            elif "locations/us/" in str(req.url):
                seen_regions.append("us")
            elif "locations/global/" in str(req.url):
                seen_regions.append("global")
            return httpx.Response(
                429,
                json={"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Resource exhausted."}},
            )

        with GeminiNativeClient(
            api_key="tok",
            base_url=eu_base,
            http_client=httpx.Client(transport=httpx.MockTransport(all_429_handler)),
        ) as client:
            with pytest.raises(GeminiAPIError) as exc_info:
                list(
                    client.chat.completions.create(
                        model="google/gemini-4-hydrogen",
                        messages=[{"role": "user", "content": "hi"}],
                        stream=True,
                    )
                )
        assert seen_regions == ["eu", "us", "global"]
        assert exc_info.value.status_code == 429
        assert exc_info.value.details.get("tried_regions") == ["eu", "us", "global"]
        assert "[Vertex regions tried: eu -> us -> global]" in str(exc_info.value)

        # Transient 502 on eu also fails over to us on next call.
        va.clear_vertex_region_throttles()
        seen_regions.clear()

        def eu_502_handler(req):
            if "locations/eu/" in str(req.url):
                seen_regions.append("eu")
                return httpx.Response(502, text="bad gateway")
            seen_regions.append("us")
            event = {"candidates": [{"content": {"parts": [{"text": "ok-from-us"}]}, "finishReason": "STOP"}]}
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text="data: " + json.dumps(event) + "\n\n",
            )

        with GeminiNativeClient(
            api_key="tok",
            base_url=eu_base,
            http_client=httpx.Client(transport=httpx.MockTransport(eu_502_handler)),
        ) as client:
            chunks = list(
                client.chat.completions.create(
                    model="google/gemini-4-hydrogen",
                    messages=[{"role": "user", "content": "hi"}],
                    stream=True,
                )
            )
        assert "".join(ch.choices[0].delta.content or "" for ch in chunks if ch.choices) == "ok-from-us"
        assert seen_regions == ["eu", "us"]
        # eu 502 was recorded as throttled so next pick prefers us.
        next_order = [reg for reg, _ in va.ordered_vertex_base_urls_for_model(eu_base, "google/gemini-4-hydrogen")]
        assert next_order[0] == "us"
    finally:
        va.clear_vertex_region_throttles()


def test_rejected_thought_signature_cached_per_session_and_prestripped(tmp_path, monkeypatch):
    from agent.gemini_native_adapter import (
        _SKIP_THOUGHT_SIGNATURE,
        clear_rejected_thought_signatures_cache,
    )

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    clear_rejected_thought_signatures_cache()
    try:
        ai_studio_base = "https://generativelanguage.googleapis.com/v1beta"
        history = [
            {"role": "user", "content": "run"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_v",
                        "type": "function",
                        "function": {"name": "terminal", "arguments": '{"cmd":"ls"}'},
                        "extra_content": {"google": {"thought_signature": "AY89a1legacySig"}},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "call_v", "content": "ok"},
            {"role": "user", "content": "reply"},
        ]

        seen_payloads = []

        def handler(req):
            payload = json.loads(req.content)
            seen_payloads.append(payload)
            parts = [p for c in payload["contents"] for p in c["parts"]]
            bad = [
                p for p in parts
                if p.get("thoughtSignature") == "AY89a1legacySig"
            ]
            if bad:
                return httpx.Response(
                    400,
                    json={"error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "Corrupted thought signature."}},
                )
            event = {
                "candidates": [{"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}],
                "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 1, "totalTokenCount": 6},
            }
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text="data: " + json.dumps(event) + "\n\n",
            )

        # Call 1 on client1 hits HTTP 400 once, strips & caches for session.
        with GeminiNativeClient(
            api_key="AIza-test",
            base_url=ai_studio_base,
            http_client=httpx.Client(transport=httpx.MockTransport(handler)),
            session_id="sess-sticky-1",
        ) as c1:
            chunks = list(c1.chat.completions.create(model="gemini-4-hydrogen", messages=history, stream=True))
        assert "".join(c.choices[0].delta.content or "" for c in chunks if c.choices) == "ok"
        assert len(seen_payloads) == 2

        # Simulate process restart (clear in-memory cache only, disk cache remains) and
        # add a brand-new AI Studio signature alongside the old rejected Vertex signature.
        import agent.gemini_native_adapter as gna
        with gna._REJECTED_SIGS_LOCK:
            gna._SESSION_REJECTED_SIGS.clear()
            gna._REJECTED_SIGS_LOADED_PATH = None

        history_with_new = list(history) + [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_new",
                        "type": "function",
                        "function": {"name": "terminal", "arguments": '{"cmd":"pwd"}'},
                        "extra_content": {"google": {"thought_signature": "StudioFreshSig99"}},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "call_new", "content": "/tmp"},
            {"role": "user", "content": "next"},
        ]

        seen_payloads.clear()
        with GeminiNativeClient(
            api_key="AIza-test",
            base_url=ai_studio_base,
            http_client=httpx.Client(transport=httpx.MockTransport(handler)),
            session_id="sess-sticky-1",
        ) as c2:
            chunks2 = list(c2.chat.completions.create(model="gemini-4-hydrogen", messages=history_with_new, stream=True))
        assert "".join(c.choices[0].delta.content or "" for c in chunks2 if c.choices) == "ok"
        # Call 2 sends ONLY 1 request (zero HTTP 400 round-trip!), pre-strips old sig, keeps fresh sig!
        assert len(seen_payloads) == 1
        sent_parts = [p for c in seen_payloads[0]["contents"] for p in c["parts"] if "functionCall" in p]
        assert sent_parts[0]["thoughtSignature"] == _SKIP_THOUGHT_SIGNATURE
        assert sent_parts[1]["thoughtSignature"] == "StudioFreshSig99"
    finally:
        clear_rejected_thought_signatures_cache()


def test_gzip_compression_and_automatic_plain_json_fallback():
    import gzip as _gzip
    from agent.gemini_native_adapter import clear_rejected_thought_signatures_cache

    clear_rejected_thought_signatures_cache()
    try:
        seen_headers = []
        seen_bodies = []

        def handler(req):
            seen_headers.append(dict(req.headers))
            seen_bodies.append(req.content)
            if req.headers.get("content-encoding") == "gzip":
                # Verify body actually decompresses cleanly as compact UTF-8 JSON with Chinese preserved
                raw_json = _gzip.decompress(req.content).decode("utf-8")
                assert "中文压缩测试" in raw_json
                return httpx.Response(415, json={"error": {"code": 415, "message": "Unsupported gzip encoding"}})
            event = {"candidates": [{"content": {"parts": [{"text": "fallback-plain-ok"}]}, "finishReason": "STOP"}]}
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text="data: " + json.dumps(event) + "\n\n",
            )

        ai_studio_base = "https://generativelanguage.googleapis.com/v1beta"
        with GeminiNativeClient(
            api_key="AIza-test",
            base_url=ai_studio_base,
            http_client=httpx.Client(transport=httpx.MockTransport(handler)),
        ) as client:
            client._force_gzip_for_test = True
            chunks = list(
                client.chat.completions.create(
                    model="gemini-4-hydrogen",
                    messages=[{"role": "user", "content": "中文压缩测试"}],
                    stream=True,
                )
            )
            assert "".join(c.choices[0].delta.content or "" for c in chunks if c.choices) == "fallback-plain-ok"
            assert client._disable_gzip is True
        assert seen_headers[0].get("content-encoding") == "gzip"
        assert "content-encoding" not in seen_headers[1]
        assert b"\\u" not in seen_bodies[1]
    finally:
        clear_rejected_thought_signatures_cache()


def test_vertex_base_url_for_model_preserves_pinned_region_during_throttle():
    import agent.vertex_adapter as va

    va.clear_vertex_region_throttles()
    try:
        eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
        global_base = "https://aiplatform.googleapis.com/v1beta1/projects/p1/locations/global/publishers/google"
        va.mark_vertex_region_throttled("eu", "google/gemini-4-hydrogen", cooldown_sec=90.0)
        va.mark_vertex_region_throttled("us", "google/gemini-4-hydrogen", cooldown_sec=90.0)

        # Transient cooldowns still reorder failover candidates when enabled...
        assert [
            reg for reg, _ in va.ordered_vertex_base_urls_for_model(eu_base, "google/gemini-4-hydrogen")
        ][0] == "global"
        # ...but deterministic URL normalization/refresh MUST keep the pinned eu region.
        assert va.vertex_base_url_for_model(eu_base, "google/gemini-4-hydrogen") == eu_base
        assert [
            reg
            for reg, _ in va.ordered_vertex_base_urls_for_model(
                eu_base, "google/gemini-4-hydrogen", respect_throttles=False
            )
        ] == ["eu", "us", "global"]
        assert va.vertex_base_url_for_model(eu_base, "google/gemini-3.1-pro-preview") == global_base
    finally:
        va.clear_vertex_region_throttles()


def test_vertex_region_failover_disabled_pins_single_region_and_precedence(monkeypatch, tmp_path):
    import agent.vertex_adapter as va
    from agent.gemini_native_adapter import GeminiAPIError

    va.clear_vertex_region_throttles()
    monkeypatch.delenv("VERTEX_AUTO_REGION_FAILOVER", raising=False)
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))

    # 1. vertex.auto_region_failover: "auto" follows agent.auto_model_fallback
    (tmp_path / "config.yaml").write_text("agent:\n  auto_model_fallback: false\n", encoding="utf-8")
    assert va.is_vertex_region_failover_enabled() is False

    # 2. Explicit vertex.auto_region_failover overrides agent.auto_model_fallback
    (tmp_path / "config.yaml").write_text(
        "agent:\n  auto_model_fallback: false\nvertex:\n  auto_region_failover: true\n",
        encoding="utf-8",
    )
    assert va.is_vertex_region_failover_enabled() is True

    # 3. VERTEX_AUTO_REGION_FAILOVER env wins over config.yaml
    monkeypatch.setenv("VERTEX_AUTO_REGION_FAILOVER", "false")
    assert va.is_vertex_region_failover_enabled() is False
    monkeypatch.delenv("VERTEX_AUTO_REGION_FAILOVER", raising=False)

    # 4. Pinned vertex.auto_region_failover: false locks requests to eu only
    (tmp_path / "config.yaml").write_text(
        "agent:\n  auto_model_fallback: true\nvertex:\n  region: eu\n  auto_region_failover: false\n",
        encoding="utf-8",
    )
    eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
    assert va.ordered_vertex_base_urls_for_model(eu_base, "google/gemini-4-hydrogen") == [("eu", eu_base)]
    assert [
        reg for reg, _ in va.ordered_vertex_base_urls_for_model(eu_base, "google/gemini-3.1-pro-preview")
    ] == ["global"]

    seen_urls = []

    def eu_429_handler(req):
        seen_urls.append(str(req.url))
        return httpx.Response(
            429,
            json={"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Resource exhausted."}},
        )

    try:
        with GeminiNativeClient(
            api_key="tok",
            base_url=eu_base,
            http_client=httpx.Client(transport=httpx.MockTransport(eu_429_handler)),
        ) as client:
            with pytest.raises(GeminiAPIError) as sync_exc:
                client.chat.completions.create(
                    model="google/gemini-4-hydrogen",
                    messages=[{"role": "user", "content": "hi"}],
                    stream=False,
                )
            with pytest.raises(GeminiAPIError) as stream_exc:
                list(
                    client.chat.completions.create(
                        model="google/gemini-4-hydrogen",
                        messages=[{"role": "user", "content": "hi"}],
                        stream=True,
                    )
                )

        assert len(seen_urls) == 2
        assert all("locations/eu/" in url for url in seen_urls)
        assert "[Vertex regions tried:" not in str(sync_exc.value)
        assert "[Vertex regions tried:" not in str(stream_exc.value)
        assert va._region_429_until == {}
    finally:
        va.clear_vertex_region_throttles()


def test_gemini_native_client_preserves_http_client_timeout_when_none():
    from run_agent import AIAgent

    eu_base = "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/p1/locations/eu/publishers/google"
    keepalive = AIAgent._build_keepalive_http_client(eu_base)
    try:
        assert keepalive.timeout.write == 180.0
        assert keepalive.timeout.read == 600.0
    finally:
        keepalive.close()

    observed_timeouts = []

    def handler(req):
        observed_timeouts.append(req.extensions.get("timeout"))
        if req.url.path.endswith(":streamGenerateContent"):
            event = {"candidates": [{"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}]}
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text="data: " + json.dumps(event) + "\n\n",
            )
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}]})

    configured_timeout = httpx.Timeout(connect=12.0, read=123.0, write=45.0, pool=9.0)
    with GeminiNativeClient(
        api_key="tok",
        base_url=eu_base,
        http_client=httpx.Client(transport=httpx.MockTransport(handler), timeout=configured_timeout),
    ) as client:
        client.chat.completions.create(
            model="google/gemini-4-hydrogen",
            messages=[{"role": "user", "content": "sync"}],
            stream=False,
            timeout=None,
        )
        list(
            client.chat.completions.create(
                model="google/gemini-4-hydrogen",
                messages=[{"role": "user", "content": "stream"}],
                stream=True,
                timeout=None,
            )
        )

    assert len(observed_timeouts) == 2
    for t in observed_timeouts:
        assert isinstance(t, dict)
        assert t.get("read") == 123.0
        assert t.get("connect") == 12.0
