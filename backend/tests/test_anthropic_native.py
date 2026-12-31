"""Offline Messages fixtures. Only the HTTP transport and credential vault are fake."""

import asyncio
import hashlib
import json

import httpx
import pytest

from backend.app import adapters, main, providers, store

from .test_runtime import mock_http

BASE = "https://api.anthropic.com/v1"
KEY = "fixture-only-02"
PRIVATE = "private upstream details " + KEY
CONFIG = {
    "provider": "Claude",
    "protocol": "anthropic",
    "kind": "chat",
    "name": "Claude demo",
    "url": BASE + "/",
    "key": KEY,
    "model": "claude-demo-1.0",
    "priceIn": 1,
    "priceOut": 3,
}
PICTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
SSE = {"content-type": "text/event-stream; charset=utf-8"}


def message(text="OK", **kwargs):
    return {
        "type": "message",
        "role": "assistant",
        "content": [{"type": "text", "text": text}],
        "usage": {"input_tokens": 10, "output_tokens": 2},
        "stop_reason": "end_turn",
        **kwargs,
    }


def event(kind, **fields):
    return f"event: {kind}\r\ndata: {json.dumps(dict(type=kind, **fields))}\r\n\r\n"


def block(index, kind, *texts):
    return (
        event(
            "content_block_start", index=index, content_block={"type": kind, kind: ""}
        )
        + "".join(
            event(
                "content_block_delta",
                index=index,
                delta={"type": kind + "_delta", kind: text},
            )
            for text in texts
        )
        + event("content_block_stop", index=index)
    )


START = event(
    "message_start",
    message=message(
        content=[], stop_reason=None, usage={"input_tokens": 8, "output_tokens": 1}
    ),
)
PART = START + block(0, "text", "部分")
DELTA = event(
    "message_delta", delta={"stop_reason": "end_turn"}, usage={"output_tokens": 4}
)
STOP = event("message_stop")


def check_headers(req):
    assert req.headers["x-api-key"] == KEY
    assert req.headers["anthropic-version"] == "2023-06-01"
    assert "authorization" not in req.headers
    assert KEY not in str(req.url) + req.content.decode()


@pytest.fixture
def vault(monkeypatch):
    monkeypatch.setattr(main, "protect", lambda id, key: "sealed" if key == KEY else "")
    monkeypatch.setattr(
        providers, "reveal", lambda id, cipher: KEY if cipher == "sealed" else ""
    )


def test_discover_and_manual_entry(client, monkeypatch):
    def serve(req):
        check_headers(req)
        if req.method == "POST":
            assert str(req.url) == BASE + "/messages"
            return httpx.Response(200, json=message())
        assert req.url.copy_with(query=None) == httpx.URL(BASE + "/models")
        if req.url.params.get("after_id") == "claude-b":
            return httpx.Response(
                200,
                json={
                    "data": [{"id": "claude-b"}, {"id": "claude-c"}],
                    "has_more": False,
                },
            )
        return httpx.Response(
            200,
            json={
                "data": [{"id": "bad/path"}, {"id": "claude-b"}, {"id": KEY}],
                "has_more": True,
                "last_id": "claude-b",
            },
        )

    mock_http(monkeypatch, serve)
    entry = client.get("/api/state").json()["protocols"]["anthropic"]
    assert entry["endpoints"] == [BASE] and entry["kinds"] == ["chat", "vision"]
    assert entry["discovery"] and entry["streaming"]
    assert client.post("/api/models", json=CONFIG).json() == {
        "models": ["claude-b", "claude-c"]
    }
    assert not store.all_items("log")
    # The manually supplied ID need not have appeared in the list.
    assert "ticket" in client.post("/api/test", json=CONFIG).json()


@pytest.mark.parametrize(
    "status,page",
    [
        (403, {}),
        (200, {"data": []}),
        (200, {"data": [], "has_more": True, "last_id": "repeat"}),
    ],
)
def test_unavailable_list_does_not_block_test(client, monkeypatch, status, page):
    def serve(req):
        return (
            httpx.Response(status, json={**page, "message": PRIVATE})
            if req.method == "GET"
            else httpx.Response(200, json=message())
        )

    mock_http(monkeypatch, serve)
    res = client.post("/api/models", json=CONFIG)
    assert res.json()["code"] == "discovery" and "手动填写" in res.text
    assert KEY not in res.text and not store.all_items("log")
    assert "ticket" in client.post("/api/test", json=CONFIG).json()


def test_native_plan_and_scoped_vision_execution(client, monkeypatch, vault):
    seen = []

    def serve(req):
        check_headers(req)
        assert req.method == "POST" and str(req.url) == BASE + "/messages"
        body = json.loads(req.content)
        assert body["model"] == CONFIG["model"] and body["max_tokens"] > 0
        assert len(body["messages"]) == 1 and body["messages"][0]["role"] == "user"
        content = body["messages"][0]["content"]
        seen.append(body["stream"])
        if not body["stream"]:
            assert isinstance(content, str)
            if content == "Reply only OK":
                return httpx.Response(200, json=message())
            assert "候选模型" in content and "附件：图片" in content
            assert "private.png" not in content and "base64" not in content
            plan = {"tasks": [{"agent": agent_id, "title": "识图", "type": "vision"}]}
            return httpx.Response(200, json=message(json.dumps(plan)))
        assert content == [
            {
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": "image/png",
                    "data": PICTURE.split(",")[1],
                },
            },
            {"type": "text", "text": "描述图片"},
        ]
        stream = (
            START
            + event("ping")
            + event("future")
            + block(0, "thinking", PRIVATE)
            + block(1, "text", "完成", "识图")
            + event("message_delta", delta={}, usage={"output_tokens": 3})
            + DELTA
            + STOP
        )
        return httpx.Response(200, headers=SSE, text=stream)

    mock_http(monkeypatch, serve)
    config = dict(CONFIG, kind="vision")
    ticket = client.post("/api/test", json=config).json()["ticket"]
    agent_id = client.post(
        "/api/agents", json={"ticket": ticket, "connection": config}
    ).json()["id"]
    assert client.post(
        "/api/settings", json={"pool": [agent_id], "smart": True, "router": agent_id}
    ).is_success
    descriptor = {
        "name": "private.png",
        "kind": "image",
        "digest": hashlib.sha256(PICTURE.encode()).hexdigest(),
    }
    plan = client.post(
        "/api/plan", json={"text": "描述图片", "attachments": [descriptor]}
    ).json()
    run = {"id": plan["id"], "agents": [agent_id]}
    assert client.post("/api/run", json=run).status_code == 400
    res = client.post(
        "/api/run",
        json=dict(**run, delivery={"grants": [[0]], "contents": {"0": PICTURE}}),
    )
    assert res.is_success and seen == [False, False, True]
    events = [
        json.loads(line[5:])
        for line in res.text.splitlines()
        if line.startswith("data:")
    ]
    assert [e["delta"] for e in events if "delta" in e] == ["完成", "识图"]
    chat = client.get("/api/chats/" + plan["chat"])
    task = chat.json()["turns"][0]["tasks"][0]
    assert task["status"] == "done" and task["output"] == "完成识图"
    state = client.get("/api/state")
    for secret in (KEY, "sealed", PICTURE.split(",")[1]):
        assert secret not in state.text + chat.text + res.text
    logs = state.json()["logs"]
    assert [log["role"] for log in logs] == ["执行", "路由", "测试"]
    assert all(log["protocol"] == "anthropic" and log["ok"] for log in logs)
    assert logs[0]["id"] == task["execution"]
    assert (logs[0]["input"], logs[0]["output"], logs[0]["cost"]) == (8, 4, 0.000020)


def test_compatibility_and_retest(client, monkeypatch, vault):
    def serve(req):
        if req.url.path == "/v1/chat/completions":
            assert (
                req.headers["authorization"] == "Bearer " + KEY
                and "x-api-key" not in req.headers
            )
            return httpx.Response(
                200, json={"choices": [{"message": {"content": "OK"}}]}
            )
        check_headers(req)
        assert req.url.path == "/v1/messages"
        return httpx.Response(200, json=message())

    mock_http(monkeypatch, serve)
    legacy = CONFIG.copy()
    legacy.pop("protocol")

    def save(tested, config, replace=""):
        ticket = client.post("/api/test", json=tested).json()["ticket"]
        return client.post(
            "/api/agents",
            json={"connection": config, "ticket": ticket, "replace": replace},
        )

    assert save(legacy, CONFIG).status_code == 400
    assert save(CONFIG, legacy).status_code == 400
    id = save(legacy, legacy).json()["id"]
    old = store.get("agent", id)
    assert old["protocol"] == "openai"
    assert save(CONFIG, CONFIG, id).json()["id"] == id
    assert store.get("agent", id)["revision"] != old["revision"]

    async def fake_cli(agent, prompt):
        assert agent["kind"] == "claude"
        return "OK"

    monkeypatch.setattr(adapters, "cli", fake_cli)
    cli = {
        "provider": "Claude Code",
        "name": "CLI",
        "kind": "claude",
        "url": "",
        "model": "",
    }
    assert "ticket" in client.post("/api/test", json=cli).json()
    assert store.all_items("log")[0]["protocol"] == "cli"


def test_preflight_and_redirects(client, monkeypatch):
    requests = []

    def serve(req):
        requests.append(req.url.host)
        return httpx.Response(
            307, headers={"location": "https://example.invalid/v1/messages"}
        )

    mock_http(monkeypatch, serve)
    for fields in [
        {"url": "https://api.anthropic.com.example.invalid/v1"},
        {"url": BASE + "/messages"},
        {"url": "http://localhost/v1"},
        {"kind": "image"},
        {"key": ""},
        {"key": "bad\r\nheader"},
    ]:
        for path in ("models", "test"):
            res = client.post("/api/" + path, json=dict(CONFIG, **fields))
            assert not res.is_success and KEY not in res.text
    for model in ("", "bad id", "../messages", "bad?key=1", KEY):
        assert not client.post("/api/test", json=dict(CONFIG, model=model)).is_success
    for kind, files, picture in [
        ("chat", True, PICTURE),
        ("vision", False, PICTURE),
        ("vision", True, "https://example.invalid"),
        ("vision", True, "data:image/gif;base64,YQ=="),
        ("vision", True, "data:image/png;base64,!!!"),
    ]:
        with pytest.raises(providers.Failure) as error:
            asyncio.run(
                providers.call(
                    dict(CONFIG, kind=kind, files=files),
                    "hi",
                    "执行",
                    3,
                    picture=picture,
                )
            )
        assert error.value.code == "configuration"
    assert not requests
    assert client.post("/api/test", json=CONFIG).json()["code"] == "http"
    assert client.post("/api/models", json=CONFIG).json()["code"] == "discovery"
    assert requests == ["api.anthropic.com"] * 2


@pytest.mark.parametrize(
    "status,body,code",
    [
        (401, PRIVATE, "auth"),
        (403, PRIVATE, "auth"),
        (429, PRIVATE, "rate_limit"),
        (529, PRIVATE, "http"),
        (
            200,
            {
                "type": "error",
                "error": {"type": "overloaded_error", "message": PRIVATE},
            },
            "service",
        ),
        (200, message(content=[]), "empty"),
        (200, message(PRIVATE, role="user"), "invalid_response"),
        (200, message(PRIVATE, type="other"), "invalid_response"),
        (200, message("  "), "empty"),
        (200, message(content=[{"type": "thinking", "thinking": PRIVATE}]), "empty"),
        (
            200,
            message(content=[{"type": "text", "text": [PRIVATE]}]),
            "invalid_response",
        ),
        (200, message(stop_reason="max_tokens"), "length"),
        (200, message(stop_reason="model_context_window_exceeded"), "length"),
        (200, message(stop_reason="refusal"), "blocked"),
        (200, message(stop_reason="tool_use"), "incomplete"),
        (200, message(stop_reason=None), "incomplete"),
    ],
)
def test_json_failure(client, monkeypatch, status, body, code):
    mock_http(monkeypatch, lambda req: httpx.Response(status, json=body))
    res = client.post("/api/test", json=CONFIG)
    assert (
        res.status_code == 400
        and res.json()["code"] == code
        and "ticket" not in res.json()
    )
    log = store.all_items("log")[0]
    assert not log["ok"] and log["errorCode"] == code
    assert KEY not in res.text + client.get("/api/state").text
    if code == "length":
        assert log["output"] == 2


@pytest.mark.parametrize(
    "tail,code",
    [
        ("", "incomplete"),
        (DELTA, "incomplete"),
        (STOP, "incomplete"),
        (DELTA + 'event: message_stop\ndata: {"type":"message_stop"}', "incomplete"),
        (
            event(
                "content_block_start",
                index=1,
                content_block={"type": "text", "text": ""},
            )
            + DELTA
            + STOP,
            "invalid_response",
        ),
        (event("message_delta", delta={"stop_reason": "max_tokens"}) + STOP, "length"),
        (event("message_delta", delta={"stop_reason": "refusal"}) + STOP, "blocked"),
        (
            event("error", error={"type": "rate_limit_error", "message": PRIVATE}),
            "rate_limit",
        ),
        (
            event("error", error={"type": "authentication_error", "message": PRIVATE}),
            "auth",
        ),
        (
            event("error", error={"type": "overloaded_error", "message": PRIVATE}),
            "service",
        ),
        (
            event(
                "content_block_delta",
                index=0,
                delta={"type": "text_delta", "text": PRIVATE},
            ),
            "invalid_response",
        ),
        ("data: " + PRIVATE + "\n\n", "invalid_response"),
    ],
)
def test_stream_failure(client, monkeypatch, tail, code):
    mock_http(
        monkeypatch, lambda req: httpx.Response(200, headers=SSE, text=PART + tail)
    )
    parts = []
    with pytest.raises(providers.Failure) as err:
        asyncio.run(providers.call(CONFIG, "hi", "执行", 3, emit=parts.append))
    assert err.value.code == code and parts == ["部分"]
    log = store.all_items("log")[0]
    assert not log["ok"] and log["input"] == 8 and log["errorCode"] == code
    assert KEY not in str(err.value) + client.get("/api/state").text


@pytest.mark.parametrize(
    "usage,expected",
    [
        ({}, (None, None)),
        ({"input_tokens": 0, "output_tokens": 0}, (0, 0)),
        ({"input_tokens": -1, "output_tokens": "7"}, (None, None)),
        ({"input_tokens": True, "output_tokens": 1.2}, (None, None)),
        (
            {
                "input_tokens": 1,
                "cache_creation_input_tokens": 3,
                "cache_read_input_tokens": 4,
                "output_tokens": 5,
            },
            (8, 5),
        ),
    ],
)
def test_usage_and_text_blocks(client, monkeypatch, usage, expected):
    content = [
        {"type": "text", "text": "a"},
        {"type": "thinking", "thinking": PRIVATE},
        {"type": "text", "text": "b"},
    ]
    mock_http(
        monkeypatch,
        lambda req: httpx.Response(
            200, json=message(content=content, usage=usage, stop_reason="stop_sequence")
        ),
    )
    assert asyncio.run(providers.call(CONFIG, "hi", "执行", 3)) == "ab"
    log = store.all_items("log")[0]
    assert (log["input"], log["output"]) == expected
    assert (log["cost"] is None) == (None in expected)


def test_network_reset_redacted_on_saved_recheck(client, monkeypatch, vault):
    def serve(req):
        if req.headers["x-api-key"] == KEY and not store.all_items("agent"):
            return httpx.Response(200, json=message())
        raise httpx.ReadError(PRIVATE)

    mock_http(monkeypatch, serve)
    token = client.post("/api/test", json=CONFIG).json()["ticket"]
    agent = client.post(
        "/api/agents", json={"connection": CONFIG, "ticket": token}
    ).json()["id"]
    res = client.post(f"/api/agents/{agent}/check")
    assert res.json()["code"] == "network" and not res.json()["ok"]
    state = client.get("/api/state")
    assert KEY not in res.text + state.text
    assert state.json()["logs"][0]["errorCode"] == "network"


def test_cancel_and_timeout_close_stream(client, monkeypatch):
    class WaitingStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield PART.encode()
            await asyncio.Event().wait()

        async def aclose(self):
            closed.append(True)

    closed = []
    mock_http(
        monkeypatch,
        lambda req: httpx.Response(200, headers=SSE, stream=WaitingStream()),
    )

    async def run():
        emitted = asyncio.Event()
        task = asyncio.create_task(
            providers.call(CONFIG, "hi", "执行", 3, emit=lambda _: emitted.set())
        )
        await asyncio.wait_for(emitted.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        with pytest.raises(providers.Failure) as err:
            await providers.call(CONFIG, "hi", "执行", 0.05, emit=lambda _: None)
        assert err.value.code == "timeout"

    asyncio.run(run())
    assert len(closed) == 2
    timeout, cancel = store.all_items("log")
    assert timeout["errorCode"] == "timeout" and not timeout["cancelled"]
    assert (
        cancel["cancelled"] and cancel["errorCode"] == "cancelled" and not cancel["ok"]
    )
    assert (cancel["input"], cancel["output"]) == (8, 1)
