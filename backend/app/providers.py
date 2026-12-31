import asyncio
import time
import uuid

import httpx

from .store import put, reveal, settings
from . import adapters, budget, ollama
from .protocols import MAX_IMAGES, Failure, protocol_for


async def discover(connection):
    agent = connection.model_dump(exclude={"key"})
    adapter = adapters.select(agent)
    if not adapter.discover:
        raise Failure("此协议不提供列表，请手动填写模型 ID", "discovery")
    try:
        async with asyncio.timeout(12):
            result = await adapter.discover(agent, connection.key)
        if result["models"]:
            return result
    except Failure:
        raise
    except (
        TimeoutError,
        httpx.HTTPError,
        ValueError,
        KeyError,
        AttributeError,
        TypeError,
    ):
        pass
    raise Failure("未能读取模型列表，请核对地址和密钥，或手动填写模型 ID", "discovery")


def credentials(agent):
    config = dict(agent)
    key = config.pop("key", None)
    cipher = config.pop("cipher", "")
    if key is None and cipher:
        key = reveal(agent["id"], cipher)
    return config, key or ""


async def check_listing(agent):
    """Saved connections only. No inference fallback, ticket or call ledger."""
    check_budget(settings())
    discover = adapters.select(agent).discover
    if not discover:
        raise Failure("此协议不支持模型列表", "configuration")
    config, key = credentials(agent)
    result = await discover(config, key)
    if not isinstance(result["models"], list):
        raise Failure("模型列表格式异常", "invalid_response")
    if agent["model"] not in result["models"]:
        raise Failure("列表中未找到此模型 ID", "not_listed")


def image_limit(agent):
    if agent["kind"] != "vision" or not agent.get("files", True):
        return 0
    adapter = adapters.ADAPTERS.get(protocol_for(agent))
    if not adapter or "vision" not in adapter.kinds:
        return 0
    return min(MAX_IMAGES, adapter.max_images)


async def request(agent, prompt, picture, usage, emit):
    adapter = adapters.select(agent)
    if picture:
        count = 1 if isinstance(picture, str) else len(picture)
        limit = image_limit(agent)
        if not limit:
            raise Failure("该模型不支持图片理解或未授权附件", "configuration")
        if count > limit:
            raise Failure(f"该模型每项最多接收 {limit} 张图片，请分开发送", "configuration")
    config, key = credentials(agent)
    if not adapter.streaming or agent["kind"] == "image":
        emit = None
    return await adapter.generate(config, prompt, picture, usage, emit, key)


class BudgetExceeded(Failure):
    pass


def check_budget(s):
    if s.stopBudget and (s.tokenBudget or s.usdBudget) and budget.report(s)["blocked"]:
        raise BudgetExceeded(
            "本月已达到预算，请在路由控制的高级设置中调整限额", "budget"
        )


def token_count(value):
    return value if type(value) is int and value >= 0 else None


async def call(a, prompt, role, timeout, chat="", picture="", emit=None):
    if role != "测试":
        check_budget(settings())
    start = time.time()
    clock = time.monotonic()
    usage = {}
    ok = False
    error = None
    try:
        async with asyncio.timeout(timeout):
            answer = await request(a, prompt, picture, usage, emit)
        if not isinstance(answer, str) or not answer.strip():
            raise Failure("模型未返回内容", "empty")
        ok = True
        return answer
    except asyncio.CancelledError:
        error = "cancelled"
        raise
    except (TimeoutError, httpx.TimeoutException):
        error = "timeout"
        raise Failure("调用超时，请调整超时时间", error)
    except httpx.HTTPStatusError as e:
        status = e.response.status_code
        error = {401: "auth", 403: "auth", 429: "rate_limit"}.get(status, "http")
        if status in (400, 413, 422) and isinstance(picture, list) and len(picture) > 1:
            raise Failure(
                f"服务拒绝多图请求（HTTP {status}），请确认模型支持多图并核对数量、大小，或分开发送",
                error,
            ) from None
        raise Failure(f"服务返回 HTTP {status}，请检查密钥、模型 ID、地址和配额", error)
    except httpx.RequestError:
        error = "network"
        if ollama.native(a):
            raise Failure("无法连接本机 Ollama，请先启动 Ollama 服务", error)
        raise Failure("无法连接，请检查服务地址和网络", error)
    except Failure as exc:
        error = exc.code
        raise
    except Exception:
        error = "invalid_response"
        raise Failure("调用失败，请核对协议、模型权限和本地凭据", error)
    finally:
        i = token_count(usage.get("prompt_tokens"))
        o = token_count(usage.get("completion_tokens"))
        cost = None
        if all(
            isinstance(x, (float, int))
            for x in [i, o, a.get("priceIn"), a.get("priceOut")]
        ):
            cost = (i * a["priceIn"] + o * a["priceOut"]) / 1_000_000
        log_id = a.get("_execution") or uuid.uuid4().hex
        put(
            "log",
            log_id,
            dict(
                id=log_id,
                agent=a.get("id"),
                revision=a.get("revision"),
                protocol=protocol_for(a),
                errorCode=error,
                cancelled=error == "cancelled",
                name=a["name"],
                role=role,
                chat=chat,
                ok=ok,
                at=start,
                elapsed=round(time.monotonic() - clock, 3),
                input=i,
                output=o,
                cost=cost,
            ),
        )
