import asyncio
import json
import os
import shutil
import tempfile

import httpx

from . import anthropic_native
from . import ollama
from .protocols import MAX_IMAGES, Adapter, Failure, protocol_for
from . import gemini_native


async def cli(agent, prompt):
    tool = agent["kind"]
    path = shutil.which(tool)
    if not path:
        raise Failure(f"未找到 {tool}，请先安装并登录，再重启服务")
    local = tool == "codex" and agent["provider"] == ollama.CODEX
    if local:
        try:
            installed = await ollama.inventory()
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
            raise Failure("请先启动本机 Ollama")
        if not any(a["model"] == agent["model"] for a in installed):
            raise Failure("请填写本机已安装的 Ollama 对话模型 ID")
    args = (
        [
            "exec",
            "--sandbox",
            "read-only",
            "--skip-git-repo-check",
            "--ephemeral",
            "--ignore-user-config",
            "--disable",
            "multi_agent",
            "--disable",
            "unified_exec",
            "--disable",
            "shell_tool",
            "--disable",
            "plugins",
            "--disable",
            "apps",
        ]
        if tool == "codex"
        else [
            "-p",
            "--tools",
            "",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--mcp-config",
            '{"mcpServers":{}}',
        ]
    )
    if local:
        args.extend(["--oss", "--local-provider", "ollama"])
    if agent["model"]:
        args.extend(["--model", agent["model"]])
    if tool == "codex":
        args.append("-")
    if path.lower().endswith((".cmd", ".bat")):
        # Use the installed JS entry point, never evaluate user input through cmd.exe.
        entry = os.path.join(
            os.path.dirname(path),
            "node_modules",
            "@anthropic-ai",
            "claude-code",
            "cli.js",
        )
        if tool != "claude" or not os.path.isfile(entry):
            raise Failure("请安装原生 CLI 可执行文件")
        path, args = shutil.which("node"), [entry, *args]
    with tempfile.TemporaryDirectory() as wd:
        env = None
        if local:
            env = {
                k: v
                for k, v in os.environ.items()
                if k.upper()
                in {
                    "PATH",
                    "PATHEXT",
                    "SYSTEMROOT",
                    "WINDIR",
                    "TEMP",
                    "TMP",
                    "HOME",
                    "USERPROFILE",
                    "LOCALAPPDATA",
                    "APPDATA",
                    "COMSPEC",
                    "LANG",
                }
            }
            env.update(
                CODEX_HOME=wd,
                OLLAMA_HOST=ollama.BASE,
                CODEX_OSS_BASE_URL=ollama.ENDPOINT,
            )
        p = await asyncio.create_subprocess_exec(
            path,
            *args,
            cwd=wd,
            env=env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        try:
            raw, _ = await p.communicate(prompt.encode())
        finally:
            if p.returncode is None:
                p.kill()
                await p.wait()
        if p.returncode:
            if local:
                raise Failure(
                    "本机 Codex 调用失败，请检查 CLI 版本、模型和 Ollama 服务"
                )
            raise Failure(f"{tool} 调用失败，请核对版本、模型和本机登录状态")
        return raw.decode(errors="replace").strip()


async def generate_cli(agent, prompt, picture, usage, emit, key):
    return await cli(agent, prompt)


def bearer(key):
    return {"Authorization": "Bearer " + key} if key else {}


async def local_models(agent, key):
    try:
        async with asyncio.timeout(8):
            rows = await ollama.inventory()
    except (
        TimeoutError,
        httpx.HTTPError,
        KeyError,
        TypeError,
        ValueError,
        AttributeError,
    ):
        raise Failure("请先启动本机 Ollama 服务", "network")
    if not rows:
        raise Failure("本机 Ollama 中还没有支持对话的模型", "discovery")
    return {"models": [row["model"] for row in rows], "details": rows}


async def generate_local(agent, prompt, picture, usage, emit, key):
    try:
        return await ollama.chat(agent, prompt, picture, usage, emit, bearer(key))
    except OverflowError:
        raise Failure("Ollama 上下文已满，请减少历史轮数或缩短输入", "length")
    except ValueError:
        raise Failure("Ollama 未完整返回结果，请检查模型能力和本机资源", "incomplete")


async def compatible_models(agent, key):
    async with httpx.AsyncClient(timeout=12.0, headers=bearer(key)) as client:
        res = await client.get(agent["url"].rstrip("/") + "/models")
        res.raise_for_status()
        models = sorted(
            {
                row["id"]
                for row in res.json()["data"]
                if isinstance(row.get("id"), str) and row["id"].strip()
            }
        )
        return {"models": models}


def check_finish(reason):
    if reason == "length":
        raise Failure("模型输出达到长度限制，结果不完整", "length")
    if reason == "content_filter":
        raise Failure("模型服务拦截了本次内容", "blocked")
    if reason == "error":
        raise Failure("模型服务返回错误")


async def compatible(agent, prompt, picture, usage, emit, key):
    kind = agent["kind"]
    headers = bearer(key)
    url = agent["url"].rstrip("/")
    body = {"model": agent["model"]}
    async with httpx.AsyncClient(headers=headers, timeout=None) as client:
        if kind == "image":
            res = await client.post(
                url + "/images/generations", json={**body, "prompt": prompt, "n": 1}
            )
            res.raise_for_status()
            data = res.json()["data"][0]
            if data.get("b64_json"):
                return "data:image/png;base64," + data["b64_json"]
            if str(data.get("url", "")).startswith("https://"):
                return data["url"]
            raise Failure("图片服务未返回可用结果")
        content = (
            [
                {"type": "text", "text": prompt},
                *(
                    {"type": "image_url", "image_url": {"url": url}}
                    for url in ([picture] if isinstance(picture, str) else picture)
                ),
            ]
            if picture
            else prompt
        )
        body["messages"] = [{"role": "user", "content": content}]
        if emit:
            body["stream"] = True
            if agent["provider"] in ("OpenAI", "DeepSeek", "Ollama"):
                body["stream_options"] = {"include_usage": True}
        async with client.stream(
            "POST", url + "/chat/completions", json=body
        ) as response:
            response.raise_for_status()
            if "text/event-stream" in response.headers.get("content-type", ""):
                parts = []
                finished = False
                reason = None
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == "[DONE]":
                        finished = True
                        break
                    if not payload:
                        continue
                    chunk = json.loads(payload)
                    if chunk.get("error") is not None:
                        raise Failure("流式调用失败")
                    usage.update(chunk.get("usage") or {})
                    for choice in chunk.get("choices", []):
                        if choice.get("finish_reason"):
                            reason = choice["finish_reason"]
                            finished = True
                        s = choice.get("delta", {}).get("content")
                        if s:
                            parts.append(s)
                            if emit:
                                emit(s)
                if not finished:
                    raise Failure("流式响应中断，请重新尝试", "incomplete")
                check_finish(reason)
                return "".join(parts)
            await response.aread()
            obj = response.json()
            if obj.get("error") is not None:
                raise Failure("模型服务返回错误")
            usage.update(obj.get("usage") or {})
            check_finish(obj["choices"][0].get("finish_reason"))
            return obj["choices"][0]["message"]["content"]


ADAPTERS = {
    "anthropic": anthropic_native.ADAPTER,
    "openai": Adapter(
        "OpenAI 兼容",
        ("chat", "vision", "image"),
        compatible,
        compatible_models,
        streaming=True,
        max_images=MAX_IMAGES,
    ),
    "ollama": Adapter(
        "Ollama 本机原生",
        ("chat", "vision"),
        generate_local,
        local_models,
        streaming=True,
        endpoints=(ollama.BASE, ollama.ENDPOINT),
        max_images=MAX_IMAGES,
    ),
    "cli": Adapter("本机 CLI", ("codex", "claude"), generate_cli),
    "gemini": gemini_native.ADAPTER,
}


def select(agent):
    adapter = ADAPTERS.get(protocol_for(agent))
    if not adapter or agent["kind"] not in adapter.kinds:
        raise Failure("协议不可用或不支持此模型能力", "configuration")
    if adapter.endpoints and agent["url"].rstrip("/") not in adapter.endpoints:
        raise Failure("协议与服务地址不匹配", "configuration")
    return adapter


def catalog():
    return {
        key: dict(
            label=a.label,
            kinds=a.kinds,
            discovery=a.discover is not None,
            streaming=a.streaming,
            endpoints=a.endpoints,
        )
        for key, a in ADAPTERS.items()
    }
