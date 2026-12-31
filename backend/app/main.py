import asyncio
import copy
import hashlib
import hmac
import io
import json
import secrets
import time
import uuid
import httpx

from fastapi import FastAPI, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from pypdf import PdfReader
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import (
    adapters,
    health_checks,
    model_comparison,
    route_preview,
    routing,
    ollama,
    workspace,
    performance,
    jobs,
    backups,
    inspection,
    budget,
    providers,
    attachments,
)
from .providers import Failure, call
from .attachments import Descriptor
from .store import (
    ROOT,
    Connection,
    Settings,
    agents,
    all_items,
    get,
    protect,
    public,
    put,
    remove,
    settings,
    sql,
)

app = FastAPI(
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=health_checks.scheduler.lifespan,
)
app.add_middleware(
    TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver"]
)
secret = secrets.token_bytes(32)
tickets = {}
plans = {}
running = {}
busy = set()
MAX_REQUEST_BYTES = 10_000_000


@app.middleware("http")
async def guard(req: Request, next_call):
    origin = req.headers.get("origin")
    if req.url.path.startswith("/api/") and (
        (origin and origin != f"{req.url.scheme}://{req.headers.get('host')}")
        or req.headers.get("x-omniroute") != "1"
    ):
        return JSONResponse({"detail": "请使用本地 OmniRoute 页面"}, 403)
    length = req.headers.get("content-length")
    if length is not None and int(length) > MAX_REQUEST_BYTES:
        return JSONResponse({"detail": "请求体超过 10 MB，请分批发送"}, 413)
    if req.method == "POST" and (length is None or "transfer-encoding" in req.headers):
        # Bound chunked uploads before JSON parsing. Replay via Starlette's body cache.
        body = bytearray()
        async for chunk in req.stream():
            if len(body) + len(chunk) > MAX_REQUEST_BYTES:
                return JSONResponse({"detail": "请求体超过 10 MB，请分批发送"}, 413)
            body.extend(chunk)
        req._body = bytes(body)
    res = await next_call(req)
    res.headers["Cache-Control"] = "no-store"
    res.headers["X-Frame-Options"] = "DENY"
    res.headers["X-Content-Type-Options"] = "nosniff"
    res.headers["Content-Security-Policy"] = (
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
    )
    if req.url.path.startswith("/assets/verify.worker-") and req.url.path.endswith(
        ".js"
    ):
        res.headers["Content-Security-Policy"] = (
            "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'"
        )
    return res


@app.exception_handler(RequestValidationError)
async def invalid(_, e):
    return JSONResponse(
        {"detail": "配置格式不正确，请核对地址、模型、数字范围和必填项"}, 422
    )


@app.exception_handler(Failure)
async def failed(_, e):
    return JSONResponse({"detail": str(e), "code": e.code}, 400)


def listing():
    return [
        dict(id=id, title=name)
        for id, name in sql(
            "select id,json_extract(body,'$.title') from items where kind='chat' order by ts desc,rowid desc"
        )
    ]


@app.get("/api/state")
def state():
    models = agents()
    s = settings()
    logs = all_items("log", 1000)
    return dict(
        protocols=adapters.catalog(),
        healthChecks=health_checks.snapshot(models),
        agents=[public(a) for a in models.values()],
        profiles=performance.profiles(models, logs),
        comparison=model_comparison.compare(models, logs),
        weights=performance.WEIGHTS,
        settings=s,
        budget=budget.report(s),
        chats=listing(),
        logs=logs,
    )


@app.get("/api/resources")
def resources():
    return routing.resources()


def digest(c):
    return hmac.digest(secret, c.model_dump_json().encode(), hashlib.sha256)


def clean(cache):
    for k, v in list(cache.items()):
        if v[0] < time.monotonic():
            cache.pop(k, None)


@app.get("/api/local")
async def local():
    try:
        async with asyncio.timeout(8):
            return {"online": True, "models": await ollama.inventory()}
    except (
        TimeoutError,
        httpx.HTTPError,
        KeyError,
        TypeError,
        ValueError,
        AttributeError,
    ):
        return {"online": False, "models": []}


@app.post("/api/models")
async def discover(c: Connection):
    return await providers.discover(c)


async def probe(agent):
    start = time.monotonic()
    await call(
        agent,
        "Reply only OK" if agent["kind"] != "image" else "A single blue dot on white",
        "测试",
        settings().timeout,
    )
    return {
        "ok": True,
        "at": time.time(),
        "elapsed": round(time.monotonic() - start, 2),
    }


@app.get("/api/health-checks")
def scheduled_checks():
    return health_checks.snapshot(agents())


@app.post("/api/agents/{id}/health-check")
async def schedule_check(id: str, body: health_checks.Schedule):
    health_checks.scheduler.configure(id, body)
    return scheduled_checks()


@app.post("/api/agents/{id}/check")
async def recheck(id: str):
    agent = get("agent", id)
    if not agent:
        raise Failure("连接已移除")
    async with health_checks.scheduler.manual_check(id):
        if get("agent", id) != agent:
            raise Failure("连接已变更，请刷新")
        try:
            health = await probe(agent)
        except Failure as e:
            health = {"ok": False, "at": time.time(), "error": str(e), "code": e.code}
    if get("agent", id) != agent:
        raise Failure("连接已变更，请刷新")
    put("agent", id, {**agent, "health": health})
    return health


@app.post("/api/test")
async def test(c: Connection):
    clean(tickets)
    health = await probe(c.model_dump())
    token = secrets.token_urlsafe()
    tickets[token] = (time.monotonic() + 300, digest(c), health)
    return dict(ticket=token, elapsed=health["elapsed"])


class Save(BaseModel):
    connection: Connection
    ticket: str
    replace: str = ""


@app.post("/api/agents")
async def add(body: Save):
    clean(tickets)
    c = body.connection
    proof = tickets.pop(body.ticket, None)
    if not proof or not hmac.compare_digest(proof[1], digest(c)):
        raise Failure("配置已变更或测试已过期，请重新测试连接")
    if any(a["name"] == c.name and a["id"] != body.replace for a in agents().values()):
        raise Failure("名称已使用，请更换名称")
    id = body.replace or uuid.uuid4().hex
    previous = get("agent", id)
    if body.replace:
        if busy:
            raise Failure("请在执行结束后修改连接")
        if (
            not previous
            or previous["kind"] != c.kind
            or previous["provider"] != c.provider
        ):
            raise Failure("连接不存在或能力类型已改变，请重新添加")
        if previous["cipher"] and not c.key:
            raise Failure("请重新输入 API Key 后测试")
    try:
        cipher = protect(id, c.key)
    except Exception:
        raise Failure("系统凭据保护不可用，未保存密钥")
    same_model = (
        previous
        and previous["model"] == c.model
        and previous["url"] == c.url
        and previous["protocol"] == c.protocol
    )
    if previous:
        health_checks.scheduler.disable(id)
    put(
        "agent",
        id,
        {
            **c.model_dump(exclude={"key"}),
            "id": id,
            "revision": previous.get("revision") if same_model else uuid.uuid4().hex,
            "cipher": cipher,
            "health": proof[2],
        },
    )
    if previous:
        plans.clear()
    return dict(id=id)


def validate(s):
    all = agents()
    if len(set(s.pool)) != len(s.pool) or any(k not in all for k in s.pool):
        raise Failure("名单已变更，请重新编辑")
    for name in ("router", "planner", "summary"):
        id = getattr(s, name)
        if id:
            routing.role(all, id)
    if s.smart and s.pool and not s.router:
        raise Failure("请选择路由模型")
    if s.merge and not (s.summary or s.planner or s.router):
        raise Failure("请选择汇总模型")
    if s.fallback and s.fallback not in s.pool:
        raise Failure("请检查备用模型")
    if len(set(s.extraFallbacks)) != len(s.extraFallbacks) or any(
        key not in s.pool or key == s.fallback for key in s.extraFallbacks
    ):
        raise Failure("备用模型必须在调度名单中且不能重复")
    if sorted(r.type for r in s.rules if r.type != "custom") != sorted(
        r.type for r in Settings().rules
    ):
        raise Failure("系统规则不完整")
    for r in s.rules:
        if r.type == "custom" and not r.words.strip():
            raise Failure("请填写自定义关键词")
        for id in [r.agent, r.backup]:
            if id and (id not in s.pool or not routing.eligible(all[id], r.type)):
                raise Failure("请检查规则中的执行模型")


@app.get("/api/config")
async def configuration():
    return dict(current=backups.export(), history=all_items("backup", 10))


@app.post("/api/config/backup")
async def save_backup():
    return {"id": backups.backup()}


@app.post("/api/config/inspect")
async def inspect_settings(body: backups.Config):
    return body


@app.post("/api/config/preview")
async def preview_settings(body: backups.Import):
    s = backups.resolve(body)
    validate(s)
    return s


@app.post("/api/route-preview")
def preview_route(data: route_preview.PreviewInput):
    sample = routing.resources() if data.multi else None
    return route_preview.preview(data, agents(), resources=sample)


@app.post("/api/settings")
async def save_settings(s: Settings):
    validate(s)
    if get("settings", "global") and s != settings():
        backups.backup()
    put("settings", "global", s.model_dump())
    return {"ok": True}


@app.delete("/api/agents/{id}")
async def delete_agent(id: str):
    if busy:
        raise Failure("请在任务结束后删除连接")
    s = settings()
    a = get("agent", id)
    if a and id in backups.refs(s):
        backups.backup()
    if a and a.get("cipher") == "keyring":
        import keyring

        keyring.delete_password("OmniRoute", id)
    s.pool = [k for k in s.pool if k != id]
    s.extraFallbacks = [k for k in s.extraFallbacks if k != id]
    for n in ["router", "planner", "summary", "fallback"]:
        if getattr(s, n) == id:
            setattr(s, n, "")
    for r in s.rules:
        if r.agent == id:
            r.agent = ""
        if r.backup == id:
            r.backup = ""
    health_checks.scheduler.disable(id)
    remove("agent", id)
    put("settings", "global", s.model_dump())
    plans.clear()
    return {"ok": True}


@app.post("/api/pdf")
def extract(file: UploadFile):
    try:
        pdf = PdfReader(io.BytesIO(file.file.read(8_000_000)))
        text = "\n".join(page.extract_text() for page in pdf.pages[:50])[:60000]
        if text.strip():
            return dict(text=text)
    except Exception:
        pass
    raise Failure("无法提取文字，请使用非扫描、未加密的 PDF")


def chat(id: str):
    item = get("chat", id)
    if not item:
        raise Failure("未找到会话")
    return item


@app.get("/api/chats/{id}")
def read_chat(id: str):
    item = chat(id)
    tasks = [
        task
        for turn in item["turns"]
        for task in turn["tasks"]
        if task.get("execution")
    ]
    if tasks:
        ratings = dict(
            sql(
                "select id,json_extract(body,'$.rating') from items "
                "where kind='log' and id in (select value from json_each(?))",
                json.dumps([t["execution"] for t in tasks]),
            )
        )
        for task in tasks:
            task["rating"] = ratings.get(task["execution"]) or 0
    return item


class Feedback(BaseModel):
    execution: str = Field(pattern=r"^[0-9a-f]{32}$")
    rating: int = Field(ge=-1, le=1, strict=True)


@app.post("/api/chats/{id}/feedback")
async def feedback(id: str, body: Feedback):
    if id in busy:
        raise Failure("请等待当前任务完成")
    log = get("log", body.execution)
    if (
        not log
        or log["role"] != "执行"
        or not log["ok"]
        or log["chat"] != id
        or not any(
            task.get("execution") == body.execution and task["status"] == "done"
            for turn in get("chat", id, {}).get("turns", [])
            for task in turn["tasks"]
        )
    ):
        raise Failure("未找到可评价的执行结果")
    # Changing a vote must not reorder execution history.
    sql(
        "update items set body=json_set(body,'$.rating',?) where kind='log' and id=?",
        body.rating,
        body.execution,
    )
    return {"rating": body.rating}


class Rename(BaseModel):
    title: str = Field(min_length=1, max_length=100)


@app.patch("/api/chats/{id}")
async def rename(id: str, b: Rename):
    if id in busy:
        raise Failure("请等待任务结束")
    item = chat(id)
    put("chat", id, {**item, "title": b.title})
    return {"ok": True}


@app.delete("/api/chats/{id}")
async def delete(id: str):
    if id in busy:
        raise Failure("请等待任务结束")
    remove("chat", id)
    return {"ok": True}


@app.get("/api/queue")
async def queue_state():
    return jobs.snapshot(busy)


@app.put("/api/queue")
async def edit_queue(body: jobs.Edit):
    return jobs.edit(body, busy)


class Input(BaseModel):
    attachments: list[Descriptor] = Field(default_factory=list, max_length=6)
    queueId: str = ""
    queueVersion: str = ""
    project: workspace.Project | None = None
    text: str = Field(min_length=1, max_length=60000)
    chat: str = ""
    agent: str = ""
    multi: bool = False
    picture: str = Field(
        default="",
        max_length=7500000,
        pattern=r"^(data:image/(png|jpeg|webp);base64,[\w+/=]+)?$",
    )
    document: str = Field(default="", max_length=60000)
    filename: str = Field(default="", max_length=300)
    retry: int | None = Field(default=None, ge=0)


@app.post("/api/analyze")
def analyze(body: inspection.Document):
    return inspection.analyze(body.path, body.text)


@app.post("/api/compare")
def compare(body: workspace.Comparison):
    return workspace.compare(body)


@app.post("/api/compare-batch")
def compare_batch(body: workspace.BatchComparison):
    return workspace.batch_compare(body)


@app.post("/api/plan")
async def plan(data: Input):
    clean(plans)
    attachments.validate(data)
    providers.check_budget(settings())
    if data.queueId:
        jobs.check(data, busy)
    if data.project and (
        data.filename or data.document or data.picture or data.retry is not None
    ):
        raise Failure("项目文件与普通附件请分开发送")
    s = settings()
    models = agents()
    item = (
        chat(data.chat)
        if data.chat
        else dict(id=uuid.uuid4().hex, title=data.text[:26], turns=[])
    )
    if item["id"] in busy:
        raise Failure("会话中已有任务正在执行")
    if data.retry is not None:
        if not item["turns"]:
            raise Failure("没有可重试的任务")
        turn = item["turns"][-1]
        if (
            turn["mode"] != "multi"
            or turn.get("project")
            or (turn["filename"] and not turn.get("attachments"))
            or data.retry >= len(turn["tasks"])
            or turn["tasks"][data.retry]["status"] == "done"
        ):
            raise Failure("请重新提交此任务")
        data.text = turn["text"]
        p = copy.deepcopy(turn)
        p.update(
            id=uuid.uuid4().hex,
            chat=item["id"],
            retry=data.retry,
            confirm=True,
            resources=None,
        )
        t = p["tasks"][data.retry]
        t["choices"] = [
            k
            for k in s.pool
            if k in models
            and routing.eligible(models[k], t["type"], bool(t.get("received")))
        ]
        if not t["choices"]:
            raise Failure("无可用模型")
        if t["agent"] not in t["choices"]:
            t["agent"] = t["choices"][0]
    else:
        p = await routing.plan(s, models, data, item)
        if data.attachments:
            p["attachments"] = [file.model_dump() for file in data.attachments]
            p["confirm"] = True
    if p.get("attachments") and p["attachments"][0]["kind"] == "image":
        p["imageLimits"] = {
            k: attachments.image_limit(models[k]) for k in s.pool if k in models
        }
    if any(
        get("agent", id) != a
        for id, a in models.items()
        if id in s.pool or id in (s.router, s.planner, s.summary)
    ):
        raise Failure("连接在规划期间已变更，请重新提交")
    if len(plans) >= 24:
        plans.pop(next(iter(plans)))
    plans[p["id"]] = (time.monotonic() + 600, p, data, s, len(item["turns"]))
    return p


class Run(BaseModel):
    delivery: attachments.Delivery | None = None
    grant: workspace.Grant | None = None
    id: str
    agents: list[str]
    decision: str = ""
    remember: bool = False


@app.post("/api/run")
async def run(b: Run):
    clean(plans)
    if b.id not in plans:
        raise Failure("计划已过期，请重新发送")
    _, original, data, s, count = plans[b.id]
    p = copy.deepcopy(original)
    models = agents()
    if s != settings():
        raise Failure("设置已变更，请重新规划")
    providers.check_budget(s)
    if len(b.agents) != len(p["tasks"]):
        raise Failure("计划不完整")
    for i, (id, t) in enumerate(zip(b.agents, p["tasks"])):
        if data.retry is not None and data.retry != i:
            continue
        if id not in t["choices"] or id not in models or id not in s.pool:
            raise Failure("模型未授权")
        t["pinned"] = t["agent"] != id
        t["agent"] = id
    attachments.authorize(p, b.delivery, models, s)
    workspace.authorize(
        data.project, b.grant, p["tasks"], models, s, p["mode"] == "multi"
    )
    if p["resources"] and b.decision not in ("parallel", "serial"):
        r = await routing.snapshot(p["tasks"], models)
        if r["low"] or p["resources"]["low"]:
            return JSONResponse({"resources": r if r["low"] else p["resources"]}, 409)
    item = (
        chat(data.chat)
        if data.chat
        else dict(id=p["chat"], title=data.text[:26], turns=[])
    )
    if (
        len(item["turns"]) != count
        or (
            data.retry is not None
            and item["turns"][-1].get("attemptId") != p.get("attemptId")
        )
        or p["chat"] in busy
        or not plans.pop(b.id, None)
        or s != settings()
    ):
        raise Failure("会话或设置已更新，请重新发送")
    if data.queueId:
        jobs.claim(data, busy, p)
    if b.remember and p["mode"] == "rules":
        for r in s.rules:
            for t in p["tasks"]:
                if r.type == t["type"] and r.title == t["title"]:
                    r.agent = t["agent"]
        if s != settings():
            backups.backup()
        put("settings", "global", s.model_dump())
    queue = asyncio.Queue()
    active = {}
    gate = asyncio.Event()
    gate.set()
    busy.add(p["chat"])
    prev = item["turns"][-1] if data.retry is not None else None

    async def stream():
        job = asyncio.create_task(
            routing.execute(
                p,
                s,
                models,
                data,
                item,
                b.decision == "serial",
                queue.put_nowait,
                active,
                prev,
                b.grant,
                gate,
                b.delivery,
            )
        )
        running[b.id] = (job, active, gate)
        try:
            while True:
                event = await queue.get()
                if data.queueId and event.get("done"):
                    jobs.finish(p["id"])
                yield "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"
                if event.get("done"):
                    break
        finally:
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)
            busy.discard(p["chat"])
            running.pop(b.id, None)
            if data.queueId:
                jobs.finish(p["id"])

    return StreamingResponse(stream(), media_type="text/event-stream")


@app.post("/api/stop/{id}/{index}")
async def stop(id: str, index: int):
    if id in running:
        job, active, _ = running[id]
        target = job if index == -1 else active.get(index)
        if target:
            target.cancel()
    return {"ok": True}


@app.post("/api/dispatch/{id}/{action}")
async def dispatch(id: str, action: str):
    if id not in running or action not in ("pause", "resume"):
        raise Failure("任务已结束或操作无效")
    gate = running[id][2]
    if action == "pause":
        gate.clear()
    else:
        gate.set()
    return {"paused": not gate.is_set()}


dist = ROOT / "frontend/dist"
if dist.exists():
    app.mount("/", StaticFiles(directory=dist, html=True), name="ui")
