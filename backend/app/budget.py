"""Monthly totals across the complete call ledger, in the local time zone."""

import time
from datetime import datetime
from .store import sql


def report(s):
    now = datetime.now()
    first = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    tokens, cost, missing_tokens, missing_cost = sql(
        """SELECT
           SUM(coalesce(json_extract(body,'$.input'),0) + coalesce(json_extract(body,'$.output'),0)),
           SUM(json_extract(body,'$.cost')),
           SUM(json_extract(body,'$.input') IS NULL OR json_extract(body,'$.output') IS NULL),
           SUM(json_extract(body,'$.cost') IS NULL)
           FROM items WHERE kind='log' AND ts >= ? AND json_extract(body,'$.at') BETWEEN ? AND ?""",
        first.timestamp(),
        first.timestamp(),
        time.time(),
    )[0]
    tokens = tokens or 0
    cost = round(cost or 0, 10)
    peak = max(
        tokens / s.tokenBudget if s.tokenBudget else 0,
        cost / s.usdBudget if s.usdBudget else 0,
    )
    return dict(
        month=now.strftime("%Y-%m"),
        tokens=tokens,
        cost=cost,
        missingTokens=missing_tokens or 0,
        missingCost=missing_cost or 0,
        warning=peak >= 0.8,
        reached=peak >= 1,
        blocked=s.stopBudget and peak >= 1,
    )
