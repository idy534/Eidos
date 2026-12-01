from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import hashlib
import json
import os
import threading

from pydantic import ValidationError

from eidos_runtime.domain.todos import (
    TODO_TOOL_NAME,
    TODO_TOOL_SOURCE_ID,
    TodoListData,
    UpdateTodosInput,
)
from eidos_runtime.tools.contracts import result_model
from eidos_runtime.tools.registry import ToolProvenance, ToolRegistryEntry, ToolSpec
from eidos_runtime.tools.workspace import canonical_tool_result

TODO_TOOL_ENV = "EIDOS_TODO_TOOL"
_DISABLED_VALUES = frozenset({"0", "off", "false", "no"})

TODO_TOOL_DESCRIPTION = (
    "Maintain the step list for the current task. Send the complete list each time; it replaces "
    "the previous one. Mark a step completed only after it is done. "
    "The user sees the list, so do not repeat it in your reply."
)


def todo_tool_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """The step list is on by default; EIDOS_TODO_TOOL=off removes it for new Runs."""
    value = (os.environ if environ is None else environ).get(TODO_TOOL_ENV, "")
    return value.strip().lower() not in _DISABLED_VALUES


@dataclass(frozen=True)
class TodoAdapter:
    def execute(self, arguments: dict[str, object], cancel: threading.Event) -> dict[str, object]:
        try:
            request = UpdateTodosInput.model_validate(arguments)
        except ValidationError:
            return canonical_tool_result(TODO_TOOL_NAME, {
                "outcome": "error", "code": "todo_items_invalid",
                "summary": "Steps were not updated. Send 1-12 steps; each needs visible text "
                           "without control characters and a status of pending, in_progress or completed.",
                "data": {}, "sideEffectsMayExist": False, "reconciliationRequired": False,
            }, data_model=TodoListData)
        data = TodoListData.from_items(request.items)
        return canonical_tool_result(TODO_TOOL_NAME, {
            "outcome": "success", "code": "ok",
            "summary": f"Steps updated: {data.completed}/{data.total} completed.",
            "data": data.to_wire_dict(exclude_none=True),
            "sideEffectsMayExist": False, "reconciliationRequired": False,
        }, data_model=TodoListData)


def todo_entry() -> ToolRegistryEntry:
    input_schema = UpdateTodosInput.model_json_schema(by_alias=True)
    result_schema = result_model(TodoListData).model_json_schema(by_alias=True)
    encoded = json.dumps(
        (TODO_TOOL_DESCRIPTION, input_schema, result_schema), ensure_ascii=False, sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return ToolRegistryEntry(
        spec=ToolSpec.model_validate({
            "name": TODO_TOOL_NAME,
            "description": TODO_TOOL_DESCRIPTION,
            # The list exists only as the committed ToolResult of this call.
            "sideEffect": "none", "approvalRequired": False,
            "timeoutSeconds": 5, "batchPolicy": "parallel", "visibility": "direct",
            "inputSchema": input_schema, "resultSchema": result_schema,
            "modelProjectionPolicy": "generic", "contractVersion": 1,
        }),
        provenance=ToolProvenance.model_validate({
            "kind": "builtin", "sourceId": TODO_TOOL_SOURCE_ID, "sourceVersion": "1",
            "contentHash": hashlib.sha256(encoded).hexdigest(),
        }),
        adapter=TodoAdapter(),
        input_model=UpdateTodosInput, result_data_model=TodoListData,
    )
