"""Issue #2459 (AC7): cost of the turns API on a 144 MiB / ~1100-turn synthetic history.

Slow (generates the file, cold-scans it). Asserts the plan budgets and PRINTS the measured numbers
(``PERF: {...}``; run with ``-s``): cold index time, warm latest-turn time, worst-case turn, bytes
read per call, Python allocation high-water of the warm calls, and event-loop lag while two sessions
are read concurrently."""

from __future__ import annotations

import asyncio
import json
import re
import statistics
import time
import tracemalloc

import pytest

from backend.tests.load.fixture_gen import generate_session_file

SID = "turns-load"
SID2 = "turns-load-2"
MIB = 1024 * 1024


async def _coordinator(tmp_path, sessions: dict[str, dict]):
    import backend.session_coordinator as sc_module
    from backend.session_coordinator import SessionCoordinator

    coordinator = SessionCoordinator(data_dir=tmp_path)
    info = {}
    for sid, spec in sessions.items():
        session_dir = tmp_path / "sessions" / sid
        session_dir.mkdir(parents=True, exist_ok=True)
        info[sid] = generate_session_file(
            session_dir / "messages.jsonl", records=spec["records"], target_bytes=spec["bytes"],
            session_id=sid, seed=spec.get("seed", 1), tool_results_metadata=True,
        )
        storage = sc_module.DataStorageManager(session_dir)
        coordinator._apply_history_index_feed(storage, sid)
        coordinator._storage_managers[sid] = storage
    return coordinator, info


def _ms(fn_coro_factory):
    async def run():
        t0 = time.perf_counter()
        out = await fn_coro_factory()
        return out, (time.perf_counter() - t0) * 1000.0

    return run()


@pytest.mark.slow
@pytest.mark.timeout(900)
@pytest.mark.asyncio
async def test_turns_api_budgets_on_144_mib_history(tmp_path, caplog):
    import logging

    caplog.set_level(logging.INFO, logger="backend.session_query")
    coordinator, info = await _coordinator(
        tmp_path,
        {SID: {"records": 14_000, "bytes": 144 * MIB}, SID2: {"records": 3_000, "bytes": 30 * MIB}},
    )
    assert 900 <= info[SID]["turns"] <= 1400, info[SID]
    size = (tmp_path / "sessions" / SID / "messages.jsonl").stat().st_size
    assert size >= 140 * MIB

    async def call(sid=SID, **params):
        return await coordinator.get_session_turns(sid, **params)

    def bytes_of_last_call():
        for rec in reversed(caplog.records):
            m = re.search(r"turns: session=\S+ view=(\S+) n=(\d+) bytes=(\d+) ms=(\d+)", rec.getMessage())
            if m:
                return int(m.group(3))
        raise AssertionError("no turns log line")

    perf: dict = {"file_mib": round(size / MIB, 1), "turns": info[SID]["turns"]}
    first, cold_total_ms = await _ms(lambda: call())
    total = first["total_turns"]
    assert total == info[SID]["turns"]
    perf["cold_first_call_ms"] = round(cold_total_ms)  # index scan + latest turn
    perf["cold_first_call_bytes_read_by_turn"] = bytes_of_last_call()

    warm = []
    for _ in range(7):
        _, ms = await _ms(lambda: call())
        warm.append(ms)
    perf["warm_latest_turn_ms"] = {"median": round(statistics.median(warm), 1), "max": round(max(warm), 1)}
    perf["warm_latest_turn_bytes_read"] = bytes_of_last_call()

    # worst-case turn = largest byte range between consecutive display-user offsets
    state, _reader = await coordinator._session_query.get_history_index_state(SID)
    offsets = [state.turn_offset(i) for i in range(total)] + [state.end]
    ranges = [offsets[i + 1] - offsets[i] for i in range(total - 1)]  # not the latest turn
    worst = 1 + max(range(len(ranges)), key=ranges.__getitem__)
    tracemalloc.start()
    _, worst_ms = await _ms(lambda: call(before=worst + 1, limit=1))
    worst_peak = tracemalloc.get_traced_memory()[1]
    perf["worst_turn"] = {"number": worst, "range_mib": round(ranges[worst - 1] / MIB, 2),
                          "ms": round(worst_ms, 1), "bytes_read": bytes_of_last_call(),
                          "py_alloc_peak_mib": round(worst_peak / MIB, 1)}
    tracemalloc.reset_peak()
    full10, full_ms = await _ms(lambda: call(limit=10))
    perf["full_10_page"] = {"ms": round(full_ms, 1), "bytes_read": bytes_of_last_call(),
                            "py_alloc_peak_mib": round(tracemalloc.get_traced_memory()[1] / MIB, 1)}
    tracemalloc.reset_peak()
    head50, head_ms = await _ms(lambda: call(view="headlines", limit=50))
    perf["headlines_50_page"] = {"ms": round(head_ms, 1), "bytes_read": bytes_of_last_call(),
                                 "py_alloc_peak_mib": round(tracemalloc.get_traced_memory()[1] / MIB, 1)}
    tracemalloc.stop()
    assert len(full10["turns"]) == 10 and len(head50["turns"]) == 50

    # event loop stays responsive while two sessions are read concurrently
    lags: list[float] = []
    stop = asyncio.Event()

    async def ticker():
        last = time.perf_counter()
        while not stop.is_set():
            await asyncio.sleep(0.01)
            now = time.perf_counter()
            lags.append(now - last - 0.01)
            last = now

    coordinator._session_query.drop_history_index(SID2)  # cold again, concurrently with SID reads
    tick = asyncio.create_task(ticker())
    await asyncio.gather(
        call(SID2, limit=10), call(limit=10, before=500), call(view="headlines", limit=50),
        call(limit=10, before=300),
    )
    stop.set()
    await tick
    perf["loop_max_lag_ms"] = round(max(lags) * 1000, 1)
    print("PERF:", json.dumps(perf))

    assert perf["warm_latest_turn_ms"]["median"] < 150, perf
    assert full_ms < 1000, perf
    assert head_ms < 1000, perf
    assert perf["worst_turn"]["bytes_read"] <= 8 * MIB + 4 * MIB, perf  # forward cap + tails
    assert perf["worst_turn"]["py_alloc_peak_mib"] < 64, perf
    assert perf["full_10_page"]["py_alloc_peak_mib"] < 64, perf
    assert perf["loop_max_lag_ms"] < 500, perf


@pytest.mark.slow
@pytest.mark.timeout(600)
@pytest.mark.asyncio
async def test_single_giant_turn_is_capped_and_flagged(tmp_path, caplog):
    """One 48 MiB turn (480 tool calls with 100 KB results): the forward scan stops at the 8 MiB
    per-turn cap, ``tool_calls_truncated`` is set, nothing errors and the read stays fast."""
    import logging

    import backend.session_coordinator as sc_module
    from backend.session_coordinator import SessionCoordinator

    caplog.set_level(logging.INFO, logger="backend.session_query")
    coordinator = SessionCoordinator(data_dir=tmp_path)
    session_dir = tmp_path / "sessions" / SID
    session_dir.mkdir(parents=True)
    ts = 1_800_000_000.0
    lines = [json.dumps({"type": "user", "timestamp": ts, "message_id": "u1", "content": "go"})]
    for i in range(480):
        lines.append(json.dumps({
            "type": "tool_call", "timestamp": ts + i, "tool_use_id": f"t{i}", "name": "Bash",
            "input": {"command": f"echo {i}"}, "status": "completed", "result": "R" * 100_000,
            "created_at": ts + i, "completed_at": ts + i,
        }))
    lines.append(json.dumps({"type": "assistant", "timestamp": ts + 500, "message_id": "a1",
                             "content": "finished all of it"}))
    lines.append(json.dumps({"type": "result", "timestamp": ts + 501, "message_id": "r1",
                             "content": "ok", "metadata": {"subtype": "success"}}))
    (session_dir / "messages.jsonl").write_text("\n".join(lines) + "\n")
    storage = sc_module.DataStorageManager(session_dir)
    coordinator._apply_history_index_feed(storage, SID)
    coordinator._storage_managers[SID] = storage
    t0 = time.perf_counter()
    page = await coordinator.get_session_turns(SID)
    ms = (time.perf_counter() - t0) * 1000
    turn = page["turns"][0]
    assert turn["tool_calls_truncated"] is True and 0 < len(turn["tool_calls"]) < 480
    assert turn["status"] == "done" and turn["final_message"]["text"] == "finished all of it"
    nbytes = int(re.search(r"bytes=(\d+)", caplog.records[-1].getMessage()).group(1))
    print("PERF_GIANT:", json.dumps({"turn_mib": 48, "ms": round(ms, 1), "bytes_read": nbytes,
                                     "calls_returned": len(turn["tool_calls"])}))
    assert nbytes <= 8 * MIB + 3 * MIB
    assert ms < 1500
