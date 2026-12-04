from __future__ import annotations

import json

import pytest
from pydantic_ai.messages import ModelRequest, ToolReturnPart, UserPromptPart

from eidos_runtime.context.builder import ContextBuilder
from eidos_runtime.context.facts import ContextItemFact
from eidos_runtime.context.progress_reminder import (
    SECTION_ID, SILENT_TOOL_CALL_LIMIT, progress_reminder_anchors,
)
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.model.pydantic_ai_client import encode_context
from eidos_runtime.persistence.collaboration import CollaborationRepository


def _call(run: str, step: int, order: int = 0) -> ContextItemFact:
    return ContextItemFact(item_id=f"{run}-{step}-{order}", run_id=run, kind="tool_call", status="completed",
                           model_step_index=step, provider_call_id=f"call-{step}-{order}")


def _text(run: str, step: int, content: str = "Checking the tests.") -> ContextItemFact:
    return ContextItemFact(item_id=f"{run}-{step}-text", run_id=run, kind="assistant_message", status="completed",
                           model_step_index=step, content=content)


def _user(run: str, ordinal: int) -> ContextItemFact:
    return ContextItemFact(item_id=f"{run}-user-{ordinal}", run_id=run, kind="user_message", status="completed",
                           content="Also check the docs.")


def _silent_steps(run: str, first: int, count: int) -> list[ContextItemFact]:
    return [_call(run, step) for step in range(first, first + count)]


def test_reminder_follows_the_step_that_completes_a_silent_stretch():
    items = _silent_steps("r", 1, SILENT_TOOL_CALL_LIMIT + 5)

    assert progress_reminder_anchors(items) == {f"r-{SILENT_TOOL_CALL_LIMIT}-0"}
    assert progress_reminder_anchors(items[:SILENT_TOOL_CALL_LIMIT - 1]) == frozenset()


def test_reminder_waits_for_the_end_of_a_parallel_batch():
    # The limit is reached by the first call of a three-call Step.
    items = [*_silent_steps("r", 1, SILENT_TOOL_CALL_LIMIT - 1), *(_call("r", 50, order) for order in range(3)), _call("r", 51)]

    assert progress_reminder_anchors(items) == {"r-50-2"}


def test_one_reminder_per_stretch_and_text_starts_a_new_one():
    first = _silent_steps("r", 1, SILENT_TOOL_CALL_LIMIT * 2 + 5)
    second = _silent_steps("r", 100, SILENT_TOOL_CALL_LIMIT)

    anchors = progress_reminder_anchors([*first, _text("r", 99), *second])

    assert anchors == {f"r-{SILENT_TOOL_CALL_LIMIT}-0", f"r-{100 + SILENT_TOOL_CALL_LIMIT - 1}-0"}


@pytest.mark.parametrize("separator", ["text", "user", "run"])
def test_visible_text_user_messages_and_new_runs_reset_the_count(separator):
    half = SILENT_TOOL_CALL_LIMIT - 1
    other_run = "s" if separator == "run" else "r"
    middle = {"text": [_text("r", 50)], "user": [_user("r", 1)], "run": []}[separator]

    items = [*_silent_steps("r", 1, half), *middle, *_silent_steps(other_run, 60, half)]

    assert progress_reminder_anchors(items) == frozenset()


def test_blank_text_does_not_reset_the_count():
    items = [*_silent_steps("r", 1, 10), _text("r", 11, " \n"), *_silent_steps("r", 12, SILENT_TOOL_CALL_LIMIT - 10)]

    assert progress_reminder_anchors(items) == {f"r-{11 + SILENT_TOOL_CALL_LIMIT - 10}-0"}


@pytest.fixture
def store(tmp_path):
    value = SessionStore(tmp_path / "data")
    value.initialize()
    yield value
    value.close()


_RESULT = {
    "schemaVersion": 1, "toolContractVersion": 1, "toolName": "probe", "outcome": "success", "code": "ok",
    "summary": "Done", "data": {}, "sideEffectsMayExist": False, "reconciliationRequired": False,
}


def _tool_step(store: SessionStore, run_id: str, step: int, calls: int = 1) -> None:
    for order in range(calls):
        item = store.create_tool_item(run_id, step, order, f"call-{step}-{order}", "probe", json.dumps({"step": step, "order": order}))
        store.complete_tool_item(item["id"], json.dumps(_RESULT), model_result_json=json.dumps(_RESULT))


def _run(store: SessionStore, tmp_path) -> str:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    session = store.create_session(str(workspace))
    run, _ = store.create_run(session["id"], "Run the full test suite")
    return str(run["id"])


def _reminder_indexes(context) -> list[int]:
    return [index for index, item in enumerate(context) if item.get("sectionId") == SECTION_ID]


def test_built_context_places_the_reminder_after_the_batch_and_keeps_it_in_place(store, tmp_path):
    run_id = _run(store, tmp_path)
    for step in range(1, SILENT_TOOL_CALL_LIMIT):
        _tool_step(store, run_id, step)
    _tool_step(store, run_id, SILENT_TOOL_CALL_LIMIT, calls=3)

    first = ContextBuilder(store).build(run_id).model_context
    [index] = _reminder_indexes(first)
    assert first[index - 1] == {**first[index - 1], "type": "tool_result", "callId": f"call-{SILENT_TOOL_CALL_LIMIT}-2"}
    assert "last 20 tool calls" in str(first[index]["content"])

    _tool_step(store, run_id, SILENT_TOOL_CALL_LIMIT + 1)
    later = ContextBuilder(store).build(run_id).model_context
    assert _reminder_indexes(later) == [index]
    # Later requests repeat the reminder in place, so the cached prefix holds.
    assert later[:index + 1] == first[:index + 1]
    assert later[index + 1]["type"] == "tool_call"

    messages = encode_context(later)
    position = next(
        number for number, message in enumerate(messages)
        if isinstance(message, ModelRequest) and any(
            isinstance(part, UserPromptPart) and "last 20 tool calls" in str(part.content) for part in message.parts
        )
    )
    batch = messages[position - 1]
    assert isinstance(batch, ModelRequest)
    assert [part.tool_call_id for part in batch.parts if isinstance(part, ToolReturnPart)] == [
        f"call-{SILENT_TOOL_CALL_LIMIT}-{order}" for order in range(3)
    ]
    assert "<system-reminder>" in str(messages[position].parts[0].content)


def test_visible_text_inside_the_run_prevents_the_reminder(store, tmp_path):
    run_id = _run(store, tmp_path)
    for step in range(1, SILENT_TOOL_CALL_LIMIT + 5):
        if step == 10:
            item = store.create_assistant_item(run_id, step)
            store.append_item_content(item["id"], "The runtime layer failed early; checking why.")
            store.complete_assistant_item_committed(item["id"])
        _tool_step(store, run_id, step)

    assert _reminder_indexes(ContextBuilder(store).build(run_id).model_context) == []


def test_child_agent_runs_get_no_reminder(store, tmp_path, monkeypatch):
    run_id = _run(store, tmp_path)
    for step in range(1, SILENT_TOOL_CALL_LIMIT + 1):
        _tool_step(store, run_id, step)
    monkeypatch.setattr(CollaborationRepository, "child_for_run", lambda self, value: True)

    assert _reminder_indexes(ContextBuilder(store).build(run_id).model_context) == []
