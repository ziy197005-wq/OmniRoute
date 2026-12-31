"""Read-only comparison of current connections over shared ledger prefixes."""

from collections import defaultdict
from itertools import islice
from math import fsum, isfinite
from statistics import median

from . import performance

# Opt in only the interactive roles written by main, routing and inspection.
# Health checks and unrecognised roles must never enter these aggregates.
ROLES = ("执行", "测试", "路由", "拆分", "汇总", "工具选择")


def _known(value):
    return type(value) in (int, float) and isfinite(value) and value >= 0


def _metrics(rows):
    attempts = [row for row in rows if not row.get("cancelled")]
    successes = [row for row in attempts if row["ok"]]
    times = [row["elapsed"] for row in successes if _known(row.get("elapsed"))]
    # A failed or cancelled request may still have recorded usage.
    costs = [row["cost"] for row in rows if _known(row.get("cost"))]
    return {
        "samples": len(rows),
        "cancelled": len(rows) - len(attempts),
        "failures": len(attempts) - len(successes),
        "successes": len(successes),
        "attempts": len(attempts),
        "successRate": len(successes) / len(attempts) if attempts else None,
        "timed": len(times),
        "seconds": median(times) if times else None,
        "cost": fsum(costs) if costs else None,
        "missingCost": len(rows) - len(costs),
    }


def compare(models, logs, *, agent_ids=None, limits=(100, 300, 1000)):
    """Consume newest-first logs once, in store.all_items order.

    Limits count raw ledger entries before any filtering. Each window has
    sparse byRole[role][agent_id] metrics; use empty for missing entries.
    """
    limits = tuple(limits)
    if not limits or any(type(n) is not int or not 1 <= n <= 1000 for n in limits):
        raise ValueError("对比窗口须为 1 至 1000 条日志")
    selected = set(models if agent_ids is None else agent_ids)
    current = {k: a for k, a in models.items() if k in selected}
    # Reuse only the benchmark price, never the per-agent 30-attempt sample.
    prices = performance.profiles(current, [])
    agents = [
        {
            "id": k,
            "name": a["name"],
            "model": a["model"],
            "revision": a.get("revision"),
            "price": prices[k]["price"],
        }
        for k, a in current.items()
    ]

    source = iter(logs)
    groups = {role: defaultdict(list) for role in ROLES}
    windows = []
    scanned = 0
    for limit in sorted(set(limits)):
        for row in islice(source, limit - scanned):
            scanned += 1
            key = row.get("agent")
            role = row.get("role")
            if (
                key in current
                and row.get("revision") == current[key].get("revision")
                and role in groups
            ):
                groups[role][key].append(row)
        windows.append(
            {
                "limit": limit,
                "scanned": scanned,
                "byRole": {
                    role: {k: _metrics(rows) for k, rows in group.items()}
                    for role, group in groups.items()
                },
            }
        )
    return {"agents": agents, "windows": windows, "empty": _metrics([])}
