"""
FollowUpsMCPTools - session-scoped MCP tools for an agent's own follow-ups (issue #2635).

  mcp__followups__list_followups  — list this session's follow-ups
  mcp__followups__add_followup    — record a follow-up
  mcp__followups__update_followup — change an item or add a note
  mcp__followups__close_followup  — mark an item done

All rules live in ``FollowUpService`` (actor "agent"); this module only validates the call
shape and words the answers. The session id is bound at server creation, so an agent can
only reach its own session's items: another session's id answers like an unknown id.
Follow-up text is never logged.
"""

import json
import logging
from typing import TYPE_CHECKING, Any

from backend.followups import FollowUpError

try:
    from claude_agent_sdk import ToolAnnotations, create_sdk_mcp_server, tool
except ImportError:
    tool = None
    create_sdk_mcp_server = None
    ToolAnnotations = None

if TYPE_CHECKING:
    from backend.followups import FollowUpService

logger = logging.getLogger(__name__)

SERVER_NAME = "followups"

_RO = (
    ToolAnnotations(
        read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False
    )
    if ToolAnnotations
    else None
)
_WRITE = (
    ToolAnnotations(
        read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False
    )
    if ToolAnnotations
    else None
)

_GUIDE = """When to record: at the end of a turn, when you need a non-blocking action from the
owner (or from someone outside this conversation), e.g. "please review PR #2420". It must not
block you. Record one item per distinct ask. Dates are calendar dates as YYYY-MM-DD; every answer
states today's date so you can compute relative dates.

When the owner replies to an item, you receive a message with its follow-up id: close it
(close_followup) when the reply resolves it, update it (update_followup, with a note) when
something is still open, or add a new item. An item left untouched returns to the owner.

Do NOT record: a question you need answered now (ask it in your reply), work you will do
yourself, or anything when nothing is needed from anyone."""

_ID_PROPS = {"followup_id": {"type": "string", "description": "Id from list_followups"}}
_FIELDS = {
    "what": {"type": "string", "description": "The ask, one sentence (max 500 characters)"},
    "why": {"type": "string", "description": "Why it matters (max 2000 characters)"},
    "who": {
        "type": "string",
        "description": "Who it is about: required for direction 'others' (max 200 characters)",
    },
    "due": {"type": "string", "description": "Calendar date YYYY-MM-DD; required for 'others'"},
    "direction": {
        "type": "string",
        "enum": ["you", "others"],
        "description": "'you' = the owner must act; 'others' = waiting on someone outside",
    },
}


def _text(text: str, is_error: bool = False) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": text}], "is_error": is_error}


def _error(e: FollowUpError) -> dict[str, Any]:
    return _text(f"Error: {_fix_hint(e)}", True)


def _fix_hint(e: FollowUpError) -> str:
    msg = str(e)
    if e.code == "not_found":
        return (
            "No follow-up with this id in this session. Call list_followups to get valid ids "
            "(set include_closed to see closed ones)."
        )
    if e.code == "validation":
        return f"{msg}. Correct this argument and call again."
    if e.code == "ephemeral_session":
        return "This session is temporary; follow-ups cannot be recorded here."
    if e.code == "invalid_transition":
        return f"{msg}. Call list_followups to see the current status."
    return msg


class FollowUpsMCPTools:
    """Per-session follow-up tools for agents."""

    def __init__(self, followups: "FollowUpService"):
        self.followups = followups

    def create_mcp_server_for_session(self, session_id: str):
        if not tool or not create_sdk_mcp_server:
            logger.warning("Claude Agent SDK not available, cannot create followups MCP server")
            return None

        @tool(
            "list_followups",
            f"""List this session's follow-ups: open, snoozed and replied ones (and ignored ones
you updated). Call this BEFORE adding, to update an existing item instead of duplicating it,
and again to see whether an item is resolved.

Set include_closed=true to also list closed items (done or ignored), each with who closed it,
when, and the reason, so you can learn why the owner closed something.

{_GUIDE}""",
            {
                "type": "object",
                "properties": {
                    "include_closed": {
                        "type": "boolean",
                        "description": "Also list closed items with closed_by/closed_at/reason",
                    }
                },
            },
            annotations=_RO,
        )
        async def list_tool(args: dict[str, Any]) -> dict[str, Any]:
            return await self._list(session_id, args)

        @tool(
            "add_followup",
            f"""Record a follow-up: one item per distinct non-blocking ask, at the end of a turn.
List first; if a matching item exists, use update_followup instead of adding a duplicate.

direction 'you' (default): the owner has to do something ("review PR #2420").
direction 'others': you are WAITING ON OTHERS (someone outside this conversation, e.g. legal
must confirm data residency); 'who' and 'due' (a check-in date) are then required.
Optional for either: why, due.

{_GUIDE}""",
            {
                "type": "object",
                "properties": {k: _FIELDS[k] for k in ("what", "direction", "who", "why", "due")},
                "required": ["what"],
            },
            annotations=_WRITE,
        )
        async def add_tool(args: dict[str, Any]) -> dict[str, Any]:
            return await self._add(session_id, args)

        @tool(
            "update_followup",
            f"""Change an existing follow-up (what, why, who, due, direction) and/or add a short
note explaining the change (e.g. a new date and the reason). Prefer this over adding a
duplicate. An update marks the item as updated by you. A snoozed item returns to open at
once; an ignored item stays ignored (the owner sees the update); a done item cannot be
changed: the answer says who closed it and why. Pass an empty string to clear why, who or due.

{_GUIDE}""",
            {
                "type": "object",
                "properties": {
                    **_ID_PROPS,
                    **_FIELDS,
                    "note": {"type": "string", "description": "Short note (max 1000 characters)"},
                },
                "required": ["followup_id"],
            },
            annotations=_WRITE,
        )
        async def update_tool(args: dict[str, Any]) -> dict[str, Any]:
            return await self._update(session_id, args)

        @tool(
            "close_followup",
            f"""Close a follow-up as done, closed by you, when it is resolved (the PR was merged,
the third party answered). Give a short reason. Closing an item the owner already closed
changes nothing and tells you who closed it and why.

{_GUIDE}""",
            {
                "type": "object",
                "properties": {
                    **_ID_PROPS,
                    "reason": {"type": "string", "description": "Why it is resolved (optional)"},
                },
                "required": ["followup_id"],
            },
            annotations=_WRITE,
        )
        async def close_tool(args: dict[str, Any]) -> dict[str, Any]:
            return await self._close(session_id, args)

        return create_sdk_mcp_server(
            name=SERVER_NAME,
            version="1.0.0",
            tools=[list_tool, add_tool, update_tool, close_tool],
        )

    # ------------------------------------------------------------------ handlers

    def _answer(self, headline: str, payload: Any) -> dict[str, Any]:
        today = self.followups.today().isoformat()
        return _text(f"{headline}\nToday is {today}.\n\n{json.dumps(payload, indent=2)}")

    @staticmethod
    def _view(item: dict[str, Any]) -> dict[str, Any]:
        keys = (
            "followup_id", "direction", "who", "what", "why", "due", "status", "source",
            "agent_updated", "agent_note", "created_at", "updated_at", "closed_by", "close_reason", "closed_at",
        )
        return {k: item.get(k) for k in keys if k in item}

    async def _list(self, session_id: str, args: dict[str, Any]) -> dict[str, Any]:
        try:
            items = self.followups.list_session(session_id)
            if args.get("include_closed"):
                closed = await self.followups.list_closed(session_id)
                items = items + closed["followups"]
            return self._answer(f"{len(items)} follow-up(s).", [self._view(i) for i in items])
        except Exception:
            logger.exception("followups list failed for session %s", session_id)
            return _text("Error: could not list follow-ups; try again.", True)

    async def _add(self, session_id: str, args: dict[str, Any]) -> dict[str, Any]:
        try:
            item = await self.followups.create(
                session_id, actor="agent", what=args.get("what"),
                direction=args.get("direction") or "you", who=args.get("who"),
                why=args.get("why"), due=args.get("due"),
            )
        except FollowUpError as e:
            return _error(e)
        except Exception:
            logger.exception("followups add failed for session %s", session_id)
            return _text("Error: could not record the follow-up; try again.", True)
        return self._answer("Follow-up recorded.", self._view(item))

    async def _update(self, session_id: str, args: dict[str, Any]) -> dict[str, Any]:
        fid = args.get("followup_id")
        if not isinstance(fid, str) or not fid.strip():
            return _text("Error: followup_id is required. Call list_followups to get it.", True)
        changes = {k: args[k] for k in ("what", "why", "who", "due", "direction") if k in args}
        if changes.get("due") == "":
            changes["due"] = None
        try:
            item, changed = await self.followups.agent_update(
                session_id, fid.strip(), changes=changes, note=args.get("note")
            )
        except FollowUpError as e:
            return _error(e)
        except Exception:
            logger.exception("followups update failed for session %s", session_id)
            return _text("Error: could not update the follow-up; try again.", True)
        return self._answer(
            "Follow-up updated." if changed else "No change: the values are already set.",
            self._view(item),
        )

    async def _close(self, session_id: str, args: dict[str, Any]) -> dict[str, Any]:
        fid = args.get("followup_id")
        if not isinstance(fid, str) or not fid.strip():
            return _text("Error: followup_id is required. Call list_followups to get it.", True)
        fid = fid.strip()
        try:
            item, changed = await self.followups.complete(
                session_id, fid, actor="agent", reason=args.get("reason")
            )
        except FollowUpError as e:
            if e.code == "invalid_transition":
                try:
                    current = await self.followups.get(session_id, fid)
                    if current["status"] in ("done", "ignored"):
                        return _text(f"Error: {self.followups.closed_message(current)}", True)
                except FollowUpError:
                    pass
            return _error(e)
        except Exception:
            logger.exception("followups close failed for session %s", session_id)
            return _text("Error: could not close the follow-up; try again.", True)
        if not changed and item.get("closed_by") != "agent":
            return _text(f"Error: {self.followups.closed_message(item)}", True)
        return self._answer(
            "Follow-up closed." if changed else "Already closed by you; nothing changed.",
            self._view(item),
        )
