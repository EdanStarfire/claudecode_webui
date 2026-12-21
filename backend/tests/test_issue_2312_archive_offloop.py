"""Issue #2312: distill / message count / archive copy of a large session run off the event loop.

Covers: loop lag stays bounded while the three steps run, results unchanged, a cancelled
snapshot leaves no partial archive, and the dedicated archive pool is small and separate from
the default executor. The 113 MB end-to-end delete / reset lag assertion is the slow harness
test at the bottom.
"""

import asyncio
import json
import subprocess
import sys
import threading
import time
from pathlib import Path
from unittest.mock import Mock

import pytest

from backend import archive_io
from backend.data_storage import DataStorageManager
from backend.history_distiller import distill_session_history
from backend.legion import archive_manager as archive_manager_module
from backend.legion.archive_manager import ArchiveManager, SnapshotContext
from backend.tests.load.history_index_load import archive_lag_ok
from backend.tests.load.serve_backend import BlockSampler, LagMonitor, classify_stack
from shared.net_utils import allocate_free_port

REPO = Path(__file__).resolve().parents[2]


def _write_messages(path: Path, records: int) -> None:
    pad = "x" * 600
    with open(path, "w", encoding="utf-8") as f:
        for i in range(records):
            kind = "user" if i % 2 == 0 else "assistant"
            f.write(json.dumps({"type": kind, "timestamp": 1_700_000_000.0 + i,
                                "content": f"message {i} {pad}", "metadata": {}}) + "\n")


def _manager(tmp_path: Path) -> ArchiveManager:
    system = Mock()
    system.session_port.session_manager.data_dir = tmp_path
    system.session_port.session_manager.sessions_dir = tmp_path / "sessions"
    return ArchiveManager(system)


def _ctx(is_reset: bool = True) -> SnapshotContext:
    return SnapshotContext(session_id="s", legion_id=None, auto_memory_directory=None,
                           docker_enabled=False, proxy_enabled=False, is_reset=is_reset,
                           will_be_deleted=not is_reset)


async def _ticker(samples: list[float], stop: asyncio.Event) -> None:
    loop = asyncio.get_running_loop()
    expected = loop.time() + 0.01
    while not stop.is_set():
        await asyncio.sleep(0.01)
        now = loop.time()
        samples.append(max(0.0, now - expected) * 1000.0)
        expected = now + 0.01


def _p95(samples: list[float]) -> float:
    ordered = sorted(samples)
    return ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))]


def _assert_loop_responsive(samples: list[float], baseline_max: float) -> None:
    """Loop-lag check that tolerates OS scheduling noise but not a real on-loop block.

    A single stall is judged relative to the idle-loop baseline measured on the same host
    under the same load (issue #2358); a loop blocked by the work shows as one tick of hundreds
    of ms (max) or as many stalled ticks (p95; the run yields only ~150 ticks, so p99 is a single sample).
    """
    assert samples, "no ticker samples collected"
    assert max(samples) < baseline_max + 100, (
        f"event loop blocked for {max(samples):.0f} ms (idle baseline max {baseline_max:.0f} ms)"
    )
    assert _p95(samples) < 50, f"event loop p95 lag {_p95(samples):.0f} ms"


async def _idle_baseline_max() -> float:
    samples: list[float] = []
    stop = asyncio.Event()
    ticker = asyncio.create_task(_ticker(samples, stop))
    await asyncio.sleep(0.5)
    stop.set()
    await ticker
    return max(samples)


@pytest.mark.asyncio
async def test_issue_2312_lag_check_detects_a_blocked_loop():
    """Negative control: the same check must fail on EVERY one of the 3 attempts the real test
    makes when the loop really is blocked (so min-of-3 cannot hide a deterministic block)."""
    for _ in range(3):
        baseline_max = await _idle_baseline_max()
        samples: list[float] = []
        stop = asyncio.Event()
        ticker = asyncio.create_task(_ticker(samples, stop))
        await asyncio.sleep(0.05)
        time.sleep(0.3)  # deliberately block the loop thread
        await asyncio.sleep(0.05)
        stop.set()
        await ticker
        with pytest.raises(AssertionError):
            _assert_loop_responsive(samples, baseline_max)


@pytest.mark.parametrize(
    ("lag", "idle", "on_loop", "ok"),
    [
        (300, 14, 280, False),  # a real on-loop block
        (143, 14, 0, True),  # scheduling stall (loop parked in select), under the ceiling
        (700, 14, 0, False),  # over the hard ceiling whatever the attribution
        (110, 14, 120, True),  # within baseline + 100
        (130, 14, 120, False),  # beyond baseline + 100 and on-loop
    ],
)
def test_issue_2384_archive_lag_ok_table(lag, idle, on_loop, ok):
    assert archive_lag_ok(lag, idle, on_loop) is ok


def test_issue_2384_classify_stack():
    assert classify_stack("/usr/lib/python3.12/selectors.py", "select") == "idle_wait"
    assert classify_stack("/x/backend/foo.py", "select") == "on_loop"
    assert classify_stack("/x/backend/test.py", "test_fn") == "on_loop"  # time.sleep caller
    assert classify_stack("/usr/lib/python3.12/shutil.py", "_rmtree_safe_fd_step") == "on_loop"


async def _sampled_loop_block(block_s: float) -> dict:
    """Run the real LagMonitor + BlockSampler on this loop around an optional on-loop sleep."""
    monitor = LagMonitor()
    ticker = asyncio.create_task(monitor.run())
    sampler = BlockSampler(threading.get_ident(), monitor)
    sampler.start()
    try:
        await asyncio.sleep(0.2)
        sampler.clear()
        if block_s:
            time.sleep(block_s)  # deliberately block the loop thread
        await asyncio.sleep(0.5)
        return sampler.attribution()
    finally:
        monitor._stop = True
        await ticker


@pytest.mark.asyncio
async def test_issue_2384_sampler_attributes_on_loop_block_in_every_attempt():
    """Negative control: an in-process sleep(0.3) on the loop is classified on_loop in each of
    the 3 attempts the real test makes, so best-of-3 cannot hide it; an idle loop reports none."""
    for _ in range(3):
        attribution = await _sampled_loop_block(0.3)
        assert attribution["on_loop_block_ms"] >= 200, attribution
        assert not archive_lag_ok(300, 15, attribution["on_loop_block_ms"])
    idle = await _sampled_loop_block(0.0)
    assert idle["on_loop_block_ms"] == 0, idle


@pytest.mark.asyncio
async def test_issue_2312_large_session_steps_do_not_block_event_loop(tmp_path):
    session_dir = tmp_path / "sessions" / "s"
    session_dir.mkdir(parents=True)
    _write_messages(session_dir / "messages.jsonl", 40_000)  # ~27 MB
    storage = DataStorageManager(session_dir)
    manager = _manager(tmp_path)

    # Min-of-N: work that blocks the loop stalls it in every attempt, whereas an OS scheduling
    # stall on a loaded host hits one attempt at random (issue #2358).
    failures: list[str] = []
    for attempt in range(5):  # 5 (was 3) so a parallel/loaded host does not flake (issue #2445)
        archive_dir = tmp_path / f"archive{attempt}"
        archive_dir.mkdir()
        out_md = tmp_path / f"out{attempt}.md"
        baseline_max = await _idle_baseline_max()
        samples: list[float] = []
        stop = asyncio.Event()
        ticker = asyncio.create_task(_ticker(samples, stop))
        await asyncio.sleep(0.05)
        count, archived, ok = await asyncio.gather(
            storage.get_message_count(),
            manager.snapshot_artifacts(session_dir, archive_dir, _ctx()),
            distill_session_history(session_dir / "messages.jsonl", out_md, "s", "ts"),
        )
        stop.set()
        await ticker

        assert count == 40_000
        assert "messages.jsonl" in archived and ok is True
        assert (archive_dir / "messages.jsonl").read_bytes() == (session_dir / "messages.jsonl").read_bytes()
        assert "- Total messages: 40000" in out_md.read_text()
        assert not list(archive_dir.glob(".*.tmp")) and not list(tmp_path.glob(".*.tmp"))
        try:
            _assert_loop_responsive(samples, baseline_max)
        except AssertionError as exc:
            failures.append(str(exc))
        else:
            return
    pytest.fail("event loop lag exceeded the bound in all 5 attempts: " + "; ".join(failures))


@pytest.mark.asyncio
async def test_issue_2312_cancelled_snapshot_leaves_no_partial_archive(tmp_path, monkeypatch):
    session_dir = tmp_path / "sessions" / "s"
    session_dir.mkdir(parents=True)
    _write_messages(session_dir / "messages.jsonl", 2_000)
    archive_dir = tmp_path / "archives" / "s" / "ts"
    archive_dir.mkdir(parents=True)
    manager = _manager(tmp_path)

    started = threading.Event()
    real_open = open

    class SlowReader:
        def __init__(self, f):
            self._f = f

        def read(self, n):
            started.set()
            time.sleep(0.02)
            return self._f.read(n)

        def __enter__(self):
            self._f.__enter__()
            return self

        def __exit__(self, *exc):
            return self._f.__exit__(*exc)

    def fake_open(path, mode="r", *a, **kw):
        f = real_open(path, mode, *a, **kw)
        return SlowReader(f) if mode == "rb" and Path(path).name == "messages.jsonl" else f

    monkeypatch.setattr(archive_manager_module, "open", fake_open, raising=False)
    monkeypatch.setattr(archive_manager_module, "_COPY_CHUNK_BYTES", 4096)

    task = asyncio.create_task(manager.snapshot_artifacts(session_dir, archive_dir, _ctx()))
    while not started.is_set():
        await asyncio.sleep(0.005)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert not archive_dir.exists()
    assert (session_dir / "messages.jsonl").exists()  # the source is untouched


def test_issue_2312_archive_pool_is_small_and_separate_from_default_executor():
    assert archive_io.ARCHIVE_IO_WORKERS == 2
    assert archive_io._get_executor()._max_workers == 2


@pytest.mark.asyncio
async def test_issue_2312_concurrent_archive_jobs_do_not_starve_default_executor():
    release = threading.Event()
    running = 0
    peak = 0
    lock = threading.Lock()

    def blocking() -> None:
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        release.wait(5)
        with lock:
            running -= 1

    jobs = [asyncio.create_task(archive_io.run_archive_io(blocking)) for _ in range(4)]
    await asyncio.sleep(0.1)
    # Latency-sensitive default-executor work still completes while the archive pool is saturated.
    assert await asyncio.wait_for(asyncio.to_thread(lambda: "ok"), 1.0) == "ok"
    assert peak == 2
    release.set()
    await asyncio.gather(*jobs)


@pytest.mark.slow
@pytest.mark.timeout(900)
def test_issue_2312_delete_reset_of_113mb_session_lag_under_100ms(tmp_path):
    # Issue #2384: a stall beyond idle baseline + 100 ms passes only if the sampler saw the loop
    # parked in ``select`` (scheduling noise) and it is < 500 ms. Residual: GIL starvation by worker
    # threads is also classified idle_wait (bounded only by that ceiling and the 5 ms switch
    # interval; the sampler thread is starved by the same load).
    out = tmp_path / "report.json"
    proc = subprocess.run(
        [sys.executable, "-m", "backend.tests.load.history_index_load", "--phase", "archive",
         "--port", str(allocate_free_port()), "--assert-checks", "--out", str(out)],
        cwd=REPO, capture_output=True, text=True, timeout=800,
    )
    report = json.loads(out.read_text())["archive"]
    lags = {k: report[k]["lag"]["max_ms"] for k in
            ("delete", "reset", "delete_concurrent", "reset_concurrent")}
    assert proc.returncode == 0 and all(report["checks"].values()), (lags, proc.stderr[-1500:])
