from __future__ import annotations

import json
import threading
from pathlib import Path

import pytest
from pydantic import ValidationError

from eidos_runtime.context.builder import _todo_context
from eidos_runtime.context.compactor import todo_next_actions
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.collaboration import SpawnAgent
from eidos_runtime.domain.todos import TODO_TOOL_NAME, TodoListData, TodoListSnapshot, UpdateTodosInput
from eidos_runtime.model.instructions import InstructionResolver
from eidos_runtime.persistence.collaboration import CollaborationRepository
from eidos_runtime.persistence.todos import TodoRepository
from eidos_runtime.protocol.methods import SessionReadResponseDto
from eidos_runtime.runtime.run_resources import RunResources
from eidos_runtime.tools.contracts import GENERIC_PROJECTOR
from eidos_runtime.tools.todos import TODO_TOOL_ENV, todo_entry, todo_tool_enabled

PROVENANCE = {"kind": "builtin", "sourceId": "eidos.todos", "sourceVersion": "1", "contentHash": "a" * 64}


def _store(tmp_path: Path) -> tuple[SessionStore, str]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = SessionStore(tmp_path / "data")
    store.initialize()
    session = store.create_session(str(workspace))
    return store, str(session["id"])


def _execute(items: list[dict[str, object]]) -> dict[str, object]:
    return todo_entry().adapter.execute({"items": items}, threading.Event())


def _record(
    store: SessionStore,
    run_id: str,
    step: int,
    items: list[dict[str, object]],
    *,
    batch: int = 0,
    provenance: dict[str, object] | None = None,
    result: dict[str, object] | None = None,
) -> str:
    """Record an update_todos call through the normal tool-item path."""
    item = store.create_tool_item(
        run_id, step, batch, f"todo-{step}-{batch}", TODO_TOOL_NAME, json.dumps({"items": items}),
        provenance=PROVENANCE if provenance is None else provenance,
    )
    store.complete_tool_item(str(item["id"]), json.dumps(result if result is not None else _execute(items)))
    return str(item["id"])


def _steps(*statuses: str) -> list[dict[str, object]]:
    return [{"content": f"step {index + 1}", "status": status} for index, status in enumerate(statuses)]


def _started(store: SessionStore, run_id: str) -> None:
    with store.connection:
        store.connection.execute("UPDATE runs SET started_at=COALESCE(started_at, 1) WHERE id=?", (run_id,))


def test_tool_accepts_any_order_and_normalizes_text() -> None:
    result = _execute([
        {"content": "  Read the\n  current   filter ", "status": "completed"},
        {"content": "Add the parameter", "status": "in_progress"},
        {"content": "Update the menu", "status": "in_progress"},
        {"content": "Write tests", "status": "pending"},
        {"content": "Run tests", "status": "completed"},
    ])
    assert result["outcome"] == "success"
    assert result["summary"] == "Steps updated: 2/5 completed."
    data = result["data"]
    assert data["items"][0]["content"] == "Read the current filter"
    assert [item["status"] for item in data["items"]] == ["completed", "in_progress", "in_progress", "pending", "completed"]
    assert (data["completed"], data["total"]) == (2, 5)


@pytest.mark.parametrize("content", ["   ", "bad\x00step", "\x7f"])
def test_tool_rejects_blank_or_control_text(content: str) -> None:
    result = _execute([{"content": content, "status": "pending"}])
    assert result["outcome"] == "error"
    assert result["code"] == "todo_items_invalid"


def test_contract_bounds_the_list() -> None:
    spec = todo_entry().spec
    items_schema = spec.input_schema["properties"]["items"]
    assert items_schema["maxItems"] == 12
    with pytest.raises(ValidationError):
        UpdateTodosInput.model_validate({"items": _steps(*["pending"] * 13)})
    with pytest.raises(ValidationError):
        UpdateTodosInput.model_validate({"items": [{"content": "x" * 201, "status": "pending"}]})
    with pytest.raises(ValidationError):
        UpdateTodosInput.model_validate({"items": [{"content": "x", "status": "done"}]})
    assert spec.side_effect == "none"
    assert todo_entry().execution_policy.concurrency.mode == "parallel_safe"


def test_model_sees_only_the_summary_while_the_ui_keeps_the_list() -> None:
    entry = todo_entry()
    projection = GENERIC_PROJECTOR.project(entry, _execute(_steps("completed", "in_progress")))
    assert projection.model_result["summary"] == "Steps updated: 1/2 completed."
    assert projection.model_result["data"] == {}
    assert [item["status"] for item in projection.ui_result["data"]["items"]] == ["completed", "in_progress"]


@pytest.mark.parametrize(("value", "enabled"), [(None, True), ("on", True), ("1", True), ("off", False), ("0", False), (" OFF ", False), ("false", False)])
def test_environment_switch(value: str | None, enabled: bool) -> None:
    assert todo_tool_enabled({} if value is None else {TODO_TOOL_ENV: value}) is enabled


def test_latest_valid_call_wins_and_invalid_calls_are_skipped(tmp_path: Path) -> None:
    store, session_id = _store(tmp_path)
    try:
        run, _ = store.create_run(session_id, "work")
        run_id = str(run["id"])
        _record(store, run_id, 1, _steps("in_progress", "pending"))
        expected = _record(store, run_id, 1, _steps("completed", "in_progress"), batch=1)
        _record(store, run_id, 2, _steps("pending"), result={
            "outcome": "error", "code": "todo_items_invalid", "summary": "x", "data": {},
            "sideEffectsMayExist": False, "reconciliationRequired": False,
        })
        _record(store, run_id, 2, _steps("completed", "completed"), batch=1,
                provenance={**PROVENANCE, "kind": "mcp", "sourceId": "spoof"})
        latest = TodoRepository(store.database).latest_for_run(run_id)
        assert latest is not None
        assert latest.item_id == expected
        assert [item.status for item in latest.items] == ["completed", "in_progress"]
        assert (latest.completed, latest.total) == (1, 2)
    finally:
        store.close()


def test_session_list_follows_the_latest_started_run(tmp_path: Path) -> None:
    store, session_id = _store(tmp_path)
    try:
        first, _ = store.create_run(session_id, "first")
        _started(store, str(first["id"]))
        _record(store, str(first["id"]), 1, _steps("completed", "in_progress", "pending"))
        repository = TodoRepository(store.database)
        current = repository.current_for_session(session_id)
        assert current is not None and current.run_id == str(first["id"])

        second, _ = store.create_run(session_id, "second", queued=True)
        # A queued message has not started, so the tray still describes the first Run.
        current = repository.current_for_session(session_id)
        assert current is not None and current.run_id == str(first["id"])

        store.fail_run(str(first["id"]), "fixture")
        _started(store, str(second["id"]))
        assert repository.current_for_session(session_id) is None
        previous = repository.previous_unfinished(str(second["id"]))
        assert previous is not None and previous.run_id == str(first["id"])
        assert [item.content for item in previous.unfinished] == ["step 2", "step 3"]
    finally:
        store.close()


def test_previous_list_is_not_carried_when_everything_was_done(tmp_path: Path) -> None:
    store, session_id = _store(tmp_path)
    try:
        first, _ = store.create_run(session_id, "first")
        _started(store, str(first["id"]))
        _record(store, str(first["id"]), 1, _steps("completed", "completed"))
        store.fail_run(str(first["id"]), "fixture")
        second, _ = store.create_run(session_id, "second", queued=True)
        _started(store, str(second["id"]))
        assert TodoRepository(store.database).previous_unfinished(str(second["id"])) is None
    finally:
        store.close()


def test_a_run_that_succeeded_closes_its_list(tmp_path: Path) -> None:
    # The tray drops a succeeded Run's list even with unchecked steps; the next Run does not resume it.
    store, session_id = _store(tmp_path)
    try:
        first, _ = store.create_run(session_id, "first")
        _started(store, str(first["id"]))
        _record(store, str(first["id"]), 1, _steps("completed", "in_progress"))
        with store.connection:
            store.connection.execute("UPDATE runs SET status='succeeded' WHERE id=?", (first["id"],))
        second, _ = store.create_run(session_id, "second", queued=True)
        _started(store, str(second["id"]))
        assert TodoRepository(store.database).previous_unfinished(str(second["id"])) is None
    finally:
        store.close()


def test_fork_continues_from_the_last_inherited_run(tmp_path: Path) -> None:
    store, session_id = _store(tmp_path)
    try:
        source, _ = store.create_run(session_id, "source")
        source_id = str(source["id"])
        _started(store, source_id)
        store.fail_run(source_id, "fixture")
        workspace = tmp_path / "workspace"
        fork = store.create_session(str(workspace))
        fork_id = str(fork["id"])
        record = {"item": {"toolCall": {
            "toolName": TODO_TOOL_NAME, "status": "completed", "provenance": PROVENANCE,
            "resultJson": json.dumps(_execute(_steps("completed", "in_progress"))),
        }}}
        with store.connection:
            for sequence, (run_id, payload) in enumerate((
                (source_id, record), ("source-run-b", {"item": {"kind": "assistant_message"}}),
            ), start=1):
                store.connection.execute(
                    "INSERT INTO session_history_entries (session_id, sequence, item_id, run_id, record_json, byte_size, context_eligible) "
                    "VALUES (?, ?, ?, ?, ?, 1, 1)",
                    (fork_id, sequence, f"inherited-{sequence}", run_id, json.dumps(payload)),
                )
        run, _ = store.create_run(fork_id, "continue")
        _started(store, str(run["id"]))
        # Only the last inherited Run counts; its answer carried no list.
        assert TodoRepository(store.database).previous_unfinished(str(run["id"])) is None
        with store.connection:
            store.connection.execute(
                "UPDATE session_history_entries SET run_id=? WHERE session_id=? AND sequence=2", (source_id, fork_id),
            )
        previous = TodoRepository(store.database).previous_unfinished(str(run["id"]))
        assert previous is not None and [item.content for item in previous.unfinished] == ["step 2"]
        with store.connection:
            store.connection.execute("UPDATE runs SET status='succeeded' WHERE id=?", (source_id,))
        assert TodoRepository(store.database).previous_unfinished(str(run["id"])) is None
        assert session_id != fork_id
    finally:
        store.close()


def test_session_read_sends_the_current_list_with_the_newest_page_only(tmp_path: Path) -> None:
    store, session_id = _store(tmp_path)
    try:
        run, _ = store.create_run(session_id, "work")
        run_id = str(run["id"])
        _started(store, run_id)
        item_id = _record(store, run_id, 1, _steps("completed", "in_progress"))
        for step in range(2, 5):
            store.create_tool_item(run_id, step, 0, f"read-{step}", "read_file", "{}")
        snapshot = SessionReadResponseDto.model_validate(store.read_session_snapshot(session_id, item_limit=2))
        assert snapshot.current_todo_list is not None
        assert snapshot.current_todo_list.item_id == item_id
        assert snapshot.to_json_value()["currentTodoList"]["items"][1] == {"content": "step 2", "status": "in_progress"}
        assert snapshot.previous_item_id is not None
        older = SessionReadResponseDto.model_validate(
            store.read_session_snapshot(session_id, item_limit=2, before_item_id=snapshot.previous_item_id)
        )
        assert older.current_todo_list is None
        assert "currentTodoList" not in older.to_json_value()
    finally:
        store.close()


def test_policy_layer_follows_tool_availability() -> None:
    with_tool = InstructionResolver().resolve(todo_tool=True)
    without_tool = InstructionResolver().resolve()
    assert any(layer.id == "todo-policy" for layer in with_tool.layers)
    assert not any(layer.id == "todo-policy" for layer in without_tool.layers)
    policy = next(layer for layer in with_tool.layers if layer.id == "todo-policy").content
    assert "not a rule" in policy and "keep completed steps" in policy


def test_context_carries_unfinished_steps_until_the_run_writes_its_own(tmp_path: Path) -> None:
    store, session_id = _store(tmp_path)
    try:
        first, _ = store.create_run(session_id, "first")
        _started(store, str(first["id"]))
        _record(store, str(first["id"]), 1, _steps("completed", "in_progress"))
        store.fail_run(str(first["id"]), "fixture")
        second, _ = store.create_run(session_id, "second")
        second_id = str(second["id"])
        _started(store, second_id)
        repository = TodoRepository(store.database)

        previous = _todo_context(repository, second_id, set())
        assert previous is not None and previous["sectionId"] == "previous-todos"
        assert '"step":"step 2","status":"in_progress"' in previous["content"]

        own = _record(store, second_id, 1, _steps("in_progress", "pending"))
        assert _todo_context(repository, second_id, set()) is None
        current = _todo_context(repository, second_id, {own})
        assert current is not None and current["sectionId"] == "current-todos"
        assert "not verified" in current["content"]
    finally:
        store.close()


def test_compaction_takes_next_actions_from_the_step_list(tmp_path: Path) -> None:
    store, session_id = _store(tmp_path)
    try:
        run, _ = store.create_run(session_id, "Refactor the session filter")
        run_id = str(run["id"])
        _record(store, run_id, 1, [
            {"content": "Read the filter", "status": "completed"},
            {"content": "Add projectId", "status": "in_progress"},
            {"content": "Write tests", "status": "pending"},
            *[{"content": f"Later {index}", "status": "pending"} for index in range(4)],
        ])
        actions = todo_next_actions(TodoRepository(store.database).latest_for_run(run_id))
        assert len(actions) == 4
        assert actions[0].endswith("(in_progress): Add projectId")
        assert actions[1].endswith("(pending): Write tests")
        assert all("unverified" in action for action in actions)
        assert not any("Read the filter" in action for action in actions)
        assert todo_next_actions(None) == ()
        # A list with nothing left says so; the compactor does not fall back to guesses.
        _record(store, run_id, 2, _steps("completed", "completed"))
        done = TodoRepository(store.database).latest_for_run(run_id)
        assert done is not None and todo_next_actions(done) == ()
    finally:
        store.close()


def test_shared_protocol_fixture_matches_the_python_contract() -> None:
    fixture = json.loads((Path(__file__).resolve().parents[2] / "protocol/fixtures/todos-v1.json").read_text())
    for value in fixture["validSnapshots"]:
        assert TodoListSnapshot.model_validate(value).to_wire_dict() == value
    for value in fixture["invalidSnapshots"]:
        with pytest.raises(ValidationError):
            TodoListSnapshot.model_validate(value)
    for value in fixture["validData"]:
        TodoListData.model_validate(value)
    for value in fixture["invalidData"]:
        with pytest.raises(ValidationError):
            TodoListData.model_validate(value)


def _tool_names(store: SessionStore, run: dict[str, object]) -> set[str]:
    with RunResources(store, str(run["id"]), run["extensionSnapshot"]) as resources:
        assert resources.registry is not None
        return {entry.spec.name for entry in resources.registry.entries}


def test_only_top_level_execution_runs_get_the_tool(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store, session_id = _store(tmp_path)
    try:
        run, _ = store.create_run(session_id, "work")
        assert TODO_TOOL_NAME in _tool_names(store, run)

        plan, _ = store.create_run(session_id, "plan it", work_mode="plan", queued=True)
        assert TODO_TOOL_NAME not in _tool_names(store, store.read_run(str(plan["id"])))

        call = store.create_tool_item(str(run["id"]), 1, 0, "spawn", "spawn_agent", "{}")
        child = CollaborationRepository(store.database).spawn(
            str(run["id"]), str(call["id"]), SpawnAgent(task_name="worker", message="Fix the test", role="worker"),
        )
        assert TODO_TOOL_NAME not in _tool_names(store, store.read_run(child.run_id))

        channel, _ = store.create_run(session_id, "from dingtalk", queued=True)
        with store.connection:
            store.connection.execute(
                "INSERT INTO channel_run_origins(run_id, origin_json) VALUES(?, ?)",
                (channel["id"], json.dumps({"channel": "dingtalk", "messageId": "m", "senderId": "s", "conversationId": "c"})),
            )
        assert TODO_TOOL_NAME not in _tool_names(store, store.read_run(str(channel["id"])))

        monkeypatch.setenv(TODO_TOOL_ENV, "off")
        assert TODO_TOOL_NAME not in _tool_names(store, run)
    finally:
        store.close()
