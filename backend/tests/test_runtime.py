import asyncio, json
import httpx
from .test_service import setup, connection
from backend.app import providers, routing, ollama, hardware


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
