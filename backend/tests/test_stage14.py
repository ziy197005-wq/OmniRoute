import json
import pytest
from backend.app import store, jobs, providers, main, routing
from .test_service import setup, connection
from .test_workspace import project, register


def test_queue_control(client, monkeypatch):
    a, _ = setup(monkeypatch, client)
    items = [dict(id="one", text="first"), dict(id="two", text="second", after=["one"])]
    for invalid in [items[::-1], items * 2, [dict(id="a", text="self", after=["a"])]]:
        assert (
            client.put("/api/queue", json=dict(version="0", items=invalid)).status_code
            == 422
        )
    doc = client.put("/api/queue", json=dict(version="0", items=items)).json()
    assert client.put("/api/queue", json=dict(version="0", items=[])).status_code == 400

    def plan(key, text):
        return client.post(
            "/api/plan", json=dict(text=text, queueId=key, queueVersion=doc["version"])
        )

    assert plan("two", "second").status_code == 400
    assert plan("one", "different").status_code == 400
    p = plan("one", "first").json()
    stale = plan("one", "first").json()
    assert client.post("/api/run", json=dict(id=p["id"], agents=[a])).is_success
    assert (
        client.post("/api/run", json=dict(id=stale["id"], agents=[a])).status_code
        == 400
    )
    doc = client.get("/api/queue").json()
    assert len(doc["items"]) == 1 and doc["items"][0]["after"] == []
    assert plan("two", "second").is_success


@pytest.mark.parametrize("state", ["interrupted", "done", "failed"])
def test_recovery(client, state):
    row = dict(
        id="x",
        text="hello",
        agent="",
        multi=False,
        after=[],
        status="running",
        turn="turn",
        chat="chat",
    )
    deps = dict(
        id="y", text="wait", agent="", multi=False, after=["x"], status="pending"
    )
    jobs.save([row, deps])
    if state != "interrupted":
        store.put(
            "chat", "chat", dict(turns=[dict(id="turn", tasks=[dict(status=state)])])
        )
    doc = client.get("/api/queue").json()
    assert client.get("/api/queue").json() == doc
    if state == "done":
        assert len(doc["items"]) == 1 and doc["items"][0]["after"] == []
    else:
        assert doc["items"][0]["status"] == state and doc["items"][1]["after"] == ["x"]
        data = main.Input(text="wait", queueId="y", queueVersion=doc["version"])
        with pytest.raises(providers.Failure):
            jobs.check(data, set())
        retried = client.put("/api/queue", json={**doc, "retry": "x"}).json()
        assert (
            retried["items"][0]["status"] == "pending"
            and "chat" not in retried["items"][0]
        )


def test_config_backup(client, monkeypatch):
    a, s = setup(monkeypatch, client)
    b = register(client)
    client.post("/api/settings", json={**s, "timeout": 51})
    data = client.get("/api/config").json()
    assert data["history"][0]["config"]["settings"]["timeout"] == 120
    current = data["current"]
    assert set(current["links"][0]) == {
        "name",
        "kind",
        "model",
        "provider",
        "id",
        "protocol",
    }
    assert current["links"][0]["protocol"] == "openai"
    assert connection["url"] not in json.dumps(data)
    assert (
        client.post(
            "/api/config/preview", json=dict(config=current, mapping={})
        ).status_code
        == 400
    )
    mapped = client.post(
        "/api/config/preview", json=dict(config=current, mapping={a: b})
    ).json()
    assert mapped["router"] == mapped["planner"] == mapped["pool"][0] == b
    assert store.settings().router == a
    current["links"][0]["key"] = "never import"
    assert client.post("/api/config/inspect", json=current).status_code == 422
    for _ in range(12):
        assert client.post("/api/config/backup", json={}).is_success
    assert len(client.get("/api/config").json()["history"]) == 10


def test_protocol_mapping_and_legacy_import(client, monkeypatch):
    a, _ = setup(monkeypatch, client)
    current = client.get("/api/config").json()["current"]
    link = current["links"][0]
    body = dict(config=current, mapping={a: a})
    link["protocol"] = "unknown"
    assert client.post("/api/config/inspect", json=current).status_code == 422
    link["protocol"] = "ollama"
    assert client.post("/api/config/preview", json=body).status_code == 400
    del link["protocol"]
    assert client.post("/api/config/inspect", json=current).is_success
    assert client.post("/api/config/preview", json=body).json()["router"] == a
    assert store.get("agent", a)["protocol"] == "openai"


@pytest.mark.parametrize(
    "path,source,ok",
    [
        ("a.py", "def f():\n pass", True),
        ("a.py", "def (", False),
        ("a.json", '{"x":}', False),
        ("a.toml", "[test", False),
        ("a.txt", "<<<<<<< main", False),
        ("a.json", "NaN", False),
    ],
)
def test_local_analysis(client, path, source, ok):
    report = client.post("/api/analyze", json=dict(path=path, text=source)).json()
    assert bool(report["problem"]) != ok
    if ok:
        assert report["symbols"] == ["f L1"]


def test_tool_boundary(client, monkeypatch):
    a, s = setup(monkeypatch, client)
    b = register(client)
    client.post("/api/settings", json={**s, "pool": [a, b], "distribution": "balanced"})
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    model = store.get("agent", a)
    store.put("agent", a, {**model, "tools": "read"})
    p = client.post(
        "/api/plan", json=dict(text="review", multi=True, project=project())
    ).json()

    def run(access):
        grant = dict(grants=[[0], [1]], contents=["alpha", "beta"], tools=access)
        return client.post(
            "/api/run", json=dict(id=p["id"], agents=[a, b], grant=grant)
        )

    for access in [["check", "off"], ["read", "read"], ["bad", "off"], ["read"]]:
        assert run(access).status_code == 400
    seen = []

    async def reply(agent, prompt, *args):
        seen.append((agent["id"], prompt))
        if prompt.startswith("选择项目工具"):
            return '{"tool":"find","query":"alpha"}'
        return "ok"

    monkeypatch.setattr(providers, "request", reply)
    assert run(["read", "off"]).is_success
    assert len(seen) == 3
    assert not any("beta" in x or "b.ts" in x for agent, x in seen if agent == a)
    assert not any("alpha" in x or "src/a.py" in x for agent, x in seen if agent == b)
    result = client.get("/api/chats/" + p["chat"]).json()
    assert result["turns"][0]["tasks"][0]["tool"]["name"] == "文本检索"
    assert "alpha" not in json.dumps(result)


def test_reject_ungranted_tool_call(client, monkeypatch):
    a, _ = setup(monkeypatch, client)
    store.put("agent", a, {**store.get("agent", a), "tools": "read"})
    p = client.post("/api/plan", json=dict(text="review", project=project())).json()

    async def invalid(*args):
        return '{"tool":"validate","query":""}'

    monkeypatch.setattr(providers, "request", invalid)
    grant = dict(grants=[[0, 1]], contents=["alpha", "beta"], tools=["read"])
    client.post("/api/run", json=dict(id=p["id"], agents=[a], grant=grant))
    task = client.get("/api/chats/" + p["chat"]).json()["turns"][0]["tasks"][0]
    assert task["status"] == "error" and "已拒绝" in task["output"]
