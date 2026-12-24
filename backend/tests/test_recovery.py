from .test_service import setup, connection
from backend.app import providers, routing, store


def test_retry_isolation_and_summary(client, monkeypatch):
    c = client
    id, s = setup(monkeypatch, c)
    c.post("/api/settings", json={**s, "merge": True})
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    p = c.post("/api/plan", json=dict(text="two", multi=True)).json()
    attempts = []

    async def fail_once(a, prompt, picture, usage, emit):
        attempts.append(prompt)
        if prompt.endswith("step0"):
            return "private-first"
        if "已完成的独立任务" in prompt:
            return "summary"
        if len(attempts) == 2:
            raise providers.Failure("busy")
        return "second"

    monkeypatch.setattr(providers, "request", fail_once)

    def execute(plan):
        response = c.post("/api/run", json={"id": plan["id"], "agents": [id, id]})
        assert response.is_success
        return c.get("/api/chats/" + p["chat"]).json()["turns"][-1]

    assert execute(p)["tasks"][1]["status"] == "error"
    retry = c.post("/api/plan", json=dict(text="retry", retry=1, chat=p["chat"])).json()
    result = execute(retry)
    assert result["summary"] == "summary"
    assert attempts[:3] == [
        "独立任务：0\nstep0",
        "独立任务：1\nstep1",
        "独立任务：1\nstep1",
    ]
    assert "private-first" in attempts[3]


def test_fallback_cost(client, monkeypatch):
    c = client
    id, s = setup(monkeypatch, c)
    a = {**connection, "name": "backup", "priceIn": 1, "priceOut": 2}
    token = c.post("/api/test", json=a).json()["ticket"]
    alt = c.post("/api/agents", json=dict(connection=a, ticket=token)).json()["id"]
    assert c.post(
        "/api/settings", json={**s, "fallback": alt, "pool": [id, alt]}
    ).is_success

    async def mock(agent, prompt, picture, usage, emit):
        if agent["id"] == id:
            raise providers.Failure("busy")
        usage.update(prompt_tokens=1, completion_tokens=2)
        return "fallback"

    monkeypatch.setattr(providers, "request", mock)
    p = c.post("/api/plan", json=dict(text="hello")).json()
    assert "fallback" in c.post("/api/run", json={"id": p["id"], "agents": [id]}).text
    logs = c.get("/api/state").json()["logs"]
    assert logs[0]["cost"] == 0.000005 and not logs[1]["ok"]


def test_local_rules():
    s = store.Settings()
    s.rules.append(store.Rule(words="论文", title="学术写作"))
    assert [r.title for r in routing.local(s, "润色论文", False, False)] == ["学术写作"]
    assert [
        r.type
        for r in routing.local(s, "提取产品卖点，撰写文案并生成海报", True, False)
    ] == ["vision", "complex", "simple", "image"]
