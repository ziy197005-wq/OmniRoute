import hashlib
from backend.app import providers, routing, store, workspace
from .test_service import setup, connection


def project(target=None):
    return dict(
        id="proj",
        name="Pilot",
        files=[
            dict(path=f, digest=hashlib.sha256(x.encode()).hexdigest())
            for f, x in [("src/a.py", "alpha"), ("b.ts", "beta")]
        ],
        target=target,
    )


def register(client):
    other = {**connection, "name": "second", "model": "other"}
    proof = client.post("/api/test", json=other).json()["ticket"]
    return client.post("/api/agents", json=dict(connection=other, ticket=proof)).json()[
        "id"
    ]


def test_mixed_permissions(client, monkeypatch):
    first, s = setup(monkeypatch, client)
    second = register(client)
    s.update(
        distribution="balanced", pool=[first, second], merge=True, checkMulti=False
    )
    assert client.post("/api/settings", json=s).is_success
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    p = client.post(
        "/api/plan", json=dict(text="test", multi=True, project=project(0))
    ).json()
    assert p["confirm"] and [t["agent"] for t in p["tasks"]] == [first, second]
    grant = dict(grants=[[0], [1]], contents=["alpha", "beta"], writer=0)
    data = dict(id=p["id"], agents=[first, second])
    assert client.post("/api/run", json=data).status_code == 400
    for wrong in [
        dict(writer=1),
        dict(contents=["changed", "beta"]),
        dict(grants=[[0], []]),
        dict(grants=[[0], [1, -1]]),
    ]:
        assert (
            client.post(
                "/api/run", json={**data, "grant": {**grant, **wrong}}
            ).status_code
            == 400
        )
    prompts = {}

    async def worker(a, prompt, *args):
        prompts[a["id"]] = prompt
        return "processed"

    monkeypatch.setattr(providers, "request", worker)
    assert client.post("/api/run", json={**data, "grant": grant}).is_success
    assert len(prompts) == 2
    assert (
        "alpha" in prompts[first]
        and "beta" not in prompts[first]
        and "完整内容" in prompts[first]
    )
    assert (
        "alpha" not in prompts[second]
        and "beta" in prompts[second]
        and "完整内容" not in prompts[second]
    )
    chat = client.get("/api/chats/" + p["chat"])
    assert "alpha" not in chat.text and "beta" not in chat.text
    assert routing.history(store.agents()[first], store.settings(), chat.json()) == ""
    assert not chat.json()["turns"][0]["summary"]


def test_no_project_fallback(client, monkeypatch):
    id, s = setup(monkeypatch, client)
    alt = register(client)
    s.update(pool=[id, alt], fallback=alt)
    client.post("/api/settings", json=s)
    p = client.post("/api/plan", json=dict(text="read", project=project())).json()
    called = []

    async def fail(a, *args):
        called.append(a["id"])
        raise providers.Failure("not available")

    monkeypatch.setattr(providers, "request", fail)
    resp = client.post(
        "/api/run",
        json=dict(
            id=p["id"],
            agents=[id],
            grant=dict(grants=[[0, 1]], contents=["alpha", "beta"]),
        ),
    )
    assert resp.is_success and called == [id]


def test_project_constraints(client, monkeypatch):
    id, _ = setup(monkeypatch, client)
    data = project()
    data["files"][0]["path"] = "../private.txt"
    assert (
        client.post("/api/plan", json=dict(text="read", project=data)).status_code
        == 422
    )
    assert (
        client.post(
            "/api/plan", json=dict(text="read", project=project(), document="no")
        ).status_code
        == 400
    )
    store.put("agent", id, {**store.agents()[id], "files": False})
    assert (
        client.post("/api/plan", json=dict(text="read", project=project())).status_code
        == 400
    )


def test_specialist_override_and_failed_agent():
    s = store.Settings(distribution="specialist")
    rule = next(r for r in s.rules if r.type == "code")
    rule.agent = "cli"
    tasks = [
        dict(type=t, choices=["api", "cli"], agent="api") for t in ["simple", "code"]
    ]
    models = dict(api={}, cli=dict(health=dict(ok=False)))
    routing.distribute(tasks, models, s)
    assert [t["agent"] for t in tasks] == ["api", "cli"]
    s.distribution = "balanced"
    routing.distribute(tasks, models, s)
    assert [t["agent"] for t in tasks] == ["api", "api"]


def test_diff(client):
    def preview(s):
        return client.post("/api/compare", json=dict(before="one\r\ntwo\r\n", answer=s))

    ticks = chr(96) * 3
    ans = ticks + "txt\none\nthree\n" + ticks
    res = preview(ans).json()
    assert res["content"] == "one\r\nthree\r\n"
    assert "+three" in res["lines"] and "-two" in res["lines"]
    for bad in [ans + ans, "text only", ans[:-1], ans.replace("three", "two")]:
        assert preview(bad).status_code == 400


def test_project_prompt_preserves_raw_source():
    ticks = "`" * 3
    source = f'first = "{ticks}"\nsecond = 2\n'
    grant = workspace.Grant(contents=[source, "private"], grants=[[0]])
    prompt = workspace.context(
        workspace.Project(**project(0)), grant, dict(grants=[0], target=0)
    )
    assert f"````\n{source}````" in prompt
    assert "private" not in prompt and "b.ts" not in prompt


def test_reject_wrapped_proposal(client):
    wrapper = '{"path":"a.py","content":"value = 2\\n"}'
    for text in [wrapper, f"[{wrapper}]"]:
        body = dict(before="value = 1\n", answer=f"```json\n{text}\n```")
        result = client.post("/api/compare", json=body)
        assert result.status_code == 400 and "包装数据" in result.json()["detail"]
        # A source file already using this JSON format may still be edited.
        body["before"] = text.replace("2", "1")
        assert client.post("/api/compare", json=body).json()["content"] == text
