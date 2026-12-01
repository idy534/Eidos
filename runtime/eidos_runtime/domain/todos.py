"""Step list declared by the model through ``update_todos``.

The list is the model's progress declaration. It is shown to the user and
projected back to the model, but it never proves that work is done.
"""

from __future__ import annotations

import json
from typing import ClassVar, Literal

from pydantic import Field, StrictInt, StrictStr, field_validator

from eidos_runtime.models.base import EidosFrozenStrictModel

TODO_TOOL_NAME = "update_todos"
TODO_TOOL_SOURCE_ID = "eidos.todos"
TODO_MAX_ITEMS = 12
TODO_CONTENT_MAX_CHARS = 200

TodoStatus = Literal["pending", "in_progress", "completed"]


class TodoItem(EidosFrozenStrictModel):
    content: StrictStr = Field(min_length=1, max_length=TODO_CONTENT_MAX_CHARS)
    status: TodoStatus

    @field_validator("content")
    @classmethod
    def normalize_content(cls, value: str) -> str:
        # Collapse line breaks and runs of spaces; the step stays one short line.
        normalized = " ".join(value.split())
        if not normalized or any(ord(char) < 32 or ord(char) == 127 for char in normalized):
            raise ValueError("todo_items_invalid")
        return normalized


class UpdateTodosInput(EidosFrozenStrictModel):
    # Order is the planned order, not an execution rule: any number of steps
    # may be in progress, and steps may finish or reopen in any order.
    items: list[TodoItem] = Field(min_length=1, max_length=TODO_MAX_ITEMS)


class TodoListData(EidosFrozenStrictModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = ("items", "completed", "total")
    items: list[TodoItem] | None = Field(default=None, min_length=1, max_length=TODO_MAX_ITEMS)
    completed: StrictInt | None = Field(default=None, ge=0, le=TODO_MAX_ITEMS)
    total: StrictInt | None = Field(default=None, ge=1, le=TODO_MAX_ITEMS)

    @classmethod
    def from_items(cls, items: list[TodoItem]) -> TodoListData:
        return cls(
            items=items,
            completed=sum(1 for item in items if item.status == "completed"),
            total=len(items),
        )


class TodoListSnapshot(EidosFrozenStrictModel):
    """The current list of one Run: its latest successful ``update_todos``."""

    run_id: StrictStr = Field(min_length=1, max_length=256)
    item_id: StrictStr = Field(min_length=1, max_length=256)
    items: list[TodoItem] = Field(min_length=1, max_length=TODO_MAX_ITEMS)
    completed: StrictInt = Field(ge=0, le=TODO_MAX_ITEMS)
    total: StrictInt = Field(ge=1, le=TODO_MAX_ITEMS)

    @property
    def unfinished(self) -> tuple[TodoItem, ...]:
        return tuple(item for item in self.items if item.status != "completed")

    def model_text(self) -> str:
        """Compact JSON lines for model context; no hashes or identifiers."""
        return json.dumps(
            [{"step": item.content, "status": item.status} for item in self.items],
            ensure_ascii=False,
            separators=(",", ":"),
        )


def todo_snapshot_from_result(
    *,
    run_id: str,
    item_id: str,
    provenance: object,
    result: object,
) -> TodoListSnapshot | None:
    """Parse a stored ToolResult; anything not from the built-in tool is ignored."""
    if isinstance(provenance, str):
        try:
            provenance = json.loads(provenance)
        except ValueError:
            return None
    if (
        not isinstance(provenance, dict)
        or provenance.get("kind") != "builtin"
        or provenance.get("sourceId") != TODO_TOOL_SOURCE_ID
    ):
        return None
    if isinstance(result, str):
        try:
            result = json.loads(result)
        except ValueError:
            return None
    if not isinstance(result, dict) or result.get("outcome") != "success":
        return None
    data = result.get("data")
    if not isinstance(data, dict):
        return None
    try:
        parsed = TodoListData.model_validate(data)
    except ValueError:
        return None
    if parsed.items is None:
        return None
    current = TodoListData.from_items(parsed.items)
    return TodoListSnapshot(
        run_id=run_id,
        item_id=item_id,
        items=parsed.items,
        completed=current.completed or 0,
        total=current.total or len(parsed.items),
    )
