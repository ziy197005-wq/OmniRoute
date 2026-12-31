import hashlib
import json

import pytest
from backend.app import providers, routing, store
from .test_service import connection, setup


def doc(name, value, kind="text"):
    return dict(name=name, kind=kind, digest=hashlib.sha256(value.encode()).hexdigest())


def test_text_only_peer_and_summary_consent(client, monkeypatch):
    a, s = setup(monkeypatch, client)
    new = {**connection, "name": "No files", "files": False}
    token = client.post("/api/test", json=new).json()["ticket"]
    b = client.post("/api/agents", json=dict(ticket=token, connection=new)).json()["id"]
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    for summary in [b, a]:
        assert client.post(
            "/api/settings",
            json={**s, "pool": [a, b], "merge": True, "summary": summary},
        ).is_success
        p = client.post(
            "/api/plan",
            json=dict(text="two", multi=True, attachments=[doc("one.txt", "FIRST")]),
        ).json()
        assert all(t["agent"] == a for t in p["tasks"])

        def run(grants, merge):
            return client.post(
                "/api/run",
                json=dict(
                    id=p["id"],
                    agents=[a, b],
                    delivery=dict(grants=grants, contents={"0": "FIRST"}, merge=merge),
                ),
            )

        assert run([[0], [0]], False).status_code == 400
        if summary == b:
            assert run([[0], []], True).status_code == 400
        prompts = []

        async def mock(agent, prompt, *args):
            prompts.append((agent["id"], prompt))
            return "done"

        with monkeypatch.context() as patch:
            patch.setattr(providers, "request", mock)
            assert run([[0], []], summary == a).is_success
        assert len(prompts) == (3 if summary == a else 2)
        assert all("FIRST" not in prompt for key, prompt in prompts if key == b)


def test_scope_for_local_stages(client, monkeypatch):
    a, _ = setup(monkeypatch, client)
    p = client.post(
        "/api/plan",
        json=dict(
            text="翻译",
            attachments=[doc("first.txt", "FIRST"), doc("second.txt", "SECOND")],
        ),
    ).json()
    prompts = []

    async def mock(agent, prompt, *args):
        prompts.append(prompt)
        return "first-stage-secret"

    monkeypatch.setattr(providers, "request", mock)
    delivery = dict(grants=[[0], [1]], contents={"0": "FIRST", "1": "SECOND"})
    assert client.post(
        "/api/run", json=dict(id=p["id"], agents=[a, a], delivery=delivery)
    ).is_success
    assert "FIRST" in prompts[0] and "SECOND" not in prompts[0]
    assert (
        "SECOND" in prompts[1]
        and "FIRST" not in prompts[1]
        and "first-stage-secret" not in prompts[1]
    )


def test_scoped_retry(client, monkeypatch):
    a, s = setup(monkeypatch, client)
    new = {**connection, "name": "B"}
    token = client.post("/api/test", json=new).json()["ticket"]
    b = client.post("/api/agents", json=dict(ticket=token, connection=new)).json()["id"]
    client.post(
        "/api/settings", json={**s, "pool": [a, b], "merge": True, "fallback": b}
    )
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    files = [doc("q1.txt", "ALPHA"), doc("q2.txt", "BRAVO")]
    payload = dict(text="separate", multi=True, attachments=files)
    plan = client.post("/api/plan", json=payload).json()
    assert plan["confirm"]
    calls = []

    async def mock(agent, prompt, *args):
        calls.append((agent["id"], prompt))
        if "BRAVO" in prompt and agent["id"] == a:
            raise providers.Failure("busy")
        return "answer-A" if "ALPHA" in prompt else "answer-B"

    monkeypatch.setattr(providers, "request", mock)

    def run(p, grants, contents, agents=None):
        return client.post(
            "/api/run",
            json=dict(
                id=p["id"],
                agents=agents or [a, a],
                delivery=dict(grants=grants, contents=contents),
            ),
        )

    assert run(plan, [[0], [1]], {"0": "ALPHA", "1": "BRAVO"}).is_success
    assert len(calls) == 2
    assert "ALPHA" in calls[0][1] and "BRAVO" not in calls[0][1]
    assert "ALPHA" not in calls[1][1] and "BRAVO" in calls[1][1]
    chat = plan["chat"]
    old = store.get("chat", chat)
    assert "ALPHA" not in json.dumps(old) and "BRAVO" not in json.dumps(old)
    assert routing.history(store.agents()[a], store.settings(), old) == ""
    retry = dict(chat=chat, text="重试", retry=1)
    assert (
        client.post("/api/plan", json={**retry, "document": "other"}).status_code == 400
    )
    p = client.post("/api/plan", json=retry).json()
    stale = client.post("/api/plan", json=retry).json()
    for grants, contents in [
        ([[], [1]], {"1": "altered"}),
        ([[], [0]], {"0": "ALPHA"}),
        ([[0], [1]], {"1": "BRAVO"}),
        ([[], []], {}),
    ]:
        assert run(p, grants, contents).status_code == 400
    assert run(p, [[], [1]], {"1": "BRAVO"}, [a, b]).is_success
    assert run(stale, [[], [1]], {"1": "BRAVO"}, [a, b]).status_code == 400
    assert len(calls) == 3 and calls[-1][0] == b
    assert "BRAVO" in calls[-1][1] and "answer-A" not in calls[-1][1]
    turn = store.get("chat", chat)["turns"][-1]
    assert not turn["summary"] and turn["tasks"][0] == old["turns"][0]["tasks"][0]
    assert turn["tasks"][1]["status"] == "done"
    assert client.post("/api/plan", json=retry).status_code == 400


@pytest.mark.parametrize(
    "fields",
    [
        dict(queueId="abc"),
        dict(document="other"),
        dict(attachments=[doc("a.txt", "a")] * 2),
        dict(attachments=[doc("a.txt", "a"), doc("b.png", "b", "image")]),
        dict(attachments=[doc(str(i), "a") for i in range(7)]),
    ],
)
def test_invalid_combination(client, monkeypatch, fields):
    setup(monkeypatch, client)
    r = client.post(
        "/api/plan",
        json={"text": "hello", "attachments": [doc("file.txt", "hi")], **fields},
    )
    assert r.status_code in (400, 422)


def test_image_delivery(client, monkeypatch):
    a, s = setup(monkeypatch, client)
    store.put("agent", a, {**store.get("agent", a), "kind": "vision"})
    uri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    req = dict(text="hello", agent=a, attachments=[doc("sample.png", uri, "image")])
    p = client.post("/api/plan", json=req).json()
    assert p["tasks"][0]["type"] == "vision"
    calls = []

    async def mock(agent, prompt, picture, *args):
        calls.append(picture)
        return "image"

    monkeypatch.setattr(providers, "request", mock)
    run = dict(id=p["id"], agents=[a])
    assert client.post("/api/run", json=run).status_code == 400
    for row in [[], [1], [0, 0]]:
        assert (
            client.post(
                "/api/run",
                json={**run, "delivery": dict(grants=[row], contents={"0": uri})},
            ).status_code
            == 400
        )
    assert client.post(
        "/api/run", json={**run, "delivery": dict(grants=[[0]], contents={"0": uri})}
    ).is_success
    assert calls == [uri] and uri not in json.dumps(store.get("chat", p["chat"]))

    legacy = client.post(
        "/api/plan", json=dict(text="hello", agent=a, picture=uri, filename="old.png")
    ).json()
    assert client.post("/api/run", json=dict(id=legacy["id"], agents=[a])).is_success
    assert calls == [uri, uri] and uri not in json.dumps(store.get("chat", legacy["chat"]))


def test_six_documents(client, monkeypatch):
    a, _ = setup(monkeypatch, client)
    values = {j: f"document-{j}" for j in range(6)}
    files = [doc(f"{j}.txt", value) for j, value in values.items()]
    plan = client.post(
        "/api/plan", json=dict(text="hello", agent=a, attachments=files)
    ).json()
    prompts = []

    async def mock(agent, prompt, picture, *args):
        prompts.append((prompt, picture))
        return "ok"

    monkeypatch.setattr(providers, "request", mock)
    delivery = dict(grants=[list(reversed(values))], contents=values)
    assert client.post(
        "/api/run", json=dict(id=plan["id"], agents=[a], delivery=delivery)
    ).is_success
    (prompt, picture), = prompts
    assert not picture and all(v in prompt for v in values.values())
