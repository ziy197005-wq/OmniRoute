"""Offline transport, scoped fan-out and retry checks."""

import asyncio
import base64
import json
from dataclasses import replace

import httpx
import pytest

from backend.app import adapters, attachments, ollama, providers, routing, store

from .test_anthropic_native import CONFIG as CLAUDE
from .test_anthropic_native import message
from .test_attachments import doc
from .test_gemini_native import CONFIG as GEMINI
from .test_gemini_native import PICTURE, candidate
from .test_runtime import mock_http
from .test_service import connection, setup


def url(kind, raw):
    return f"data:image/{kind};base64," + base64.b64encode(raw).decode()


IMAGES = [
    PICTURE,
    url("jpeg", b"\xff\xd8\xffsample"),
    url("webp", b"RIFF0000WEBPsample"),
]
FILES = [doc(f"private-{j}", value, "image") for j, value in enumerate(IMAGES)]


@pytest.mark.parametrize("protocol", ["openai", "ollama", "anthropic", "gemini"])
def test_payload_order(client, monkeypatch, protocol):
    seen = []

    def upstream(req):
        body = json.loads(req.content)
        seen.append(body)
        response = {
            "openai": {"choices": [{"message": {"content": "OK"}}]},
            "ollama": {"message": {"content": "OK"}, "done": True},
            "anthropic": message(),
            "gemini": candidate(),
        }
        return httpx.Response(200, json=response[protocol])

    mock_http(monkeypatch, upstream)
    configs = {
        "openai": connection,
        "ollama": dict(connection, url=ollama.BASE, provider="Ollama"),
        "anthropic": CLAUDE,
        "gemini": GEMINI,
    }
    agent = dict(configs[protocol], protocol=protocol, kind="vision", files=True)
    assert asyncio.run(providers.call(agent, "hi", "执行", 3, picture=IMAGES)) == "OK"
    assert len(seen) == 1
    data = seen[0]
    raw = [u.split(",")[1] for u in IMAGES]
    types = ["image/png", "image/jpeg", "image/webp"]
    if protocol == "gemini":
        assert data["contents"][0]["parts"] == [{"text": "hi"}] + [
            {"inlineData": {"mimeType": mime, "data": value}}
            for mime, value in zip(types, raw)
        ]
    elif protocol == "anthropic":
        assert data["messages"][0]["content"] == [
            {
                "type": "image",
                "source": {"type": "base64", "media_type": mime, "data": value},
            }
            for mime, value in zip(types, raw)
        ] + [{"type": "text", "text": "hi"}]
    elif protocol == "ollama":
        assert data["messages"][0]["images"] == raw
    else:
        assert data["messages"][0]["content"] == [{"type": "text", "text": "hi"}] + [
            {"type": "image_url", "image_url": {"url": value}} for value in IMAGES
        ]


@pytest.mark.parametrize("decision", ["parallel", "serial"])
def test_split_and_retry(client, monkeypatch, decision):
    a, settings = setup(monkeypatch, client)
    for key in [a, "b"]:
        store.put("agent", key, dict(store.get("agent", a), id=key, kind="vision"))
    assert client.post(
        "/api/settings", json=dict(settings, pool=[a, "b"], fallback="b")
    ).is_success
    monkeypatch.setattr(routing, "resources", lambda: {"low": False})
    calls = []
    concurrent = peak = 0

    async def mock(agent, prompt, picture, usage, emit):
        nonlocal concurrent, peak
        if "候选模型" in prompt:
            assert not picture and "3 张" in prompt and "private-" not in prompt
            return json.dumps(
                {
                    "tasks": [
                        {"title": k, "instruction": k, "agent": a, "type": "vision"}
                        for k in ["first", "second"]
                    ]
                }
            )
        calls.append((agent["id"], picture))
        concurrent += 1
        peak = max(concurrent, peak)
        await asyncio.sleep(0.02)
        concurrent -= 1
        if "second" in prompt and agent["id"] == a:
            raise providers.Failure("拒绝")
        return "done " + IMAGES[1] if "first" in prompt else "retried"

    monkeypatch.setattr(providers, "request", mock)
    plan = client.post(
        "/api/plan", json={"text": "test", "multi": True, "attachments": FILES}
    ).json()

    def run(p, rows, values, ids):
        return client.post(
            "/api/run",
            json={
                "id": p["id"],
                "decision": decision,
                "agents": ids,
                "delivery": {"grants": rows, "contents": values},
            },
        )

    values = dict(enumerate(IMAGES))
    rows = [[1], [2, 0]]
    for grants, contents in [
        (rows, {0: IMAGES[0]}),
        (rows, {**values, 0: IMAGES[2], 2: IMAGES[0]}),
        ([[1], [0]], values),
        ([[0, 1, 2], []], values),
        ([[1], [2, 0, 0]], values),
        ([[1], [2, False]], values),
    ]:
        assert run(plan, grants, contents, [a, a]).status_code in (400, 422)
    assert not calls
    assert run(plan, rows, values, ["b", a]).is_success
    assert peak == (2 if decision == "parallel" else 1)
    assert len(calls) == 2 and ("b", IMAGES[1]) in calls and (a, IMAGES[::2]) in calls
    chat = plan["chat"]
    first, failed = store.get("chat", chat)["turns"][0]["tasks"]
    assert first["received"] == [1] and failed["received"] == [0, 2]
    assert failed["status"] == "error" and "多图" in failed["output"]
    retry = client.post(
        "/api/plan", json={"text": "retry", "retry": 1, "chat": chat}
    ).json()
    allowed = {2: IMAGES[2], 0: IMAGES[0]}
    for grants, contents in [
        ([[], [0, 2]], values),
        ([[], [0]], {0: IMAGES[0]}),
        ([[0], [0, 2]], allowed),
        ([[], [0, 2]], {**allowed, 2: IMAGES[1]}),
    ]:
        assert run(retry, grants, contents, ["b", "b"]).status_code == 400
    assert run(retry, [[], [0, 2]], allowed, ["b", "b"]).is_success
    assert len(calls) == 3 and calls[-1] == ("b", IMAGES[::2])
    turn = store.get("chat", chat)["turns"][0]
    assert turn["tasks"][0] == first and turn["tasks"][1]["status"] == "done"
    assert turn["serial"] == (decision == "serial")
    assert all(
        u.split(",")[1] not in str(store.sql("select body from items")) for u in IMAGES
    )


def test_capabilities(client, monkeypatch):
    a, _ = setup(monkeypatch, client)
    plan_request = {"text": "test", "agent": a, "attachments": FILES}
    for kind, files in [("chat", True), ("image", True), ("vision", False)]:
        store.put("agent", a, dict(store.get("agent", a), kind=kind, files=files))
        assert client.post("/api/plan", json=plan_request).status_code == 400
    assert (
        attachments.image_limit({"kind": "vision", "files": True, "protocol": "cli"})
        == 0
    )
    monkeypatch.setitem(
        adapters.ADAPTERS, "openai", replace(adapters.ADAPTERS["openai"], max_images=1)
    )
    store.put("agent", a, dict(store.get("agent", a), kind="vision", files=True))
    p = client.post("/api/plan", json=plan_request).json()
    assert p["imageLimits"][a] == 1
    res = client.post(
        "/api/run",
        json={
            "id": p["id"],
            "agents": [a],
            "delivery": {"grants": [[0, 1, 2]], "contents": dict(enumerate(IMAGES))},
        },
    )
    assert res.status_code == 400 and "最多接收 1 张" in res.text


def test_six_images_in_order(client, monkeypatch):
    a, _ = setup(monkeypatch, client)
    store.put("agent", a, dict(store.get("agent", a), kind="vision"))
    values = {j: url("jpeg", b"\xff\xd8\xff" + bytes([j])) for j in range(7)}
    files = [doc(str(j), value, "image") for j, value in values.items()]
    payload = {"text": "hi", "agent": a, "attachments": files}
    assert client.post("/api/plan", json=payload).status_code == 422
    files.pop()
    values.pop(6)
    plan = client.post("/api/plan", json=payload).json()
    calls = []

    async def mock(agent, prompt, picture, *args):
        calls.append((prompt, picture))
        return "ok"

    monkeypatch.setattr(providers, "request", mock)
    result = client.post(
        "/api/run",
        json={
            "id": plan["id"],
            "agents": [a],
            "delivery": {"grants": [list(reversed(values))], "contents": values},
        },
    )
    assert result.is_success
    ((prompt, received),) = calls
    assert received == list(values.values())
    assert "图 1、图 2、图 3、图 4、图 5、图 6" in prompt


def test_upstream_rejects_multiple(client, monkeypatch):
    mock_http(monkeypatch, lambda req: httpx.Response(400, text="secret body"))
    with pytest.raises(providers.Failure, match="多图") as err:
        asyncio.run(
            providers.call(
                dict(connection, kind="vision"), "hi", "执行", 3, picture=IMAGES
            )
        )
    assert "secret" not in str(err.value)


@pytest.mark.parametrize("total,expected", [(7_000_000, 200), (7_000_001, 400)])
def test_image_budget(client, monkeypatch, total, expected):
    a, _ = setup(monkeypatch, client)
    store.put("agent", a, dict(store.get("agent", a), kind="vision"))
    values = {
        j: url("jpeg", b"\xff\xd8\xff" + bytes(size - 3))
        for j, size in enumerate([5_500_000, total - 5_500_000])
    }
    files = [doc(str(j), value, "image") for j, value in values.items()]
    p = client.post(
        "/api/plan", json={"text": "hi", "agent": a, "attachments": files}
    ).json()
    r = client.post(
        "/api/run",
        json={
            "id": p["id"],
            "agents": [a],
            "delivery": {"grants": [[0, 1]], "contents": values},
        },
    )
    assert r.status_code == expected


def test_body_and_file_limits(client):
    oversized = b"x" * 10_000_001
    for data in [oversized, iter([oversized])]:
        assert client.post("/api/run", content=data).status_code == 413
    assert client.post("/api/run", content=iter([b"{}"])).status_code == 422
    with pytest.raises(providers.Failure):
        attachments.check_image(url("jpeg", b"\xff\xd8\xff" + bytes(5_499_998)))
    for extra in [
        {"queueId": "q"},
        {"picture": PICTURE},
        {"document": "text"},
        {
            "project": {
                "name": "demo",
                "id": "x",
                "files": [{"path": "x", "digest": "a" * 64}],
            }
        },
    ]:
        assert (
            client.post(
                "/api/plan", json=dict(text="hi", attachments=FILES, **extra)
            ).status_code
            == 400
        )
