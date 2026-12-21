"""Issue #2445: drain_audit must not spin on finished tasks whose done-callback has not run yet."""

import asyncio

from backend.relay.service import RelayService


async def test_drain_audit_returns_with_finished_task_still_in_the_set():
    service = RelayService.__new__(RelayService)

    async def noop():
        return None

    task = asyncio.get_running_loop().create_task(noop())
    await task  # done, but (as in the race) not yet discarded from the set
    service._audit_tasks = {task}
    await asyncio.wait_for(service.drain_audit(), timeout=2)


async def test_drain_audit_waits_for_running_tasks():
    service = RelayService.__new__(RelayService)
    done = []

    async def slow():
        await asyncio.sleep(0.05)
        done.append(1)

    task = asyncio.get_running_loop().create_task(slow())
    service._audit_tasks = {task}
    await asyncio.wait_for(service.drain_audit(), timeout=2)
    assert done == [1]
