"""Opt-in local transport smoke test, independent of model answer quality."""

import os

import pytest


@pytest.mark.skipif(
    not os.getenv("OMNI_TEST_DISPATCH"), reason="requires local Ollama and Codex CLI"
)
def test_dispatch(client):
    model = os.environ["OMNI_TEST_DISPATCH"]

    def post(path, **data):
        r = client.post("/api/" + path, json=data)
        assert r.is_success, r.text[:160]
        return r.json()

    pool = []
    for provider, kind, url in [
        ("Ollama", "chat", "http://127.0.0.1:11434/v1"),
        ("Codex + Ollama", "codex", ""),
    ]:
        connection = dict(
            provider=provider, kind=kind, model=model, url=url, name=provider
        )
        ticket = post("test", **connection)["ticket"]
        pool.append(post("agents", ticket=ticket, connection=connection)["id"])
    post("settings", pool=pool, router=pool[0], maximum=2, distribution="providers")
    plan = post(
        "plan", text="两个独立任务，分别给出一个水果名和一个颜色名。", multi=True
    )
    ids = [t["agent"] for t in plan["tasks"]]
    assert sorted(ids) == sorted(pool)
    data = dict(id=plan["id"], agents=ids)
    response = client.post("/api/run", json=data)
    if response.status_code == 409:
        assert response.json()["resources"]["low"]
        response = client.post("/api/run", json={**data, "decision": "serial"})
    assert response.is_success
    path = "chats/" + plan["chat"]
    turn = client.get("/api/" + path).json()["turns"][0]
    for task, agent in zip(turn["tasks"], ids, strict=True):
        assert task["agent"] == agent
        assert task["status"] == "done", (task["provider"], task["output"][:120])
        assert task["output"].strip() and task["endMs"] >= task["startMs"]
        print(task["provider"], task["startMs"], task["endMs"], task["status"])
    post(path + "/feedback", execution=turn["tasks"][0]["execution"], rating=1)
    stats = client.get("/api/state").json()["profiles"]
    assert all(stats[k]["successes"] == stats[k]["calls"] == 1 for k in pool)
    assert stats[ids[0]]["votes"] == 1 and stats[ids[1]]["votes"] == 0
