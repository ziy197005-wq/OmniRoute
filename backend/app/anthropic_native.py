"""Anthropic Messages over the first-party API. No proxy URLs or redirects."""

import base64
import json
import re

import httpx

from .protocols import MAX_IMAGES, Adapter, Discovery, Emit, Failure, Usage

ENDPOINT = "https://api.anthropic.com/v1"
MODEL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,139}")


def _client(agent, key):
    if agent["url"].rstrip("/") != ENDPOINT:
        raise Failure("Claude 原生协议仅支持官方地址", "configuration")
    if not re.fullmatch(r"[!-~]+", key):
        raise Failure("请填写有效的 Anthropic API Key", "auth")
    return httpx.AsyncClient(
        base_url=ENDPOINT,
        headers={"x-api-key": key, "anthropic-version": "2023-06-01"},
        follow_redirects=False,
        timeout=None,  # providers owns discovery and generation deadlines
    )


async def discover(agent, key) -> Discovery:
    models = set()
    cursors = set()
    params = {"limit": 100}
    async with _client(agent, key) as client:
        while True:
            response = await client.get("models", params=params)
            response.raise_for_status()
            page = response.json()
            if not isinstance(page, dict) or not isinstance(page.get("data"), list):
                raise Failure("模型列表格式异常，请手动填写模型 ID", "invalid_response")
            for row in page["data"]:
                model = row.get("id") if isinstance(row, dict) else None
                if isinstance(model, str) and MODEL.fullmatch(model) and model != key:
                    models.add(model)
            if not page.get("has_more"):
                return {"models": sorted(models)}
            cursor = page.get("last_id")
            if (
                not isinstance(cursor, str)
                or not MODEL.fullmatch(cursor)
                or cursor in cursors
                or cursor == key
            ):
                raise Failure("模型列表分页异常，请手动填写模型 ID", "discovery")
            cursors.add(cursor)
            params["after_id"] = cursor


def _content(agent, prompt, picture):
    if not picture:
        return prompt
    if agent["kind"] != "vision" or not agent.get("files", True):
        raise Failure("该连接未授权图片理解", "configuration")
    images = [picture] if isinstance(picture, str) else picture
    return [*map(_image, images), {"type": "text", "text": prompt}]


def _image(picture):
    head, _, data = picture.partition(",")
    match = re.fullmatch(r"data:(image/(?:png|jpeg|webp));base64", head)
    try:
        if (
            not match
            or not data
            or len(data) > 7_500_000
            or len(base64.b64decode(data, validate=True)) > 5_500_000
        ):
            raise ValueError
    except ValueError:
        raise Failure(
            "请提供有效的 PNG、JPEG 或 WebP 图片", "configuration"
        ) from None
    return {
        "type": "image",
        "source": {"type": "base64", "media_type": match[1], "data": data},
    }


def _usage(usage: Usage, totals, update):
    if not isinstance(update, dict):
        return
    # Each event replaces the counters it reports. Cache reads/writes are
    # separate from input_tokens; OmniRoute has a single input price.
    totals.update(update)
    inputs = [
        totals.get("input_tokens"),
        totals.get("cache_creation_input_tokens", 0),
        totals.get("cache_read_input_tokens", 0),
    ]
    usage["prompt_tokens"] = (
        sum(inputs) if all(type(n) is int and n >= 0 for n in inputs) else None
    )
    output = totals.get("output_tokens")
    usage["completion_tokens"] = output if type(output) is int and output >= 0 else None


def _invalid():
    return Failure("Claude 响应格式异常", "invalid_response")


def _check_error(obj):
    if not isinstance(obj, dict):
        raise _invalid()
    if obj.get("type") == "error" or obj.get("error") is not None:
        error = obj.get("error")
        kind = error.get("type") if isinstance(error, dict) else None
        if kind in ("authentication_error", "permission_error"):
            raise Failure("请核对 Claude 密钥和模型权限", "auth")
        if kind == "rate_limit_error":
            raise Failure("Claude 请求受限，请检查配额或稍后再试", "rate_limit")
        raise Failure("Claude 服务返回错误")


def _finish(reason):
    if reason in ("max_tokens", "model_context_window_exceeded"):
        raise Failure("Claude 达到长度限制，结果不完整", "length")
    if reason == "refusal":
        raise Failure("Claude 拒绝了本次内容", "blocked")
    if reason not in ("end_turn", "stop_sequence"):
        raise Failure("Claude 未完整结束回答", "incomplete")


def _text(block):
    value = block.get("text")
    if not isinstance(value, str):
        raise _invalid()
    return value


def _check_message(obj):
    _check_error(obj)
    if obj.get("type") != "message" or obj.get("role") != "assistant":
        raise _invalid()


def _message(obj, usage):
    _check_message(obj)
    _usage(usage, {}, obj.get("usage"))
    _finish(obj.get("stop_reason"))
    if not isinstance(obj.get("content"), list):
        raise _invalid()
    return "".join(_text(b) for b in obj["content"] if b["type"] == "text")


async def _events(response):
    name = ""
    data = []
    async for line in response.aiter_lines():
        if line.startswith("event:"):
            name = line[6:].strip()
        elif line.startswith("data:"):
            data.append(line[5:])
        elif not line:
            if data:
                obj = json.loads("\n".join(data))
                _check_error(obj)
                if name and name != obj.get("type"):
                    raise _invalid()
                yield obj
            name = ""
            data.clear()


async def _stream(response, usage, emit):
    parts = []
    totals = {}
    started = False
    block = None
    index = 0
    reason = None
    async for event in _events(response):
        kind = event["type"]
        if kind == "message_start":
            if started:
                raise _invalid()
            _check_message(event["message"])
            started = True
            _usage(usage, totals, event["message"].get("usage"))
        elif kind in (
            "content_block_start",
            "content_block_delta",
            "content_block_stop",
        ):
            if (
                not started
                or type(event.get("index")) is not int
                or event["index"] != index
                or reason is not None
            ):
                raise _invalid()
            text = ""
            if kind == "content_block_start":
                if block is not None:
                    raise _invalid()
                block = event["content_block"]["type"]
                if not isinstance(block, str) or not block:
                    raise _invalid()
                if block == "text":
                    text = _text(event["content_block"])
            elif block is None:
                raise _invalid()
            elif kind == "content_block_stop":
                if event.get("incomplete"):
                    raise Failure("Claude 内容块不完整", "incomplete")
                block = None
                index += 1
            elif event["delta"]["type"] == "text_delta":
                if block != "text":
                    raise _invalid()
                text = _text(event["delta"])
            if text:
                parts.append(text)
                if emit is not None:
                    emit(text)
        elif kind == "message_delta":
            if not started or block is not None:
                raise _invalid()
            _usage(usage, totals, event.get("usage"))
            stop = event["delta"].get("stop_reason")
            if stop is not None:
                _finish(stop)
                reason = stop
        elif kind == "message_stop":
            _finish(reason)
            return "".join(parts)
        # Ignore ping and future event types.
    raise Failure("Claude 流式响应中断，请重新尝试", "incomplete")


async def generate(agent, prompt, picture, usage: Usage, emit: Emit | None, key) -> str:
    if not MODEL.fullmatch(agent["model"]) or agent["model"] == key:
        raise Failure("请填写有效的 Claude 模型 ID", "configuration")
    body = {
        "model": agent["model"],
        "max_tokens": 4096,
        "messages": [{"role": "user", "content": _content(agent, prompt, picture)}],
        "stream": emit is not None,
    }
    async with (
        _client(agent, key) as client,
        client.stream("POST", "messages", json=body) as response,
    ):
        response.raise_for_status()
        if "text/event-stream" in response.headers.get("content-type", "").lower():
            return await _stream(response, usage, emit)
        await response.aread()
        return _message(response.json(), usage)


ADAPTER = Adapter(
    "Claude 原生 Messages",
    ("chat", "vision"),
    generate,
    discover,
    streaming=True,
    max_images=MAX_IMAGES,
    endpoints=(ENDPOINT,),
)
