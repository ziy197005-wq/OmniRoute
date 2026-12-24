"""Durable text queue. The single service serializes all changes on its event loop."""

import uuid
from pydantic import BaseModel, Field, model_validator
from .providers import Failure
from .store import get, put


class Job(BaseModel):
    id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    text: str = Field(min_length=1, max_length=60000)
    agent: str = Field(default="", max_length=64)
    multi: bool = False
    after: list[str] = Field(default_factory=list, max_length=49)


class Edit(BaseModel):
    version: str
    items: list[Job] = Field(max_length=50)
    retry: str = ""

    @model_validator(mode="after")
    def ordered(self):
        seen = set()
        for item in self.items:
            if (
                not item.text.strip()
                or item.id in seen
                or len(set(item.after)) != len(item.after)
                or not set(item.after) <= seen
            ):
                raise ValueError("dependencies must point to distinct earlier jobs")
            seen.add(item.id)
        return self


def save(items):
    doc = dict(version=uuid.uuid4().hex, items=items)
    put("queue", "global", doc)
    return doc


def snapshot(busy):
    doc = get("queue", "global", {"version": "0", "items": []})
    # A durable receipt identifies the exact chat turn even if the process
    # stopped after committing the chat but before acknowledging completion.
    for item in doc["items"]:
        if item["status"] == "running" and item["chat"] not in busy:
            return finish(item["turn"])
    return doc


def finish(turn_id):
    doc = get("queue", "global")
    rows = doc["items"]
    item = next(
        (j for j in rows if j.get("turn") == turn_id and j["status"] == "running"), None
    )
    if not item:
        return doc
    chat = get("chat", item["chat"], {})
    result = next((t for t in chat.get("turns", []) if t["id"] == turn_id), None)
    if (
        result
        and result["tasks"]
        and all(t["status"] == "done" for t in result["tasks"])
    ):
        rows.remove(item)
        for row in rows:
            if item["id"] in row["after"]:
                row["after"].remove(item["id"])
    else:
        item["status"] = "failed" if result else "interrupted"
    return save(rows)


def current(version, busy):
    doc = snapshot(busy)
    if version != doc["version"] or any(
        row["status"] == "running" for row in doc["items"]
    ):
        raise Failure("队列已变更或正在其他窗口执行，请重新载入")
    return doc["items"]


def edit(body, busy):
    old = {row["id"]: row for row in current(body.version, busy)}
    if body.retry and old.get(body.retry, {}).get("status") not in (
        "failed",
        "interrupted",
    ):
        raise Failure("只能重新排入失败或中断的任务")
    rows = []
    for item in body.items:
        prev = old.get(item.id)
        if prev:
            if any(prev[k] != getattr(item, k) for k in ("text", "agent", "multi")):
                raise Failure("任务内容已变更，请移除后重新加入")
            if item.id != body.retry:
                rows.append({**prev, "after": item.after})
                continue
        rows.append({**item.model_dump(), "status": "pending"})
    return save(rows)


def check(data, busy):
    rows = current(data.queueVersion, busy)
    first = next((j for j in rows if j["status"] == "pending" and not j["after"]), None)
    if (
        not first
        or first["id"] != data.queueId
        or data.chat
        or data.project
        or data.retry is not None
        or data.picture
        or data.filename
        or data.document
        or any(first[k] != getattr(data, k) for k in ("agent", "multi", "text"))
    ):
        raise Failure("队列任务不匹配或前置任务尚未完成")
    return rows, first


def claim(data, busy, plan):
    rows, first = check(data, busy)
    first.update(status="running", chat=plan["chat"], turn=plan["id"])
    save(rows)
