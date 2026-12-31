"""Offline regression against the real local planner and failover ordering."""

import json
import sqlite3
from contextlib import closing
from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from backend.app import (
    adapters,
    attachments,
    health_checks,
    main,
    providers,
    routing,
    store,
)
from backend.app.route_preview import PreviewInput, preview


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    # TestClient dispatches the synchronous endpoint to a worker thread.
    db = sqlite3.connect(":memory:", check_same_thread=False)
    db.execute(
        "create table items(kind text,id text,body text,ts real,primary key(kind,id))"
    )

    def sql(query, *args):
        return db.execute(query, args).fetchall()

    def forbidden(*args, **kwargs):
        pytest.fail("preview attempted a model call, hardware probe, or execution")

    monkeypatch.setattr(store, "sql", sql)
    monkeypatch.setattr(routing, "sql", sql)
    clock = SimpleNamespace(time=lambda: 1000)
    monkeypatch.setattr(routing, "time", clock)
    monkeypatch.setattr(health_checks, "time", clock)
    for module, names in (
        (routing, ["call", "resources", "snapshot", "execute"]),
        (providers, ["call", "request", "check_budget", "check_listing", "reveal"]),
        (main, ["plan", "call", "run"]),
    ):
        for name in names:
            monkeypatch.setattr(module, name, forbidden)
    yield db
    db.close()


@pytest.fixture
def models():
    return {
        key: {
            "id": key,
            "name": key.upper(),
            "kind": kind,
            "files": key != "deny",
            "revision": "v1",
            "protocol": "cli" if kind == "codex" else "openai",
            "provider": "Demo",
            "model": "demo",
            "cipher": "private-marker",
        }
        for key, kind in [
            ("a", "chat"),
            ("b", "chat"),
            ("v", "vision"),
            ("i", "image"),
            ("deny", "chat"),
            ("cli", "codex"),
            ("outside", "chat"),
        ]
    }


@pytest.fixture
def draft():
    s = store.Settings(
        smart=False,
        pool=["deny", "b", "a", "v", "i", "cli"],
        router="outside",
        fallback="v",
        extraFallbacks=["b", "a", "i"],
    )
    for rule in s.rules:
        if rule.type == "code":
            rule.agent, rule.backup = "a", "b"
    return s


def local_plan(data, models):
    args = {"text": data.text, "agent": data.agent}
    if data.sample in ("document", "picture"):
        kind = "image" if data.sample == "picture" else "text"
        args["attachments"] = [
            {"name": f"test-{i}", "kind": kind, "digest": str(i) * 64}
            for i in range(data.imageCount or 1)
        ]
    if data.sample == "project":
        args["project"] = {
            "id": "test",
            "name": "test",
            "files": [{"path": "demo.py", "digest": "0" * 64}],
        }
    # Both deterministic branches must complete before the first suspension.
    # Drive the real coroutine once, without creating an event loop or sockets.
    request = main.Input(**args)
    attachments.validate(request)
    plan = routing.plan(data.draft, models, request, {"id": "example", "turns": []})
    with closing(plan), pytest.raises(StopIteration) as finished:
        plan.send(None)
    return finished.value.value


def compare(data, models):
    result = preview(data, models)
    plan = local_plan(data, models)
    assert result["mode"] == plan["mode"]
    assert not result["issues"] and result["llm"] is None
    for stage, task in zip(result["stages"], plan["tasks"], strict=True):
        assert not stage["error"]
        for key in ("type", "title", "choices"):
            assert stage[key] == task[key]
        assert stage["recommended"] == task["agent"]
        assert (stage["order"], stage["cooldown"]) == routing.execution_order(
            task, data.draft, models, bool(data.agent or data.sample != "none")
        )
    return result["stages"]


@pytest.mark.parametrize(
    "text,sample,types",
    [
        ("PYTHON 架构 翻译 画一张海报", "none", ["code", "complex", "simple", "image"]),
        ("字" * 350, "none", ["simple"]),
        ("字" * 351, "none", ["complex"]),
        ("看图", "none", ["simple"]),
        ("看图 写代码", "picture", ["vision", "code"]),
        ("摘要", "document", ["file", "simple"]),
        ("绘制海报", "document", ["file", "image"]),
        ("摘要", "project", ["code"]),
    ],
)
def test_real_local_stages(draft, models, text, sample, types):
    stages = compare(PreviewInput(draft=draft, text=text, sample=sample), models)
    assert [t["type"] for t in stages] == types
    if len(text) >= 350:
        assert ("超过" in stages[0]["trigger"]) == (len(text) == 351)
    if sample != "none":
        assert all(t["order"] == [t["recommended"]] for t in stages)


def test_draft_priority_and_keywords(draft, models):
    draft.rules.extend(
        [
            store.Rule(title="文稿", words=" abc， XyZ、 ABCD\n 案例 ", agent="deny"),
            store.Rule(title="校对", words="案例,演示", agent="a"),
        ]
    )
    data = PreviewInput(
        draft=draft, text="ABC xyz 案例 python 研究 摘要 绘制", sample="document"
    )
    stages = compare(data, models)
    assert [t["title"] for t in stages] == ["文件分析", "文稿", "校对", "图片生成"]
    assert stages[1]["keywords"] == ["abc", "XyZ", "案例"]
    assert stages[1]["choices"] == ["b", "a", "v", "cli"]
    assert stages[1]["recommended"] == "b"
    assert {e["agent"]: e["reason"] for e in stages[1]["excluded"]} == {
        "deny": "未授权接收附件",
        "i": "不支持文本任务",
        "outside": "未加入调度名单",
    }


@pytest.mark.parametrize("agent", ["a", "i", "cli"])
def test_manual_over_smart(draft, models, agent):
    draft.smart = True
    (stage,) = compare(PreviewInput(draft=draft, text="编程", agent=agent), models)
    assert stage["order"] == [agent]


@pytest.mark.parametrize(
    "agent,sample",
    [
        ("outside", "none"),
        ("deny", "project"),
        ("a", "picture"),
        ("i", "document"),
        ("", "picture"),
    ],
)
def test_blocked_without_silent_reassignment(draft, models, agent, sample):
    if not agent:
        models["v"]["files"] = False
    data = PreviewInput(draft=draft, text="test", sample=sample, agent=agent)
    with pytest.raises(providers.Failure):
        local_plan(data, models)
    (stage,) = preview(data, models)["stages"]
    assert stage["error"] and stage["recommended"] is None and stage["order"] == []


def log(key, ts=990, **updates):
    row = {"agent": key, "role": "执行", "revision": "v1", "ok": False, "elapsed": 1}
    row.update(updates)
    store.sql(
        "insert into items values ('log',?,?,?)", key + str(ts), json.dumps(row), ts
    )


def test_real_cooldown_revision_and_order(draft, models):
    draft.cooldown = 60
    data = PreviewInput(draft=draft, text="Python")
    assert compare(data, models)[0]["order"] == ["a", "b", "v"]
    log("a")
    log("a", 991, ok=True, cancelled=True)
    log("b", 940)
    log("b", 992, revision="old")
    log("v", 995, role="测试")
    (stage,) = compare(data, models)
    assert stage["recommended"] == "a" and stage["order"] == ["b", "v"]
    assert stage["cooldown"] == ["A 冷却中"]
    log("b")
    log("v")
    (stage,) = compare(data, models)
    assert stage["order"] == ["a"] and "均在冷却" in stage["cooldown"][0]
    log("v", 999, ok=True)
    assert compare(data, models)[0]["order"] == ["v"]


def test_cli_rule_and_invalid_drafts(draft, models):
    draft.pool = ["cli", "a"]
    assert compare(PreviewInput(draft=draft, text="问候"), models)[0]["order"] == [
        "cli"
    ]
    draft.rules.pop()
    assert preview(PreviewInput(draft=draft, text="问候"), models)["issues"]
    with pytest.raises(ValidationError):
        PreviewInput(draft=draft, text="test", attachments=[])


@pytest.mark.parametrize("multi", [False, True])
def test_conditional_rank_never_creates_tasks(draft, models, multi):
    draft.smart = True
    draft.distribution = draft.singlePreference = "speed"
    draft.pool = ["a", "b", "v"]
    data = PreviewInput(draft=draft, text="代码", multi=multi)
    assert preview(data, models)["llm"]["scores"][0]["leader"] is None
    log("a", ok=True, elapsed=8)
    log("b", ok=True, elapsed=2)
    log("v", ok=True, elapsed=1)
    models["v"]["health"] = {"ok": False}
    result = preview(data, models)
    assert result["stages"] == [] and "未知" in "".join(result["notes"])
    task = {"agent": "a", "choices": draft.pool, "type": "simple"}
    routing.distribute([task], models, draft, single=not multi)
    score = result["llm"]["scores"][0]
    assert score["leader"] == task["agent"] == "b"
    assert score["reason"] == task["source"]


def test_multi_wins_and_keeps_resource_choice(draft, models):
    draft.planner = "b"
    data = PreviewInput(
        draft=draft, text="摘要", multi=True, agent="a", sample="picture"
    )
    result = preview(data, models, resources={"low": True, "gpu": {"low": True}})
    assert result["mode"] == "multi" and result["llm"]["planner"] == "b"
    assert not result["stages"] and "deny" not in result["llm"]["choices"]
    notes = "".join(result["notes"])
    for word in ("强制", "忽略单次指定", "未知", "CPU", "显存", "继续并行", "改用串行"):
        assert word in notes
    assert "decision" not in result
    draft.planner = "i"
    models["v"]["files"] = False
    assert len(preview(data, models)["issues"]) == 2


def test_smart_picture_separates_planner_pool_from_vision(draft, models):
    draft.smart = True
    draft.singlePreference = "auto"
    data = PreviewInput(draft=draft, sample="picture", text="看图")
    result = preview(data, models)
    llm = result["llm"]
    assert not result["stages"] and not result["issues"]
    assert "a" in llm["choices"] and llm["vision"]["choices"] == ["v"]
    assert [score["type"] for score in llm["scores"]] == ["vision"]
    assert "不自动切换" in "".join(result["notes"])
    models["v"]["files"] = False
    blocked = preview(data, models)
    assert blocked["issues"] and not blocked["llm"]["scores"]
    assert {"agent": "v", "reason": "未授权接收附件"} in blocked["llm"]["vision"][
        "excluded"
    ]


def test_cost_and_failed_health_are_ranking_only(draft, models):
    draft.pool = ["a", "b", "v"]
    draft.singlePreference = "cost"
    models["a"]["health"] = {"ok": False}
    models["a"].update(priceIn=0, priceOut=0)
    models["b"].update(priceIn=2, priceOut=1)
    data = PreviewInput(draft=draft, text="Python")
    assert compare(data, models)[0]["recommended"] == "a"
    draft.smart = True
    llm = preview(data, models)["llm"]
    assert llm["choices"] == draft.pool
    assert llm["scores"][0]["leader"] == "b"
    for key in draft.pool:
        models[key]["health"] = {"ok": False}
    assert preview(data, models)["llm"]["scores"][0]["leader"] == "a"


def test_no_side_effects(isolated, monkeypatch, draft, models):
    for name in ("plans", "tickets", "running"):
        monkeypatch.setattr(main, name, {"existing": "unchanged"})
    monkeypatch.setattr(main, "busy", {"existing"})
    for kind in ("settings", "queue", "chat", "budget", "backup"):
        store.put(kind, "global", {"marker": "saved"})
    log("a")
    draft.cooldown = 60
    draft.singlePreference = draft.distribution = "cost"
    draft.rules.append(store.Rule(title="草稿", words="草稿", agent="a"))
    resources = {"low": False, "gpu": None}
    before = deepcopy(
        (draft, models, resources, main.plans, main.tickets, main.busy, main.running)
    )
    rows = store.sql("select * from items")
    isolated.execute("pragma query_only = on")
    monkeypatch.setattr(routing, "plan", lambda *args: pytest.fail("must not plan"))
    for opts in (
        {},
        {"agent": "b"},
        {"multi": True},
        {"draft": draft.model_copy(update={"smart": True})},
    ):
        data = PreviewInput(**{"draft": draft, "text": "草稿 example-private", **opts})
        original = data.model_copy(deep=True)
        result = preview(data, models, resources=resources)
        assert data == original
        assert not {"id", "tasks", "chat", "decision"} & result.keys()
        output = json.dumps(result)
        assert "private-marker" not in output and "example-private" not in output
    assert rows == store.sql("select * from items")
    assert (
        draft,
        models,
        resources,
        main.plans,
        main.tickets,
        main.busy,
        main.running,
    ) == before


def listing(key, status="listed", *, revision="v1", protocol="openai", at=900):
    store.put(
        health_checks.KIND,
        key,
        {
            "agent": key,
            "revision": revision,
            "protocol": protocol,
            "generation": "internal-only",
            "minutes": 5,
            "nextAt": at + 300,
            "last": {
                "role": "健康检查",
                "at": at,
                "expiresAt": at + 300,
                "elapsed": 1,
                "status": status,
                "errorCode": "budget" if status == "skipped" else None,
            },
        },
    )


@pytest.fixture
def endpoint(monkeypatch, models):
    for key, model in models.items():
        store.put("agent", key, model)
    # Fixed observations must not trigger automatic discovery during the test.
    monkeypatch.setattr(health_checks.scheduler, "tick", lambda: None)
    with TestClient(main.app, headers={"X-OmniRoute": "1"}) as client:
        yield client


def test_endpoint_draft_matches_real_planner_and_is_read_only(
    endpoint, draft, models, isolated, monkeypatch
):
    for kind in ("settings", "queue", "chat", "budget", "backup"):
        store.put(kind, "global", {"marker": "unchanged"})
    for key in ("plans", "tickets", "running"):
        monkeypatch.setattr(main, key, {"saved": (0, "expired")})
    monkeypatch.setattr(main, "busy", {"busy"})
    draft.cooldown = 60
    draft.rules.append(store.Rule(title="未保存", words="演示", agent="a", backup="b"))
    data = PreviewInput(draft=draft, text="演示 Python")
    log("a")
    listing("a")
    listing("b", "failed")
    original = local_plan(data, models)["tasks"][0]
    expected = routing.execution_order(original, draft, models, False)
    monkeypatch.setattr(routing, "plan", lambda *args: pytest.fail("must not plan"))
    rowset = store.sql("select * from items")
    isolated.execute("pragma query_only = on")
    response = endpoint.post("/api/route-preview", json=data.model_dump())
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    result = response.json()
    assert not {"id", "chat", "tasks", "decision"} & result.keys()
    assert (
        "private-marker" not in response.text and "internal-only" not in response.text
    )
    (stage,) = result["stages"]
    assert stage["title"] == original["title"] == "未保存"
    assert stage["choices"] == original["choices"]
    assert stage["recommended"] == original["agent"] == "a"
    assert (stage["order"], stage["cooldown"]) == expected == (["b", "v"], ["A 冷却中"])
    assert rowset == store.sql("select * from items")
    assert main.plans == main.tickets == main.running == {"saved": (0, "expired")}
    assert main.busy == {"busy"}


def test_endpoint_checks_never_override_manual_health(endpoint, draft, models):
    draft.smart = True
    draft.pool = ["a", "b", "v"]
    draft.singlePreference = "speed"
    data = PreviewInput(draft=draft, text="示例").model_dump()
    for key, elapsed in [("a", 1), ("b", 2), ("v", 4)]:
        log(key, ok=True, elapsed=elapsed)
    store.put("agent", "a", {**models["a"], "health": {"ok": False, "at": 1}})
    path = "/api/route-preview"
    baseline = endpoint.post(path, json=data).json()
    assert baseline["listChecks"] == []
    assert baseline["manualFailed"] == ["a"]
    assert baseline["llm"]["scores"][0]["leader"] == "b"
    listing("a", at=1000)
    listing("b", "failed")
    listing("v", "skipped")
    listing("outside")
    fresh = endpoint.post(path, json=data).json()
    assert [(r["agent"], r["status"]) for r in fresh.pop("listChecks")] == [
        ("a", "listed"),
        ("b", "failed"),
        ("v", "skipped"),
    ]
    assert fresh == {k: v for k, v in baseline.items() if k != "listChecks"}
    listing("a", revision="old")
    listing("b", protocol="gemini")
    listing("v", at=700)
    assert endpoint.post(path, json=data).json() == baseline
    listing("a", at=1001)
    assert endpoint.post(path, json=data).json() == baseline


def test_endpoint_multi_is_only_a_resource_warning(endpoint, draft, monkeypatch):
    monkeypatch.setattr(
        routing, "resources", lambda: {"low": True, "gpu": {"low": True}}
    )
    data = PreviewInput(draft=draft, text="示例", multi=True, agent="a")
    result = endpoint.post("/api/route-preview", json=data.model_dump()).json()
    assert result["mode"] == "multi" and not result["stages"]
    assert "decision" not in result and "tasks" not in result
    notes = "".join(result["notes"])
    assert all(word in notes for word in ("CPU", "显存", "继续并行", "改用串行"))


def test_endpoint_rejects_foreign_origin_and_untrusted_context(endpoint, draft):
    path = "/api/route-preview"
    data = PreviewInput(draft=draft, text="test").model_dump()
    for headers in ({"Origin": "https://example.invalid"}, {"X-OmniRoute": "0"}):
        assert endpoint.post(path, json=data, headers=headers).status_code == 403
    for key in (
        "models",
        "healthChecks",
        "resources",
        "chat",
        "attachments",
        "queueId",
    ):
        response = endpoint.post(path, json={**data, key: "not-for-output"})
        assert response.status_code == 422 and "not-for-output" not in response.text


@pytest.mark.parametrize("protocol", ["openai", "ollama", "anthropic", "gemini"])
def test_multi_image_limit_matches_planner_and_endpoint(
    endpoint, draft, models, protocol
):
    models["v"]["protocol"] = protocol
    store.put("agent", "v", models["v"])
    data = PreviewInput(draft=draft, text="比较图像", sample="picture", imageCount=6)
    result = endpoint.post("/api/route-preview", json=data.model_dump()).json()
    assert result["imageLimits"] == {
        k: attachments.MAX_IMAGES if k == "v" else 0 for k in draft.pool
    }
    assert result["stages"] == compare(data, models)
    assert result["stages"][0]["order"] == ["v"]
    assert "6 张图片" in "".join(result["notes"])


def test_image_limit_does_not_reassign_or_preempt_split(draft, models, monkeypatch):
    monkeypatch.setitem(
        adapters.ADAPTERS, "openai", replace(adapters.ADAPTERS["openai"], max_images=1)
    )
    data = PreviewInput(draft=draft, text="比较", sample="picture", imageCount=2)
    result = preview(data, models)
    stage = result["stages"][0]
    assert stage["recommended"] == local_plan(data, models)["tasks"][0]["agent"] == "v"
    assert stage["order"] == ["v"] and "最多接收 1 张" in stage["error"]
    split = preview(data.model_copy(update={"multi": True}), models)
    assert not split["issues"] and split["llm"]["vision"]["choices"] == ["v"]
    assert split["imageLimits"]["v"] == 1 and not split["stages"]
    models["v"]["protocol"] = "cli"
    blocked = preview(data, models)
    assert not any(blocked["imageLimits"].values())
    assert {"agent": "v", "reason": "当前协议不支持接收图片"} in blocked["stages"][0][
        "excluded"
    ]


def test_endpoint_checks_simulated_count(endpoint, draft):
    body = {"draft": draft.model_dump(), "text": "比较"}
    for sample, count in [
        ("picture", 0),
        ("picture", 7),
        ("picture", True),
        ("document", 2),
    ]:
        response = endpoint.post(
            "/api/route-preview", json={**body, "sample": sample, "imageCount": count}
        )
        assert response.status_code == 422
