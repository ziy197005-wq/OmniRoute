import asyncio, json, time
import pytest
from backend.app import main, ollama, providers, routing, store


connection = dict(
    provider="custom", model="model", name="a", url="http://localhost:9000/v1"
)


@pytest.mark.parametrize(
    "provider,kind,url,expected",
    [
        ("Claude", "chat", "https://example.invalid/v1", "openai"),
        ("Gemini", "vision", "https://example.invalid/v1", "openai"),
        ("Ollama", "chat", ollama.BASE, "ollama"),
        ("Ollama", "vision", ollama.ENDPOINT + "/", "ollama"),
        ("Ollama", "image", ollama.ENDPOINT, "openai"),
        ("Ollama", "chat", "https://example.invalid/v1", "openai"),
        ("custom", "chat", ollama.ENDPOINT, "openai"),
        ("Codex CLI", "codex", "", "cli"),
        ("Codex + Ollama", "codex", "", "cli"),
        ("Claude Code", "claude", "", "cli"),
    ],
)
def test_legacy_protocol(client, provider, kind, url, expected):
    old = dict(connection, provider=provider, kind=kind, url=url)
    assert store.Connection(**old).protocol == expected
    store.put("agent", "old", dict(old, id="old", cipher=""))
    agent = client.get("/api/state").json()["agents"][0]
    assert agent["protocol"] == expected
    assert ollama.native(agent) == (expected == "ollama")
    assert "protocol" not in json.loads(
        store.sql("select body from items where kind='agent'")[0][0]
    )


def test_protocol_gate_and_history(client, monkeypatch):
    async def mock(*args):
        return "ok"

    monkeypatch.setattr(providers, "request", mock)
    old = dict(connection, provider="Ollama", url=ollama.ENDPOINT, kind="chat")
    store.put("agent", "old", dict(old, id="old", cipher="", history=True, files=True))
    store.put(
        "log",
        "past",
        dict(
            agent="old",
            role="执行",
            ok=False,
            elapsed=1,
            at=time.time(),
            input=7,
            output=1,
        ),
    )
    assert client.post("/api/settings", json=dict(smart=False, pool=["old"])).is_success
    assert client.post("/api/plan", json={"text": "hi"}).is_success
    assert client.get("/api/state").json()["profiles"]["old"]["calls"] == 1
    compatible = dict(old, protocol="openai")

    def ticket(config):
        return client.post("/api/test", json=config).json()["ticket"]

    def edit(config, token):
        return client.post(
            "/api/agents", json=dict(connection=config, ticket=token, replace="old")
        )

    assert edit(dict(old, protocol="ollama"), ticket(old)).is_success
    assert client.get("/api/state").json()["profiles"]["old"]["calls"] == 1
    token = ticket(old)
    assert edit(compatible, token).status_code == 400
    assert edit(old, token).status_code == 400
    plan = client.post("/api/plan", json={"text": "hi"}).json()
    assert edit(compatible, ticket(compatible)).is_success
    assert (
        client.post("/api/run", json=dict(id=plan["id"], agents=["old"])).status_code
        == 400
    )
    state = client.get("/api/state").json()
    agent = state["agents"][0]
    assert agent["revision"] and agent["protocol"] == "openai"
    assert not ollama.native(agent)
    assert state["profiles"]["old"]["calls"] == 0
    assert state["budget"]["tokens"] == 8
    s = store.Settings(pool=["old", "b"], fallback="b", cooldown=60)
    models = {"old": agent, "b": dict(name="b")}
    assert (
        routing.execution_order(dict(agent="old", choices=s.pool), s, models, False)[0]
        == s.pool
    )
    asyncio.run(providers.call(agent, "hi", "执行", 3))
    state = client.get("/api/state").json()
    assert state["profiles"]["old"]["calls"] == 1
    assert state["logs"][0]["revision"] == agent["revision"]
    assert state["logs"][0]["protocol"] == "openai"
    assert edit(old, ticket(old)).is_success
    assert store.get("agent", "old")["revision"] != agent["revision"]
    assert client.get("/api/state").json()["profiles"]["old"]["calls"] == 0


def test_reject_unknown_protocols_and_mismatches(client):
    assert set(client.get("/api/state").json()["protocols"]) == {
        "openai",
        "ollama",
        "cli",
        "anthropic",
        "gemini",
    }
    for fields in [
        dict(protocol="future"),
        dict(protocol="cli"),
        dict(protocol="openai", kind="codex", url=""),
        dict(protocol="ollama"),
        dict(protocol="ollama", kind="image", url=ollama.ENDPOINT),
        dict(protocol="anthropic", kind="image", url="https://api.anthropic.com/v1"),
        dict(protocol="gemini", kind="image"),
    ]:
        for path in ("models", "test"):
            assert (
                client.post("/api/" + path, json={**connection, **fields}).status_code
                == 422
            )


def setup(monkeypatch, c, smart=False):
    async def mock(a, prompt, picture, usage, emit):
        if "候选模型" in prompt:
            items = [
                dict(
                    title=str(i),
                    instruction="step" + str(i),
                    agent=a["id"],
                    type="simple",
                )
                for i in range(2 if "拆解为" in prompt else 1)
            ]
            return json.dumps(dict(tasks=items))
        return "answer"

    monkeypatch.setattr(providers, "request", mock)
    token = c.post("/api/test", json=connection).json()["ticket"]
    id = c.post("/api/agents", json=dict(ticket=token, connection=connection)).json()[
        "id"
    ]
    s = dict(pool=[id], smart=smart, router=id, planner=id)
    assert c.post("/api/settings", json=s).is_success
    return id, s


def test_test_gate(client, monkeypatch):
    c = client
    assert (
        c.post("/api/agents", json=dict(ticket="x", connection=connection)).status_code
        == 400
    )
    setup(monkeypatch, c)
    for field in ["key", "name", "model", "provider"]:
        token = c.post("/api/test", json=connection).json()["ticket"]
        assert (
            c.post(
                "/api/agents",
                json=dict(ticket=token, connection={**connection, field: "changed"}),
            ).status_code
            == 400
        )
    token = c.post("/api/test", json=connection).json()["ticket"]
    main.tickets[token] = (time.monotonic() - 1, b"")
    assert (
        c.post(
            "/api/agents", json=dict(ticket=token, connection=connection)
        ).status_code
        == 400
    )

    async def broken(*args):
        raise providers.Failure("bad connection")

    monkeypatch.setattr(providers, "request", broken)
    assert "ticket" not in c.post("/api/test", json=connection).json()
    assert (
        c.get("/api/state", headers={"origin": "https://example.com"}).status_code
        == 403
    )
    assert "cipher" not in c.get("/api/state").text


def test_local_sequence(client, monkeypatch):
    c = client
    id, s = setup(monkeypatch, c)
    seen = []

    async def mock(a, prompt, picture, usage, emit):
        seen.append(prompt)
        return "result" + str(len(seen))

    monkeypatch.setattr(providers, "request", mock)
    p = c.post("/api/plan", json={"text": "详细分析并写文案"}).json()
    assert p["confirm"] and len(p["tasks"]) == 2 and not seen
    assert (
        c.post("/api/run", json=dict(id=p["id"], agents=["x", id])).status_code == 400
    )
    resp = c.post("/api/run", json=dict(id=p["id"], agents=[id, id], remember=True))
    assert resp.is_success and "result1" in seen[1]
    assert (
        c.get("/api/chats/" + p["chat"]).json()["turns"][0]["tasks"][1]["output"]
        == "result2"
    )
    assert c.post("/api/run", json=dict(id=p["id"], agents=[id, id])).status_code == 400


@pytest.mark.parametrize("decision,peak", [("serial", 1), ("parallel", 2), ("", 2)])
def test_multi(client, monkeypatch, decision, peak):
    c = client
    id, s = setup(monkeypatch, c)
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    p = c.post("/api/plan", json=dict(text="组合任务", multi=True, agent=id)).json()
    assert p["mode"] == "multi"
    count = high = 0
    seen = []

    async def mock(a, prompt, picture, usage, emit):
        nonlocal count, high
        seen.append(prompt)
        count += 1
        high = max(count, high)
        await asyncio.sleep(0.05)
        count -= 1
        return "result"

    monkeypatch.setattr(providers, "request", mock)
    b = dict(id=p["id"], agents=[id, id])
    if decision:
        monkeypatch.setattr(routing, "resources", lambda: dict(low=True))
        assert c.post("/api/run", json=b).status_code == 409 and not seen
    assert c.post("/api/run", json={**b, "decision": decision}).is_success
    assert high == peak and sorted(seen) == ["独立任务：0\nstep0", "独立任务：1\nstep1"]


def test_manual_and_smart(client, monkeypatch):
    id, s = setup(monkeypatch, client, True)
    assert client.post("/api/plan", json=dict(text="hi")).json()["mode"] == "smart"
    assert (
        client.post("/api/plan", json=dict(text="hi", agent=id)).json()["mode"]
        == "manual"
    )
    assert (
        client.post("/api/plan", json=dict(text="hi", agent="unknown")).status_code
        == 400
    )
    assert client.post("/api/settings", json={**s, "pool": []}).is_success
    assert client.post("/api/plan", json=dict(text="hi", agent=id)).status_code == 400
