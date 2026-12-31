"""Offline Gemini requests through the real protocol, ledger and connection APIs."""

import asyncio
import hashlib
import json

import httpx
import pytest

from backend.app import adapters, main, providers, store

from .test_runtime import mock_http

ROOT = "https://generativelanguage.googleapis.com"
BASE = ROOT + "/v1beta"
KEY = "fixture-only-03"
PRIVATE = "upstream-private " + KEY
CONFIG = {
    "provider": "Gemini",
    "protocol": "gemini",
    "name": "Gemini fixture",
    "kind": "chat",
    "url": BASE,
    "model": "gemini-demo",
    "key": KEY,
    "priceIn": 1,
    "priceOut": 3,
}
PICTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
SSE = {"content-type": "text/event-stream; charset=utf-8"}


def candidate(text="OK", finish="STOP", **fields):
    row = {"content": {"parts": [{"text": text}]}, **fields}
    if finish:
        row["finishReason"] = finish
    return {"candidates": [row]}


def event(obj):
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\r\n\r\n"


def check_auth(req):
    assert req.headers["x-goog-api-key"] == KEY
    assert "authorization" not in req.headers
    assert KEY not in str(req.url) + req.content.decode()


@pytest.mark.parametrize(
    "base,model,expected",
    [
        (ROOT + "/", "gemini-demo", BASE),
        (BASE + "///", "models/gemini-demo", BASE),
        (BASE + "/models/", " models/models/gemini-demo ", BASE),
        (BASE + "/openai/", "models/models/models/gemini-demo", BASE),
        (
            "https://gateway.invalid/prefix/v1",
            "gemini-demo",
            "https://gateway.invalid/prefix/v1",
        ),
        (
            "http://127.0.0.1:18803/proxy",
            "gemini-demo",
            "http://127.0.0.1:18803/proxy/v1beta",
        ),
    ],
)
def test_address_and_model(client, monkeypatch, base, model, expected):
    def serve(req):
        check_auth(req)
        assert str(req.url) == expected + "/models/gemini-demo:generateContent"
        assert json.loads(req.content) == {
            "contents": [{"role": "user", "parts": [{"text": "Reply only OK"}]}]
        }
        return httpx.Response(200, json=candidate())

    mock_http(monkeypatch, serve)
    assert (
        "ticket"
        in client.post("/api/test", json=dict(CONFIG, url=base, model=model)).json()
    )


@pytest.mark.parametrize(
    "fields,code",
    [
        ({"key": ""}, "auth"),
        ({"key": "bad\nkey"}, "auth"),
        ({"model": "models/models/"}, "configuration"),
        ({"model": "../escape"}, "configuration"),
        ({"model": "demo?key=private"}, "configuration"),
        ({"model": "demo:method"}, "configuration"),
        ({"url": r"https://gateway.invalid\@wrong.invalid"}, "configuration"),
    ],
)
def test_reject_before_request(client, monkeypatch, fields, code):
    mock_http(monkeypatch, lambda req: pytest.fail("unexpected HTTP"))
    with pytest.raises(providers.Failure) as error:
        asyncio.run(providers.call({**CONFIG, **fields}, "hi", "执行", 3))
    assert error.value.code == code
    assert not store.all_items("log")[0]["ok"]


def test_listing(client, monkeypatch):
    def serve(req):
        check_auth(req)
        assert req.method == "GET" and req.url.path == "/v1beta/models"
        if req.url.params:
            assert dict(req.url.params) == {"pageToken": "page+/="}
            return httpx.Response(
                200,
                json={"models": [{"name": "models/b"}, {"name": "models/models/a"}]},
            )
        return httpx.Response(
            200,
            json={
                "models": [
                    {
                        "name": "models/b",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/embed",
                        "supportedGenerationMethods": ["embedContent"],
                    },
                    {"name": "models/" + KEY},
                    {"name": "bad/path"},
                    {},
                ],
                "nextPageToken": "page+/=",
            },
        )

    mock_http(monkeypatch, serve)
    entry = client.get("/api/state").json()["protocols"]["gemini"]
    assert (
        entry["kinds"] == ["chat", "vision"]
        and entry["discovery"]
        and entry["streaming"]
    )
    assert client.post("/api/models", json=CONFIG).json() == {"models": ["a", "b"]}
    # A saved connection may contain a prefixed ID. 05 checks exact membership.
    saved = dict(CONFIG, id="saved", model="models/models/b")
    key = saved.pop("key")
    discover = adapters.select(saved).discover
    assert saved["model"] in asyncio.run(discover(saved, key))["models"]
    saved["model"] = "models/embed"
    assert saved["model"] not in asyncio.run(discover(saved, key))["models"]
    assert not store.all_items("log") and not main.tickets
    assert client.post("/api/test", json=dict(CONFIG, kind="image")).status_code == 422


@pytest.mark.parametrize(
    "status,page",
    [(403, {}), (200, {"models": []}), (200, {"nextPageToken": "repeat"})],
)
def test_manual_id_after_discovery_failure(client, monkeypatch, status, page):
    def serve(req):
        if req.method == "GET":
            return httpx.Response(status, json={**page, "message": PRIVATE})
        return httpx.Response(200, json=candidate())

    mock_http(monkeypatch, serve)
    res = client.post("/api/models", json=CONFIG)
    assert (
        res.json()["code"] == "discovery"
        and "手动填写" in res.text
        and KEY not in res.text
    )
    assert not store.all_items("log")
    assert "ticket" in client.post("/api/test", json=CONFIG).json()


def test_save_route_authorized_vision_stream_and_budget(client, monkeypatch):
    seen = []

    def serve(req):
        check_auth(req)
        assert req.method == "POST"
        (content,) = json.loads(req.content)["contents"]
        parts = content["parts"]
        seen.append(req.url.path)
        if len(parts) == 1:
            assert str(req.url) == BASE + "/models/gemini-demo:generateContent"
            text = parts[0]["text"]
            if text == "Reply only OK":
                return httpx.Response(200, json=candidate())
            assert "候选模型" in text and "base64" not in text and "图.png" not in text
            plan = {"tasks": [{"agent": agent_id, "title": "识图", "type": "vision"}]}
            return httpx.Response(200, json=candidate(json.dumps(plan)))
        assert (
            str(req.url) == BASE + "/models/gemini-demo:streamGenerateContent?alt=sse"
        )
        assert parts == [
            {"text": "描述图片"},
            {"inlineData": {"mimeType": "image/png", "data": PICTURE.split(",")[1]}},
        ]
        start = candidate(
            finish=None,
            content={"parts": [{"text": PRIVATE, "thought": True}, {"text": "看"}]},
        )
        start["usageMetadata"] = {
            "promptTokenCount": 8,
            "candidatesTokenCount": 1,
            "thoughtsTokenCount": 2,
        }
        end = candidate(content={"parts": [{"text": "见"}, {"text": "了"}]})
        end["usageMetadata"] = {"candidatesTokenCount": 3}
        return httpx.Response(
            200,
            headers=SSE,
            text=": ping\r\n\r\n"
            + event(start)
            + event(end)
            + event({"usageMetadata": {"promptTokenCount": 9}}),
        )

    mock_http(monkeypatch, serve)
    monkeypatch.setattr(main, "protect", lambda id, key: "sealed" if key == KEY else "")
    monkeypatch.setattr(
        providers, "reveal", lambda id, cipher: KEY if cipher == "sealed" else ""
    )
    config = dict(CONFIG, kind="vision")

    def ticket():
        return client.post("/api/test", json=config).json()["ticket"]

    wrong = {"connection": dict(config, protocol="openai"), "ticket": ticket()}
    assert client.post("/api/agents", json=wrong).status_code == 400
    save = {"connection": config, "ticket": ticket()}
    agent_id = client.post("/api/agents", json=save).json()["id"]
    assert client.post("/api/agents", json=save).status_code == 400
    settings = {"smart": True, "pool": [agent_id], "router": agent_id}
    assert client.post("/api/settings", json=settings).is_success
    descriptor = {
        "name": "图.png",
        "kind": "image",
        "digest": hashlib.sha256(PICTURE.encode()).hexdigest(),
    }
    plan = client.post(
        "/api/plan", json={"text": "描述图片", "attachments": [descriptor]}
    ).json()
    run = {"id": plan["id"], "agents": [agent_id]}
    assert client.post("/api/run", json=run).status_code == 400 and len(seen) == 3
    res = client.post(
        "/api/run",
        json=dict(**run, delivery={"grants": [[0]], "contents": {"0": PICTURE}}),
    )
    events = [
        json.loads(line[5:])
        for line in res.text.splitlines()
        if line.startswith("data:")
    ]
    assert [e["delta"] for e in events if "delta" in e] == ["看", "见", "了"]
    chat = client.get("/api/chats/" + plan["chat"])
    task = chat.json()["turns"][0]["tasks"][0]
    assert task["status"] == "done" and task["output"] == "看见了"
    state = client.get("/api/state")
    for secret in (KEY, "sealed", PRIVATE, PICTURE.split(",")[1]):
        assert secret not in res.text + chat.text + state.text
    logs = state.json()["logs"]
    assert [log["role"] for log in logs] == ["执行", "路由", "测试", "测试"]
    assert all(log["protocol"] == "gemini" and log["ok"] for log in logs)
    log = logs[0]
    agent = store.get("agent", agent_id)
    assert log["revision"] == agent["revision"] and log["id"] == task["execution"]
    assert (log["input"], log["output"], log["cost"]) == (9, 5, 0.000024)
    assert client.post(
        "/api/settings", json=dict(settings, tokenBudget=14, stopBudget=True)
    ).is_success
    with pytest.raises(providers.BudgetExceeded):
        asyncio.run(providers.call(agent, "hi", "执行", 3))
    assert len(seen) == 4
    assert (
        client.post("/api/agents/" + agent_id + "/check").json()["ok"]
        and len(seen) == 5
    )


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    "result,code",
    [
        ({"candidates": []}, "empty"),
        (candidate(" \t"), "empty"),
        (
            candidate(
                content={
                    "parts": [{"thought": True, "text": PRIVATE}, {"functionCall": {}}]
                }
            ),
            "empty",
        ),
        (
            {
                "promptFeedback": {
                    "blockReason": "SAFETY",
                    "blockReasonMessage": PRIVATE,
                }
            },
            "blocked",
        ),
        (candidate(PRIVATE, "RECITATION"), "blocked"),
        (candidate(PRIVATE, "SAFETY"), "blocked"),
        (candidate(PRIVATE, safetyRatings=[{"blocked": True}]), "blocked"),
        (candidate(PRIVATE, "MAX_TOKENS"), "length"),
        (candidate(PRIVATE, "OTHER"), "incomplete"),
        (candidate("partial", None), "incomplete"),
        (
            candidate(content={"role": "user", "parts": [{"text": PRIVATE}]}),
            "invalid_response",
        ),
        ({"error": {"message": PRIVATE}}, "service"),
        (candidate(text={"invalid": PRIVATE}), "invalid_response"),
    ],
)
def test_abnormal_answer(client, monkeypatch, stream, result, code):
    body = dict(
        result, usageMetadata={"promptTokenCount": 4, "candidatesTokenCount": 0}
    )

    def serve(req):
        if stream:
            return httpx.Response(200, headers=SSE, text=event(body))
        return httpx.Response(200, json=body)

    mock_http(monkeypatch, serve)
    chunks = []
    with pytest.raises(providers.Failure) as error:
        asyncio.run(
            providers.call(
                CONFIG, "hi", "执行", 3, emit=chunks.append if stream else None
            )
        )
    (log,) = store.all_items("log")
    assert error.value.code == code == log["errorCode"] and not log["ok"]
    assert (log["input"], log["output"], log["cost"]) == (4, 0, 0.000004)
    assert KEY not in str(error.value) + json.dumps(log) + "".join(chunks)


@pytest.mark.parametrize(
    "status,code",
    [
        (401, "auth"),
        (403, "auth"),
        (429, "rate_limit"),
        (500, "http"),
        (307, "http"),
        (200, "invalid_response"),
        (0, "network"),
    ],
)
def test_redacted_errors_never_issue_ticket(client, monkeypatch, status, code):
    seen = []

    def serve(req):
        seen.append(req.url.host)
        if not status:
            raise httpx.ConnectError(PRIVATE)
        return httpx.Response(
            status, headers={"Location": "https://elsewhere.invalid"}, text=PRIVATE
        )

    mock_http(monkeypatch, serve)
    res = client.post("/api/test", json=CONFIG)
    assert (
        res.status_code == 400
        and res.json()["code"] == code
        and "ticket" not in res.json()
    )
    (log,) = store.all_items("log")
    assert (
        not log["ok"]
        and log["errorCode"] == code
        and seen == ["generativelanguage.googleapis.com"]
    )
    for value in (KEY, "upstream-private", ROOT):
        assert value not in res.text + json.dumps(log)


@pytest.mark.parametrize(
    "metadata,counts",
    [
        (None, (None, None, None)),
        ({"promptTokenCount": 0, "candidatesTokenCount": 0}, (0, 0, 0)),
        ({"promptTokenCount": 7, "totalTokenCount": 12}, (7, None, None)),
        ({"promptTokenCount": True, "candidatesTokenCount": -1}, (None, None, None)),
        (
            {
                "promptTokenCount": 8,
                "candidatesTokenCount": 5,
                "thoughtsTokenCount": "3",
            },
            (8, None, None),
        ),
    ],
)
def test_usage_never_guessed(client, monkeypatch, metadata, counts):
    body = candidate()
    if metadata is not None:
        body["usageMetadata"] = metadata
    mock_http(monkeypatch, lambda req: httpx.Response(200, json=body))
    assert asyncio.run(providers.call(CONFIG, "hi", "路由", 3)) == "OK"
    (log,) = store.all_items("log")
    assert log["ok"] and (log["input"], log["output"], log["cost"]) == counts


@pytest.mark.parametrize(
    "end,code",
    [
        ("", "incomplete"),
        ("data: " + json.dumps(candidate()), "incomplete"),
        ("data: bad frame\n\n", "invalid_response"),
        (event({"error": {"message": PRIVATE}}), "service"),
        (event(candidate()) + "event: error\ndata: {}\n\n", "service"),
        (event(candidate(index=1)), "invalid_response"),
        (event(candidate("", "SAFETY")), "blocked"),
        (event(candidate("", "MAX_TOKENS")), "length"),
        (event(candidate()) + event(candidate()), "invalid_response"),
    ],
)
def test_stream_must_finish_cleanly(client, monkeypatch, end, code):
    partial = event(candidate("partial", None))
    mock_http(
        monkeypatch, lambda req: httpx.Response(200, headers=SSE, text=partial + end)
    )
    chunks = []
    with pytest.raises(providers.Failure) as error:
        asyncio.run(providers.call(CONFIG, "hi", "执行", 3, emit=chunks.append))
    (log,) = store.all_items("log")
    assert (
        chunks[0] == "partial"
        and not log["ok"]
        and log["errorCode"] == error.value.code == code
    )


@pytest.mark.parametrize("outcome", ["cancelled", "network", "timeout"])
def test_stream_cleanup(client, monkeypatch, outcome):
    started, closed = asyncio.Event(), asyncio.Event()

    class Partial(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield event(
                dict(candidate("partial", None), usageMetadata={"promptTokenCount": 7})
            ).encode()
            started.set()
            if outcome == "network":
                raise httpx.ReadError(PRIVATE)
            await asyncio.Event().wait()

        async def aclose(self):
            closed.set()

    mock_http(
        monkeypatch, lambda req: httpx.Response(200, headers=SSE, stream=Partial())
    )

    async def run():
        chunks = []
        task = asyncio.create_task(
            providers.call(
                CONFIG,
                "hi",
                "执行",
                0.2 if outcome == "timeout" else 4,
                emit=chunks.append,
            )
        )
        await asyncio.wait_for(started.wait(), 2)
        if outcome == "cancelled":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            with pytest.raises(providers.Failure) as error:
                await task
            assert error.value.code == outcome and KEY not in str(error.value)
        assert closed.is_set() and chunks == ["partial"]

    asyncio.run(run())
    (log,) = store.all_items("log")
    assert log["input"] == 7 and log["output"] is None and log["cost"] is None
    assert (
        log["errorCode"] == outcome
        and log["cancelled"] == (outcome == "cancelled")
        and not log["ok"]
    )


@pytest.mark.parametrize(
    "kind,files,picture",
    [
        ("chat", True, PICTURE),
        ("vision", False, PICTURE),
        ("vision", True, "data:image/gif;base64,YQ=="),
        ("vision", True, "data:image/png;base64,?"),
    ],
)
def test_image_permission_and_encoding(client, monkeypatch, kind, files, picture):
    mock_http(monkeypatch, lambda req: pytest.fail("unauthorized request"))
    with pytest.raises(providers.Failure) as error:
        asyncio.run(
            providers.call(
                dict(CONFIG, kind=kind, files=files), "hi", "执行", 3, picture=picture
            )
        )
    assert error.value.code == "configuration"


@pytest.mark.parametrize(
    "provider,url",
    [("Gemini", BASE + "/openai"), ("Claude", "https://api.anthropic.com/v1")],
)
def test_legacy_compatible_presets(client, monkeypatch, provider, url):
    def serve(req):
        assert str(req.url) == url + "/chat/completions"
        assert req.headers["authorization"] == "Bearer " + KEY
        assert "x-goog-api-key" not in req.headers and "x-api-key" not in req.headers
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    mock_http(monkeypatch, serve)
    config = dict(CONFIG, provider=provider, url=url)
    del config["protocol"]
    assert "ticket" in client.post("/api/test", json=config).json()
    assert store.all_items("log")[0]["protocol"] == "openai"
