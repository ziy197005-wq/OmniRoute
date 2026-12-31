"""Per-connection discovery checks, independent of manual inference and routing."""

import asyncio
import logging
import sqlite3
import time
import uuid
from contextlib import asynccontextmanager
from typing import Literal

import httpx
from pydantic import BaseModel, ConfigDict, StrictBool

from . import adapters, providers, store
from .protocols import Failure

KIND = "health_check"
TIMEOUT = 12
MAX_ACTIVE = 4
logger = logging.getLogger(__name__)


class Schedule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool
    revision: str | None
    minutes: Literal[5, 15, 30, 60] = 15


def current(row, agent):
    return (
        agent is not None
        and row["revision"] == agent.get("revision")
        and row["protocol"] == agent["protocol"]
    )


def snapshot(models, now=None):
    now = time.time() if now is None else now
    result = {}
    for row in store.all_items(KIND, -1):
        if not current(row, models.get(row["agent"])):
            continue
        last = row.get("last")
        result[row["agent"]] = {
            "revision": row["revision"],
            "minutes": row["minutes"],
            "nextAt": row["nextAt"],
            "last": last,
            "fresh": bool(last and last["at"] <= now < last["expiresAt"]),
        }
    return result


async def inspect_listing(agent):
    try:
        async with asyncio.timeout(TIMEOUT):
            await providers.check_listing(agent)
    except providers.BudgetExceeded:
        return "skipped", "budget"
    except (TimeoutError, httpx.TimeoutException):
        return "failed", "timeout"
    except httpx.HTTPStatusError as exc:
        code = {401: "auth", 403: "auth", 429: "rate_limit"}
        return "failed", code.get(exc.response.status_code, "http")
    except httpx.RequestError:
        return "failed", "network"
    except Failure as exc:
        return "failed", exc.code
    except Exception:  # noqa: BLE001 - isolate third-party transports and key stores
        # Persist neither adapter messages nor transport/credential exceptions.
        return "failed", "invalid_response"
    return "listed", None


class Scheduler:
    """One owner loop in the local FastAPI process. All mutations run on it."""

    def __init__(self, clock=time.time):
        self.clock = clock
        self.runner = None
        self.users = 0
        self.active = {}
        self.manual = set()
        self.wake = asyncio.Event()

    @asynccontextmanager
    async def lifespan(self, app):
        if self.runner is None:
            self.wake = asyncio.Event()
            self.runner = asyncio.create_task(self.run())
        self.users += 1
        try:
            yield
        finally:
            self.users -= 1
            if not self.users:
                tasks = [self.runner, *self.active.values()]
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                self.active.clear()
                self.runner = None

    def cancel(self, id):
        if task := self.active.get(id):
            task.cancel()
        self.wake.set()

    def disable(self, id):
        store.remove(KIND, id)
        self.cancel(id)

    def configure(self, id, config):
        agent = store.get("agent", id)
        if not agent or agent.get("revision") != config.revision:
            raise Failure("连接已变更，请刷新", "configuration")
        if not config.enabled:
            self.disable(id)
            return
        if not adapters.select(agent).discover:
            raise Failure("此协议不支持模型列表，请手动复测", "configuration")
        store.put(
            KIND,
            id,
            {
                "agent": id,
                "revision": config.revision,
                "protocol": agent["protocol"],
                "generation": uuid.uuid4().hex,
                "minutes": config.minutes,
                "nextAt": self.clock(),
            },
        )
        self.cancel(id)

    @asynccontextmanager
    async def manual_check(self, id):
        if id in self.manual:
            raise Failure("此连接正在复测")
        self.manual.add(id)
        try:
            if task := self.active.get(id):
                task.cancel()
                await asyncio.wait([task])
            yield
        finally:
            self.manual.discard(id)
            self.wake.set()

    async def check(self, row):
        id = row["agent"]
        agent = store.get("agent", id)
        if not current(row, agent) or store.get(KIND, id) != row:
            return
        start = time.monotonic()
        status, code = await inspect_listing(agent)
        if (
            asyncio.current_task().cancelling()
            or store.get(KIND, id) != row
            or store.get("agent", id) != agent
        ):
            return
        at = self.clock()
        due = at + 60 * row["minutes"]
        last = {
            "role": "健康检查",
            "status": status,
            "errorCode": code,
            "at": at,
            "elapsed": round(time.monotonic() - start, 3),
            "expiresAt": due,
        }
        store.put(KIND, id, dict(row, last=last, nextAt=due))

    def tick(self):
        now = self.clock()
        delay = None
        for id, task in list(self.active.items()):
            if task.done():
                del self.active[id]
                if not task.cancelled():
                    task.result()
        for row in sorted(store.all_items(KIND, -1), key=lambda r: r["nextAt"]):
            if len(self.active) >= MAX_ACTIVE:
                break
            id = row["agent"]
            if id in self.active or id in self.manual:
                continue
            if row["nextAt"] > now:
                delay = min(60, row["nextAt"] - now)
                break
            if not current(row, store.get("agent", id)):
                store.remove(KIND, id)
                continue
            task = asyncio.create_task(self.check(row))
            self.active[id] = task
            task.add_done_callback(lambda _: self.wake.set())
        return delay

    async def run(self):
        while True:
            self.wake.clear()
            try:
                delay = self.tick()
            except (sqlite3.Error, ValueError, TypeError, KeyError):
                logger.warning("定时检查读写失败，稍后重试")
                delay = 30
            try:
                async with asyncio.timeout(delay):
                    await self.wake.wait()
            except TimeoutError:
                pass


scheduler = Scheduler()
