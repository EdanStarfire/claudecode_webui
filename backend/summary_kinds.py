"""Kinds of summarizer jobs (issue #2733).

A job has a kind. The prompt, model, output schema, input size limit, output checks and timeout
belong to the kind; every kind has its own editable template (``summarizer.kind_template_name``).
Any free summarizer session can run any kind: the dispatcher points the session at the kind's
template and the session resets for the job, so the prompt and schema are applied then. The
lockdown is applied to the session whatever any template says (``summarizer.lockdown_config``).
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .summarizer import DEFAULT_MODEL, DEFAULT_OUTPUT_SCHEMA, DEFAULT_SYSTEM_PROMPT

TURN_SUMMARY = "turn_summary"

# (structured output, context text of the job) -> (stored fields, dropped items) or (None, 0) when invalid
Validator = Callable[[Any, str], tuple["dict[str, Any] | None", int]]


@dataclass(frozen=True)
class JobKind:
    name: str
    label: str  # shown in template names and the debug view
    system_prompt: str
    output_schema: dict[str, Any]
    validate: Validator
    model: str = DEFAULT_MODEL
    input_max_chars: int = 40_000
    timeout_seconds: float = 120.0  # the dispatcher's own setting, when set, overrides it
    priority: int = 10  # lower runs first when several jobs wait


def _validate_turn_summary(value: Any, final_text: str) -> tuple[dict[str, Any] | None, int]:
    from .summary_dispatcher import validate_output

    return validate_output(value, final_text)


KINDS: dict[str, JobKind] = {
    TURN_SUMMARY: JobKind(
        name=TURN_SUMMARY,
        label="turn summary",
        system_prompt=DEFAULT_SYSTEM_PROMPT,
        output_schema=DEFAULT_OUTPUT_SCHEMA,
        validate=_validate_turn_summary,
        priority=0,
    ),
}


def get_kind(name: str | None) -> JobKind:
    """The kind named *name* (None = turn summary); ValueError for an unknown one."""
    kind = KINDS.get(name or TURN_SUMMARY)
    if kind is None:
        raise ValueError(f"Unknown summarizer job kind: {name}")
    return kind


def register_kind(kind: JobKind) -> None:
    """Add a kind (tests only for now: no other kind ships with this change)."""
    KINDS[kind.name] = kind


def unregister_kind(name: str) -> None:
    if name != TURN_SUMMARY:
        KINDS.pop(name, None)
