"""Explicit opt-in. Test only a model already available on loopback."""

import os
import re
import pytest


@pytest.mark.skipif(
    not os.environ.get("OMNI_TEST_LOCAL"),
    reason="set OMNI_TEST_LOCAL to an installed Ollama chat model",
)
def test_live(client):
    c = client
    model = os.environ["OMNI_TEST_LOCAL"]
    inventory = c.get("/api/local").json()
    entry = next((m for m in inventory["models"] if m["model"] == model), None)
    assert entry, "Requested model is not a locally installed chat model"

    def post(path, **body):
        res = c.post("/api/" + path, json=body)
        assert res.is_success, res.text[:160]
        return res.json()

    agent = dict(
        provider="Ollama",
        model=model,
        name="本机联调",
        kind=entry["kind"],
        url="http://127.0.0.1:11434/v1",
    )
    ticket = post("test", **agent)["ticket"]
    id = post("agents", connection=agent, ticket=ticket)["id"]
    post("settings", pool=[id], router=id, planner=id, merge=True)
    for text, multi in [
        ("用一个数字回答 17 + 25 等于几？", False),
        ("分为两项独立任务：一项算 2+3，另一项算 4+5。都只答数字。", True),
    ]:
        p = post("plan", text=text, multi=multi)
        assert len(p["tasks"]) == (2 if multi else 1)
        assert not (p.get("resources") or {}).get("low"), (
            "System busy. Retry when idle."
        )
        r = c.post("/api/run", json=dict(id=p["id"], agents=[id] * len(p["tasks"])))
        assert r.is_success and '"delta":' in r.text
        turn = c.get("/api/chats/" + p["chat"]).json()["turns"][0]
        answers = [t["output"].strip() for t in turn["tasks"]]
        assert all(t["status"] == "done" for t in turn["tasks"])
        print(p["mode"], answers, turn["summary"], p["resources"])
        if multi:
            assert sorted(answers) == ["5", "9"]
            assert all(v in re.findall(r"\d+", turn["summary"]) for v in answers)
        else:
            assert answers == ["42"]
    logs = c.get("/api/state").json()["logs"]
    assert all(l["ok"] and l["input"] and l["output"] for l in logs)
    print([(l["role"], l["elapsed"]) for l in logs])
