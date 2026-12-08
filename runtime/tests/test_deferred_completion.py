from __future__ import annotations

import threading
from pathlib import Path

import pytest

from eidos_runtime.application.collaboration import CollaborationApplication
from eidos_runtime.context.deferred_completion import (
    SECTION_ID,
    deferred_completion_section,
    has_deferred_reply,
)
from eidos_runtime.context.facts import ContextItemFact
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.model.client import ModelResponse, ModelToolCall, ScriptedModel
from eidos_runtime.model.response_phase import AssistantMessagePhase
from eidos_runtime.runtime.engine import RuntimeEngine

FINAL = AssistantMessagePhase.FINAL_ANSWER
SPAWN = ModelResponse(tool_calls=(ModelToolCall("spawn", "spawn_agent", {
    "taskName": "inspect", "message": "Inspect evidence", "role": "explorer"}),))
EARLY_ANSWER = ModelResponse(text="Full answer before the child result.", phase=FINAL, phase_source="provider")


def _fact(item_id: str, kind: str = "assistant_message", *, run_id: str = "run", step: int | None = 1,
          status: str = "completed", content: str = "The answer.", call_id: str | None = None,
          phase: AssistantMessagePhase | None = None) -> ContextItemFact:
    return ContextItemFact(item_id=item_id, run_id=run_id, kind=kind, status=status, content=content,
                           phase=phase, model_step_index=step, provider_call_id=call_id)


@pytest.mark.parametrize(("items", "expected"), [
    ((_fact("answer"),), True),
    ((_fact("answer", phase=FINAL),), True),
    # Text that came with tool calls is commentary for those calls.
    ((_fact("note"), _fact("call", "tool_call", call_id="call-1")), False),
    ((_fact("note", phase=AssistantMessagePhase.COMMENTARY),), False),
    ((_fact("answer", run_id="earlier-run"),), False),
    # The machine pause placeholder has no model Step.
    ((_fact("paused", step=None),), False),
    ((_fact("draft", status="failed"),), False),
    ((_fact("blank", content="  "),), False),
])
def test_only_a_finished_reply_without_tool_calls_in_this_run_counts(
    items: tuple[ContextItemFact, ...], expected: bool,
) -> None:
    assert has_deferred_reply(items, "run") is expected


def test_section_names_the_running_work_or_asks_for_a_complete_answer() -> None:
    children = str(deferred_completion_section(children=True, background=False)["content"])
    assert "required child agents" in children and "wait_agents" in children
    assert "Do not restate your earlier answer" in children

    background = str(deferred_completion_section(children=False, background=True)["content"])
    assert "background commands" in background and "wait_agents" not in background

    done = str(deferred_completion_section(children=False, background=False)["content"])
    assert "complete and self-contained" in done and "addendum" in done
    assert "still running" not in done


def _start(tmp_path: Path, responses: list[ModelResponse]) -> tuple[SessionStore, str, ScriptedModel, CollaborationApplication]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = SessionStore(tmp_path / "data")
    store.initialize()
    session = store.create_session(str(workspace))
    run, _ = store.create_run(str(session["id"]), "Investigate and report")
    model = ScriptedModel(responses)
    app = CollaborationApplication(store, lambda: None, lambda _run_id: None, lambda: None)
    RuntimeEngine(store, model, lambda _event: None, collaboration=app).run(str(run["id"]), threading.Event())
    return store, str(run["id"]), model, app


def _resume(store: SessionStore, run_id: str, model: ScriptedModel, app: CollaborationApplication) -> None:
    app.repository.wake()
    assert store.claim_next_run_committed().value["id"] == run_id
    # A new engine stands for the new Worker: nothing survives in memory.
    RuntimeEngine(store, model, lambda _event: None, collaboration=app).run(run_id, threading.Event())


def _history(context: tuple[dict[str, object], ...]) -> list[dict[str, object]]:
    return [item for item in context if item.get("type") in {"user", "assistant", "tool_call", "tool_result"}]


def _section(context: tuple[dict[str, object], ...]) -> dict[str, object] | None:
    return next((item for item in context if item.get("sectionId") == SECTION_ID), None)


def test_early_answer_is_not_rewritten_and_the_resumed_step_asks_for_the_complete_answer(tmp_path: Path) -> None:
    store, run_id, model, app = _start(tmp_path, [
        SPAWN, EARLY_ANSWER,
        ModelResponse(text="Complete answer with the child result.", phase=FINAL, phase_source="provider"),
    ])
    try:
        # The early answer is kept and the Run waits for its required child.
        assert store.read_run(run_id)["status"] == "waiting_agents"
        assert app.repository.wait_record(run_id).item_id is None
        assert _section(model.contexts[1]) is None
        # Its persisted deadline has passed, yet the model is not woken.
        store.connection.execute("UPDATE agent_waits SET deadline_at=0 WHERE run_id=?", (run_id,))
        store.connection.commit()
        app.repository.wake()
        assert store.read_run(run_id)["status"] == "waiting_agents"

        child = app.repository.state(run_id).agents[0]
        assert store.claim_next_run_committed().value["id"] == child.run_id
        store.fail_run(child.run_id, "child_done")
        _resume(store, run_id, model, app)

        resumed = model.contexts[2]
        before = _history(model.contexts[1])
        after = _history(resumed)
        # History keeps its prefix and the answer keeps its native phase.
        assert after[:len(before)] == before
        early = [item for item in after if item.get("content") == "Full answer before the child result."]
        assert len(early) == 1 and early[0]["phase"] == "final_answer"
        section = _section(resumed)
        assert section is not None and resumed.index(section) > resumed.index(early[0])
        assert "No required work is pending" in str(section["content"])
        assert store.read_run(run_id)["status"] == "succeeded"
    finally:
        store.close()


def test_woken_by_a_child_message_while_required_work_runs(tmp_path: Path) -> None:
    store, run_id, model, app = _start(tmp_path, [
        SPAWN, EARLY_ANSWER, ModelResponse(text="Waiting for the child."),
    ])
    try:
        child = app.repository.state(run_id).agents[0]
        assert store.claim_next_run_committed().value["id"] == child.run_id
        app.repository.send(child.run_id, "child-question", "parent", "Which directory?")
        _resume(store, run_id, model, app)

        section = _section(model.contexts[2])
        assert section is not None
        assert "Required work is still running (required child agents)" in str(section["content"])
        assert "Do not restate your earlier answer" in str(section["content"])
        # The reply does not end the Run; it waits again without a ToolCall.
        assert store.read_run(run_id)["status"] == "waiting_agents"
        assert app.repository.wait_record(run_id).item_id is None
    finally:
        store.close()
