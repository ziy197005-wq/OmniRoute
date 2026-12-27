"""Portable routing settings. Connection secrets, endpoints and grants stay local."""

import time
import uuid
from typing import Literal
from pydantic import BaseModel, Field, ConfigDict, model_validator
from .adapters import ADAPTERS
from .providers import Failure
from .store import Settings, put, agents, settings, sql


class Link(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=64)
    model: str = Field(max_length=140)
    kind: str = Field(max_length=20)
    provider: str = Field(max_length=40)
    protocol: str | None = None

    @model_validator(mode="after")
    def check_protocol(self):
        if self.protocol is not None:
            adapter = ADAPTERS.get(self.protocol)
            if not adapter or self.kind not in adapter.kinds:
                raise ValueError("备份中的协议或能力不可用")
        return self


class Config(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["OmniRoute.routes.1"]
    settings: Settings
    links: list[Link] = Field(max_length=103)


def refs(s):
    return set(
        s.pool
        + s.extraFallbacks
        + [s.router, s.summary, s.planner, s.fallback]
        + [k for r in s.rules for k in (r.agent, r.backup)]
    ) - {""}


def export():
    s = settings()
    models = agents()
    keys = refs(s)
    links = [
        Link.model_validate({k: a[k] for k in Link.model_fields})
        for id, a in models.items()
        if id in keys
    ]
    return Config(format="OmniRoute.routes.1", settings=s, links=links)


def backup():
    row = dict(id=uuid.uuid4().hex, at=time.time(), config=export().model_dump())
    put("backup", row["id"], row)
    sql(
        "delete from items where kind='backup' and rowid not in (select rowid from items where kind='backup' order by ts desc,rowid desc limit 10)"
    )
    return row["id"]


class Import(BaseModel):
    config: Config
    mapping: dict[str, str] = Field(max_length=103)


def resolve(body):
    s = body.config.settings.model_copy(deep=True)
    links = {x.id: x for x in body.config.links}
    mapping = body.mapping
    if (
        len(links) != len(body.config.links)
        or set(links) != refs(s)
        or set(mapping) != set(links)
    ):
        raise Failure("备份引用不完整，请核对模型映射")
    models = agents()
    for key, id in mapping.items():
        link = links[key]
        if (
            id not in models
            or models[id]["kind"] != link.kind
            or (link.protocol and models[id]["protocol"] != link.protocol)
        ):
            raise Failure("请选择已测试保存且符合备份能力和协议的连接")

    def mapped(id):
        return mapping[id] if id else ""

    s.pool = [mapped(k) for k in s.pool]
    s.extraFallbacks = [mapped(k) for k in s.extraFallbacks]
    for name in ("router", "planner", "summary", "fallback"):
        setattr(s, name, mapped(getattr(s, name)))
    for rule in s.rules:
        rule.agent = mapped(rule.agent)
        rule.backup = mapped(rule.backup)
    return s
