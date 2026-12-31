"""Offline discovery, clock, lifecycle, routing and call ledger boundaries."""

import asyncio
import time

import httpx
import pytest

from backend.app import adapters, main, providers, routing, store
from backend.app import health_checks as hc
from backend.app.protocols import Adapter, Failure


class Clock:
    now = 1000

    def __call__(self):
        return self.now


def save(id="a", **changes):
    data = {
        "id": id,
        "revision": "r1",
        "provider": "custom",
        "protocol": "openai",
        "name": id,
        "url": "https://fixture.invalid/v1",
        "kind": "chat",
        "model": "demo",
        "cipher": "",
        "health": {"ok": False, "at": 900, "error": "manual"},
    }
    data.update(changes)
    store.put("agent", id, data)
    return data


def enable(s, minutes=5):
    s.configure("a", hc.Schedule(enabled=True, revision="r1", minutes=minutes))


@pytest.fixture
def scheduler(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "HOME", tmp_path)
    store.sql(
        "create table items(kind text,id text,body text,ts real,primary key(kind,id))"
    )
    main.tickets.clear()
    s = hc.Scheduler(Clock())
    monkeypatch.setattr(hc, "scheduler", s)
    save()
    return s


async def cycle(s):
    s.tick()
    await asyncio.gather(*s.active.values())
    s.tick()
    return hc.snapshot(store.agents(), s.clock())["a"]


def test_discovery_only_expiry_recovery_and_ranking(scheduler, monkeypatch):
    s = scheduler
    calls = []
    save(kind="image", cipher="sealed")
    save("b", kind="image", health={"ok": True})
    original = store.agents()
    before = main.state()
    assert before["healthChecks"] == {}

    def respond(request):
        calls.append(
            (request.method, request.url.path, request.headers.get("authorization"))
        )
        if len(calls) == 1:
            return httpx.Response(401, text="private")
        model = "demo-v2" if len(calls) == 2 else "demo"
        return httpx.Response(200, json={"data": [{"id": model}]})

    cls = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: cls(transport=httpx.MockTransport(respond), **kw),
    )
    monkeypatch.setattr(providers, "reveal", lambda id, cipher: "fixture-key")

    async def scenario():
        s.tick()
        assert not s.active
        enable(s)
        assert hc.snapshot(original, s.clock())["a"]["last"] is None
        first = await cycle(s)
        assert first["last"]["errorCode"] == "auth"
        assert first["fresh"] and first["nextAt"] == first["last"]["expiresAt"] == 1300
        s.clock.now = 1299
        assert await cycle(s) == first
        s.clock.now += 1
        assert not hc.snapshot(original, s.clock())["a"]["fresh"]
        assert (await cycle(s))["last"]["errorCode"] == "not_listed"
        s.clock.now += 300
        third = (await cycle(s))["last"]
        assert third["status"] == "listed" and third["errorCode"] is None
        assert third["role"] == "健康检查"

    asyncio.run(scenario())
    assert calls == [("GET", "/v1/models", "Bearer fixture-key")] * 3
    assert not main.tickets and not store.all_items("log")
    after = main.state()
    assert list(after.pop("healthChecks")) == ["a"]
    before.pop("healthChecks")
    assert before == after and original == store.agents()
    assert not any(
        word in str(main.state()) for word in ("sealed", "fixture-key", "private")
    )
    task = {"agent": "a", "choices": ["a", "b"]}
    routing.distribute([task], store.agents(), store.Settings(distribution="balanced"))
    assert task["agent"] == "b"


def test_ollama_only_reads_local_metadata(scheduler, monkeypatch):
    calls = []

    def respond(request):
        calls.append((request.method, request.url.path))
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "demo"}]})
        return httpx.Response(200, json={"capabilities": ["completion"]})

    cls = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: cls(transport=httpx.MockTransport(respond), **kw),
    )
    save(protocol="ollama", provider="Ollama", url=adapters.ollama.BASE, kind="vision")
    enable(scheduler)
    result = asyncio.run(cycle(scheduler))
    assert result["last"]["status"] == "listed"
    assert calls == [("GET", "/api/tags"), ("POST", "/api/show")]
    assert not store.all_items("log") and not main.tickets


def test_budget_block_manual_exemption_and_recovery(scheduler, monkeypatch):
    s = scheduler
    calls = []
    store.put("settings", "global", {"tokenBudget": 1, "stopBudget": True})
    store.put(
        "log",
        "past",
        {
            "at": time.time(),
            "input": 1,
            "output": 0,
            "cost": 0,
            "agent": "a",
            "revision": "old",
            "role": "执行",
            "ok": True,
            "elapsed": 1,
        },
    )

    async def discover(config, key):
        calls.append("discover")
        return {"models": ["demo"]}

    async def generate(config, prompt, picture, usage, emit, key):
        calls.append(prompt)
        return "OK"

    monkeypatch.setitem(
        adapters.ADAPTERS, "fixture", Adapter("模拟", ("chat",), generate, discover)
    )
    save(protocol="fixture")
    enable(s)

    async def scenario():
        skipped = (await cycle(s))["last"]
        assert skipped["status"] == "skipped" and skipped["errorCode"] == "budget"
        assert calls == [] and main.state()["budget"]["blocked"]
        assert (await main.recheck("a"))["ok"]
        assert calls == ["Reply only OK"]
        assert (await cycle(s))["last"] == skipped
        store.put("settings", "global", {"tokenBudget": 2, "stopBudget": True})
        s.clock.now += 300
        assert (await cycle(s))["last"]["status"] == "listed"

    asyncio.run(scenario())
    assert calls == ["Reply only OK", "discover"] and not main.tickets
    assert [r["role"] for r in store.all_items("log")] == ["测试", "执行"]
    assert main.state()["profiles"]["a"]["calls"] == 0
    assert store.get("agent", "a")["health"]["ok"]


def test_single_runner_slow_request_restart_and_shutdown(scheduler, monkeypatch):
    s = scheduler
    events = []

    async def scenario():
        started = asyncio.Event()

        async def slow(agent):
            events.append("start")
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                events.append("stop")

        monkeypatch.setattr(providers, "check_listing", slow)
        async with asyncio.timeout(3), s.lifespan(main.app):
            runner = s.runner
            async with s.lifespan(main.app):
                assert s.runner is runner
                enable(s)
                await started.wait()
                s.clock.now += 3000
                for _ in range(4):
                    s.wake.set()
                    await asyncio.sleep(0)
                assert events == ["start"]
            assert not runner.done()
            s.disable("a")
            await asyncio.wait(list(s.active.values()))
            assert not store.get(hc.KIND, "a") and events == ["start", "stop"]
            started.clear()
            enable(s)
            await started.wait()
        assert runner.done() and not s.active and s.runner is None
        assert "last" not in store.get(hc.KIND, "a")
        started.clear()
        async with asyncio.timeout(3), s.lifespan(main.app):
            await started.wait()
        assert events == ["start", "stop"] * 3

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "action", ["edit", "replace", "delete", "disable", "reschedule"]
)
def test_drop_late_result_even_if_transport_ignores_cancel(
    scheduler, monkeypatch, action
):
    s = scheduler
    enable(s)

    async def late(agent):
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            return

    async def generate(*args):
        return "OK"

    monkeypatch.setattr(providers, "check_listing", late)
    monkeypatch.setattr(providers, "request", generate)

    async def scenario():
        s.tick()
        await asyncio.sleep(0)
        task = s.active["a"]
        if action in ("edit", "replace"):
            c = store.Connection(
                provider="custom",
                name="new",
                url="https://fixture.invalid/v1",
                model="demo" if action == "edit" else "new",
            )
            ticket = (await main.test(c))["ticket"]
            await main.add(main.Save(connection=c, ticket=ticket, replace="a"))
            assert (store.get("agent", "a")["revision"] == "r1") == (action == "edit")
        elif action == "delete":
            await main.delete_agent("a")
        elif action == "disable":
            s.disable("a")
        else:
            enable(s, 30)
        await asyncio.wait_for(task, 1)
        assert (store.get("agent", "a") is None) == (action == "delete")
        row = store.get(hc.KIND, "a")
        if action == "reschedule":
            assert row["minutes"] == 30 and "last" not in row
        else:
            assert row is None

    asyncio.run(scenario())


def test_manual_takes_priority_without_overlap(scheduler, monkeypatch):
    s = scheduler
    enable(s)
    events = []

    async def slow(agent):
        try:
            await asyncio.Event().wait()
        finally:
            events.append("cancel")

    async def generate(*args):
        s.tick()
        assert not s.active
        events.append("manual")
        with pytest.raises(Failure, match="正在复测"):
            await main.recheck("a")
        return "OK"

    monkeypatch.setattr(providers, "check_listing", slow)
    monkeypatch.setattr(providers, "request", generate)

    async def scenario():
        s.tick()
        await asyncio.sleep(0)
        assert (await main.recheck("a"))["ok"]
        assert events == ["cancel", "manual"]
        assert "last" not in store.get(hc.KIND, "a")

    asyncio.run(scenario())


def test_unchanged_revision_still_compares_full_connection(scheduler, monkeypatch):
    s = scheduler
    enable(s)

    async def change_during_discovery(agent):
        save(name="renamed")

    monkeypatch.setattr(providers, "check_listing", change_during_discovery)
    asyncio.run(s.check(store.get(hc.KIND, "a")))
    assert "last" not in store.get(hc.KIND, "a")
    assert store.get("agent", "a")["name"] == "renamed"


def test_concurrency_limit_overdue_restart_and_finish_time(scheduler, monkeypatch):
    s = scheduler
    ids = [str(i) for i in range(hc.MAX_ACTIVE + 2)]
    for id in ids:
        save(id)
        s.configure(id, hc.Schedule(enabled=True, revision="r1", minutes=5))
    s.clock.now += 1800
    calls = []

    async def scenario():
        release = asyncio.Event()

        async def slow(agent):
            calls.append(agent["id"])
            await release.wait()

        monkeypatch.setattr(providers, "check_listing", slow)
        s.tick()
        await asyncio.sleep(0)
        assert len(calls) == hc.MAX_ACTIVE
        s.clock.now += 10
        release.set()
        await asyncio.gather(*s.active.values())
        s.tick()
        await asyncio.gather(*s.active.values())
        s.tick()
        assert not s.active

    asyncio.run(scenario())
    assert sorted(calls) == ids
    assert all(row["nextAt"] == 3110 for row in store.all_items(hc.KIND))


def test_timeout_and_stale_revision(scheduler, monkeypatch):
    s = scheduler
    enable(s)

    async def slow(agent):
        await asyncio.Event().wait()

    monkeypatch.setattr(providers, "check_listing", slow)
    monkeypatch.setattr(hc, "TIMEOUT", 0)
    result = asyncio.run(cycle(s))
    assert result["last"]["errorCode"] == "timeout"
    save(revision="r2")
    assert hc.snapshot(store.agents(), s.clock()) == {}
    with pytest.raises(Failure):
        enable(s)
    s.clock.now += 300
    s.tick()
    assert not s.active and store.get(hc.KIND, "a") is None


def test_api_default_off_legacy_validation_and_capabilities(client, monkeypatch):
    assert hc.scheduler.runner and not hc.scheduler.runner.done()
    save("cli", protocol="cli", kind="codex", url="")
    old = save()
    del old["protocol"], old["revision"]
    store.put("agent", "a", old)
    url = "/api/agents/a/health-check"
    assert client.get("/api/health-checks").json() == {}
    body = {"enabled": True, "revision": None}
    for change in (
        {"minutes": 0},
        {"minutes": 1},
        {"mode": "generate"},
        {"enabled": "true"},
    ):
        assert client.post(url, json={**body, **change}).status_code == 422
    assert (
        client.post(url, json={"enabled": True, "revision": "old"}).status_code == 400
    )
    assert (
        client.post(
            "/api/agents/cli/health-check", json={"enabled": True, "revision": "r1"}
        ).status_code
        == 400
    )

    async def fake(agent):
        raise Failure("private", "rate_limit")

    monkeypatch.setattr(providers, "check_listing", fake)
    assert client.post(url, json=body).json()["a"]["minutes"] == 15
    for _ in range(30):
        result = client.get("/api/state").json()["healthChecks"]["a"]
        if result["last"]:
            break
    assert result["last"]["errorCode"] == "rate_limit" and "private" not in str(result)
    assert client.post(url, json={"enabled": False, "revision": None}).json() == {}
    assert not store.all_items("log") and not main.tickets
