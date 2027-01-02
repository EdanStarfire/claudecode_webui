"""Issue #2763 - croniter 8: golden next-run times, validity table, robust schedule load.

The golden table was recorded with croniter 8.0.1 through ``get_next_run`` (fixed-offset local
time, as the scheduler uses it). A later croniter change that moves a fire time must be a
deliberate test change. Note the documented pre-existing behaviour: the fixed-offset zone cannot
see a DST change, so a daily fire right after a transition is computed in the old offset.
"""

import importlib.metadata
import json
import time
from unittest.mock import AsyncMock, MagicMock

import pytest
from packaging.requirements import Requirement

from backend.legion.scheduler_service import SchedulerService
from backend.models.schedule_models import (
    Schedule,
    ScheduleStatus,
    get_next_run,
    validate_cron_expression,
)

# (TZ, base timestamp, expression, expected next run timestamp)
GOLDEN = [
    ('UTC', 1804982400, '0 * * * *', 1804986000),
    ('UTC', 1804982400, '*/30 * * * *', 1804984200),
    ('UTC', 1804982400, '0 9 * * *', 1805014800),
    ('UTC', 1804982400, '0 2 * * *', 1804989600),
    ('UTC', 1804982400, '30 2 * * *', 1804991400),
    ('UTC', 1804982400, '0 9 * * 1-5', 1805101200),
    ('UTC', 1804982400, '0 0 */5 * 0-6', 1805068800),
    ('UTC', 1804982400, '0 23-3/2 * * *', 1804986000),
    ('UTC', 1804982400, '59/15 * * * *', 1804985940),
    ('America/New_York', 1804939200, '0 * * * *', 1804942800),
    ('America/New_York', 1804939200, '*/30 * * * *', 1804941000),
    ('America/New_York', 1804939200, '0 9 * * *', 1804946400),
    ('America/New_York', 1804939200, '0 2 * * *', 1805007600),
    ('America/New_York', 1804939200, '30 2 * * *', 1805009400),
    ('America/New_York', 1804939200, '0 9 * * 1-5', 1805119200),
    ('America/New_York', 1804939200, '0 0 */5 * 0-6', 1805000400),
    ('America/New_York', 1804939200, '0 23-3/2 * * *', 1804996800),
    ('America/New_York', 1804939200, '59/15 * * * *', 1804942740),
    ('America/New_York', 1825502400, '0 * * * *', 1825506000),
    ('America/New_York', 1825502400, '*/30 * * * *', 1825504200),
    ('America/New_York', 1825502400, '0 9 * * *', 1825506000),
    ('America/New_York', 1825502400, '0 2 * * *', 1825567200),
    ('America/New_York', 1825502400, '30 2 * * *', 1825569000),
    ('America/New_York', 1825502400, '0 9 * * 1-5', 1825678800),
    ('America/New_York', 1825502400, '0 0 */5 * 0-6', 1825560000),
    ('America/New_York', 1825502400, '0 23-3/2 * * *', 1825556400),
    ('America/New_York', 1825502400, '59/15 * * * *', 1825505940),
    ('Europe/Berlin', 1806148800, '0 * * * *', 1806152400),
    ('Europe/Berlin', 1806148800, '*/30 * * * *', 1806150600),
    ('Europe/Berlin', 1806148800, '0 9 * * *', 1806220800),
    ('Europe/Berlin', 1806148800, '0 2 * * *', 1806195600),
    ('Europe/Berlin', 1806148800, '30 2 * * *', 1806197400),
    ('Europe/Berlin', 1806148800, '0 9 * * 1-5', 1806307200),
    ('Europe/Berlin', 1806148800, '0 0 */5 * 0-6', 1806188400),
    ('Europe/Berlin', 1806148800, '0 23-3/2 * * *', 1806184800),
    ('Europe/Berlin', 1806148800, '59/15 * * * *', 1806152340),
    ('Europe/Berlin', 1824897600, '0 * * * *', 1824901200),
    ('Europe/Berlin', 1824897600, '*/30 * * * *', 1824899400),
    ('Europe/Berlin', 1824897600, '0 9 * * *', 1824966000),
    ('Europe/Berlin', 1824897600, '0 2 * * *', 1824940800),
    ('Europe/Berlin', 1824897600, '30 2 * * *', 1824942600),
    ('Europe/Berlin', 1824897600, '0 9 * * 1-5', 1825052400),
    ('Europe/Berlin', 1824897600, '0 0 */5 * 0-6', 1824933600),
    ('Europe/Berlin', 1824897600, '0 23-3/2 * * *', 1824930000),
    ('Europe/Berlin', 1824897600, '59/15 * * * *', 1824901140),
    ('Australia/Lord_Howe', 1822435200, '0 * * * *', 1822437000),
    ('Australia/Lord_Howe', 1822435200, '*/30 * * * *', 1822437000),
    ('Australia/Lord_Howe', 1822435200, '0 9 * * *', 1822516200),
    ('Australia/Lord_Howe', 1822435200, '0 2 * * *', 1822491000),
    ('Australia/Lord_Howe', 1822435200, '30 2 * * *', 1822492800),
    ('Australia/Lord_Howe', 1822435200, '0 9 * * 1-5', 1822602600),
    ('Australia/Lord_Howe', 1822435200, '0 0 */5 * 0-6', 1822483800),
    ('Australia/Lord_Howe', 1822435200, '0 23-3/2 * * *', 1822480200),
    ('Australia/Lord_Howe', 1822435200, '59/15 * * * *', 1822436940),
    ('Australia/Lord_Howe', 1806667200, '0 * * * *', 1806670800),
    ('Australia/Lord_Howe', 1806667200, '*/30 * * * *', 1806669000),
    ('Australia/Lord_Howe', 1806667200, '0 9 * * *', 1806703200),
    ('Australia/Lord_Howe', 1806667200, '0 2 * * *', 1806678000),
    ('Australia/Lord_Howe', 1806667200, '30 2 * * *', 1806679800),
    ('Australia/Lord_Howe', 1806667200, '0 9 * * 1-5', 1806876000),
    ('Australia/Lord_Howe', 1806667200, '0 0 */5 * 0-6', 1806670800),
    ('Australia/Lord_Howe', 1806667200, '0 23-3/2 * * *', 1806674400),
    ('Australia/Lord_Howe', 1806667200, '59/15 * * * *', 1806670740),
]


@pytest.fixture
def tz_env(monkeypatch):
    def _set(name):
        monkeypatch.setenv("TZ", name)
        time.tzset()

    yield _set
    monkeypatch.undo()
    time.tzset()


@pytest.mark.parametrize("zone,base,expr,expected", GOLDEN)
def test_golden_next_run(tz_env, zone, base, expr, expected):
    tz_env(zone)
    assert int(get_next_run(expr, base_time=base)) == expected


@pytest.mark.parametrize(
    "expr",
    ["* * * * *", "*/5 * * * *", "0 9 * * 1-5", "0 0 L * *", "0 0 * * 5#3", "* * * * * *"],
)
def test_valid_expressions(expr):
    assert validate_cron_expression(expr)


@pytest.mark.parametrize(
    "expr",
    [
        "60 * * * *", "* 24 * * *", "bad-cron", "", "0 0 * *", "@reboot",
        "0 0 * * 5,5#3", "0 0 * 0-0 *", "0 0 5-0 * *",
    ],
)
def test_invalid_expressions(expr):
    assert not validate_cron_expression(expr)


def _schedule(schedule_id: str, cron: str) -> Schedule:
    return Schedule(
        schedule_id=schedule_id,
        legion_id="proj-1",
        minion_id="sess-1",
        name=schedule_id,
        cron_expression=cron,
        prompt="go",
    )


@pytest.mark.asyncio
async def test_load_pauses_schedule_with_rejected_cron_and_keeps_the_rest(tmp_path):
    good_a, bad, good_c = _schedule("a", "0 9 * * *"), _schedule("b", "0 0 * 0-0 *"), _schedule("c", "*/5 * * * *")
    legion_dir = tmp_path / "legions" / "proj-1"
    legion_dir.mkdir(parents=True)
    (legion_dir / "schedules.json").write_text(
        json.dumps([s.to_dict() for s in (good_a, bad, good_c)])
    )
    system = MagicMock()
    system.session_port.data_dir = tmp_path
    svc = SchedulerService(system)
    svc._record_missed = AsyncMock()

    await svc._load_schedules("proj-1")

    assert set(svc._schedules) == {"a", "b", "c"}
    assert svc._schedules["a"].status == ScheduleStatus.ACTIVE
    assert svc._schedules["a"].next_run is not None
    assert svc._schedules["c"].status == ScheduleStatus.ACTIVE
    assert svc._schedules["c"].next_run is not None
    paused = svc._schedules["b"]
    assert paused.status == ScheduleStatus.PAUSED
    assert paused.next_run is None
    assert paused.paused_reason and "Invalid cron expression" in paused.paused_reason
    persisted = json.loads((legion_dir / "schedules.json").read_text())
    assert {s["schedule_id"] for s in persisted} == {"a", "b", "c"}


def test_litellm_extra_requirements_satisfied():
    """Every installed package litellm[proxy] requires satisfies litellm's own specifier.

    Catches a `[tool.uv]` override/constraint that forces a version litellm caps (issue #2763
    dropped the restrictedpython override for this reason). Packages intentionally excluded
    in pyproject.toml (`exclude-dependencies`) are skipped.
    """
    excluded = {
        "litellm-proxy", "ldap3", "casbin", "sqlalchemy", "alembic", "grpcio",
        "opentelemetry-exporter-otlp", "opentelemetry-exporter-otlp-proto-grpc",
        "opentelemetry-exporter-otlp-proto-http",
    }
    problems = []
    for raw in importlib.metadata.requires("litellm") or []:
        req = Requirement(raw)
        if req.name in excluded:
            continue
        if req.marker is not None and not req.marker.evaluate({"extra": "proxy"}):
            continue
        try:
            installed = importlib.metadata.version(req.name)
        except importlib.metadata.PackageNotFoundError:
            continue
        if not req.specifier.contains(installed, prereleases=True):
            problems.append(f"{req.name} {installed} violates litellm's '{req.specifier}'")
    assert not problems, problems


def test_litellm_proxy_server_imports():
    from litellm.proxy import proxy_server

    assert proxy_server.app is not None
