"""Gemini Developer API via generateContent and streamGenerateContent."""

import base64
import json
import re
from urllib.parse import urlsplit

import httpx

from .protocols import MAX_IMAGES, Adapter, Discovery, Emit, Failure, Pictures, Usage


def _base(url: str) -> str:
    url = url.strip().rstrip("/")
    try:
        parsed = urlsplit(url)
        httpx.URL(url)
    except (ValueError, httpx.InvalidURL):
        raise Failure("请核对 Gemini 服务地址", "configuration") from None
    if (
        not parsed.hostname
        or parsed.username is not None
        or "\\" in url
        or "?" in url
        or "#" in url
        or (
            parsed.scheme != "https"
            and not (
                parsed.scheme == "http"
                and parsed.hostname in ("localhost", "127.0.0.1", "::1")
            )
        )
    ):
        raise Failure("请核对 Gemini 服务地址", "configuration")
    # Keep the configured host and gateway prefix, including versioned proxies.
    path = parsed.path.removesuffix("/models")
    if path.endswith("/v1beta/openai"):
        path = path.removesuffix("/openai")
    if not re.search(r"/v\d+(?:beta\d*|alpha\d*)?$", path):
        path += "/v1beta"
    return parsed._replace(path=path + "/models").geturl()


def _model(value: str) -> str:
    name = re.sub(r"^(?:models/)+", "", value.strip())
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,139}", name):
        raise Failure("请填写 Gemini 模型 ID，例如 models/ 后的名称", "configuration")
    return name


def _headers(key: str) -> dict:
    if not re.fullmatch(r"[!-~]+", key):
        raise Failure("请填写有效的 Gemini API Key", "auth")
    return {"x-goog-api-key": key}


async def discover(agent: dict, key: str) -> Discovery:
    url = _base(agent["url"])
    models = set()
    seen = set()
    params = {}
    async with httpx.AsyncClient(
        headers=_headers(key), timeout=12, follow_redirects=False
    ) as client:
        while True:
            response = await client.get(url, params=params)
            response.raise_for_status()
            page = response.json()
            if page.get("error") is not None:
                raise Failure(
                    "无法获取 Gemini 模型列表，请手动填写模型 ID", "discovery"
                )
            for row in page.get("models", []):
                if not isinstance(row, dict) or not isinstance(row.get("name"), str):
                    continue
                methods = row.get("supportedGenerationMethods")
                if methods is not None and (
                    not isinstance(methods, list) or "generateContent" not in methods
                ):
                    continue
                try:
                    model = _model(row["name"])
                except Failure:
                    continue
                if model != key:
                    models.add(model)
            token = page.get("nextPageToken")
            if not token:
                break
            if not isinstance(token, str) or token in seen or token == key:
                raise Failure("模型列表分页异常，请手动填写模型 ID", "discovery")
            seen.add(token)
            params = {"pageToken": token}
    # Saved connections can use the resource name. Listing checks compare exact IDs.
    if agent.get("id") and _model(agent["model"]) in models:
        models.add(agent["model"])
    return {"models": sorted(models)}


def _image(picture: str) -> dict:
    header, _, data = picture.partition(",")
    match = re.fullmatch(r"data:(image/(?:png|jpeg|webp));base64", header)
    if not match or not data or len(data) > 7_500_000:
        raise Failure("Gemini 需要 PNG、JPEG 或 WebP 图片", "configuration")
    try:
        if len(base64.b64decode(data, validate=True)) > 5_500_000:
            raise ValueError
    except ValueError:
        raise Failure("图片编码无效", "configuration") from None
    return {"inlineData": {"mimeType": match[1], "data": data}}


async def _events(response: httpx.Response):
    if "text/event-stream" not in response.headers.get("content-type", "").lower():
        await response.aread()
        yield response.json()
        return
    lines = []
    async for line in response.aiter_lines():
        if line.startswith("event:") and line[6:].strip() == "error":
            raise Failure("Gemini 流式服务返回错误")
        if line.startswith("data:"):
            lines.append(line[5:].lstrip())
        elif not line and lines:
            yield json.loads("\n".join(lines))
            lines.clear()
    if lines:
        raise Failure("Gemini 流式事件未完整接收", "incomplete")


def _usage(metadata: dict, usage: Usage):
    # Counts are cumulative across events. Never sum snapshots or infer missing usage.
    if "promptTokenCount" in metadata:
        count = metadata["promptTokenCount"]
        usage["prompt_tokens"] = count if type(count) is int and count >= 0 else None
    if "candidatesTokenCount" in metadata or "thoughtsTokenCount" in metadata:
        answer = metadata.get("candidatesTokenCount")
        thoughts = metadata.get("thoughtsTokenCount", 0)
        usage["completion_tokens"] = (
            answer + thoughts
            if all(type(n) is int and n >= 0 for n in (answer, thoughts))
            else None
        )


def _blocked(item: dict) -> bool:
    return any(r.get("blocked") is True for r in item.get("safetyRatings", []))


def _finish(reason: str):
    if reason == "MAX_TOKENS":
        raise Failure("Gemini 输出达到长度限制，结果不完整", "length")
    if reason in (
        "SAFETY",
        "RECITATION",
        "BLOCKLIST",
        "PROHIBITED_CONTENT",
        "SPII",
        "IMAGE_SAFETY",
        "IMAGE_PROHIBITED_CONTENT",
        "IMAGE_RECITATION",
        "ESCALATION",
        "PUP_LIMITED_DISABLED",
    ):
        raise Failure("Gemini 拦截了本次内容", "blocked")
    if reason and reason != "STOP":
        raise Failure("Gemini 异常结束，请重试", "incomplete")


async def generate(
    agent: dict, prompt: str, picture: Pictures, usage: Usage, emit: Emit | None, key: str
) -> str:
    url = _base(agent["url"]) + "/" + _model(agent["model"])
    url += ":streamGenerateContent?alt=sse" if emit else ":generateContent"
    parts = [{"text": prompt}]
    if picture:
        if agent["kind"] != "vision" or not agent.get("files", True):
            raise Failure("该连接未授权图片理解", "configuration")
        images = [picture] if isinstance(picture, str) else picture
        parts.extend(map(_image, images))
    body = {"contents": [{"role": "user", "parts": parts}]}
    output = []
    finished = False
    counts = {}
    async with (
        httpx.AsyncClient(
            headers=_headers(key), timeout=None, follow_redirects=False
        ) as client,
        client.stream("POST", url, json=body) as response,
    ):
        response.raise_for_status()
        async for event in _events(response):
            metadata = event.get("usageMetadata")
            if isinstance(metadata, dict):
                counts.update(metadata)
                _usage(counts, usage)
            if event.get("error") is not None:
                raise Failure("Gemini 服务返回错误")
            feedback = event.get("promptFeedback") or {}
            if feedback.get("blockReason") or _blocked(feedback):
                raise Failure("Gemini 拦截了本次输入", "blocked")
            candidates = event.get("candidates")
            if not candidates:
                continue  # Usage-only events can follow the terminal candidate.
            candidate = candidates[0]
            if _blocked(candidate):
                raise Failure("Gemini 拦截了本次内容", "blocked")
            reason = candidate.get("finishReason")
            _finish(reason)
            content = candidate.get("content") or {}
            if (
                finished
                or candidate.get("index", 0) != 0
                or content.get("role", "model") != "model"
            ):
                raise Failure("Gemini 返回了意外的候选", "invalid_response")
            finished = reason == "STOP"
            for part in content.get("parts", []):
                text = part.get("text")
                if part.get("thought") or not text:
                    continue
                if not isinstance(text, str):
                    raise Failure("Gemini 文本格式无效", "invalid_response")
                output.append(text)
                if emit:
                    emit(text)
    answer = "".join(output)
    if not answer.strip():
        raise Failure("Gemini 未返回有效回答", "empty")
    if not finished:
        raise Failure("Gemini 响应未完整结束，请重试", "incomplete")
    return answer


ADAPTER = Adapter(
    "Gemini 原生", ("chat", "vision"), generate, discover,
    streaming=True, max_images=MAX_IMAGES,
)
