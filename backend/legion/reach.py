"""Agent reach (issue #2745): the ONE place that decides which agents an agent can see and message.

``ReachService.decide`` is the single rule. The agent list, search, agent info, message sending
(``send_comm``, ``queue_task`` across projects) and name lookup all call it, directly or through
``visible_ids`` / ``resolve`` / ``authorize_message``, and none has a rule of its own.

Two settings, both read live on every call (profile -> template -> session, plus the project for
Reachable by):

* **Reach** (whom this agent can see and message): Project tree (default), Project, Global tree,
  Global, Selected. The tree options follow ancestors and descendants, plus siblings when Include
  siblings is on. A session created by an agent also carries the creator's Reach at that time as a
  *ceiling* (``SessionInfo.reach_ceilings``): every call checks the session's own Reach AND each ceiling.
* **Reachable by** (who can see and message this agent): Anyone allowed (default), Own tree, Own
  project tree, Nobody. The project has the same setting; the stricter of the two applies.

The sender's Reach starts a conversation, the receiver's Reachable by can refuse it, and whoever
received a message may reply to its sender (a *reply grant*, see below).
"""

import time
from collections import deque
from dataclasses import dataclass, field
from enum import StrEnum
from typing import TYPE_CHECKING, Any

from backend.config_resolution import layered_config
from backend.reach_config import (
    DEFAULT_REACH,
    FALLBACK_REACHABLE_BY,
    REACH_KEYS,
    REACH_VALUES,
    REACHABLE_BY_VALUES,
    STRICTNESS,
    normalize_selected,
    validate_reach_config,
)
from backend.slug_utils import slugify_name
from backend.summarizer import is_system
from shared.logging_config import get_logger

if TYPE_CHECKING:
    from backend.legion_system import LegionSystem

logger = get_logger('legion', 'REACH')

REPLY_WINDOW_SECONDS = 7 * 24 * 3600  # a reply is possible 7 days after the sender's latest message
DEFAULT_CROSS_PROJECT_PER_HOUR = 30
RATE_WINDOW_SECONDS = 3600


class Action(StrEnum):
    VIEW = "view"        # agent list and capability search
    INFO = "info"        # agent info
    MESSAGE = "message"  # send_comm / queue_task


@dataclass(frozen=True)
class Decision:
    allowed: bool
    # ok | self | unknown | out_of_reach | refused_by_target
    code: str
    via: str | None = None  # "reach" | "reply" | "project" (agent info inside the own project)


@dataclass(frozen=True)
class Spec:
    """A Reach rule anchored at a session (the agent itself, or the creator of a ceiling)."""
    anchor_id: str | None
    project_id: str | None
    reach: str = DEFAULT_REACH
    siblings: bool = True
    sessions: frozenset = frozenset()
    projects: frozenset = frozenset()
    groups: frozenset = frozenset()

    def to_ceiling(self) -> dict[str, Any]:
        return {
            "anchor_id": self.anchor_id, "project_id": self.project_id, "reach": self.reach,
            "include_siblings": self.siblings,
            "selected": {
                "sessions": sorted(self.sessions), "projects": sorted(self.projects),
                "global_groups": sorted(self.groups),
            },
        }


@dataclass(frozen=True)
class AcceptRule:
    level: str
    siblings: bool = True


@dataclass
class Relations:
    core: set = field(default_factory=set)  # self, ancestors, descendants
    sibs: set = field(default_factory=set)  # children of the direct parent


@dataclass
class Resolution:
    # ok | not_found | ambiguous | blocked (the agent is known to the caller but may not be messaged)
    kind: str
    target: Any = None
    matches: list = field(default_factory=list)
    decision: Decision | None = None
    own_project: bool = False
    # A match outside the Reach. Never shown to the agent; only the owner's audit row names it.
    outside: Any = None


@dataclass
class MessageGate:
    ok: bool
    error: str | None = None
    code: str = "ok"
    via: str | None = None
    cross_project: bool = False
    origin: dict | None = None  # shown with the message: where it comes from


class ReachContext:
    """One consistent snapshot per call: sessions, projects and the per-session settings."""

    def __init__(self, sessions: dict, projects: dict):
        self.sessions = sessions
        self.projects = projects
        self._relations: dict[str, Relations] = {}
        self._cfg: dict[str, dict | None] = {}
        self._specs: dict[str, Spec] = {}
        self._accept: dict[str, list[AcceptRule]] = {}


class ReachService:
    def __init__(self, system: 'LegionSystem'):
        self.system = system
        self._sent: dict[str, deque] = {}

    # ---- snapshot -------------------------------------------------------------------------

    async def context(self) -> ReachContext:
        port = self.system.session_port
        sessions = {s.session_id: s for s in await port.session_manager.list_sessions()}
        try:
            projects = {p.project_id: p for p in await port.project_manager.list_projects()}
        except Exception:
            logger.warning("reach: project list unavailable", exc_info=True)
            projects = {}
        return ReachContext(sessions, projects)

    # ---- settings (live, profile -> template -> session) -----------------------------------

    async def _cfg_of(self, ctx: ReachContext, info) -> dict | None:
        """The reach fields of a session, or None when they cannot be resolved."""
        sid = info.session_id
        if sid not in ctx._cfg:
            try:
                profile_manager = getattr(self.system.session_port, "profile_manager", None)
                cfg = await layered_config(info, self.system.template_manager, profile_manager)
                cfg = {k: cfg[k] for k in REACH_KEYS if cfg.get(k) is not None}
                validate_reach_config(cfg)
                ctx._cfg[sid] = cfg
            except Exception:
                logger.warning("reach: settings of %s unresolvable, using strict defaults", sid)
                ctx._cfg[sid] = None
        return ctx._cfg[sid]

    async def spec_of(self, ctx: ReachContext, info) -> Spec:
        if info.session_id in ctx._specs:
            return ctx._specs[info.session_id]
        cfg = await self._cfg_of(ctx, info)
        spec = Spec(anchor_id=info.session_id, project_id=info.project_id)  # Project tree
        if cfg:
            reach = cfg.get("reach", DEFAULT_REACH)
            selected = normalize_selected(cfg.get("reach_selected")) if reach == "selected" else {}
            spec = Spec(
                anchor_id=info.session_id, project_id=info.project_id, reach=reach,
                siblings=cfg.get("reach_include_siblings", True),
                sessions=frozenset(selected.get("sessions", ())),
                projects=frozenset(selected.get("projects", ())),
                groups=frozenset(selected.get("global_groups", ())),
            )
        ctx._specs[info.session_id] = spec
        return spec

    @staticmethod
    def _ceiling_spec(raw: Any, fallback_anchor: str, fallback_project: str | None) -> Spec:
        """A stored ceiling; anything unreadable becomes the strict default (Project tree)."""
        try:
            reach = raw["reach"]
            if reach not in REACH_VALUES:
                raise ValueError(reach)
            selected = normalize_selected(raw.get("selected"))
            return Spec(
                anchor_id=raw.get("anchor_id"), project_id=raw.get("project_id"), reach=reach,
                siblings=bool(raw.get("include_siblings", True)),
                sessions=frozenset(selected["sessions"]), projects=frozenset(selected["projects"]),
                groups=frozenset(selected["global_groups"]),
            )
        except Exception:
            return Spec(anchor_id=fallback_anchor, project_id=fallback_project)

    async def specs_of(self, ctx: ReachContext, info) -> list[Spec]:
        """The agent's own Reach plus every ceiling inherited from its creators."""
        specs = [await self.spec_of(ctx, info)]
        for raw in getattr(info, "reach_ceilings", None) or []:
            specs.append(self._ceiling_spec(raw, info.session_id, info.project_id))
        return specs

    async def accept_rules(self, ctx: ReachContext, info) -> list[AcceptRule]:
        """Reachable by of a session and of its project; every rule has to pass (stricter wins)."""
        if info.session_id in ctx._accept:
            return ctx._accept[info.session_id]
        rules: list[AcceptRule] = []
        project = ctx.projects.get(info.project_id)
        if project is not None and getattr(project, "reachable_by", None) is not None:
            level = project.reachable_by
            if level not in REACHABLE_BY_VALUES:
                rules.append(AcceptRule(FALLBACK_REACHABLE_BY))
            else:
                sib = getattr(project, "reachable_by_include_siblings", None)
                rules.append(AcceptRule(level, sib if isinstance(sib, bool) else True))
        cfg = await self._cfg_of(ctx, info)
        if cfg is None:
            rules.append(AcceptRule(FALLBACK_REACHABLE_BY))
        elif cfg.get("reachable_by") is not None:
            rules.append(AcceptRule(cfg["reachable_by"], cfg.get("reachable_by_include_siblings", True)))
        ctx._accept[info.session_id] = rules
        return rules

    async def effective_accept(self, ctx: ReachContext, info) -> AcceptRule:
        """The single strictest rule (for display)."""
        rules = await self.accept_rules(ctx, info)
        return max(rules, key=lambda r: STRICTNESS[r.level], default=AcceptRule("anyone"))

    # ---- relations (ancestors, descendants, siblings) ---------------------------------------

    @staticmethod
    def _relations_of(ctx: ReachContext, sid: str) -> Relations:
        """Same walk as the rule before #2745: parents up, child lists down, children of the parent."""
        if sid in ctx._relations:
            return ctx._relations[sid]
        rel = Relations(core={sid})
        caller = ctx.sessions.get(sid)
        if caller is None:
            ctx._relations[sid] = rel
            return rel

        def ancestors(cur: str, seen: set) -> None:
            if cur in seen:
                return
            seen.add(cur)
            s = ctx.sessions.get(cur)
            if s and s.parent_overseer_id:
                rel.core.add(s.parent_overseer_id)
                ancestors(s.parent_overseer_id, seen)

        def descendants(cur: str, seen: set) -> None:
            if cur in seen:
                return
            seen.add(cur)
            s = ctx.sessions.get(cur)
            for child in (s.child_minion_ids or []) if s else []:
                rel.core.add(child)
                descendants(child, seen)

        ancestors(sid, set())
        descendants(sid, set())
        if caller.parent_overseer_id:
            parent = ctx.sessions.get(caller.parent_overseer_id)
            if parent and parent.child_minion_ids:
                rel.sibs.update(parent.child_minion_ids)
        ctx._relations[sid] = rel
        return rel

    # ---- the rule ---------------------------------------------------------------------------

    @staticmethod
    def _eligible(target) -> bool:
        """Ephemeral and system sessions are never included."""
        return not (getattr(target, "is_ephemeral", False) or is_system(target))

    def _spec_includes(self, ctx: ReachContext, spec: Spec, target) -> bool:
        if spec.reach == "global":
            return True
        same_project = target.project_id == spec.project_id
        if spec.reach == "project":
            return same_project
        rel = self._relations_of(ctx, spec.anchor_id) if spec.anchor_id else Relations()
        in_tree = target.session_id in rel.core or (spec.siblings and target.session_id in rel.sibs)
        if spec.reach == "global_tree":
            return in_tree
        if in_tree and same_project:  # project_tree, and the base of selected
            return True
        if spec.reach == "selected":
            return (
                target.session_id in spec.sessions
                or target.project_id in spec.projects
                or (target.global_group_id is not None and target.global_group_id in spec.groups)
            )
        return False

    async def _in_reach(self, ctx: ReachContext, caller, target) -> bool:
        """The caller's own Reach AND every ceiling it inherited include the target."""
        return all(self._spec_includes(ctx, s, target) for s in await self.specs_of(ctx, caller))

    async def _accepts(self, ctx: ReachContext, caller, target) -> bool:
        """The target's Reachable by (and its project's) lets the caller start a conversation."""
        rel = self._relations_of(ctx, caller.session_id)
        for rule in await self.accept_rules(ctx, target):
            if rule.level == "anyone":
                continue
            if rule.level == "nobody":
                return False
            related = target.session_id in rel.core or (
                rule.siblings and target.session_id in rel.sibs
            )
            if not related:
                return False
            if rule.level == "own_project_tree" and caller.project_id != target.project_id:
                return False
        return True

    async def _reply_allowed(self, ctx: ReachContext, caller, target, now: float) -> bool:
        """``caller`` may answer ``target``: it received a message from it in its current run, within
        7 days of the sender's latest message, and the sender's Reach still includes the caller."""
        ts = (getattr(caller, "reply_grants", None) or {}).get(target.session_id)
        if ts is None or now - float(ts) > REPLY_WINDOW_SECONDS or not self._eligible(target):
            return False
        return await self._in_reach(ctx, target, caller)

    async def decide(
        self, caller_id: str, target_id: str, action: Action,
        ctx: ReachContext | None = None, now: float | None = None,
    ) -> Decision:
        """Whether ``caller_id`` may VIEW / get INFO on / MESSAGE ``target_id``."""
        ctx = ctx or await self.context()
        caller = ctx.sessions.get(caller_id)
        target = ctx.sessions.get(target_id)
        if caller is None or target is None:
            return Decision(False, "unknown")
        if caller_id == target_id:
            return Decision(action != Action.MESSAGE, "ok" if action != Action.MESSAGE else "self", "reach")
        if not self._eligible(target):
            return Decision(False, "unknown")

        in_reach = await self._in_reach(ctx, caller, target)
        accepts = await self._accepts(ctx, caller, target)
        if action == Action.VIEW:
            return Decision(in_reach and accepts, "ok" if in_reach and accepts else "out_of_reach", "reach")
        if action == Action.INFO:
            if accepts and in_reach:
                return Decision(True, "ok", "reach")
            if accepts and target.project_id == caller.project_id:
                return Decision(True, "ok", "project")  # agent info never followed the tree rule
            return Decision(False, "out_of_reach")
        # MESSAGE
        if in_reach and accepts:
            return Decision(True, "ok", "reach")
        if await self._reply_allowed(ctx, caller, target, now if now is not None else time.time()):
            return Decision(True, "ok", "reply")
        return Decision(False, "refused_by_target" if in_reach else "out_of_reach")

    async def visible_ids(self, caller_id: str, ctx: ReachContext | None = None) -> list[str]:
        """Sessions the caller sees in lists and search (itself included), per ``decide``."""
        ctx = ctx or await self.context()
        if caller_id not in ctx.sessions:
            return []
        return [
            sid for sid in ctx.sessions
            if (await self.decide(caller_id, sid, Action.VIEW, ctx)).allowed
        ]

    # ---- names and addresses ------------------------------------------------------------------

    @staticmethod
    def project_slug(ctx: ReachContext, project_id: str | None) -> str:
        """Address prefix of a project: the slug of its name (the id when two names collide)."""
        project = ctx.projects.get(project_id)
        if project is None:
            return project_id or ""
        slug = slugify_name(project.name or "") or project.project_id
        clash = any(
            p.project_id != project.project_id and slugify_name(p.name or "") == slug
            for p in ctx.projects.values()
        )
        return project.project_id if clash else slug

    def address_of(self, ctx: ReachContext, info) -> str:
        return f"{self.project_slug(ctx, info.project_id)}/{info.slug or slugify_name(info.name or '')}"

    def display_of(self, ctx: ReachContext, caller, info) -> str:
        """The name as the caller sees it: plain in its own project, the address elsewhere."""
        name = info.name or info.session_id[:8]
        if caller is not None and info.project_id != caller.project_id:
            return self.address_of(ctx, info)
        return name

    @staticmethod
    def _match_in_project(ctx: ReachContext, project, name: str):
        """Slug first, then display name, over the project's sessions (as before #2745)."""
        infos = [ctx.sessions.get(sid) for sid in project.session_ids]
        infos = [i for i in infos if i is not None]
        for i in infos:
            if i.slug and i.slug == name:
                return i
        for i in infos:
            if i.name == name:
                return i
        return None

    async def resolve(
        self, caller_id: str, name: str, action: Action, ctx: ReachContext | None = None,
    ) -> Resolution:
        """Find an agent by bare name or ``project/agent`` address.

        A bare name means the caller's own project first, then the only match in its Reach. Nothing
        outside the Reach is ever revealed: an unknown name and a name outside the Reach give the
        same ``not_found``.
        """
        ctx = ctx or await self.context()
        caller = ctx.sessions.get(caller_id)
        if caller is None:
            return Resolution("not_found")
        own_project = ctx.projects.get(caller.project_id)
        name = (name or "").strip()

        # Candidate projects: "project/agent" addresses pick the projects, bare names use all.
        agent_name = name
        projects = [p for p in ctx.projects.values() if not is_system(p)]
        if "/" in name:
            head, _, tail = name.partition("/")
            picked = [
                p for p in projects
                if head in (self.project_slug(ctx, p.project_id), p.name, p.project_id)
            ]
            if picked and tail:
                projects, agent_name = picked, tail

        # 1. own project first (lookup and results as before #2745)
        if own_project is not None and own_project in projects and not is_system(own_project):
            hit = self._match_in_project(ctx, own_project, agent_name)
            if hit is not None:
                decision = await self.decide(caller_id, hit.session_id, action, ctx)
                return Resolution(
                    "ok" if decision.allowed else "blocked", hit, [hit], decision, own_project=True
                )

        # 2. other projects: matches inside the Reach (Reachable by is checked after)
        found = []
        outside = None
        for project in projects:
            if own_project is not None and project.project_id == own_project.project_id:
                continue
            hit = self._match_in_project(ctx, project, agent_name)
            if hit is None or not self._eligible(hit):
                continue
            listed = await self._in_reach(ctx, caller, hit)
            if not listed and action == Action.MESSAGE:
                listed = await self._reply_allowed(ctx, caller, hit, time.time())
            if listed:
                found.append(hit)
            elif outside is None:
                outside = hit
        if not found:
            return Resolution("not_found", outside=outside)
        if len(found) > 1:
            return Resolution("ambiguous", None, found)
        decision = await self.decide(caller_id, found[0].session_id, action, ctx)
        if not decision.allowed and action != Action.MESSAGE:
            return Resolution("not_found")  # a refusing agent is simply not there for lists and info
        return Resolution("ok" if decision.allowed else "blocked", found[0], found, decision)

    # ---- sending ----------------------------------------------------------------------------------

    def _per_hour(self) -> int:
        try:
            cfg = self.system.session_port.tenant_context.load_config()
            value = int(cfg.features.cross_project_messages_per_hour)
            return value if value > 0 else DEFAULT_CROSS_PROJECT_PER_HOUR
        except Exception:
            return DEFAULT_CROSS_PROJECT_PER_HOUR

    def _prune(self, sender_id: str, now: float) -> deque:
        window = self._sent.setdefault(sender_id, deque())
        while window and now - window[0] > RATE_WINDOW_SECONDS:
            window.popleft()
        return window

    def note_cross_project_sent(self, sender_id: str) -> None:
        now = time.time()
        self._prune(sender_id, now).append(now)

    async def authorize_message(
        self, sender_id: str, target_id: str, *, interrupting: bool = False,
        ctx: ReachContext | None = None,
    ) -> MessageGate:
        """Decide a message and add what travels with it: the origin label and the hourly limit.

        Used by every path that delivers text from one agent to another. Refusals across projects are
        recorded (without text) by the caller through ``audit_refusal``.
        """
        ctx = ctx or await self.context()
        sender = ctx.sessions.get(sender_id)
        target = ctx.sessions.get(target_id)
        decision = await self.decide(sender_id, target_id, Action.MESSAGE, ctx)
        if sender is None or target is None or not decision.allowed:
            return MessageGate(
                False,
                "That agent's settings do not allow messages from you."
                if decision.code == "refused_by_target" else None,
                decision.code, None,
                bool(sender and target and sender.project_id != target.project_id),
            )
        cross = sender.project_id != target.project_id
        if interrupting and (cross or decision.via == "reply"):
            return MessageGate(
                False, "A halt or pivot only works where it did before reach existed: it is refused "
                "for agents in other projects and in replies.",
                "interrupt_refused", decision.via, cross,
            )
        if cross:
            limit = self._per_hour()
            window = self._prune(sender_id, time.time())
            if len(window) >= limit:
                wait = max(1, int((RATE_WINDOW_SECONDS - (time.time() - window[0])) // 60) + 1)
                return MessageGate(
                    False, f"Limit reached: at most {limit} messages per hour to agents in other "
                    f"projects. Try again in about {wait} minutes.", "rate_limited", decision.via, True,
                )
        return MessageGate(True, None, "ok", decision.via, cross, self.origin_of(ctx, sender) if cross else None)

    def origin_of(self, ctx: ReachContext, sender) -> dict:
        project = ctx.projects.get(sender.project_id)
        return {
            "project_id": sender.project_id,
            "project_name": getattr(project, "name", None) or sender.project_id,
            "address": self.address_of(ctx, sender),
        }

    async def record_delivery(self, sender_id: str, target_id: str, delivery_is_normal: bool) -> None:
        """After a delivered message: the receiver may answer its sender (reply grant), and a message
        to another project counts against the hourly limit."""
        sm = self.system.session_port.session_manager
        sender = await sm.get_session_info(sender_id)
        target = await sm.get_session_info(target_id)
        if sender is None or target is None:
            return
        if sender.project_id != target.project_id:
            self.note_cross_project_sent(sender_id)
        if delivery_is_normal and sender_id != target_id:
            try:
                await sm.record_reply_grant(target_id, sender_id, time.time())
            except Exception:
                logger.warning("reply grant not stored for %s", target_id, exc_info=True)

    def _audit(self, session_id: str, project_id: str | None, status: str, extra: dict) -> None:
        writer = getattr(self.system.comm_router, "audit_writer", None)
        if writer is None:
            return
        try:
            writer.record_reach(session_id, project_id, status, extra)
        except Exception:
            logger.warning("reach audit row failed (non-fatal)", exc_info=True)

    async def audit_sent(self, sender_id: str, target_id: str, comm_id: str | None, via: str | None) -> None:
        ctx = await self.context()
        sender, target = ctx.sessions.get(sender_id), ctx.sessions.get(target_id)
        if sender is None or target is None or sender.project_id == target.project_id:
            return
        self._audit(sender_id, sender.project_id, "sent", {
            "comm_id": comm_id, "from": sender_id, "from_address": self.address_of(ctx, sender),
            "to": target_id, "to_address": self.address_of(ctx, target),
            "to_project": target.project_id, "via": via,
        })

    async def audit_refusal(
        self, sender_id: str, code: str, target_id: str | None = None, attempted: str | None = None,
        channel: str = "send_comm",
    ) -> None:
        """Record a refused message towards another project. ``attempted`` is the address the agent
        typed when no agent was found. Never records message text."""
        ctx = await self.context()
        sender = ctx.sessions.get(sender_id)
        target = ctx.sessions.get(target_id) if target_id else None
        if sender is None or (target is not None and target.project_id == sender.project_id):
            return
        self._audit(sender_id, sender.project_id, "refused", {
            "reason": code, "channel": channel, "from": sender_id,
            "from_address": self.address_of(ctx, sender),
            "to": target_id, "to_address": self.address_of(ctx, target) if target else None,
            "to_project": target.project_id if target else None,
            "attempted": (attempted or "")[:120] if target is None else None,
        })

    # ---- creation ----------------------------------------------------------------------------------

    async def ceilings_for_child(self, creator_id: str) -> list[dict]:
        """The limits a session created by ``creator_id`` starts with: the creator's own limits plus
        its Reach right now. No setting of the child's template can widen them."""
        ctx = await self.context()
        creator = ctx.sessions.get(creator_id)
        if creator is None:
            return []
        specs = await self.specs_of(ctx, creator)
        return [s.to_ceiling() for s in specs]

    # ---- owner view ------------------------------------------------------------------------------------

    async def summary(self, session_id: str) -> dict | None:
        """Who this session can message, who can message it, and its limits (for the settings panel)."""
        ctx = await self.context()
        me = ctx.sessions.get(session_id)
        if me is None:
            return None

        def row(info) -> dict:
            project = ctx.projects.get(info.project_id)
            return {
                "session_id": info.session_id, "name": info.name,
                "address": self.address_of(ctx, info),
                "project_id": info.project_id, "project_name": getattr(project, "name", None),
                "other_project": info.project_id != me.project_id,
            }

        can_message, messaged_by = [], []
        for sid, other in ctx.sessions.items():
            if sid == session_id or not self._eligible(other):
                continue
            out = await self.decide(session_id, sid, Action.MESSAGE, ctx)
            if out.allowed and out.via == "reach":
                can_message.append(row(other))
            inc = await self.decide(sid, session_id, Action.MESSAGE, ctx)
            if inc.allowed and inc.via == "reach":
                messaged_by.append(row(other))
        accept = await self.effective_accept(ctx, me)
        spec = await self.spec_of(ctx, me)
        return {
            "session_id": session_id,
            "reach": spec.reach, "reach_include_siblings": spec.siblings,
            "reachable_by": accept.level, "reachable_by_include_siblings": accept.siblings,
            "can_message": can_message,
            "messaged_by": messaged_by,
            "limited_by_creator": bool(getattr(me, "reach_ceilings", None)),
            "address": self.address_of(ctx, me),
        }

    async def selected_entries(self, session_id: str) -> dict | None:
        """Names for the Selected picker's current choices; deleted entries are flagged ``missing``."""
        ctx = await self.context()
        me = ctx.sessions.get(session_id)
        if me is None:
            return None
        cfg = await self._cfg_of(ctx, me) or {}
        sel = normalize_selected(cfg.get("reach_selected"))
        return {
            "sessions": [
                {"id": i, "label": self.address_of(ctx, ctx.sessions[i]), "missing": False}
                if i in ctx.sessions else {"id": i, "label": i, "missing": True}
                for i in sel["sessions"]
            ],
            "projects": [
                {"id": i, "label": ctx.projects[i].name, "missing": False}
                if i in ctx.projects else {"id": i, "label": i, "missing": True}
                for i in sel["projects"]
            ],
            "global_groups": [{"id": i} for i in sel["global_groups"]],
        }
