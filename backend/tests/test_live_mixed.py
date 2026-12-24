"""Optional loopback-only integration across the native and CLI adapters."""

import hashlib
import os

import pytest

from backend.app import providers


@pytest.mark.skipif(
    not os.getenv("OMNI_TEST_MIXED"), reason="requires local Codex CLI and Ollama"
)
def test_mixed_local(client, monkeypatch):
    model = os.environ["OMNI_TEST_MIXED"]

    def post(path, **body):
        result = client.post("/api/" + path, json=body)
        assert result.is_success, result.text[:150]
        return result.json()

    def register(name, kind, url=""):
        a = dict(name=name, provider=name, kind=kind, url=url, model=model)
        ticket = post("test", **a)["ticket"]
        return post("agents", connection=a, ticket=ticket)["id"]

    native = register("Ollama", "chat", "http://127.0.0.1:11434/v1")
    cli = register("Codex + Ollama", "codex")
    post(
        "settings",
        pool=[native, cli],
        router=native,
        planner=native,
        distribution="balanced",
        maximum=2,
    )
    p = post(
        "plan",
        text="分为两项独立任务：一项算 2+3，另一项算 4+5。都只答数字。",
        multi=True,
    )
    ids = [t["agent"] for t in p["tasks"]]
    assert set(ids) == {native, cli}
    inputs = {}
    request = providers.request

    async def record(agent, prompt, *args):
        inputs[agent["id"]] = prompt
        return await request(agent, prompt, *args)

    monkeypatch.setattr(providers, "request", record)
    print(p["resources"])
    result = client.post("/api/run", json=dict(id=p["id"], agents=ids))
    serial = result.status_code == 409
    if serial:
        assert result.json()["resources"]["low"]
        result = client.post(
            "/api/run", json=dict(id=p["id"], agents=ids, decision="serial")
        )
    assert result.is_success
    turn = client.get("/api/chats/" + p["chat"]).json()["turns"][0]
    assert turn["serial"] == serial
    assert all(t["status"] == "done" for t in turn["tasks"])
    expected = {"2+3": "5", "4+5": "9"}
    results = {}
    for task, completed in zip(p["tasks"], turn["tasks"], strict=True):
        assert task["agent"] == completed["agent"]
        prompt = inputs[task["agent"]]
        print(completed["name"], repr(prompt), "=>", completed["output"][:40])
        assert task["title"] in prompt and task["instruction"] in prompt
        expressions = [x for x in expected if x in prompt.replace(" ", "")]
        assert len(expressions) == 1
        results[expressions[0]] = completed["output"].strip()
    assert results == expected
    before = "value = 1\n"
    f = dict(path="demo.py", digest=hashlib.sha256(before.encode()).hexdigest())
    project = dict(id="fixture", name="Sample", files=[f], target=0)
    for agent in [native, cli]:
        plan = post(
            "plan",
            text="只将示例中的 value 值由 1 改为 2，保留空格。",
            agent=agent,
            project=project,
        )
        assert plan["confirm"]
        result = client.post(
            "/api/run",
            json=dict(
                id=plan["id"],
                agents=[agent],
                grant=dict(contents=[before], grants=[[0]], writer=0),
            ),
        )
        assert result.is_success
        task = client.get("/api/chats/" + plan["chat"]).json()["turns"][0]["tasks"][0]
        print(task["name"], repr(task["output"][:200]))
        diff = post("compare", before=before, answer=task["output"])
        print(task["name"], diff["lines"])
        assert diff["content"] == "value = 2\n"


@pytest.mark.skipif(
    not os.getenv("OMNI_TEST_MIXED"), reason="requires local Codex CLI and Ollama"
)
def test_live_proposal(client):
    model = os.environ["OMNI_TEST_MIXED"]
    a = dict(name="Local code", provider="Codex + Ollama", kind="codex", model=model)
    check = client.post("/api/test", json=a)
    assert check.is_success
    agent = client.post(
        "/api/agents", json=dict(connection=a, ticket=check.json()["ticket"])
    ).json()["id"]
    assert client.post("/api/settings", json=dict(pool=[agent], smart=False)).is_success
    before = "value = 1\n"
    project = dict(
        name="Sample",
        id="temp",
        target=0,
        files=[
            dict(path="demo.py", digest=hashlib.sha256(before.encode()).hexdigest())
        ],
    )
    plan = client.post(
        "/api/plan",
        json=dict(
            project=project, text="把 demo.py 的 value 改成 2，保持其他内容不变。"
        ),
    ).json()
    assert plan["confirm"]
    run = client.post(
        "/api/run",
        json=dict(
            id=plan["id"],
            agents=[agent],
            grant=dict(contents=[before], grants=[[0]], writer=0),
        ),
    )
    assert run.is_success
    answer = client.get("/api/chats/" + plan["chat"]).json()["turns"][0]["tasks"][0][
        "output"
    ]
    print("Codex + Ollama", repr(answer[:200]))
    preview = client.post("/api/compare", json=dict(before=before, answer=answer))
    assert preview.is_success, preview.text[:120]
    print(preview.json()["lines"])
    assert preview.json()["content"].replace(" ", "") == "value=2\n"
