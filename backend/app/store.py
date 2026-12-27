import base64
import json
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, model_validator

from . import adapters
from .protocols import Failure, protocol_for

ROOT = Path(__file__).resolve().parents[2]
HOME = Path(os.getenv("OMNI_HOME", ROOT / ".local"))
HOME.mkdir(parents=True, exist_ok=True)


def sql(query, *args):
    with closing(sqlite3.connect(HOME / "omni.sqlite", timeout=10)) as conn, conn:
        return conn.execute(query, args).fetchall()


sql(
    "create table if not exists items (kind text,id text,body text,ts real,primary key(kind,id))"
)


def put(kind, id, data):
    sql(
        "insert or replace into items values (?,?,?,unixepoch('subsec'))",
        kind,
        id,
        json.dumps(data, ensure_ascii=False),
    )


def decode(kind, body):
    record = json.loads(body)
    if kind == "agent" and "protocol" not in record:
        record["protocol"] = protocol_for(record)
    return record


def get(kind, id, default=None):
    rows = sql("select body from items where kind=? and id=?", kind, id)
    return decode(kind, rows[0][0]) if rows else default


def all_items(kind, limit=500):
    return [
        decode(kind, row[0])
        for row in sql(
            "select body from items where kind=? order by ts desc,rowid desc limit ?",
            kind,
            limit,
        )
    ]


def remove(kind, id):
    sql("delete from items where kind=? and id=?", kind, id)


def protect(id, key):
    if not key:
        return ""
    if sys.platform == "win32":
        import win32crypt

        return base64.b64encode(
            win32crypt.CryptProtectData(key.encode(), "OmniRoute", None, None, None, 1)
        ).decode()
    import keyring

    keyring.set_password("OmniRoute", id, key)
    return "keyring"


def reveal(id, cipher):
    if not cipher:
        return ""
    if sys.platform == "win32":
        import win32crypt

        return win32crypt.CryptUnprotectData(
            base64.b64decode(cipher), None, None, None, 1
        )[1].decode()
    import keyring

    return keyring.get_password("OmniRoute", id)


class Connection(BaseModel):
    provider: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=64)
    model: str = Field(max_length=140)
    url: str = ""
    key: str = Field(default="", repr=False, max_length=4096)
    kind: Literal["chat", "vision", "image", "codex", "claude"] = "chat"
    protocol: str = Field(default_factory=protocol_for, min_length=1, max_length=32)
    history: bool = True
    files: bool = True
    tools: Literal["off", "read", "check"] = "off"
    priceIn: float | None = Field(None, ge=0, allow_inf_nan=False)
    priceOut: float | None = Field(None, ge=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def validate_endpoint(self):
        try:
            adapters.select(self.model_dump(exclude={"key"}))
        except Failure as exc:
            raise ValueError(str(exc)) from exc
        if not self.name.strip() or self.model.startswith("-"):
            raise ValueError("模型名称无效")
        if self.kind in ("codex", "claude"):
            if self.key or self.url:
                raise ValueError("CLI 使用本地授权")
            return self
        u = urlsplit(self.url)
        if (
            (
                u.scheme != "https"
                and not (
                    u.scheme == "http"
                    and u.hostname in ("localhost", "127.0.0.1", "::1")
                )
            )
            or not u.hostname
            or u.username
            or u.password
            or u.query
            or u.fragment
            or not self.model.strip()
        ):
            raise ValueError("请填写模型 ID 和 HTTPS 或本机地址")
        return self


class Rule(BaseModel):
    title: str = Field(min_length=1, max_length=60)
    words: str = Field(max_length=600)
    agent: str = ""
    backup: str = ""
    type: Literal["simple", "complex", "vision", "image", "code", "file", "custom"] = (
        "custom"
    )


def defaults():
    return [
        Rule(title=name, type=kind, words=words)
        for name, kind, words in [
            ("图片理解", "vision", "看图,识图,图片理解,分析图片,描述图片"),
            ("文件分析", "file", "分析文件,文档分析,阅读文档"),
            ("编程任务", "code", "代码,编程,python,debug,bug,函数,sql,typescript"),
            (
                "复杂任务",
                "complex",
                "架构,详细分析,推理,论证,提取卖点,研究,设计方案,提取产品",
            ),
            ("简单任务", "simple", "翻译,文案,润色,改写,摘要"),
            (
                "图片生成",
                "image",
                "画一,绘制,生成图片,生成一张,海报,文生图,画图,生成图像",
            ),
        ]
    ]


Preference = Literal["planner", "auto", "quality", "speed", "cost"]


class Settings(BaseModel):
    singlePreference: Preference = "planner"
    distribution: Preference | Literal["specialist", "balanced", "providers"] = (
        "planner"
    )
    smart: bool = True
    pool: list[str] = Field(default_factory=list, max_length=100)
    router: str = ""
    planner: str = ""
    summary: str = ""
    merge: bool = False
    checkSmart: bool = False
    checkMulti: bool = True
    checkRule: bool = True
    concurrency: int = Field(4, ge=2, le=16)
    maximum: int = Field(8, ge=2, le=20)
    history: int = Field(6, ge=0, le=30)
    timeout: int = Field(120, ge=10, le=900)
    retries: int = Field(0, ge=0, le=3)
    fallback: str = ""
    extraFallbacks: list[str] = Field(default_factory=list, max_length=3)
    cooldown: int = Field(0, ge=0, le=3600)
    tokenBudget: int = Field(0, ge=0, le=10**12)
    usdBudget: float = Field(0, ge=0, le=10**7, allow_inf_nan=False)
    stopBudget: bool = False
    rules: list[Rule] = Field(default_factory=defaults, max_length=100)


def settings():
    return Settings(**get("settings", "global", {}))


def agents():
    return {a["id"]: a for a in all_items("agent")}


def public(a):
    return {
        **{k: v for k, v in a.items() if k != "cipher"},
        "hasKey": bool(a.get("cipher")),
    }
