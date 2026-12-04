"""A one-time reminder after a long run of tool calls with no visible text.

The system prompt keeps progress updates sparse, so a model can drift into
silence for a long stretch. The reminder is derived from the persisted
transcript: it sits after the Step that completed the stretch, so every later
request repeats it in place and the cached prefix stays unchanged.
"""
from __future__ import annotations

from collections.abc import Sequence

from eidos_runtime.context.facts import ContextItemFact
from eidos_runtime.model.client import ModelContextItem


SECTION_ID = "progress-reminder"
SILENT_TOOL_CALL_LIMIT = 20
_REMINDER = (
    f"The user has seen no text from you during the last {SILENT_TOOL_CALL_LIMIT} tool calls. "
    "In a sentence, tell them what you are doing, then continue."
)


def progress_reminder_anchors(items: Sequence[ContextItemFact]) -> frozenset[str]:
    """Return the item IDs that a progress reminder follows.

    Each Run counts its tool calls since the last visible assistant text or
    user message. When a stretch reaches the limit, the reminder follows the
    last item of that Step, so it never splits a batch of tool results. A
    stretch gets one reminder; text or a user message starts a new stretch.
    """
    anchors: set[str] = set()
    run_id: str | None = None
    silent = 0
    reminded = False
    for index, item in enumerate(items):
        if item.run_id != run_id:
            run_id, silent, reminded = item.run_id, 0, False
        if item.kind == "user_message" or (item.kind == "assistant_message" and (item.content or "").strip()):
            silent, reminded = 0, False
            continue
        if item.provider_call_id is None:
            continue
        silent += 1
        if silent >= SILENT_TOOL_CALL_LIMIT and not reminded:
            reminded = True
            anchors.add(_step_end(items, index).item_id)
    return frozenset(anchors)


def progress_reminder_section() -> ModelContextItem:
    return {"type": "context", "sectionId": SECTION_ID, "content": _REMINDER}


def _step_end(items: Sequence[ContextItemFact], index: int) -> ContextItemFact:
    item = items[index]
    while (
        index + 1 < len(items)
        and item.model_step_index is not None
        and items[index + 1].run_id == item.run_id
        and items[index + 1].model_step_index == item.model_step_index
    ):
        index += 1
    return items[index]
