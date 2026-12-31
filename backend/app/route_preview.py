"""Explain a draft using routing's read-only decisions, without building a plan."""

import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from . import attachments, health_checks, performance, routing
from .providers import Failure
from .store import Settings


class PreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft: Settings
    text: str = Field(min_length=1, max_length=60000)
    sample: Literal["none", "document", "picture", "project"] = "none"
    imageCount: int | None = Field(None, strict=True, ge=1, le=attachments.MAX_IMAGES)
    agent: str = ""
    multi: bool = False

    @model_validator(mode="after")
    def check_sample(self):
        if self.imageCount is not None and self.sample != "picture":
            raise ValueError("仅图片样例可指定图片数量")
        return self


def _candidates(data, models, kind=None):
    """None means the pool shown to the planner, before task types are known."""
    file = data.sample in ("document", "picture")
    project = data.sample == "project"
    pool = dict.fromkeys(data.draft.pool)
    choices = []
    excluded = []
    for key in dict.fromkeys([*pool, *models]):
        a = models.get(key)
        if not a:
            reason = "连接已不存在"
        elif key not in pool:
            reason = "未加入调度名单"
        elif project and a["kind"] == "image":
            reason = "项目不支持图片生成"
        elif kind is None:
            if not file or a["files"]:
                choices.append(key)
                continue
            reason = "未授权接收附件"
        elif not routing.eligible(a, kind, file):
            if not routing.eligible(a, kind):
                reason = {
                    "vision": "不支持图片理解",
                    "image": "不支持图片生成",
                }.get(kind, "不支持文本任务")
            elif kind == "vision" and a["files"]:
                reason = "当前协议不支持接收图片"
            else:
                reason = "未授权接收附件"
        elif project and not data.multi and not a["files"]:
            reason = "未授权接收项目文件"
        else:
            choices.append(key)
            continue
        excluded.append({"agent": key, "reason": reason})
    return {"choices": choices, "excluded": excluded}


def _match(rule, text):
    # Only annotate stages already selected by local(). Attachment rules are
    # triggered by the sample type, even if the text contains their keywords.
    if rule.type in ("vision", "file"):
        return [], "附带图片" if rule.type == "vision" else "附带文档"
    lower = text.lower()
    words = (w.strip() for w in re.split("[,，、\n]", rule.words))
    hits = list(dict.fromkeys(w for w in words if w and w.lower() in lower))
    if rule.type == "custom":
        return hits, "自定义规则优先，按草稿顺序匹配"
    if rule.type == "complex" and len(text) > 350:
        return hits, f"共 {len(text)} 字，超过 350 字"
    if not hits:
        return [], "没有其他规则命中，使用简单任务"
    return hits, "图片生成独立匹配" if rule.type == "image" else "系统规则"


def _stage(data, models, kind, title, agent, backup, hits, trigger):
    candidates = _candidates(data, models, kind)
    choices = candidates["choices"]
    manual = bool(data.agent)
    result = dict(
        type=kind,
        title=title,
        keywords=hits,
        trigger=trigger,
        **candidates,
        recommended=None,
        order=[],
        cooldown=[],
        reason="",
        error=None,
    )
    if not choices:
        result["error"] = "没有可用模型，请检查调度名单、能力和文件权限"
        return result
    if manual and agent not in choices:
        result["error"] = "指定模型不在本阶段候选中，不能自动改派"
        return result
    if manual and data.sample == "document" and kind == "image":
        result["error"] = "图片生成请单独发送文字提示，不要附带文件"
        return result
    primary = agent if agent in choices else choices[0]
    if manual:
        reason = "本次指定"
    elif primary == agent:
        reason = "规则指定"
    else:
        reason = ("规则指定模型不可用" if agent else "规则未指定模型") + "，取首个候选"
    fixed = manual or data.sample != "none"
    order, cooldown = routing.execution_order(
        {"agent": primary, "choices": choices, "backup": backup},
        data.draft,
        models,
        fixed,
    )
    if fixed or models[primary]["kind"] not in ("chat", "vision"):
        reason += "，不自动切换备用模型"
    result.update(recommended=primary, order=order, cooldown=cooldown, reason=reason)
    return result


def _score_reference(data, models, kind, choices):
    # Probe a first assignment only. Reversing the choices and favouring the
    # opposite end detects ties without inventing an LLM tie-break or weights.
    def score(keys):
        probe = {"type": kind, "choices": keys, "agent": keys[0]}
        routing.distribute([probe], models, data.draft, single=not data.multi)
        return probe

    first = score(choices)
    if len(choices) > 1 and first["agent"] != score(choices[::-1])["agent"]:
        return {"type": kind, "leader": None, "reason": "最高分并列，需由模型推荐决定"}
    return {"type": kind, "leader": first["agent"], "reason": first["source"]}


def _explain_llm(data, models, result, resources):
    s = data.draft
    multi = data.multi
    strategy = s.distribution if multi else s.singlePreference
    planner = (s.planner or s.router) if multi else s.router
    candidates = _candidates(data, models)
    picture = data.sample == "picture"
    vision = _candidates(data, models, "vision") if picture else None
    scores = []
    result["llm"] = dict(
        planner=planner,
        strategy=strategy,
        **candidates,
        vision=vision,
        scores=scores,
    )
    notes, issues = result["notes"], result["issues"]
    try:
        routing.role(models, planner)
    except Failure:
        issues.append(
            "请指定可用的拆分模型或路由模型" if multi else "请指定可用的路由模型"
        )
    if multi and s.merge:
        try:
            routing.role(models, s.summary or planner)
        except Failure:
            issues.append("请指定可用的汇总模型")
    if not candidates["choices"]:
        issues.append("没有获授权的规划候选，请检查调度名单和附件权限")
    if vision and not vision["choices"]:
        issues.append("缺少获授权的图片理解模型")
    if multi:
        notes.append(
            f"多任务强制由 LLM 拆分为 2 至 {s.maximum} 项，忽略单次指定。实际拆分和推荐未知。"
        )
        if picture:
            notes.append("拆分结果必须包含图片理解任务。")
        if resources is None:
            notes.append("未采集资源，执行前会重新检查。")
        elif resources["low"]:
            notes.append("资源快照显示 CPU 或内存紧张。")
        if resources and (resources.get("gpu") or {}).get("low"):
            notes.append("显存紧张，分配给本机 Ollama 时才计入资源提醒。")
        notes.append("默认并行。资源紧张时由你选择继续并行或改用串行。")
    elif picture:
        notes.append("图片输入强制使用图片理解。需要 LLM 路由，实际推荐未知。")
    else:
        notes.append("需要 LLM 选择任务类型和执行者，实际推荐未知。")
    notes.append(
        "备用顺序取决于实际分配，目前未知。"
        if data.sample == "none"
        else "附件和项目任务需确认授权，不自动切换备用模型。"
    )
    if strategy in performance.WEIGHTS and not issues:
        # These are conditional score comparisons, never predicted stages.
        kinds = ("vision",) if picture and not multi else ("simple", "vision", "image")
        for kind in kinds:
            if not multi and data.sample == "document" and kind == "image":
                continue
            pool = (
                vision
                if kind == "vision" and vision
                else _candidates(data, models, kind)
            )
            choices = pool["choices"]
            if choices:
                scores.append(_score_reference(data, models, kind, choices))


def _decisions(data, models, resources):
    s = data.draft
    mode = (
        "multi"
        if data.multi
        else "manual"
        if data.agent
        else "smart"
        if s.smart
        else "rules"
    )
    result = {"mode": mode, "notes": [], "issues": [], "stages": [], "llm": None}
    if not any(k in models for k in s.pool):
        result["issues"].append("请先选择允许参与调度的模型")
    if mode in ("smart", "multi"):
        _explain_llm(data, models, result, resources)
        return result
    picture = data.sample == "picture"
    if mode == "manual":
        kind = (
            "vision"
            if picture
            else "image"
            if data.agent in s.pool
            and models.get(data.agent, {}).get("kind") == "image"
            else "simple"
        )
        result["stages"].append(
            _stage(
                data,
                models,
                kind,
                "指定执行",
                data.agent,
                "",
                [],
                "单次指定优先于智能路由和规则",
            )
        )
        return result
    if sorted(r.type for r in s.rules if r.type != "custom") != sorted(
        r.type for r in Settings().rules
    ):
        result["issues"].append("请补齐系统规则，每种保留一条")
        return result
    project = data.sample == "project"
    if project:
        rules = [next(r for r in s.rules if r.type == "code")]
    else:
        rules = routing.local(s, data.text, picture, data.sample == "document")
    for rule in rules:
        hits, trigger = (
            ([], "项目文件使用编程规则") if project else _match(rule, data.text)
        )
        result["stages"].append(
            _stage(
                data,
                models,
                rule.type,
                rule.title,
                rule.agent,
                rule.backup,
                hits,
                trigger,
            )
        )
    return result


def _image_limits(data, models, result):
    # Planning admits any authorized vision model. Delivery later validates
    # the actual number granted to each task, not the total for the request.
    if data.sample != "picture":
        return {}
    count = data.imageCount or 1
    limits = {
        key: attachments.image_limit(models[key])
        for key in data.draft.pool
        if key in models
    }
    result["notes"].append(
        f"模拟 {count} 张图片。每张图至少授权给一项图片理解任务，按原图顺序发送。"
    )
    if data.multi:
        result["notes"].append("按各任务获授权的张数核对上限，实际分配需等拆分后确认。")
    elif any(limits.values()) and max(limits.values()) < count:
        result["issues"].append("没有候选能在一项任务中接收全部图片，请减少张数。")
    for stage in result["stages"]:
        primary = stage["recommended"]
        if stage["type"] == "vision" and primary and limits[primary] < count:
            stage["error"] = (
                f"推荐模型每项最多接收 {limits[primary]} 张图片，需减少张数或重新选择模型。"
            )
    return limits


def preview(data: PreviewInput, models: dict, *, resources: dict | None = None) -> dict:
    """Explain decisions first, then annotate them with read-only observations."""
    result = _decisions(data, models, resources)
    result["imageLimits"] = _image_limits(data, models, result)
    groups = [result["llm"]] if result["llm"] else result["stages"]
    candidates = dict.fromkeys(key for group in groups for key in group["choices"])
    result["manualFailed"] = [
        key for key in candidates if models[key].get("health", {}).get("ok") is False
    ]
    # The scheduler's snapshot checks revision, protocol and at <= now < expiresAt.
    # No discovery, inference or update is requested here.
    checks = health_checks.snapshot(models)
    result["listChecks"] = [
        {
            "agent": key,
            "revision": row["revision"],
            "status": row["last"]["status"],
            "at": row["last"]["at"],
            "expiresAt": row["last"]["expiresAt"],
        }
        for key in candidates
        if (row := checks.get(key)) and row["fresh"]
    ]
    return result
