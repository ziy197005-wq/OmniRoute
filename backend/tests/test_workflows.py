import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from backend.app import providers, routing, workspace, store
from .test_service import setup
from .test_workspace import project, register


def test_batch_targets(client, monkeypatch):
    first, s = setup(monkeypatch, client)
    second = register(client)
    client.post(
        "/api/settings", json={**s, "pool": [first, second], "distribution": "balanced"}
    )
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    p = {**project(), "targets": [0, 1]}
    for values in [[0, 0], [2], [-1]]:
        assert (
            client.post(
                "/api/plan", json=dict(text="edit", project={**p, "targets": values})
            ).status_code
            == 422
        )
    plan = client.post(
        "/api/plan", json=dict(text="edit", multi=True, project=p)
    ).json()
    grant = dict(contents=["alpha", "beta"], grants=[[0], [1]])
    data = dict(id=plan["id"], agents=[first, second])
    for bad in [[], [0], [0, 0], [1, 0], [0, 2], [-1, 1]]:
        r = client.post("/api/run", json={**data, "grant": {**grant, "writers": bad}})
        assert r.status_code == 400
    prompts = {}

    async def worker(agent, prompt, *args):
        prompts[agent["id"]] = prompt
        return "replacement"

    monkeypatch.setattr(providers, "request", worker)
    assert client.post(
        "/api/run", json={**data, "grant": {**grant, "writers": [0, 1]}}
    ).is_success
    assert "src/a.py" in prompts[first] and "b.ts" not in prompts[first]
    assert "b.ts" in prompts[second] and "src/a.py" not in prompts[second]
    tasks = client.get("/api/chats/" + plan["chat"]).json()["turns"][0]["tasks"]
    assert [t["targets"] for t in tasks] == [[0], [1]]
    assert "alpha" not in json.dumps(tasks) and "beta" not in json.dumps(tasks)


def test_batch_one_writer():
    p = workspace.Project(**{**project(), "targets": [1, 0]})
    grant = workspace.Grant(contents=["alpha", "beta"], grants=[[0, 1]], writers=[0, 0])
    t = {"agent": "a"}
    workspace.authorize(
        p, grant, [t], {"a": dict(files=True, kind="chat")}, store.Settings(), False
    )
    prompt = workspace.context(p, grant, t)
    assert "JSON" in prompt and t["targets"] == [1, 0] and "target" not in t


def test_compare_batch(client):
    originals = {"src/a.py": "a\r\nb\r\n", "b.ts": "original"}

    def compare(s):
        return client.post(
            "/api/compare-batch", json=dict(originals=originals, answer=s)
        )

    data = {"b.ts": "new", "src/a.py": "a\nz\n"}
    diff = compare(json.dumps(data)).json()
    assert diff["src/a.py"]["content"] == "a\r\nz\r\n"
    assert diff["b.ts"]["content"] == "new"
    data["b.ts"] = "original"
    assert compare(json.dumps(data)).json()["b.ts"] is None
    for bad in [
        {**data, "../a": "extra"},
        {"b.ts": "new"},
        {**data, "b.ts": ""},
        {**data, "b.ts": None},
        {**data, "b.ts": "\x00"},
    ]:
        assert compare(json.dumps(bad)).status_code == 400
    assert compare('{"src/a.py":"ok","b.ts":"x","b.ts":"y"}').status_code == 400


@pytest.mark.parametrize("stop", [False, True])
def test_pause_pending(client, monkeypatch, stop):
    a, _ = setup(monkeypatch, client)
    monkeypatch.setattr(routing, "resources", lambda: dict(low=False))
    plan = client.post("/api/plan", json=dict(text="two", multi=True)).json()
    started, release, second = Event(), Event(), Event()

    async def worker(agent, prompt, *args):
        if "step0" in prompt:
            started.set()
            await asyncio.to_thread(release.wait, 4)
        else:
            second.set()
        return "answer"

    monkeypatch.setattr(providers, "request", worker)
    url = "/api/dispatch/" + plan["id"] + "/"
    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(
            client.post,
            "/api/run",
            json=dict(id=plan["id"], agents=[a, a], decision="serial"),
        )
        assert started.wait(3)
        assert client.post(url + "pause").json()["paused"]
        release.set()
        assert not second.wait(0.12)
        if stop:
            client.post("/api/stop/" + plan["id"] + "/-1")
        else:
            assert not client.post(url + "resume").json()["paused"]
        assert future.result(timeout=4).is_success
    assert second.is_set() == (not stop)
    assert client.post(url + "resume").status_code == 400
    tasks = client.get("/api/chats/" + plan["chat"]).json()["turns"][0]["tasks"]
    assert tasks[0]["status"] == "done" and tasks[1]["status"] == (
        "cancelled" if stop else "done"
    )
