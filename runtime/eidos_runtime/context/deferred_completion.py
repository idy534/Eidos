"""Tell the model that an earlier reply did not end its Run.

A reply without tool calls ends a Run unless the Runtime defers completion:
required children or background commands still run, messages or input
arrived, or a Hook asked to continue. Desktop shows only a Run's last reply
as its answer and folds earlier ones into the process, so the model must not
treat a deferred reply as delivered. The section is derived from SQLite facts,
so it survives suspension and a new Worker, and it joins the request tail, so
earlier messages and their native phase stay unchanged in the cached prefix.
"""
from __future__ import annotations

from collections.abc import Sequence

from eidos_runtime.context.facts import ContextItemFact
from eidos_runtime.model.client import ModelContextItem
from eidos_runtime.model.response_phase import AssistantMessagePhase


SECTION_ID = "deferred-completion"


def has_deferred_reply(items: Sequence[ContextItemFact], run_id: str) -> bool:
    """True when this Run already holds a finished reply that had no tool calls.

    A provider-labelled commentary is a progress note by the model's own
    choice, not an answer, so it does not count.
    """
    tool_steps = {
        item.model_step_index for item in items
        if item.run_id == run_id and item.provider_call_id is not None
    }
    return any(
        item.run_id == run_id
        and item.kind == "assistant_message"
        and item.status == "completed"
        and item.model_step_index is not None
        and item.model_step_index not in tool_steps
        and item.phase is not AssistantMessagePhase.COMMENTARY
        and bool((item.content or "").strip())
        for item in items
    )


def deferred_completion_section(*, children: bool, background: bool) -> ModelContextItem:
    """children and background name the required work that is still running."""
    content = (
        "An earlier reply in this Run did not end it. "
        "Desktop shows only the Run's last reply as the answer; earlier replies stay folded as progress notes. "
    )
    if children or background:
        running = " and ".join(name for name, active in (
            ("required child agents", children), ("background commands", background)) if active)
        content += (
            f"Required work is still running ({running}), so a reply now will not end the Run either. "
            "Do not restate your earlier answer. Handle new input or messages and continue independent work"
            + ("; call wait_agents when your next step needs a child's result, or stop_agent for a child "
               "you no longer need" if children else "")
            + "; otherwise reply in one short line. The Runtime resumes this Run when that work finishes."
        )
    else:
        content += (
            "No required work is pending. Your next reply that ends the Run is the only answer the user sees: "
            "make it complete and self-contained, with the conclusions from earlier replies that still hold "
            "and the new results. Do not write it as an addendum."
        )
    return {"type": "context", "sectionId": SECTION_ID, "content": content}
