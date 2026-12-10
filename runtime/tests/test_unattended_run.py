"""Unattended Runs (eidos exec): the model is told questions go unanswered, and a skip says how to go on."""
from __future__ import annotations

import json
import threading

import pytest

from eidos_cli.host import HostOptions, SessionHost
from eidos_runtime.db.repositories.runs import EMPTY_EXTENSION_SNAPSHOT
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.planning import UserInputResponse
from eidos_runtime.model.client import ModelResponse, ScriptedModel
from eidos_runtime.model.prompts import UNATTENDED_INSTRUCTIONS
from eidos_runtime.protocol.methods import RunStartRequestDto
from eidos_runtime.runtime.engine import RuntimeEngine
from eidos_runtime.tools.planning import SKIPPED_INPUT_SUMMARY, input_result


@pytest.fixture
def session(tmp_path):
    store = SessionStore(tmp_path / "data")
    store.initialize()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    session_id = store.create_session(str(workspace))["id"]
    yield store, session_id
    store.close()


def _instructions(store, session_id, snapshot):
    run, _item = store.create_run(session_id, "tidy the notes", extension_snapshot=snapshot)
    model = ScriptedModel([ModelResponse(text="done")])
    RuntimeEngine(store, model, lambda _message: None).run(run["id"], threading.Event())
    return run["id"], model.instructions_history[0]


def test_unattended_run_tells_the_model_questions_go_unanswered(session):
    store, session_id = session

    run_id, instructions = _instructions(store, session_id, {**EMPTY_EXTENSION_SNAPSHOT, "unattended": True})

    assert UNATTENDED_INSTRUCTIONS in instructions
    # The flag is Runtime state, never part of what the user said or of Desktop's view.
    assert "unattended" not in (store.read_run(run_id).get("extensionSnapshot") or {})
    user_items = [item for item in store.read_session_snapshot(session_id)["items"] if item.get("type") == "user"]
    assert all("Unattended" not in json.dumps(item, ensure_ascii=False) for item in user_items)


def test_attended_run_has_no_unattended_guidance(session):
    store, session_id = session

    _run_id, instructions = _instructions(store, session_id, EMPTY_EXTENSION_SNAPSHOT)

    assert "# Unattended Run" not in instructions


def test_run_start_accepts_the_unattended_flag():
    base = {"sessionId": "8f14e45f-ceea-467f-a0e6-1b2c3d4e5f60", "userInput": "hi", "modelId": "deepseek-flash"}
    assert RunStartRequestDto.model_validate(base).unattended is False
    assert RunStartRequestDto.model_validate({**base, "unattended": True}).unattended is True


def test_skipped_question_tells_the_model_how_to_continue():
    skipped = input_result("request_user_input", UserInputResponse(status="skipped"))
    answered = input_result("request_user_input", UserInputResponse(status="answered", answers=[]))

    assert skipped["summary"] == SKIPPED_INPUT_SUMMARY
    assert skipped["data"]["response"]["status"] == "skipped"
    assert answered["summary"] == "The user responded."


@pytest.mark.parametrize("unattended", [True, False])
def test_cli_sends_the_flag_only_for_unattended_hosts(tmp_path, unattended):
    host = SessionHost(HostOptions(workspace=tmp_path, unattended=unattended))
    sent: list[dict[str, object]] = []

    def request(method, params):
        sent.append(params)
        return {"id": f"run-{len(sent)}", "status": "running"}

    host.request = request  # type: ignore[method-assign]
    host.start_run("go")
    host.steer("more")

    assert all(("unattended" in params) is unattended for params in sent[:2])
