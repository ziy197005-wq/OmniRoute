"""Native Ollama support for the local runtime. Compatible proxies stay on /v1."""

import asyncio
import json
import httpx

BASE = "http://127.0.0.1:11434"
ENDPOINT = BASE + "/v1"
CODEX = "Codex + Ollama"


def local_runtime(a):
    return native(a) or (a.get("kind") == "codex" and a.get("provider") == CODEX)


def native(a):
    if "protocol" in a:
        return a["protocol"] == "ollama"
    return (
        a.get("provider") == "Ollama"
        and a.get("url", "").rstrip("/") in (BASE, ENDPOINT)
        and a["kind"] in ("chat", "vision")
    )


async def inventory():
    async with httpx.AsyncClient(base_url=BASE, trust_env=False, timeout=4.0) as client:
        tags = await client.get("/api/tags")
        tags.raise_for_status()
        gate = asyncio.Semaphore(3)

        async def describe(row):
            model = row["name"]
            if (
                row.get("remote_host")
                or model.endswith("-cloud")
                or model.endswith(":cloud")
            ):
                return
            async with gate:
                try:
                    response = await client.post("/api/show", json={"model": model})
                    response.raise_for_status()
                    info = response.json()
                    caps = info.get("capabilities") or []
                    if info.get("remote_host") or "completion" not in caps:
                        return
                    return dict(
                        model=model,
                        kind="vision" if "vision" in caps else "chat",
                        size=row.get("size", 0),
                    )
                except (httpx.HTTPError, ValueError, TypeError, AttributeError):
                    return

        models = await asyncio.gather(
            *(
                describe(r)
                for r in tags.json()["models"]
                if isinstance(r.get("name"), str)
            )
        )
        return [x for x in models if x]


def plan_schema(ids, multi, limit, kinds):
    fields = {
        "title": {"type": "string", "minLength": 1},
        "agent": {"type": "string", "enum": ids},
        "type": {"type": "string", "enum": kinds},
    }
    if multi:
        fields["instruction"] = {"type": "string", "minLength": 1}
    item = {
        "type": "object",
        "properties": fields,
        "required": list(fields),
        "additionalProperties": False,
    }
    tasks = {
        "type": "array",
        "items": item,
        "minItems": 2 if multi else 1,
        "maxItems": limit if multi else 1,
    }
    return {
        "type": "object",
        "properties": {"tasks": tasks, "reason": {"type": "string"}},
        "required": ["tasks", "reason"],
        "additionalProperties": False,
    }


async def chat(agent, prompt, picture, usage, emit, headers):
    msg = dict(role="user", content=prompt)
    if picture:
        images = [picture] if isinstance(picture, str) else picture
        msg["images"] = [url.split(",", 1)[1] for url in images]
    messages = [msg]
    if agent.get("_system"):
        messages.insert(0, dict(role="system", content=agent["_system"]))
    payload = dict(
        model=agent["model"], messages=messages, stream=bool(emit), think=False
    )
    if agent.get("_system"):
        payload["options"] = {"temperature": 0}
    if agent.get("_schema"):
        payload.update(format=agent["_schema"], options={"temperature": 0})
    async with httpx.AsyncClient(
        base_url=BASE, trust_env=False, timeout=None, headers=headers
    ) as client:
        async with client.stream("POST", "/api/chat", json=payload) as res:
            res.raise_for_status()
            parts = []
            async for line in res.aiter_lines():
                if not line.strip():
                    continue
                data = json.loads(line)
                if "error" in data:
                    raise ValueError("Ollama generation failed")
                text = data.get("message", {}).get("content", "")
                if text:
                    parts.append(text)
                    if emit:
                        emit(text)
                if data.get("done"):
                    usage.update(
                        prompt_tokens=data.get("prompt_eval_count"),
                        completion_tokens=data.get("eval_count"),
                    )
                    if data.get("done_reason") == "length":
                        raise OverflowError()
                    return "".join(parts)
            raise ValueError("Ollama stream ended prematurely")
