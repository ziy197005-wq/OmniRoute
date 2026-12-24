"""Local evidence for choosing between already eligible execution agents."""

from collections import defaultdict
from statistics import median
from urllib.parse import urlsplit

from . import ollama

# Quality, completion time, benchmark price, request reliability.
WEIGHTS = {
    "auto": (35, 25, 20, 20),
    "quality": (65, 10, 5, 20),
    "speed": (10, 65, 5, 20),
    "cost": (10, 5, 65, 20),
}
LABELS = {
    "auto": "综合优先",
    "quality": "质量优先",
    "speed": "速度优先",
    "cost": "成本优先",
}


def service(a):
    if ollama.local_runtime(a):
        return "ollama"
    if a["provider"] in ("自定义", "custom"):
        return urlsplit(a["url"]).netloc.lower()
    return {"Codex CLI": "OpenAI", "Claude Code": "Claude"}.get(
        a["provider"], a["provider"]
    )


def profiles(models, logs):
    samples = defaultdict(list)
    for row in logs:
        k = row.get("agent")
        if (
            k in models
            and row.get("revision") == models[k].get("revision")
            and row["role"] == "执行"
            and not row.get("cancelled")
            and len(samples[k]) < 30
        ):
            samples[k].append(row)
    result = {}
    for k, a in models.items():
        rows = samples[k]
        ok = [row for row in rows if row["ok"]]
        votes = [row["rating"] for row in ok if row.get("rating")]
        price = None
        if (
            a.get("kind") != "image"
            and a.get("priceIn") is not None
            and a.get("priceOut") is not None
        ):
            price = (a["priceIn"] + a["priceOut"]) / 1000
        result[k] = dict(
            calls=len(rows),
            successes=len(ok),
            seconds=median(row["elapsed"] for row in ok) if ok else None,
            votes=len(votes),
            likes=votes.count(1),
            price=price,
        )
    return result


def rank(candidates, stats, strategy, assigned, recommended):
    weights = WEIGHTS[strategy]
    bounds = {}
    for field in ("seconds", "price"):
        known = [stats[k][field] for k in candidates if stats[k][field] is not None]
        if known:
            bounds[field] = (min(known), max(known))

    def lower_is_better(field, value):
        if field not in bounds:
            return 0.5
        if value is None:
            return 0 if field == "price" else 0.5
        low, high = bounds[field]
        return 1 if low == high else (high - value) / (high - low)

    def score(k):
        p = stats[k]
        # Two neutral prior observations limit the effect of a single review.
        factors = (
            (p["likes"] + 1) / (p["votes"] + 2),
            lower_is_better("seconds", p["seconds"]),
            lower_is_better("price", p["price"]),
            (p["successes"] + 1) / (p["calls"] + 2),
        )
        return sum(w * v for w, v in zip(weights, factors))

    pool = candidates
    if strategy == "cost" and "price" in bounds:
        pool = [k for k in candidates if stats[k]["price"] is not None]
    selected = max(
        pool, key=lambda k: (score(k), -assigned.get(k, 0), k == recommended)
    )
    p = stats[selected]
    details = [LABELS[strategy]]
    if p["votes"]:
        details.append(f"好评 {p['likes']}/{p['votes']}")
    if p["calls"]:
        details.append(f"成功 {p['successes']}/{p['calls']}")
    if p["seconds"] is not None:
        details.append(f"中位耗时 {p['seconds']:g} 秒")
    if p["price"] is not None:
        details.append(f"参考价 ${p['price']:.6g}")
    elif strategy == "cost":
        details.append("无可比单价")
    if len(details) == 1 or (not p["calls"] and "price" not in bounds):
        details.append("暂无执行样本")
    return selected, " · ".join(details)
