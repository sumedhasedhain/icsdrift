"""Regenerates the independent reference data in test/fixtures.

    python -m pip install python-dateutil tzdata
    python scripts/make-fixtures.py

zoneinfo.json: clock readings near time zone transitions, resolved by Python's zoneinfo.
dateutil.json: random recurrence rules, expanded by python-dateutil.
"""
import json
import random
from datetime import datetime, timedelta, timezone
from importlib.metadata import version
from pathlib import Path
from zoneinfo import ZoneInfo

from dateutil.rrule import rrulestr

random.seed(5545)
OUT = Path(__file__).parent.parent / "test" / "fixtures"
FMT = "%Y%m%dT%H%M%S"
ZONES = """America/New_York America/Sao_Paulo America/St_Johns America/Havana Europe/London
Europe/Dublin Europe/Istanbul Africa/Casablanca Africa/Cairo Asia/Tehran Asia/Kathmandu Asia/Gaza
Australia/Lord_Howe Australia/Sydney Pacific/Apia Pacific/Chatham Pacific/Kwajalein Asia/Pyongyang
America/Caracas Antarctica/Troll""".split()


def transitions(zone):
    t = datetime(1990, 1, 1, tzinfo=timezone.utc)
    prev = t.astimezone(zone).utcoffset()
    while t.year < 2025:
        t += timedelta(hours=6)
        now = t.astimezone(zone).utcoffset()
        if now != prev:
            yield t.astimezone(zone).replace(tzinfo=None)
        prev = now


cases = []
for name in ZONES:
    zone = ZoneInfo(name)
    found = list(transitions(zone))
    for _ in range(60):
        base = random.choice(found) if found else datetime(2000, 1, 1)
        wall = base.replace(minute=0, second=0) + timedelta(minutes=15 * random.randint(-48, 16))
        first = wall.replace(tzinfo=zone).utcoffset()
        second = wall.replace(tzinfo=zone, fold=1).utcoffset()
        kind = "ok" if first == second else "overlap" if first > second else "gap"
        cases.append([name, wall.strftime(FMT), (wall - first).strftime("%Y-%m-%dT%H:%M:%SZ"), kind])
(OUT / "zoneinfo.json").write_text(
    json.dumps({"source": f"Python zoneinfo, tzdata {version('tzdata')}", "cases": cases}, indent=0) + "\n",
    newline="\n",
)

DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]


def some(values, most):
    return ",".join(str(v) for v in random.sample(values, random.randint(1, most)))


def random_rule():
    freq = random.choice(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"])
    parts = {"FREQ": freq, "COUNT": str(random.randint(1, 12))}
    week_numbers = freq == "YEARLY" and random.random() < 0.2
    if random.random() < 0.5 and not week_numbers:
        parts["INTERVAL"] = str(random.randint(1, 4))
    if random.random() < 0.3:
        parts["BYMONTH"] = some(list(range(1, 13)), 4)
    if random.random() < 0.3:
        parts["WKST"] = random.choice(DAYS)
    if week_numbers:
        # Mid-year weeks and an explicit BYDAY: dateutil and RFC 5545 agree there.
        parts.pop("BYMONTH", None)
        parts["BYWEEKNO"] = some(list(range(2, 52)) + list(range(-51, -2)), 3)
        parts["BYDAY"] = some(DAYS, 3)
    else:
        if random.random() < 0.5:
            days = DAYS
            if freq in ("MONTHLY", "YEARLY") and random.random() < 0.6:
                days = [f"{n}{d}" for d in DAYS for n in (1, 2, 3, 4, 5, -1, -2)]
            parts["BYDAY"] = some(days, 4)
        if freq != "WEEKLY" and random.random() < 0.35:
            parts["BYMONTHDAY"] = some([d for d in range(-31, 32) if d], 6)
        if freq == "YEARLY" and random.random() < 0.2:
            parts["BYYEARDAY"] = some([d for d in range(-366, 367) if d], 40)
    if random.random() < 0.25:
        parts["BYHOUR"] = some(list(range(24)), 3)
    if random.random() < 0.2:
        parts["BYMINUTE"] = some(list(range(0, 60, 5)), 3)
    # dateutil starts the first week at DTSTART, RFC 5545 at the start of the week.
    if freq != "WEEKLY" and random.random() < 0.25 and any(k.startswith("BY") for k in parts):
        parts["BYSETPOS"] = some([1, 2, 3, -1, -2], 2)
    return ";".join(f"{k}={v}" for k, v in parts.items())


rules = []
while len(rules) < 600:
    text = random_rule()
    start = datetime(random.randint(1995, 2020), random.randint(1, 12), random.randint(1, 28),
                     random.randint(0, 23), random.choice([0, 15, 30]))
    limit = datetime(start.year + 12, 1, 1)
    found = []
    for item in rrulestr(text, dtstart=start):
        if item >= limit:
            break
        found.append(item.strftime(FMT))
    if found or random.random() < 0.1:
        rules.append([start.strftime(FMT), text, limit.strftime(FMT), found])
(OUT / "dateutil.json").write_text(
    json.dumps({"source": f"python-dateutil {version('python-dateutil')}", "cases": rules}, indent=0) + "\n",
    newline="\n",
)
