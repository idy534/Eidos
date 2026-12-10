"""run/start allowedTools: the Run offers and dispatches only the tools it was admitted with."""
from __future__ import annotations

import json
import threading

import pytest
from pydantic import ValidationError

from eidos_runtime.application.agent_catalog import AgentCatalog
from eidos_runtime.application.collaboration import CollaborationApplication
from eidos_runtime.context import builder
from eidos_runtime.db.repositories.runs import EMPTY_EXTENSION_SNAPSHOT, RunRepository
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.tool_allowlist import allowed_tool_patterns, tool_allowed, validate_tool_patterns
from eidos_runtime.model.client import ModelResponse, ModelToolCall, ScriptedModel
from eidos_runtime.model.config import ModelConfigStore
from eidos_runtime.protocol.methods import RunStartRequestDto
from eidos_runtime.runtime.engine import RuntimeEngine


@pytest.fixture
def session(tmp_path):
    store = SessionStore(tmp_path / "data")
    store.initialize()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "README.md").write_text("hello\n", encoding="utf-8")
    session_id = store.create_session(str(workspace))["id"]
    yield store, session_id
    store.close()


def _run(store, session_id, model, allowed):
    snapshot = {**EMPTY_EXTENSION_SNAPSHOT, **({"allowedTools": allowed} if allowed is not None else {})}
    run, _item = store.create_run(session_id, "read the readme", extension_snapshot=snapshot)
    RuntimeEngine(store, model, lambda _message: None).run(run["id"], threading.Event())
    return store.read_run(run["id"])


def test_model_sees_only_allowed_tools(session):
    store, session_id = session
    model = ScriptedModel([
        ModelResponse(tool_calls=(ModelToolCall("read-1", "read_file", {"path": "README.md"}),)),
        ModelResponse(text="done"),
    ])

    run = _run(store, session_id, model, ["read_file", "request_user_input"])

    assert run["status"] == "succeeded"
    for offered in model.tool_definitions_history:
        assert {tool.name for tool in offered} <= {"read_file", "request_user_input"}
    assert "read_file" in {tool.name for tool in model.tool_definitions_history[0]}


def test_tool_outside_the_allowlist_is_never_dispatched(session):
    store, session_id = session
    model = ScriptedModel([
        ModelResponse(tool_calls=(ModelToolCall("read-1", "read_file", {"path": "README.md"}),)),
        ModelResponse(text="done"),
    ])

    run = _run(store, session_id, model, ["list_files"])

    assert run["status"] in {"succeeded", "failed"}
    items = store.read_session_snapshot(session_id)["items"]
    completed = [item for item in items if (item.get("toolCall") or {}).get("toolName") == "read_file"
                 and item["toolCall"]["status"] == "completed"]
    assert completed == []
    assert all("read_file" not in {tool.name for tool in offered} for offered in model.tool_definitions_history)


def test_without_an_allowlist_every_tool_stays(session):
    store, session_id = session
    model = ScriptedModel([ModelResponse(text="done")])

    _run(store, session_id, model, None)

    offered = {tool.name for tool in model.tool_definitions_history[0]}
    assert {"read_file", "list_files", "run_shell"} <= offered


def test_skills_are_not_advertised_without_skill_read(session):
    store, session_id = session
    model = ScriptedModel([ModelResponse(text="done")])

    _run(store, session_id, model, ["read_file", "request_user_input"])

    instructions = model.instructions_history[0]
    assert "# Skills" not in instructions
    assert "skill_read" not in instructions
    assert "Available Skills" not in instructions


def test_skills_stay_when_skill_read_is_allowed(session):
    store, session_id = session
    model = ScriptedModel([ModelResponse(text="done")])

    _run(store, session_id, model, ["read_file", "skill_read"])

    assert "Available Skills" in model.instructions_history[0]


def test_without_an_allowlist_skills_stay(session):
    store, session_id = session
    model = ScriptedModel([ModelResponse(text="done")])

    _run(store, session_id, model, None)

    assert "Available Skills" in model.instructions_history[0]


@pytest.mark.parametrize(("allowed", "advertised"), [(["read_file"], False), (["read_file", "spawn_agent"], True)])
def test_agent_types_are_advertised_only_with_spawn_agent(session, allowed, advertised):
    store, session_id = session
    root = store.data_directory / "agents"
    root.mkdir()
    (root / "luna-work.toml").write_text(
        'schema_version = 1\nname = "luna-work"\ndescription = "check"\nbase_role = "worker"\ninstructions = "x"\n',
        encoding="utf-8",
    )
    models = ModelConfigStore(store.data_directory)
    models.initialize()
    snapshot = {**EMPTY_EXTENSION_SNAPSHOT, "allowedTools": allowed}
    run, _item = RunRepository(store.database).create_run(
        session_id, "delegate", extension_snapshot=snapshot,
        agent_catalog=AgentCatalog(store.data_directory, models).scan()[0],
    )
    model = ScriptedModel([ModelResponse(text="done")])
    app = CollaborationApplication(store, lambda: None, lambda _run: None, lambda: None)

    RuntimeEngine(store, model, lambda _message: None, collaboration=app).run(run["id"], threading.Event())

    assert ("# Subagents" in model.instructions_history[0]) is advertised


def test_allowlist_is_kept_in_the_run_snapshot(session):
    store, session_id = session
    snapshot = {**EMPTY_EXTENSION_SNAPSHOT, "allowedTools": ["mcp__docs__*"]}
    run, _item = store.create_run(session_id, "x", extension_snapshot=snapshot)

    stored = store.database.connection().execute(
        "SELECT extension_snapshot_json FROM runs WHERE id=?", (run["id"],)).fetchone()[0]

    assert json.loads(stored)["allowedTools"] == ["mcp__docs__*"]
    # Desktop never sees the internal field.
    assert "allowedTools" not in (store.read_run(run["id"]).get("extensionSnapshot") or {})


def test_patterns_match_exact_names_and_prefixes():
    patterns = ("read_file", "mcp__claw__*")
    assert tool_allowed("read_file", patterns)
    assert tool_allowed("mcp__claw__gmail_list", patterns)
    assert not tool_allowed("read_file_range", patterns)
    assert not tool_allowed("mcp__other__x", patterns)


@pytest.mark.parametrize("value", [[], ["*"], ["has space"], ["a*b"], ["x" * 200], [f"t{i}" for i in range(129)]])
def test_invalid_patterns_are_rejected(value):
    with pytest.raises(ValueError):
        validate_tool_patterns(value)


def test_run_start_validates_allowed_tools():
    base = {"sessionId": "8f14e45f-ceea-467f-a0e6-1b2c3d4e5f60", "userInput": "hi", "modelId": "deepseek-flash"}
    assert RunStartRequestDto.model_validate({**base, "allowedTools": ["read_file", "read_file"]}).allowed_tools == [
        "read_file"]
    with pytest.raises(ValidationError):
        RunStartRequestDto.model_validate({**base, "allowedTools": ["bad pattern"]})
    assert RunStartRequestDto.model_validate(base).allowed_tools is None


def test_plan_mode_needs_write_plan_in_the_allowlist():
    base = {"sessionId": "8f14e45f-ceea-467f-a0e6-1b2c3d4e5f60", "userInput": "hi", "modelId": "deepseek-flash",
            "workMode": "plan"}
    with pytest.raises(ValidationError, match="write_plan"):
        RunStartRequestDto.model_validate({**base, "allowedTools": ["read_file"]})
    assert RunStartRequestDto.model_validate({**base, "allowedTools": ["read_file", "write_plan"]}).work_mode == "plan"
    assert RunStartRequestDto.model_validate(base).allowed_tools is None


def test_damaged_allowlist_fails_closed():
    assert allowed_tool_patterns({"allowedTools": "read_file"}) == ()
    assert allowed_tool_patterns({"allowedTools": ["bad pattern"]}) == ()
    assert allowed_tool_patterns({}) is None


def test_fake_date_replaces_the_context_date(monkeypatch):
    monkeypatch.setenv("EIDOS_FAKE_DATE", "2026-03-26")
    assert builder._scenario_date() == "2026-03-26"
    monkeypatch.setenv("EIDOS_FAKE_DATE", "not-a-date")
    assert builder._scenario_date() is None
    monkeypatch.delenv("EIDOS_FAKE_DATE")
    assert builder._scenario_date() is None
