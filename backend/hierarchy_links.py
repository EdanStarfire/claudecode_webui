"""Parent/child links across projects (issue #2746).

A session may have its parent in another project (set by the owner only). Deleting or disposing
of a session never crosses a project edge: its children in other projects keep running and become
top-level sessions. ``repair_links`` fixes dangling links at start-up, across projects as well.
"""

import logging
from typing import Any

logger = logging.getLogger(__name__)


def cross_project_children(sm, info) -> list[Any]:
    """Children of ``info`` that live in another project (existing sessions only)."""
    kids = [sm.peek_session(c) for c in (info.child_minion_ids or [])]
    return [k for k in kids if k is not None and k.project_id != info.project_id]


async def _set_levels(sm, session_id: str, level: int, seen: set[str]) -> None:
    if session_id in seen:
        return
    seen.add(session_id)
    info = sm.peek_session(session_id)
    if info is None:
        return
    await sm.update_session(session_id, overseer_level=level)
    for child_id in list(info.child_minion_ids or []):
        await _set_levels(sm, child_id, level + 1, seen)


async def detach_children(sm, parent_id: str, child_ids: list[str]) -> list[str]:
    """Make each child a top-level session (subtree levels follow) and drop it from the parent."""
    parent = sm.peek_session(parent_id)
    if parent is None or not child_ids:
        return []
    done = []
    for child_id in child_ids:
        if sm.peek_session(child_id) is None:
            continue
        await sm.update_session(child_id, parent_overseer_id=None)
        await _set_levels(sm, child_id, 0, set())
        done.append(child_id)
    left = [c for c in (parent.child_minion_ids or []) if c not in done]
    await sm.update_session(parent_id, child_minion_ids=left, is_overseer=bool(left))
    return done


async def detach_cross_project_children(sm, session_id: str) -> list[str]:
    """Delete / dispose of ``session_id``: its children in other projects survive as top-level."""
    info = sm.peek_session(session_id)
    if info is None:
        return []
    ids = [k.session_id for k in cross_project_children(sm, info)]
    return await detach_children(sm, session_id, ids)


async def repair_links(sm) -> int:
    """Start-up: drop links to sessions that no longer exist and make both sides of a link agree,
    across projects as well. Returns the number of repairs."""
    repairs = 0
    sessions = await sm.list_sessions()
    for s in sessions:
        parent = sm.peek_session(s.parent_overseer_id) if s.parent_overseer_id else None
        if s.parent_overseer_id and parent is None:
            await sm.update_session(s.session_id, parent_overseer_id=None)
            await _set_levels(sm, s.session_id, 0, set())
            repairs += 1
        elif parent is not None and s.session_id not in (parent.child_minion_ids or []):
            await sm.update_session(
                parent.session_id, child_minion_ids=[*(parent.child_minion_ids or []), s.session_id],
                is_overseer=True,
            )
            repairs += 1
    for s in await sm.list_sessions():
        kids = list(s.child_minion_ids or [])
        good = [
            c for c in dict.fromkeys(kids)
            if (k := sm.peek_session(c)) is not None and k.parent_overseer_id == s.session_id
        ]
        if good != kids:
            await sm.update_session(s.session_id, child_minion_ids=good, is_overseer=bool(good))
            repairs += 1
    return repairs
