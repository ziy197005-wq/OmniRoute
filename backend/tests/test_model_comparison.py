import json
import time
from copy import deepcopy

import httpx
import pytest

from backend.app import model_comparison, ollama, performance, store

from .test_runtime import mock_http


def connection(**changes):
    return {
        "name": "示例",
        "model": "demo",
        "revision": "v2",
        "priceIn": 1,
        "priceOut": 3,
        **changes,
    }


def log(**changes):
    return {
        "agent": "a",
        "revision": "v2",
        "role": "执行",
        "ok": True,
        "elapsed": 2,
        "cost": None,
        **changes,
    }


def metrics(report, agent="a", role="执行", window=-1):
    return report["windows"][window]["byRole"][role].get(agent, report["empty"])


def test_empty_and_selection():
    report = model_comparison.compare({"a": connection()}, [])
    assert [w["limit"] for w in report["windows"]] == [100, 300, 1000]
    assert all(w["scanned"] == 0 for w in report["windows"])
    assert metrics(report) == {
        "samples": 0,
        "cancelled": 0,
        "failures": 0,
        "successes": 0,
        "attempts": 0,
        "successRate": None,
        "timed": 0,
        "seconds": None,
        "cost": None,
        "missingCost": 0,
    }
    assert report["agents"][0]["price"] == 0.004
    assert model_comparison.compare({}, [log()])["agents"] == []
    cleared = model_comparison.compare({"a": connection()}, [log()], agent_ids=[])
    assert cleared["agents"] == [] and metrics(cleared)["samples"] == 0


def test_success_denominator_timing_and_partial_cost():
    rows = [
        log(elapsed=0, cost=0),
        log(elapsed=4, cost=0.1),
        log(elapsed=None),
        log(ok=False, elapsed=99, cost=0.2),
        log(ok=False, cancelled=True, elapsed=87, cost=0.3),
    ]
    result = metrics(model_comparison.compare({"a": connection()}, rows))
    assert result == {
        "samples": 5,
        "cancelled": 1,
        "failures": 1,
        "successes": 3,
        "attempts": 4,
        "successRate": 0.75,
        "timed": 2,
        "seconds": 2,
        "cost": 0.6,
        "missingCost": 1,
    }


@pytest.mark.parametrize("cancelled", [True, False])
def test_zero_successes(cancelled):
    report = model_comparison.compare(
        {"a": connection()}, [log(ok=False, cancelled=cancelled)]
    )
    result = metrics(report)
    assert result["samples"] == result["missingCost"] == 1
    assert result["attempts"] == result["failures"] == int(not cancelled)
    assert result["cancelled"] == int(cancelled)
    assert result["successRate"] == (None if cancelled else 0)
    assert result["seconds"] is None and result["cost"] is None


def test_benchmark_is_independent_of_logged_cost():
    models = {
        "a": connection(priceOut=None),
        "b": connection(priceIn=0, priceOut=0),
        "c": connection(kind="image"),
        "d": connection(),
    }
    rows = [
        log(cost=0.01),
        log(agent="b", cost=0),
        log(agent="c", cost=1e-12),
        log(agent="d", input=1000, output=1000),
    ]
    del rows[-1]["cost"]
    report = model_comparison.compare(models, rows)
    assert [a["price"] for a in report["agents"]] == [None, 0, None, 0.004]
    assert [metrics(report, a)["cost"] for a in models] == [0.01, 0, 1e-12, None]
    assert [metrics(report, a)["missingCost"] for a in models] == [0, 0, 0, 1]


def test_invalid_measurements_remain_unknown():
    rows = [
        log(cost=value, elapsed=value)
        for value in (True, -1, "0", float("inf"), float("nan"))
    ]
    report = model_comparison.compare({"a": connection()}, rows)
    result = metrics(report)
    assert result["successes"] == result["missingCost"] == 5
    assert result["cost"] is None and result["seconds"] is None
    assert result["timed"] == 0
    json.dumps(report, allow_nan=False)


def test_revision_and_id_isolation_including_unversioned_records():
    legacy = connection()
    del legacy["revision"]
    models = {"a": connection(), "b": legacy, "c": connection()}
    rows = [
        log(revision="v1", cost=99),
        log(revision=None),
        log(agent="b"),
        log(agent="b", revision=None),
        log(agent="c"),
        log(agent=None, role="测试"),
        log(name="改名前", cost=0.5),
        log(agent="b"),
    ]
    del rows[-1]["revision"]
    report = model_comparison.compare(models, rows, agent_ids=["b", "a", "a", "gone"])
    assert [a["id"] for a in report["agents"]] == ["a", "b"]
    assert report["agents"][1]["revision"] is None
    assert metrics(report)["samples"] == 1 and metrics(report)["cost"] == 0.5
    assert metrics(report, "b")["samples"] == 2
    assert (
        metrics(report, "c")["samples"] == metrics(report, role="测试")["samples"] == 0
    )


def test_role_filters_exclude_health_checks_and_unrecognised_roles():
    roles = ["执行", "测试", "路由", "拆分", "汇总", "工具选择"]
    rows = [log(role=role, cost=i) for i, role in enumerate(roles)]
    rows += [log(role=r, cost=90) for r in ("健康检查", "自动检查", "health", "未知")]
    report = model_comparison.compare({"a": connection()}, rows)
    assert list(report["windows"][-1]["byRole"]) == roles
    for i, role in enumerate(roles):
        assert metrics(report, role=role)["samples"] == 1
        assert metrics(report, role=role)["cost"] == i


def test_shared_window_before_filtering_and_without_ranking_cap():
    models = {"a": connection(), "b": connection()}
    rows = [
        log(agent="b"),
        log(role="健康检查"),
        log(revision="old"),
        log(role="测试"),
        *[log()] * 96,
        log(agent="b", ok=False),
        *[log()] * 898,
        log(agent="b", cost=1),
        log(agent="b", cost=99),
    ]
    source = iter(rows)
    report = model_comparison.compare(models, source)
    assert next(source)["cost"] == 99
    assert [w["scanned"] for w in report["windows"]] == [100, 300, 1000]
    assert [metrics(report, "b", window=i)["samples"] for i in range(3)] == [1, 2, 3]
    assert metrics(report, "b")["cost"] == 1
    assert metrics(report, window=0)["samples"] == 96
    assert performance.profiles(models, rows[:1000])["a"]["calls"] == 30
    filtered = model_comparison.compare(models, rows, limits=[100], agent_ids=["a"])
    assert metrics(filtered) == metrics(report, window=0)


def test_no_mutation_or_private_fields_and_short_input():
    models = {"a": connection(cipher="private", url="private")}
    rows = [log(chat="private", elapsed=1), log(elapsed=3), log(elapsed=9)]
    original = deepcopy((models, rows))
    report = model_comparison.compare(models, iter(rows), limits=[5, 1, 5])
    assert (models, rows) == original
    assert "private" not in json.dumps(report, allow_nan=False)
    assert [w["scanned"] for w in report["windows"]] == [1, 3]
    assert metrics(report, window=0)["seconds"] == 1
    assert metrics(report)["seconds"] == 3


@pytest.mark.parametrize("limits", [[], [0], [-1], [1001], [1, True], [1.5], [1, "2"]])
def test_invalid_window(limits):
    with pytest.raises(ValueError):
        model_comparison.compare({}, [], limits=limits)


@pytest.mark.parametrize("listed", [True, False])
def test_state_full_ledger_and_health_check(client, monkeypatch, listed):
    calls = []

    def respond(request):
        calls.append((request.method, request.url.path))
        if request.url.path == "/v1/models":
            return httpx.Response(
                200, json={"data": [{"id": "demo" if listed else "other"}]}
            )
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "OK"}}],
                "usage": {"prompt_tokens": 2, "completion_tokens": 1},
            },
        )

    mock_http(monkeypatch, respond)
    store.put(
        "agent",
        "a",
        connection(
            id="a",
            protocol="openai",
            provider="custom",
            kind="chat",
            url="https://fixture.invalid/v1",
            cipher="",
        ),
    )
    # The oldest entry should fall out only after a real call is logged.
    now = time.time()
    rows = [log(role="路由", cost=1), log(ok=False), log(cancelled=True, ok=False)]
    rows.extend(log(cost=0.001) for _ in range(997))
    store.sql(
        """insert into items(kind,id,body,ts)
           select 'log',key,json_set(value,'$.at',?),unixepoch('subsec')
           from json_each(?) order by key""",
        now,
        json.dumps(rows),
    )
    before = client.get("/api/state").json()
    execution = metrics(before["comparison"])
    assert execution["samples"] == 999 and execution["attempts"] == 998
    assert execution["successRate"] == 997 / 998
    assert execution["cost"] == 0.997 and execution["missingCost"] == 2
    assert metrics(before["comparison"], role="路由")["samples"] == 1
    assert before["profiles"]["a"]["calls"] == 30
    assert before["budget"]["cost"] == 1.997
    assert client.post(
        "/api/agents/a/health-check", json={"enabled": True, "revision": "v2"}
    ).is_success
    deadline = time.monotonic() + 5
    while not (last := client.get("/api/health-checks").json()["a"]["last"]):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    assert last["status"] == ("listed" if listed else "failed")
    assert last["role"] == "健康检查"
    assert store.get("health_check", "a")["last"] == last
    checked = client.get("/api/state").json()
    assert checked["healthChecks"]["a"]["last"] == last
    for key in ("logs", "comparison", "profiles", "weights", "budget"):
        assert checked[key] == before[key]
    assert store.sql("select count(*) from items where kind='log'") == [(1000,)]
    assert calls == [("GET", "/v1/models")]

    assert client.post("/api/agents/a/check").json()["ok"]
    assert calls[-1] == ("POST", "/v1/chat/completions")
    after = client.get("/api/state").json()
    assert len(after["logs"]) == 1000 and after["logs"][0]["role"] == "测试"
    assert metrics(after["comparison"], role="路由")["samples"] == 0
    assert metrics(after["comparison"]) == execution
    manual = metrics(after["comparison"], role="测试")
    assert manual["samples"] == 1 and manual["cost"] == 0.000005
    assert after["profiles"] == before["profiles"]
    assert after["budget"]["cost"] == 1.997005
    assert after["budget"]["missingCost"] == 2
    assert after["budget"]["tokens"] == 3


def test_state_protocol_change_and_legacy_revision(client, monkeypatch):
    def respond(request):
        if request.url.path == "/api/chat":
            return httpx.Response(
                200, json={"done": True, "message": {"content": "OK"}}
            )
        return httpx.Response(200, json={"choices": [{"message": {"content": "OK"}}]})

    mock_http(monkeypatch, respond)
    config = {
        "name": "本机",
        "provider": "Ollama",
        "kind": "chat",
        "model": "demo",
        "url": ollama.ENDPOINT,
    }
    store.put("agent", "a", {**config, "id": "a", "cipher": ""})
    store.put("log", "legacy", log(revision=None, cost=0.2, at=time.time()))

    def replace(protocol):
        body = {**config, "protocol": protocol}
        ticket = client.post("/api/test", json=body).json()["ticket"]
        saved = client.post(
            "/api/agents", json={"replace": "a", "ticket": ticket, "connection": body}
        )
        assert saved.json() == {"id": "a"}
        state = client.get("/api/state").json()
        report = state["comparison"]
        assert report["agents"][0]["revision"] == state["agents"][0]["revision"]
        assert state["budget"]["cost"] == 0.2
        assert metrics(report, role="测试")["samples"] == 0
        return report

    original = replace("ollama")
    assert original["agents"][0]["revision"] is None
    assert metrics(original)["samples"] == 1
    changed = replace("openai")
    revision = changed["agents"][0]["revision"]
    assert revision and metrics(changed)["samples"] == 0
    assert client.post("/api/settings", json={"smart": False, "pool": ["a"]}).is_success
    plan = client.post("/api/plan", json={"agent": "a", "text": "示例"}).json()
    assert client.post("/api/run", json={"id": plan["id"], "agents": ["a"]}).is_success
    state = client.get("/api/state").json()
    stats = metrics(state["comparison"])
    assert stats["samples"] == stats["successes"] == stats["missingCost"] == 1
    assert stats["cost"] is None and state["profiles"]["a"]["calls"] == 1
    assert state["logs"][0]["revision"] == revision
    assert state["logs"][0]["protocol"] == "openai"
    restored = replace("ollama")
    assert restored["agents"][0]["revision"] not in (None, revision)
    assert metrics(restored)["samples"] == 0
    assert client.delete("/api/agents/a").is_success
    deleted = client.get("/api/state").json()
    assert deleted["comparison"]["agents"] == []
    assert deleted["budget"]["cost"] == 0.2
