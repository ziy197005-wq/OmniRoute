import asyncio, json, time
import pytest
from fastapi.testclient import TestClient
from backend.app import main, providers, routing, store


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "HOME", tmp_path)
    store.sql(
        "create table items(kind text,id text,body text,ts real,primary key(kind,id))"
    )
    main.plans.clear()
    main.tickets.clear()
    with TestClient(main.app, headers={"X-OmniRoute": "1"}) as c:
        yield c


connection = dict(
    provider="custom", model="model", name="a", url="http://localhost:9000/v1"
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
    assert high == peak and sorted(seen) == ["step0", "step1"]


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
