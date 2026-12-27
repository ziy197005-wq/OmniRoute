import asyncio, json
import httpx
import pytest
from .test_service import setup, connection
from backend.app import adapters, providers, routing, ollama, hardware, store
from backend.app.protocols import Adapter


def mock_http(monkeypatch, handler):
    cls = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: cls(transport=httpx.MockTransport(handler), **kw),
    )


def test_registered_adapter_roundtrip(client, monkeypatch):
    seen = []

    async def discover(agent, key):
        assert "key" not in agent and key == "fixture"
        return {"models": ["demo"]}

    async def generate(agent, prompt, picture, usage, emit, key):
        assert "key" not in agent and "cipher" not in agent and key == "fixture"
        seen.append((prompt, picture, bool(emit)))
        if emit:
            emit("ok")
        usage.update(prompt_tokens=5, completion_tokens=1)
        return "ok"

    monkeypatch.setitem(
        adapters.ADAPTERS,
        "fixture",
        Adapter("模拟", ("chat",), generate, discover, streaming=True),
    )
    config = dict(connection, protocol="fixture", key="fixture", priceIn=1, priceOut=3)
    assert client.post("/api/models", json=config).json() == {"models": ["demo"]}
    assert not seen and not store.all_items("log")
    token = client.post("/api/test", json=config).json()["ticket"]
    monkeypatch.setattr("backend.app.main.protect", lambda id, key: "sealed")
    monkeypatch.setattr(
        providers, "reveal", lambda id, cipher: "fixture" if cipher == "sealed" else ""
    )
    id = client.post("/api/agents", json=dict(connection=config, ticket=token)).json()[
        "id"
    ]
    agent = store.get("agent", id)
    chunks = []
    assert (
        asyncio.run(providers.call(agent, "hello", "执行", 3, emit=chunks.append))
        == "ok"
    )
    assert seen == [("Reply only OK", "", False), ("hello", "", True)]
    assert chunks == ["ok"]
    log = store.all_items("log")[0]
    assert log["protocol"] == "fixture" and log["cost"] == 0.000008
    with pytest.raises(providers.Failure, match="不支持图片"):
        asyncio.run(
            providers.call(agent, "hi", "执行", 3, picture="data:image/png;base64,YQ==")
        )
    assert len(seen) == 2


def test_compatible_image_and_manual_model(client, monkeypatch):
    def serve(req):
        if req.url.path == "/v1/models":
            return httpx.Response(404, text="private")
        assert req.url.path == "/v1/images/generations"
        assert json.loads(req.content) == {"model": "model", "prompt": "demo", "n": 1}
        return httpx.Response(200, json={"data": [{"b64_json": "YQ=="}]})

    mock_http(monkeypatch, serve)
    agent = dict(connection, kind="image")
    response = client.post("/api/models", json=agent)
    assert (
        response.status_code == 400
        and "手动填写" in response.text
        and "private" not in response.text
    )
    assert (
        asyncio.run(providers.call(agent, "demo", "执行", 3))
        == "data:image/png;base64,YQ=="
    )
    assert store.all_items("log")[0]["cost"] is None


@pytest.mark.parametrize("stream", [True, False])
def test_abnormal_finish_with_usage(client, monkeypatch, stream):
    def serve(req):
        if stream:
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text='data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\n'
                'data: {"choices":[],"usage":{"prompt_tokens":7}}\n\ndata: [DONE]\n\n',
            )
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {"content": "partial"},
                        "finish_reason": "content_filter",
                    }
                ],
                "usage": {"prompt_tokens": 7, "completion_tokens": -1},
            },
        )

    mock_http(monkeypatch, serve)
    with pytest.raises(providers.Failure) as error:
        asyncio.run(
            providers.call(
                dict(connection, kind="chat"),
                "hi",
                "执行",
                2,
                emit=list().append if stream else None,
            )
        )
    assert error.value.code == ("length" if stream else "blocked")
    log = store.all_items("log")[0]
    assert (
        not log["ok"]
        and log["input"] == 7
        and log["output"] is None
        and log["cost"] is None
    )


def test_protocol_discovery_and_generation(client, monkeypatch):
    paths = []
    picture = "data:image/png;base64,YQ=="

    def serve(req):
        paths.append(req.url.path)
        if req.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "local"}]})
        if req.url.path == "/api/show":
            return httpx.Response(200, json={"capabilities": ["completion", "vision"]})
        if req.url.path == "/v1/models":
            return httpx.Response(200, json={"data": [{"id": "other"}]})
        data = json.loads(req.content)
        if req.url.path == "/api/chat":
            assert data["messages"][0]["images"] == ["YQ=="]
            assert not data["stream"]
            return httpx.Response(
                200, json={"message": {"content": "ok"}, "done": True}
            )
        assert data["messages"][0]["content"][1]["image_url"]["url"] == picture
        if data.get("stream"):
            assert data["stream_options"]["include_usage"]
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text='data: {"choices":[{"delta":{"content":"a"}}]}\n\n'
                'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}\n\n'
                'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\n'
                "data: [DONE]\n\n",
            )
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "answer"}}],
                "usage": {"prompt_tokens": 0, "completion_tokens": 4},
            },
        )

    mock_http(monkeypatch, serve)
    local = dict(connection, provider="Ollama", url=ollama.ENDPOINT, kind="vision")
    compat = dict(local, protocol="openai", priceIn=1, priceOut=2)
    assert (
        client.post("/api/models", json=local).json()["details"][0]["kind"] == "vision"
    )
    assert client.post("/api/models", json=compat).json() == {"models": ["other"]}
    assert not store.all_items("log")
    assert asyncio.run(providers.call(local, "hi", "测试", 2, picture=picture)) == "ok"
    assert (
        asyncio.run(providers.call(compat, "hi", "规划", 2, picture=picture))
        == "answer"
    )
    chunks = []
    assert (
        asyncio.run(
            providers.call(compat, "hi", "执行", 2, picture=picture, emit=chunks.append)
        )
        == "ab"
    )
    assert chunks == ["a", "b"]
    assert paths == [
        "/api/tags",
        "/api/show",
        "/v1/models",
        "/api/chat",
        "/v1/chat/completions",
        "/v1/chat/completions",
    ]
    stream, plain, native = store.all_items("log")
    assert (stream["input"], stream["output"], stream["cost"]) == (2, 3, 0.000008)
    assert (plain["input"], plain["output"], plain["cost"]) == (0, 4, 0.000008)
    assert native["cost"] is None and native["protocol"] == "ollama"


@pytest.mark.parametrize("kind", ["codex", "claude"])
def test_cli_no_http(client, monkeypatch, kind):
    async def fake(agent, prompt):
        assert agent["kind"] == kind
        return "local"

    monkeypatch.setattr(adapters, "cli", fake)
    cli = dict(connection, kind=kind, url="")
    assert client.post("/api/models", json=cli).status_code == 400
    assert asyncio.run(providers.call(cli, "hi", "执行", 2)) == "local"
    assert store.all_items("log")[0]["protocol"] == "cli"


@pytest.mark.parametrize(
    "status,body,code",
    [
        (429, "private", "rate_limit"),
        (401, "private", "auth"),
        (200, 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', "incomplete"),
        (200, 'data: {"error":"private"}\n\n', "service"),
        (200, "data: [DONE]\n\n", "empty"),
        (200, "data: private\n\n", "invalid_response"),
    ],
)
def test_protocol_failure(client, monkeypatch, status, body, code):
    mock_http(
        monkeypatch,
        lambda req: httpx.Response(
            status, text=body, headers={"content-type": "text/event-stream"}
        ),
    )
    res = client.post("/api/test", json=dict(connection, key="private"))
    assert res.status_code == 400 and res.json()["code"] == code
    log = store.all_items("log")[0]
    assert not log["ok"] and log["errorCode"] == code
    assert "private" not in res.text + json.dumps(log)


def test_stream_cancellation_and_timeout(client, monkeypatch):
    async def run():
        started = asyncio.Event()

        async def serve(req):
            started.set()
            await asyncio.Event().wait()

        mock_http(monkeypatch, serve)
        agent = dict(connection, kind="chat")
        task = asyncio.create_task(
            providers.call(agent, "hi", "执行", 5, emit=lambda s: None)
        )
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        with pytest.raises(providers.Failure, match="超时"):
            await providers.call(agent, "hi", "执行", 0.01)

    asyncio.run(run())
    timeout, stopped = store.all_items("log")
    assert not timeout["cancelled"] and timeout["errorCode"] == "timeout"
    assert (
        stopped["cancelled"]
        and not stopped["ok"]
        and stopped["errorCode"] == "cancelled"
    )


def test_recheck_and_edit(client, monkeypatch):
    c = client
    id, _ = setup(monkeypatch, c)
    p = c.post("/api/plan", json={"text": "a"}).json()
    url = f"/api/agents/{id}/check"
    assert c.post(url).json()["ok"]
    change = {**connection, "name": "new", "model": "model2"}

    def edit(ticket):
        return c.post(
            "/api/agents", json=dict(ticket=ticket, connection=change, replace=id)
        )

    assert edit("").status_code == 400
    assert (
        edit(c.post("/api/test", json=connection).json()["ticket"]).status_code == 400
    )
    ticket = c.post("/api/test", json=change).json()["ticket"]
    assert edit(ticket).json() == {"id": id}
    assert edit(ticket).status_code == 400
    state = c.get("/api/state").json()
    assert state["settings"]["pool"] == [id] and state["agents"][0]["model"] == "model2"
    assert c.post("/api/run", json={"id": p["id"], "agents": [id]}).status_code == 400

    async def offline(*args):
        raise providers.Failure("offline")

    monkeypatch.setattr(providers, "request", offline)
    assert not c.post(url).json()["ok"]
    assert c.get("/api/state").json()["agents"][0]["health"]["error"] == "offline"


def test_discovery(client, monkeypatch):
    def serve(req):
        if req.url.path == "/api/tags":
            return httpx.Response(
                200,
                json={
                    "models": [
                        {"name": k}
                        for k in ("vision", "text", "embed", "remote", "test:cloud")
                    ]
                },
            )
        name = json.loads(req.content)["model"]
        assert name != "test:cloud"
        caps = {
            "vision": ["completion", "vision"],
            "text": ["completion"],
            "embed": ["embedding"],
            "remote": ["completion"],
        }
        return httpx.Response(
            200,
            json={
                "capabilities": caps[name],
                "remote_host": "cloud" if name == "remote" else "",
            },
        )

    cls = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: cls(transport=httpx.MockTransport(serve), **kw),
    )
    result = client.get("/api/local").json()
    assert result["online"]
    assert [(a["model"], a["kind"]) for a in result["models"]] == [
        ("vision", "vision"),
        ("text", "chat"),
    ]


def test_gpu_scoped_to_local_model(monkeypatch):
    monkeypatch.setattr(
        routing, "resources", lambda: dict(low=False, gpu=dict(low=True))
    )
    a = dict(provider="Ollama", url=ollama.ENDPOINT, kind="chat")
    for model, low in [(a, True), ({**a, "url": "https://example.org/v1"}, False)]:
        result = asyncio.run(routing.snapshot([dict(agent="a")], {"a": model}))
        assert result["low"] == low
    monkeypatch.setattr(hardware, "nv", None)
    assert hardware.gpu_memory() is None


def test_native_stream_and_schema(monkeypatch):
    schema = ollama.plan_schema(["A1"], True, 4, ["simple"])
    assert schema["properties"]["tasks"]["minItems"] == 2
    assert schema["properties"]["tasks"]["maxItems"] == 4

    def serve(req):
        data = json.loads(req.content)
        assert data["format"] == schema and not data["think"]
        assert data["messages"][-1]["images"] == ["YQ=="]
        return httpx.Response(
            200,
            text='{"message":{"content":"a","thinking":"ignored"}}\n{"done":true,"eval_count":3,"prompt_eval_count":5,"message":{"content":"b"}}\n',
        )

    cls = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: cls(transport=httpx.MockTransport(serve), **kw),
    )
    usage = {}
    chunks = []
    result = asyncio.run(
        ollama.chat(
            dict(model="demo", _schema=schema),
            "a",
            "data:image/png;base64,YQ==",
            usage,
            chunks.append,
            {},
        )
    )
    assert result == "ab" and chunks == ["a", "b"]
    assert usage == {"prompt_tokens": 5, "completion_tokens": 3}


def test_numeric_summary_check(client, monkeypatch):
    id, s = setup(monkeypatch, client)
    client.post("/api/settings", json={**s, "merge": True})
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    plan = client.post("/api/plan", json={"text": "two", "multi": True}).json()

    async def wrong(a, prompt, *args):
        if "已完成的独立任务" in prompt:
            return "7"
        return "5" if prompt.endswith("step0") else "9"

    monkeypatch.setattr(providers, "request", wrong)
    assert client.post("/api/run", json=dict(id=plan["id"], agents=[id, id])).is_success
    summary = client.get("/api/chats/" + plan["chat"]).json()["turns"][0]["summary"]
    assert "5" in summary and "9" in summary and "7" not in summary
