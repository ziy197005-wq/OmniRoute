import asyncio
import json
import os
import shutil
import tempfile
import time
import uuid

import httpx

from .store import put, reveal, settings
from . import budget
from . import ollama


class Failure(Exception):
    pass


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


async def request(agent, prompt, picture, usage, emit):
    kind = agent["kind"]
    if kind in ("codex", "claude"):
        return await cli(agent, prompt)
    key = agent["key"] if "key" in agent else reveal(agent["id"], agent["cipher"])
    headers = {"Authorization": "Bearer " + key} if key else {}
    if ollama.native(agent):
        try:
            return await ollama.chat(agent, prompt, picture, usage, emit, headers)
        except OverflowError:
            raise Failure("Ollama 上下文已满，请减少历史轮数或缩短输入")
        except ValueError:
            raise Failure("Ollama 未完整返回结果，请检查模型能力和本机资源")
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
                {"type": "image_url", "image_url": {"url": picture}},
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
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == "[DONE]":
                        break
                    if not payload:
                        continue
                    chunk = json.loads(payload)
                    if "error" in chunk:
                        raise Failure("流式调用失败")
                    usage.update(chunk.get("usage") or {})
                    for choice in chunk.get("choices", []):
                        s = choice.get("delta", {}).get("content")
                        if s:
                            parts.append(s)
                            if emit:
                                emit(s)
                return "".join(parts)
            await response.aread()
            obj = response.json()
            usage.update(obj.get("usage") or {})
            return obj["choices"][0]["message"]["content"]


class BudgetExceeded(Failure):
    pass


def check_budget(s):
    if s.stopBudget and (s.tokenBudget or s.usdBudget) and budget.report(s)["blocked"]:
        raise BudgetExceeded("本月已达到预算，请在路由控制的高级设置中调整限额")


async def call(a, prompt, role, timeout, chat="", picture="", emit=None):
    if role != "测试":
        check_budget(settings())
    start = time.time()
    clock = time.monotonic()
    usage = {}
    ok = False
    cancelled = False
    try:
        async with asyncio.timeout(timeout):
            answer = await request(a, prompt, picture, usage, emit)
        if not isinstance(answer, str) or not answer.strip():
            raise Failure("模型未返回内容")
        ok = True
        return answer
    except asyncio.CancelledError:
        cancelled = True
        raise
    except (TimeoutError, httpx.TimeoutException):
        raise Failure("调用超时，请调整超时时间")
    except httpx.HTTPStatusError as e:
        raise Failure(
            f"服务返回 HTTP {e.response.status_code}，请检查密钥、模型 ID、地址和配额"
        )
    except httpx.RequestError:
        if ollama.native(a):
            raise Failure("无法连接本机 Ollama，请先启动 Ollama 服务")
        raise Failure("无法连接，请检查服务地址和网络")
    except Failure:
        raise
    except Exception:
        raise Failure("调用失败，请核对协议、模型权限和本地凭据")
    finally:
        i, o = usage.get("prompt_tokens"), usage.get("completion_tokens")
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
                cancelled=cancelled,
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
