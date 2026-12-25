import time
import pytest
from backend.app import providers, store, routing
from .test_service import setup, connection


def test_python_build_does_not_execute(client):
    res = client.post("/api/analyze", json=dict(path="demo.py", text="return 1"))
    assert "outside function" in res.json()["problem"]
    res = client.post(
        "/api/analyze", json=dict(path="demo.py", text="raise RuntimeError()")
    )
    assert not res.json()["problem"]


def register(client, name):
    c = {**connection, "name": name}
    ticket = client.post("/api/test", json=c).json()["ticket"]
    return client.post("/api/agents", json=dict(ticket=ticket, connection=c)).json()[
        "id"
    ]


def execute(client, **data):
    plan = client.post("/api/plan", json={"text": "hello", **data}).json()
    r = client.post(
        "/api/run", json={"id": plan["id"], "agents": [plan["tasks"][0]["agent"]]}
    )
    assert r.is_success
    return client.get("/api/chats/" + plan["chat"]).json()["turns"][0]["tasks"][0]


@pytest.mark.parametrize("key", ["tokenBudget", "usdBudget"])
def test_monthly_limit(client, monkeypatch, key):
    a, s = setup(monkeypatch, client)
    s.update({key: 100}, stopBudget=True)
    assert client.post("/api/settings", json=s).is_success
    store.put(
        "log",
        "previous",
        dict(at=time.time() - 40 * 86400, input=1000, output=2, cost=555, ok=True),
    )
    for amount in (79, 80, 100):
        store.put(
            "log",
            "known",
            dict(at=time.time(), input=amount - 1, output=1, cost=amount, ok=True),
        )
        info = client.get("/api/state").json()["budget"]
        assert info["tokens"] == info["cost"] == amount
        assert info["warning"] == (amount >= 80)
        assert info["blocked"] == (amount >= 100)
        assert info["missingTokens"] == 1
    assert client.post("/api/plan", json=dict(text="hello")).status_code == 400
    with pytest.raises(providers.BudgetExceeded):
        providers.check_budget(store.settings())
    assert client.post("/api/settings", json={**s, "stopBudget": False}).is_success
    assert execute(client)["status"] == "done"


def test_fallback_chain(client, monkeypatch):
    a, s = setup(monkeypatch, client)
    b, c = register(client, "b"), register(client, "c")
    s.update(pool=[a, b, c], fallback=b, extraFallbacks=[c], cooldown=60)
    assert (
        client.post("/api/settings", json={**s, "extraFallbacks": [b]}).status_code
        == 400
    )
    assert client.post("/api/settings", json=s).is_success
    calls = []

    async def request(agent, *args):
        calls.append(agent["id"])
        if agent["id"] != c:
            raise providers.Failure("busy")
        return "ok"

    monkeypatch.setattr(providers, "request", request)
    t = execute(client)
    assert calls == [a, b, c] and t["agent"] == c and len(t["failover"]) == 2
    calls.clear()
    assert execute(client)["agent"] == c and calls == [c]
    assert execute(client, agent=a)["status"] == "error" and calls == [c, a]
    models = store.agents()
    order = lambda: routing.execution_order(
        dict(agent=a, choices=[a, b, c]), store.settings(), models, False
    )[0]
    assert order() == [c]
    with monkeypatch.context() as clock:
        later = time.time() + 61
        clock.setattr(routing.time, "time", lambda: later)
        assert order() == [a, b, c]
    assert client.delete("/api/agents/" + c).is_success
    assert store.settings().extraFallbacks == []


@pytest.mark.parametrize("kind", ["image", "codex", "claude"])
def test_non_replayable_primary(kind):
    s = store.Settings(pool=["a", "b"], fallback="b", cooldown=60)
    task = dict(agent="a", choices=s.pool)
    models = {k: dict(kind=kind) for k in s.pool}
    assert routing.execution_order(task, s, models, False) == (["a"], [])


def test_failure_of_cli_backup_stops_dispatch(client, monkeypatch):
    a, s = setup(monkeypatch, client)
    b, c = register(client, "cli"), register(client, "other")
    store.put("agent", b, {**store.get("agent", b), "kind": "codex"})
    s.update(pool=[a, b, c], fallback=b, extraFallbacks=[c])
    assert client.post("/api/settings", json=s).is_success
    calls = []

    async def request(agent, *args):
        calls.append(agent["id"])
        raise providers.Failure("busy")

    monkeypatch.setattr(providers, "request", request)
    assert execute(client)["status"] == "error"
    assert calls == [a, b]
