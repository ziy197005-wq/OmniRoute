import json
import httpx
import pytest

from backend.app import performance, routing, store
from .test_service import setup, connection


def add(c, data, replace=""):
    ticket = c.post("/api/test", json=data).json()["ticket"]
    r = c.post(
        "/api/agents", json=dict(connection=data, ticket=ticket, replace=replace)
    )
    assert r.is_success
    return r.json()["id"]


def task(c, agent):
    p = c.post("/api/plan", json=dict(text="sample", agent=agent)).json()
    assert c.post("/api/run", json=dict(id=p["id"], agents=[agent])).is_success
    path = "/api/chats/" + p["chat"]
    return path, c.get(path).json()["turns"][0]["tasks"][0]


def test_feedback_and_revision(client, monkeypatch):
    c = client
    a, s = setup(monkeypatch, c, True)
    b = add(c, {**connection, "name": "other"})
    s.update(pool=[a, b], singlePreference="quality")
    assert c.post("/api/settings", json=s).is_success
    path, done = task(c, b)

    def stats():
        return c.get("/api/state").json()["profiles"][b]

    def vote(v):
        return c.post(
            path + "/feedback", json=dict(execution=done["execution"], rating=v)
        )

    assert stats()["calls"] == 1 and stats()["votes"] == 0
    assert vote(2).status_code == 422
    assert vote(1).is_success and vote(1).is_success
    assert stats()["votes"] == stats()["likes"] == 1
    assert c.get(path).json()["turns"][0]["tasks"][0]["rating"] == 1
    recommended = c.post("/api/plan", json=dict(text="explain")).json()["tasks"][0]
    assert recommended["agent"] == b and "好评 1/1" in recommended["source"]
    other, manual = task(c, a)
    assert manual["agent"] == a
    assert (
        c.post(
            other + "/feedback", json=dict(execution=done["execution"], rating=-1)
        ).status_code
        == 400
    )
    assert vote(-1).is_success and stats()["likes"] == 0 and stats()["votes"] == 1
    assert vote(0).is_success and stats()["votes"] == 0
    assert vote(1).is_success
    add(c, {**connection, "name": "renamed"}, b)
    assert stats()["likes"] == 1
    add(c, {**connection, "name": "renamed", "model": "different"}, b)
    assert stats()["calls"] == 0
    assert c.get(path).json()["turns"][0]["tasks"][0]["rating"] == 1


def test_profile_window_and_filters():
    base = dict(agent="a", revision="v1", role="执行", ok=True, elapsed=2)
    rows = [
        {**base, **extra}
        for extra in [
            dict(cancelled=True),
            dict(revision="old"),
            dict(role="汇总"),
            dict(role="测试"),
            dict(ok=False, elapsed=90),
            dict(rating=-1),
            dict(rating=1, elapsed=4),
        ]
    ]
    models = {"a": dict(revision="v1", priceIn=1, priceOut=3)}
    assert performance.profiles(models, rows)["a"] == dict(
        calls=3, successes=2, seconds=3, votes=2, likes=1, price=0.004
    )
    assert performance.profiles(models, [base] * 30 + rows)["a"]["votes"] == 0


@pytest.mark.parametrize(
    "strategy,winner", [("quality", "b"), ("speed", "a"), ("cost", "c"), ("auto", "b")]
)
def test_ranking(strategy, winner):
    stats = {
        k: dict(
            calls=12, successes=12, votes=10, likes=likes, seconds=seconds, price=price
        )
        for k, likes, seconds, price in [
            ("a", 1, 1, None),
            ("b", 10, 2, 0.003),
            ("c", 0, 4, 0.001),
        ]
    }
    assert performance.rank(list(stats), stats, strategy, {}, "a")[0] == winner


def test_boundaries_and_cold_start(client):
    models = {
        k: dict(kind="chat", provider="custom", url="https://" + k) for k in "abc"
    }
    models["c"]["health"] = {"ok": False}
    models["c"]["priceIn"] = models["c"]["priceOut"] = 0
    for strategy in performance.WEIGHTS:
        tasks = [
            dict(choices=list("abc"), agent="b"),
            dict(choices=list("abc"), agent="b"),
            dict(choices=["a"], agent="a"),
        ]
        routing.distribute(tasks, models, store.Settings(distribution=strategy))
        assert [t["agent"] for t in tasks] == ["b", "a", "a"]
    models["a"].update(priceIn=1, priceOut=2)
    t = dict(choices=list("abc"), agent="b")
    routing.distribute([t], models, store.Settings(distribution="cost"))
    assert t["agent"] == "a"
    assert performance.service(
        dict(provider="Codex + Ollama", kind="codex")
    ) == performance.service(
        dict(provider="Ollama", kind="vision", url="http://127.0.0.1:11434/v1")
    )


def test_cross_provider_http(client, monkeypatch):
    c = client
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    calls = []

    def handle(r):
        prompt = json.loads(r.content)["messages"][-1]["content"]
        answer = "ok"
        if "候选模型" in prompt:
            answer = json.dumps(
                dict(
                    tasks=[
                        dict(
                            title=str(i),
                            instruction=f"job{i}",
                            agent=first,
                            type="simple",
                        )
                        for i in range(3)
                    ]
                )
            )
        elif prompt.startswith("独立任务"):
            calls.append((r.url.host, prompt))
            answer = r.url.host
        return httpx.Response(
            200,
            json=dict(
                choices=[dict(message=dict(content=answer))],
                usage=dict(prompt_tokens=2, completion_tokens=5),
            ),
        )

    cls = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: cls(transport=httpx.MockTransport(handle), **kw),
    )

    def connect(name, host):
        return add(
            c,
            dict(
                provider="自定义",
                model="demo",
                name=name,
                url=f"https://{host}/v1",
                priceIn=1,
                priceOut=2,
            ),
        )

    first = connect("first", "a.invalid")
    second = connect("second", "a.invalid")
    third = connect("third", "b.invalid")
    s = dict(pool=[first, second, third], router=first, distribution="providers")
    assert c.post("/api/settings", json=s).is_success
    p = c.post("/api/plan", json=dict(text="mixed", multi=True)).json()
    ids = [t["agent"] for t in p["tasks"]]
    assert ids == [first, third, second]
    run = c.post("/api/run", json=dict(id=p["id"], agents=ids, decision="serial"))
    assert run.is_success
    assert calls == [
        (host, f"独立任务：{i}\njob{i}")
        for i, host in enumerate(["a.invalid", "b.invalid", "a.invalid"])
    ]
    tasks = c.get("/api/chats/" + p["chat"]).json()["turns"][0]["tasks"]
    assert all(t["startMs"] <= t["endMs"] and t["execution"] for t in tasks)
    assert (
        tasks[0]["endMs"]
        <= tasks[1]["startMs"]
        <= tasks[1]["endMs"]
        <= tasks[2]["startMs"]
    )
    logs = c.get("/api/state").json()["logs"]
    assert all(log["cost"] == 0.000012 for log in logs if log["role"] == "执行")
