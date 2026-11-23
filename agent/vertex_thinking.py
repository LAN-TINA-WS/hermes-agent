"""分离 Vertex OpenAI 兼容接口公开返回的 thought 摘要与正文。

请求通过 thought_tag_marker='think' 选择确定的 XML 边界。Google 的
extra_content.google.thought 是首选类型依据；边界解析防止结束标签与正文
共用一个分片时误分类。不猜测 Thinking Process 等自然语言标题。
"""
from __future__ import annotations

from typing import Any


def is_vertex_route(provider: str = "", base_url: str = "") -> bool:
    from urllib.parse import urlparse
    from agent.gemini_native_adapter import _is_vertex_host
    if str(provider or "").lower() in {"vertex", "custom:vertex"}:
        return True
    try:
        return urlparse(str(base_url or "")).hostname in {
            "aiplatform.googleapis.com", "global-aiplatform.googleapis.com",
        } or _is_vertex_host(str(urlparse(str(base_url or "")).hostname or ""))
    except ValueError:
        return False


def google_thought(value: Any) -> bool | None:
    extra = getattr(value, "extra_content", None)
    if extra is None:
        model_extra = getattr(value, "model_extra", None)
        if isinstance(model_extra, dict):
            extra = model_extra.get("extra_content")
    if not isinstance(extra, dict):
        return None
    google = extra.get("google")
    if not isinstance(google, dict):
        return None
    flag = google.get("thought")
    return flag if isinstance(flag, bool) else None


class VertexThoughtSplitter:
    """每个模型响应独立使用；feed 返回 (正文, 思考)，flush 只在响应结束调用。"""
    OPEN = "<think>"
    CLOSE = "</think>"

    def __init__(self):
        self.pending = ""
        self.phase = "prefix"
        self.untagged_thought = False

    def feed(self, text: str, thought: bool | None = None) -> tuple[str, str]:
        if not isinstance(text, str) or not text:
            return "", ""
        # 无标签但有结构化 thought 标志的响应无需猜测正文边界。
        if thought is True and self.phase != "reasoning" and not self.pending:
            candidate = text.lstrip()
            if not candidate.startswith("<"):
                self.untagged_thought = True
                return "", text
        if self.untagged_thought and thought is not True:
            if text.startswith(self.CLOSE):
                text = text[len(self.CLOSE):]
            self.untagged_thought = False
        self.pending += text
        visible, reasoning = [], []
        while self.pending:
            if self.phase == "body":
                visible.append(self.pending)
                self.pending = ""
                break
            if self.phase == "prefix":
                candidate = self.pending.lstrip()
                if not candidate:
                    break
                if self.OPEN.startswith(candidate) and len(candidate) < len(self.OPEN):
                    break
                if candidate.startswith(self.OPEN):
                    self.pending = candidate[len(self.OPEN):]
                    self.phase = "reasoning"
                    continue
                if thought is True:
                    reasoning.append(self.pending)
                    self.pending = ""
                    self.untagged_thought = True
                    break
                self.phase = "body"
                continue
            close = self.pending.find(self.CLOSE)
            if close >= 0:
                reasoning.append(self.pending[:close])
                self.pending = self.pending[close + len(self.CLOSE):]
                self.phase = "prefix"
                # 此分片中的关闭标签之后是正文，即使分片标志仍为 thought。
                thought = None
                continue
            held = 0
            for size in range(1, min(len(self.pending), len(self.CLOSE) - 1) + 1):
                if self.pending.endswith(self.CLOSE[:size]):
                    held = size
            if held:
                reasoning.append(self.pending[:-held])
                self.pending = self.pending[-held:]
            else:
                reasoning.append(self.pending)
                self.pending = ""
            break
        return "".join(visible), "".join(reasoning)

    def flush(self) -> tuple[str, str]:
        pending, self.pending = self.pending, ""
        return ("", pending) if self.phase == "reasoning" else (pending, "")


def split_vertex_message(message: Any) -> tuple[str | None, str]:
    """完整响应复用流式解析规则，避免展示与持久化不一致。"""
    content = getattr(message, "content", None)
    if not isinstance(content, str):
        return content, ""
    parser = VertexThoughtSplitter()
    visible, reasoning = parser.feed(content, google_thought(message))
    tail, thought_tail = parser.flush()
    return visible + tail, reasoning + thought_tail
