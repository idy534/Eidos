from __future__ import annotations

import json
import os
from pathlib import Path
import shlex
import sqlite3
import threading
import time

import pytest

from eidos_runtime.context.background_tasks import BACKGROUND_SECTION_BYTES, build_background_section
from eidos_runtime.db.background_tasks_migration import migrate_background_tasks
from eidos_runtime.db.database import DATABASE_NAME
from eidos_runtime.db.errors import RunCompletionDeferred
from eidos_runtime.db.recovery import recover_runtime_facts
from eidos_runtime.db.schema import SCHEMA_VERSION, V59_SCHEMA_SQL
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.background_tasks import BackgroundNotice
from eidos_runtime.model.client import ModelResponse, ModelToolCall, ScriptedModel
from eidos_runtime.persistence.background_tasks import BackgroundTaskRepository
from eidos_runtime.protocol.background_tasks import BackgroundTaskList, BackgroundTaskStopRequest
from eidos_runtime.runtime.background_tasks import background_origin
from eidos_runtime.runtime.contracts import RuntimeCancelled
from eidos_runtime.runtime.engine import RuntimeEngine


pytestmark = pytest.mark.integration
FIXTURE = Path(__file__).resolve().parents[2] / "protocol/fixtures/background-tasks-v1.json"


@pytest.fixture
def harness(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = SessionStore(tmp_path / "data")
    store.initialize()
    session = store.create_session(str(workspace))
    try:
        yield store, session, workspace
    finally:
        store.close()


def _run(store, session, text="build"):
    run, _ = store.create_run(session["id"], text, approval_mode="full_access")
    return run


def _shell(call_id: str, command: str, **arguments: object) -> ModelResponse:
    return ModelResponse(tool_calls=(ModelToolCall(call_id, "run_shell", {"command": command, **arguments}),))


def _gated(gate: Path, command: str) -> str:
    """A command that waits for the test to release it, bounded so a failure cannot hang."""
    return f"for i in $(seq 600); do [ -e {shlex.quote(str(gate))} ] && break; sleep 0.05; done; {command}"


class _ReleasingModel(ScriptedModel):
    """Releases the gated command once the second request is already assembled.

    A slow host may spend longer between two Steps than a command sleeps, so a
    fixed duration cannot keep it running until that request.
    """

    def __init__(self, gate: Path, responses: list[ModelResponse]) -> None:
        super().__init__(responses)
        self.gate = gate

    def complete(self, context, *args, **kwargs):
        if len(self.contexts) == 1:
            self.gate.touch()
        return super().complete(context, *args, **kwargs)


def _section(context) -> dict[str, object] | None:
    for item in context:
        if item.get("sectionId") == "background-tasks":
            return json.loads(str(item["content"]).split("\n", 1)[1])
    return None


def _task_row(store, provider_call_id: str) -> sqlite3.Row:
    return store.connection.execute(
        "SELECT b.* FROM background_tasks b JOIN tool_calls t ON t.id=b.tool_call_id WHERE t.provider_call_id=?",
        (provider_call_id,),
    ).fetchone()


def _result(store, provider_call_id: str) -> dict[str, object]:
    row = store.connection.execute("SELECT result_json FROM tool_calls WHERE provider_call_id=?", (provider_call_id,)).fetchone()
    return json.loads(row[0])


def test_fixture_matches_python_contract():
    fixture = json.loads(FIXTURE.read_text())
    assert BackgroundTaskList.model_validate(fixture["list"]).to_wire_dict() == fixture["list"]
    BackgroundTaskStopRequest.model_validate(fixture["stopRequest"])
    for invalid in fixture["invalidLists"]:
        with pytest.raises(ValueError):
            BackgroundTaskList.model_validate(invalid)
    from eidos_runtime.protocol.background_tasks import BackgroundTaskListRequest
    BackgroundTaskListRequest.model_validate(fixture["listRequest"])
    for invalid in fixture["invalidListRequests"]:
        with pytest.raises(ValueError):
            BackgroundTaskListRequest.model_validate(invalid)
    from eidos_runtime.protocol.schemas import RunDto
    assert RunDto.model_validate(fixture["waitingRun"]).waiting_for == "background_tasks"
    from eidos_runtime.protocol.background_tasks import BackgroundTaskPromoteRequest, BackgroundTaskPromoteResult
    BackgroundTaskPromoteRequest.model_validate(fixture["promoteRequest"])
    assert BackgroundTaskPromoteResult.model_validate(fixture["promoteResult"]).to_wire_dict() == fixture["promoteResult"]
    for invalid in fixture["invalidPromoteResults"]:
        with pytest.raises(ValueError):
            BackgroundTaskPromoteResult.model_validate(invalid)


def test_v59_upgrade_adds_background_tasks_and_failure_rolls_back(tmp_path):
    directory = tmp_path / "data"
    directory.mkdir(mode=0o700)
    database = directory / DATABASE_NAME
    with sqlite3.connect(database) as connection:
        connection.executescript(V59_SCHEMA_SQL + "\nPRAGMA user_version=59;")
    database.chmod(0o600)
    storage = SessionStore(directory)
    storage.initialize()
    try:
        assert storage.health_state == "ready"
        assert storage.connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION == 63
        assert storage.connection.execute("SELECT COUNT(*) FROM background_tasks").fetchone()[0] == 0
        assert "waiting_for" in {row[1] for row in storage.connection.execute("PRAGMA table_info(runs)")}
    finally:
        storage.close()
    with sqlite3.connect(":memory:") as connection:
        connection.executescript(V59_SCHEMA_SQL + "\nPRAGMA user_version=59;")
        connection.execute("CREATE TABLE background_tasks (tool_call_id TEXT PRIMARY KEY)")
        connection.commit()
        with pytest.raises(sqlite3.Error):
            migrate_background_tasks(connection)
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 59
        assert "waiting_for" not in {row[1] for row in connection.execute("PRAGMA table_info(runs)")}


@pytest.mark.parametrize(("data", "explicit", "expected"), [
    ({"executionStatus": "running", "transport": "pipe"}, False, "auto"),
    ({"executionStatus": "running", "transport": "pty"}, False, None),
    ({"executionStatus": "running", "transport": "pty"}, True, "explicit"),
    ({"executionStatus": "running", "transport": "pipe", "backgroundProcesses": True}, False, None),
    ({"executionStatus": "exited", "transport": "pipe"}, True, None),
])
def test_only_running_commands_enter_the_background(data, explicit, expected):
    assert background_origin({"data": data}, explicit=explicit) == expected


def test_run_waits_for_a_background_command_and_resumes_with_its_result(harness):
    store, session, workspace = harness
    run = _run(store, session)
    gate = workspace / "release"
    model = _ReleasingModel(gate, [
        _shell("build", _gated(gate, "sleep 1; echo built"), yieldTimeMs=250),
        ModelResponse(text="Building in the background."),
        ModelResponse(text="Build finished."),
    ])
    started = time.monotonic()
    RuntimeEngine(store, model, lambda _: None).run(run["id"], threading.Event())
    assert time.monotonic() - started >= 0.9
    assert store.read_run(run["id"])["status"] == "succeeded"
    assert store.read_run(run["id"]).get("waitingFor") is None
    # The running result told the model not to poll; the woken request carries the result.
    first = _result(store, "build")
    assert first["data"]["background"] == "auto"
    assert "do not poll" in model.contexts[1][-1].get("result", "") or "do not poll" in json.dumps(model.contexts[1], ensure_ascii=False)
    section = _section(model.contexts[2])
    assert section is not None
    [finished] = section["finished"]
    assert finished["status"] == "succeeded" and finished["exitCode"] == 0
    assert "built" in finished["result"]["data"]["stdout"]
    row = _task_row(store, "build")
    assert row["origin"] == "auto" and row["observed_via"] == "notice"
    assert len(model.contexts) == 3


def test_parallel_work_receives_the_result_in_a_later_step(harness):
    store, session, workspace = harness
    run = _run(store, session)
    (workspace / "notes.txt").write_text("hello\n")
    model = ScriptedModel([
        _shell("build", "sleep 1.5; echo built", runInBackground=True),
        _shell("wait", "sleep 2.5; echo checked"),
        ModelResponse(text="Done."),
    ])
    started = time.monotonic()
    RuntimeEngine(store, model, lambda _: None).run(run["id"], threading.Event())
    assert time.monotonic() - started < 10
    # The explicit background command returned before it finished.
    assert _result(store, "build")["data"]["background"] == "explicit"
    assert _section(model.contexts[1]) == {"running": [{
        "sessionId": _result(store, "build")["data"]["sessionId"], "command": "sleep 1.5; echo built",
        "elapsed": _section(model.contexts[1])["running"][0]["elapsed"],
    }]}
    assert _section(model.contexts[2])["finished"][0]["status"] == "succeeded"
    assert store.read_run(run["id"])["status"] == "succeeded"


def test_failed_request_does_not_consume_the_result(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    repository = BackgroundTaskRepository(store.database)

    class FailWithResult(ScriptedModel):
        failed = False

        def complete(model, context, *args, **kwargs):
            if _section(context) and _section(context).get("finished"):
                model.failed = True
                raise ConnectionError("network")
            return super().complete(context, *args, **kwargs)

    model = FailWithResult([
        _shell("build", "sleep 0.5; echo built", yieldTimeMs=250),
        ModelResponse(text="Waiting."),
        ModelResponse(text="Done."),
    ])
    RuntimeEngine(store, model, lambda _: None).run(run["id"], threading.Event())
    # The request that carried the result failed, so no receipt was written.
    assert model.failed
    assert _task_row(store, "build")["observed_via"] is None
    assert repository.has_undelivered(run["id"])


def test_user_input_wakes_the_wait_while_the_command_keeps_running(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    contexts_seen = threading.Event()

    class Steered(ScriptedModel):
        def complete(model, context, *args, **kwargs):
            response = super().complete(context, *args, **kwargs)
            if model._index == 2:
                contexts_seen.set()
            return response

    model = Steered([
        _shell("build", "sleep 2; echo built", yieldTimeMs=250),
        ModelResponse(text="Waiting."),
        ModelResponse(text="Noted."),
        ModelResponse(text="Done."),
    ])
    engine = RuntimeEngine(store, model, lambda _: None)
    worker = threading.Thread(target=engine.run, args=(run["id"], threading.Event()))
    worker.start()
    assert contexts_seen.wait(10)
    deadline = time.monotonic() + 5
    while store.read_run(run["id"]).get("waitingFor") != "background_tasks" and time.monotonic() < deadline:
        time.sleep(0.02)
    assert store.read_run(run["id"]).get("waitingFor") == "background_tasks"
    store.enqueue_input(run["id"], "Also check the docs")
    worker.join(15)
    assert not worker.is_alive()
    # Steering produced a request while the command still ran; its result came after.
    steered = model.contexts[2]
    assert _section(steered)["running"]
    assert _section(model.contexts[3])["finished"][0]["status"] == "succeeded"
    assert store.read_run(run["id"])["status"] == "succeeded"


def test_cancel_during_the_wait_wins_over_a_late_exit(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    cancel = threading.Event()
    model = ScriptedModel([
        _shell("build", "sleep 30", yieldTimeMs=250),
        ModelResponse(text="Waiting."),
    ])
    engine = RuntimeEngine(store, model, lambda _: None)
    engine.terminalize_cancel = False
    errors: list[BaseException] = []

    def drive() -> None:
        try:
            engine.run(run["id"], cancel)
        except BaseException as error:  # noqa: BLE001 - surfaced below
            errors.append(error)

    worker = threading.Thread(target=drive)
    worker.start()
    deadline = time.monotonic() + 10
    while store.read_run(run["id"]).get("waitingFor") != "background_tasks" and time.monotonic() < deadline:
        time.sleep(0.02)
    cancel.set()
    worker.join(15)
    assert not worker.is_alive()
    assert errors and isinstance(errors[0], RuntimeCancelled)
    assert store.read_run(run["id"]).get("waitingFor") is None
    final = _result(store, "build")
    assert final["data"]["termination"] == "canceled"
    assert len(model.contexts) == 2


def test_polling_the_exit_counts_as_delivery(harness):
    store, session, workspace = harness
    run = _run(store, session)
    gate = workspace / "release"
    model = ScriptedModel([
        _shell("build", _gated(gate, "echo built"), yieldTimeMs=250),
        ModelResponse(tool_calls=(ModelToolCall("poll", "write_stdin", {"sessionId": "__SESSION__", "yieldTimeMs": 5000}),)),
        ModelResponse(text="Done."),
    ])

    class Polling(ScriptedModel):
        def complete(inner, context, *args, **kwargs):
            if inner._index == 1:
                gate.touch()
                session_id = _result(store, "build")["data"]["sessionId"]
                inner.responses = (inner.responses[0], ModelResponse(tool_calls=(ModelToolCall(
                    "poll", "write_stdin", {"sessionId": session_id, "yieldTimeMs": 5000}),)), *inner.responses[2:])
            return super().complete(context, *args, **kwargs)

    model = Polling(list(model.responses))
    RuntimeEngine(store, model, lambda _: None).run(run["id"], threading.Event())
    assert _task_row(store, "build")["observed_via"] == "poll"
    section = _section(model.contexts[2])
    assert section is not None and "finished" not in section and section["earlier"][0]["status"] == "succeeded"


def test_leader_exit_wakes_the_run_and_run_end_stops_the_service(harness, tmp_path):
    store, session, workspace = harness
    run = _run(store, session)
    pid_file = tmp_path / "service.pid"
    command = f"sleep 1.5; (sleep 30 & echo $! > {shlex.quote(str(pid_file))}); echo started"
    model = ScriptedModel([
        _shell("service", command, runInBackground=True),
        ModelResponse(text="Waiting."),
        ModelResponse(text="Service started."),
    ])
    RuntimeEngine(store, model, lambda _: None).run(run["id"], threading.Event())
    row = _task_row(store, "service")
    assert row["leader_exited_at"] is not None and row["leader_exit_code"] == 0
    finished = _section(model.contexts[2])["finished"][0]
    assert finished["status"] == "running" and finished["leaderExitCode"] == 0
    pid = int(pid_file.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)
    assert _result(store, "service")["data"]["termination"] == "terminated"


def test_final_transaction_defers_on_an_undelivered_result(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    RuntimeEngine(store, ScriptedModel([
        _shell("build", "sleep 0.3", yieldTimeMs=250), ModelResponse(text="Waiting."), ModelResponse(text="Done."),
    ]), lambda _: None).run(run["id"], threading.Event())
    # Reopen the finished Run as if its answer were sampled before the result arrived.
    item = store.connection.execute(
        "SELECT id FROM items WHERE run_id=? AND kind='assistant_message' ORDER BY ordinal DESC LIMIT 1", (run["id"],),
    ).fetchone()[0]
    with store.connection:
        store.connection.execute("UPDATE runs SET status='running', completed_at=NULL WHERE id=?", (run["id"],))
        store.connection.execute("UPDATE items SET status='in_progress' WHERE id=?", (item,))
        store.connection.execute("UPDATE background_tasks SET observed_at=NULL, observed_via=NULL WHERE run_id=?", (run["id"],))
    with pytest.raises(RunCompletionDeferred) as deferred:
        store.complete_assistant_and_run_committed(item, run["id"])
    assert deferred.value.reason == "background_task"


def test_recovery_clears_the_wait_and_keeps_an_unknown_result_for_delivery(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    repository = BackgroundTaskRepository(store.database)
    model = ScriptedModel([_shell("build", "sleep 30", yieldTimeMs=250)])
    cancel = threading.Event()

    class Crash(ScriptedModel):
        def complete(inner, context, *args, **kwargs):
            if inner._index == 1:
                raise KeyboardInterrupt
            return super().complete(context, *args, **kwargs)

    engine = RuntimeEngine(store, Crash(list(model.responses)), lambda _: None)
    with pytest.raises(BaseException):
        engine.run(run["id"], cancel)
    with store.connection:
        store.connection.execute("UPDATE runs SET waiting_for='background_tasks' WHERE id=?", (run["id"],))
        # Simulate the restart: the old process left the command running in SQLite.
        store.connection.execute(
            "UPDATE tool_calls SET result_json=json_set(result_json, '$.data.executionStatus', 'running') "
            "WHERE provider_call_id='build'")
        recover_runtime_facts(store.connection)
    assert store.read_run(run["id"]).get("waitingFor") is None
    [notice] = repository.notices(run["id"])
    assert notice.status == "unknown" and not notice.delivered
    assert repository.has_undelivered(run["id"])


def test_user_stop_is_recorded_idempotent_and_scoped_to_its_run(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    from eidos_runtime.application.background_tasks import BackgroundTaskApplication
    from eidos_runtime.application.errors import ApplicationError
    from eidos_runtime.runtime.shell_process_manager import ShellProcessManager

    managers: dict[str, ShellProcessManager] = {}
    engine_ref: list[RuntimeEngine] = []
    stopped = threading.Event()

    def stop_command(run_id: str, shell_session_id: str) -> bool:
        result = managers[run_id].stop(shell_session_id)
        stopped.set()
        return result

    application = BackgroundTaskApplication(store, stop_command=stop_command,
                                            publish=lambda mutation: engine_ref[0].events.publish(mutation))
    model = ScriptedModel([
        _shell("build", "sleep 30", yieldTimeMs=250),
        ModelResponse(text="Waiting."),
        ModelResponse(text="Stopped by the user."),
    ])
    engine = RuntimeEngine(store, model, lambda _: None)
    engine.on_shell_manager = lambda run_id, manager: managers.__setitem__(run_id, manager) if manager else None
    engine_ref.append(engine)
    worker = threading.Thread(target=engine.run, args=(run["id"], threading.Event()))
    worker.start()
    deadline = time.monotonic() + 10
    while store.read_run(run["id"]).get("waitingFor") != "background_tasks" and time.monotonic() < deadline:
        time.sleep(0.02)
    tool_call_id = _task_row(store, "build")["tool_call_id"]
    with pytest.raises(ApplicationError):
        application.stop(BackgroundTaskStopRequest(run_id="other-run", tool_call_id=tool_call_id))
    application.stop(BackgroundTaskStopRequest(run_id=run["id"], tool_call_id=tool_call_id))
    worker.join(15)
    assert not worker.is_alive() and stopped.is_set()
    summary = application.stop(BackgroundTaskStopRequest(run_id=run["id"], tool_call_id=tool_call_id))
    assert summary.status == "stopped" and summary.stopped_by == "user" and summary.delivery == "notice"
    finished = _section(model.contexts[2])["finished"][0]
    assert finished["status"] == "stopped" and finished["stoppedBy"] == "user"
    listed = application.list(__import__("eidos_runtime.protocol.background_tasks", fromlist=["x"]).BackgroundTaskListRequest(
        session_id=session["id"]))
    assert [task.status for task in listed.tasks] == ["stopped"] and listed.running_count == 0


def _notice(index: int, *, delivered: bool, stdout: str = "") -> BackgroundNotice:
    result = {"schemaVersion": 1, "toolName": "run_shell", "outcome": "success", "code": "ok", "summary": "Command completed",
              "data": {"sessionId": f"shell-{index}", "executionStatus": "exited", "exitCode": 0, "termination": "exit",
                       "stdout": stdout, "stderr": "", "truncated": False, "workspaceChanged": False,
                       "outputCallId": f"call-{index}"}, "sideEffectsMayExist": True, "reconciliationRequired": False}
    return BackgroundNotice(
        tool_call_id=f"tool-{index}", shell_session_id=f"shell-{index}", intent=None, command=f"build {index}",
        status="succeeded", leader_exited=False, leader_exit_code=None, stopped_by=None, delivered=delivered, started_at=0,
        ended_at=1_000 + index, result_json=json.dumps(result), output_call_id=f"call-{index}",
    )


def test_section_stays_within_budget_and_still_delivers_every_result():
    notices = [_notice(index, delivered=False, stdout="x" * 30_000) for index in range(4)]
    notices += [_notice(10 + index, delivered=True) for index in range(8)]
    section = build_background_section(notices, 10_000)
    assert section is not None
    assert len(str(section["content"]).encode()) <= BACKGROUND_SECTION_BYTES
    assert section["backgroundTaskIds"] == [f"tool-{index}" for index in range(4)]
    payload = json.loads(str(section["content"]).split("\n", 1)[1])
    assert [entry["outputCallId"] for entry in payload["finished"]] == [f"call-{index}" for index in range(4)]
    # The newest result keeps its output; older ones keep their summary line.
    assert "result" in payload["finished"][-1] and "result" not in payload["finished"][0]
    assert build_background_section([], 0) is None


def test_steering_a_plan_wait_keeps_the_background_command(harness):
    store, session, _workspace = harness
    run, _ = store.create_run(session["id"], "Plan the build", work_mode="plan", approval_mode="full_access")
    plan = {"title": "Build plan", "markdown": "# Build\nRun the build.", "readyForReview": True}
    model = ScriptedModel([
        _shell("build", "sleep 1.5; echo built", yieldTimeMs=250),
        ModelResponse(tool_calls=(ModelToolCall("plan-1", "write_plan", plan),)),
        ModelResponse(text="Noted."),
        ModelResponse(tool_calls=(ModelToolCall("plan-2", "write_plan", {**plan, "expectedRevision": 1}),)),
    ])
    worker = threading.Thread(target=RuntimeEngine(store, model, lambda _: None).run, args=(run["id"], threading.Event()))
    worker.start()
    deadline = time.monotonic() + 10
    while store.read_run(run["id"]).get("waitingFor") != "background_tasks" and time.monotonic() < deadline:
        time.sleep(0.02)
    assert store.read_run(run["id"]).get("waitingFor") == "background_tasks"
    store.enqueue_input(run["id"], "Also list the outputs")
    worker.join(20)
    assert not worker.is_alive()
    # The steering woke the Run while the build ran; the build still finished normally.
    final = _result(store, "build")
    assert final["data"]["termination"] == "exit" and final["data"]["exitCode"] == 0
    assert store.read_run(run["id"])["status"] == "succeeded"


def test_running_commands_filling_a_page_still_lead_to_finished_ones(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    RuntimeEngine(store, ScriptedModel([
        _shell("build", "sleep 1.5; echo built", runInBackground=True),
        _shell("wait", "sleep 2.5; echo checked"),
        ModelResponse(text="Done."),
    ]), lambda _: None).run(run["id"], threading.Event())
    repository = BackgroundTaskRepository(store.database)
    wait_call = store.connection.execute("SELECT id FROM tool_calls WHERE provider_call_id='wait'").fetchone()[0]
    with store.connection:
        # Present the second command as a running background command.
        store.connection.execute(
            "INSERT INTO background_tasks (tool_call_id, run_id, session_id, origin, created_at) VALUES (?,?,?,?,?)",
            (wait_call, run["id"], session["id"], "auto", 10**13))
        store.connection.execute(
            "UPDATE tool_calls SET result_json=json_set(result_json, '$.data.executionStatus', 'running') WHERE id=?",
            (wait_call,))
    first = repository.list_session(session["id"], limit=1)
    assert [task.status for task in first.tasks] == ["running"] and first.next_cursor is not None
    second = repository.list_session(session["id"], cursor=first.next_cursor, limit=1)
    assert [task.status for task in second.tasks] == ["succeeded"] and second.next_cursor is None


def test_run_shell_waits_two_minutes_by_default_and_caps_long_waits():
    from eidos_runtime.tools.contracts import RunShellInput

    assert RunShellInput.model_validate({"command": "make"}).yieldTimeMs == 120_000
    assert RunShellInput.model_validate({"command": "make", "yieldTimeMs": 900_000}).yieldTimeMs == 300_000


def _wait_for(predicate, timeout=10.0):
    deadline = time.monotonic() + timeout
    while not predicate() and time.monotonic() < deadline:
        time.sleep(0.02)
    return predicate()


def test_user_can_move_a_waiting_command_to_the_background(tmp_path):
    from eidos_runtime.runtime.resource_registry import ResourceRegistry
    from eidos_runtime.runtime.shell_process_manager import ShellProcessManager
    from eidos_runtime.sandbox.shell import ShellLaunchSpec

    manager = ShellProcessManager(ResourceRegistry(), owner_run_id="move")
    launch = ShellLaunchSpec(argv=("/bin/sh", "-c", "sleep 20"), cwd=tmp_path,
                             environment={"PATH": "/usr/bin:/bin"}, sandboxed=False, tty=False)
    results: list[dict[str, object]] = []
    started = time.monotonic()
    worker = threading.Thread(target=lambda: results.append(manager.start(
        launch, yield_time_ms=60_000, cancel=threading.Event(), release_key="call-1")))
    worker.start()
    try:
        assert _wait_for(lambda: manager.release("call-1"))
        worker.join(5)
        assert not worker.is_alive() and time.monotonic() - started < 5
        [result] = results
        session_id = str(result["data"]["sessionId"])
        assert result["data"]["executionStatus"] == "running"
        assert manager.release_reason(session_id) == "user"
        # The wait is over; a second request finds nothing to move.
        assert not manager.release("call-1")
    finally:
        manager.cleanup()


def test_foreground_wait_returns_before_the_tool_deadline_without_stopping_the_command(tmp_path):
    from eidos_runtime.runtime.cancellation import DeadlineCancellation
    from eidos_runtime.runtime.resource_registry import ResourceRegistry
    from eidos_runtime.runtime.shell_process_manager import ShellProcessManager
    from eidos_runtime.sandbox.shell import ShellLaunchSpec

    manager = ShellProcessManager(ResourceRegistry(), owner_run_id="deadline")
    launch = ShellLaunchSpec(argv=("/bin/sh", "-c", "sleep 20"), cwd=tmp_path,
                             environment={"PATH": "/usr/bin:/bin"}, sandboxed=False, tty=False)
    try:
        started = time.monotonic()
        cancel = DeadlineCancellation(threading.Event(), time.monotonic() + 6.5, time.monotonic)
        result = manager.start(launch, yield_time_ms=60_000, cancel=cancel)
        assert time.monotonic() - started < 4
        assert result["data"]["executionStatus"] == "running"
        assert manager.is_running(str(result["data"]["sessionId"]))
    finally:
        manager.cleanup()


def test_new_input_ends_the_foreground_wait_and_the_command_continues_in_the_background(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    model = ScriptedModel([
        _shell("build", "sleep 4; echo built"),
        ModelResponse(text="Waiting."),
        ModelResponse(text="Done."),
    ])
    worker = threading.Thread(target=RuntimeEngine(store, model, lambda _: None).run, args=(run["id"], threading.Event()))
    worker.start()
    assert _wait_for(lambda: store.connection.execute(
        "SELECT 1 FROM tool_calls WHERE provider_call_id='build' AND status='running'").fetchone() is not None)
    time.sleep(0.5)
    store.enqueue_input(run["id"], "Also check the docs")
    worker.join(20)
    assert not worker.is_alive()
    first = json.loads(store.connection.execute(
        "SELECT model_result_json FROM tool_calls WHERE provider_call_id='build'").fetchone()[0])
    assert first["data"]["executionStatus"] == "running" and first["data"]["background"] == "auto"
    assert any("Also check the docs" in json.dumps(item, ensure_ascii=False) for item in model.contexts[1])
    assert _result(store, "build")["data"]["exitCode"] == 0
    assert store.read_run(run["id"])["status"] == "succeeded"


class _SessionAware(ScriptedModel):
    """Fills the Shell sessionId of the first command into later tool calls."""

    def complete(inner, context, *args, **kwargs):
        rows = [row for row in inner.store.connection.execute(
            "SELECT result_json FROM tool_calls WHERE provider_call_id='build'") if row[0]]
        if rows:
            session_id = json.loads(rows[0][0])["data"].get("sessionId")
            inner.responses = tuple(
                ModelResponse(tool_calls=tuple(
                    ModelToolCall(call.provider_call_id, call.name,
                                  {**call.arguments, "sessionId": session_id} if "sessionId" in call.arguments else call.arguments)
                    for call in response.tool_calls), text=response.text) if response.tool_calls else response
                for response in inner.responses)
        return super().complete(context, *args, **kwargs)


def test_polling_a_background_command_waits_for_it_in_one_call(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    model = _SessionAware([
        _shell("build", "sleep 2; echo built", runInBackground=True),
        ModelResponse(tool_calls=(ModelToolCall("poll", "write_stdin", {"sessionId": "", "yieldTimeMs": 1000}),)),
        ModelResponse(text="Done."),
    ])
    model.store = store
    RuntimeEngine(store, model, lambda _: None).run(run["id"], threading.Event())
    poll = json.loads(store.connection.execute(
        "SELECT model_result_json FROM tool_calls WHERE provider_call_id='poll'").fetchone()[0])
    assert poll["data"]["executionStatus"] == "exited"
    assert len(model.contexts) == 3
    assert _task_row(store, "build")["observed_via"] == "poll"


def test_reading_or_sleeping_on_a_running_background_command_is_redirected(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    model = ScriptedModel([
        _shell("build", "sleep 3; echo built", runInBackground=True),
        ModelResponse(tool_calls=(ModelToolCall("read", "read_tool_output", {"callId": "build", "fromEnd": True}),)),
        _shell("nap", "sleep 2"),
        ModelResponse(text="Waiting."),
        ModelResponse(text="Done."),
    ])
    RuntimeEngine(store, model, lambda _: None).run(run["id"], threading.Event())
    read = json.loads(store.connection.execute(
        "SELECT model_result_json FROM tool_calls WHERE provider_call_id='read'").fetchone()[0])
    assert read["code"] == "background_command_running" and "reply briefly without calling tools" in read["summary"]
    assert _result(store, "nap")["code"] == "sleep_wait_rejected"
    section = _section(model.contexts[3])
    assert section is not None and section.get("running")
    wait_prefix = next(item for item in model.contexts[3] if item.get("sectionId") == "background-tasks")["content"]
    assert "reply briefly without calling tools" in wait_prefix
    assert store.read_run(run["id"])["status"] == "succeeded"


def test_desktop_moves_a_waiting_command_to_the_background(harness):
    from eidos_runtime.application.background_tasks import BackgroundTaskApplication
    from eidos_runtime.application.errors import ApplicationError
    from eidos_runtime.protocol.background_tasks import BackgroundTaskPromoteRequest

    store, session, _workspace = harness
    run = _run(store, session)
    managers: dict[str, object] = {}
    application = BackgroundTaskApplication(
        store, stop_command=lambda *_: False, publish=lambda _mutation: None,
        release_command=lambda run_id, tool_call_id: managers[run_id].release(tool_call_id),
    )
    model = ScriptedModel([
        _shell("build", "sleep 3; echo built"),
        ModelResponse(text="Waiting."),
        ModelResponse(text="Done."),
    ])
    engine = RuntimeEngine(store, model, lambda _: None)
    engine.on_shell_manager = lambda run_id, manager: managers.__setitem__(run_id, manager) if manager else None
    worker = threading.Thread(target=engine.run, args=(run["id"], threading.Event()))
    worker.start()
    assert _wait_for(lambda: store.connection.execute(
        "SELECT 1 FROM tool_calls WHERE provider_call_id='build' AND status='running'").fetchone() is not None)
    tool_call_id = store.connection.execute("SELECT id FROM tool_calls WHERE provider_call_id='build'").fetchone()[0]
    with pytest.raises(ApplicationError):
        application.promote(BackgroundTaskPromoteRequest(run_id="other-run", tool_call_id=tool_call_id))
    assert _wait_for(lambda: application.promote(BackgroundTaskPromoteRequest(
        run_id=run["id"], tool_call_id=tool_call_id)).moved, timeout=2)
    worker.join(20)
    assert not worker.is_alive()
    first = json.loads(store.connection.execute(
        "SELECT model_result_json FROM tool_calls WHERE provider_call_id='build'").fetchone()[0])
    assert first["data"]["background"] == "promoted"
    assert _result(store, "build")["data"]["exitCode"] == 0
    assert store.read_run(run["id"])["status"] == "succeeded"


def test_deleting_a_session_removes_its_background_tasks(harness):
    store, session, _workspace = harness
    run = _run(store, session)
    model = ScriptedModel([
        _shell("build", "sleep 1; echo built", yieldTimeMs=250),
        ModelResponse(text="Building in the background."),
        ModelResponse(text="Build finished."),
    ])
    RuntimeEngine(store, model, lambda _: None).run(run["id"], threading.Event())
    assert _task_row(store, "build") is not None
    store.delete_session(session["id"])
    assert store.connection.execute("SELECT COUNT(*) FROM background_tasks").fetchone()[0] == 0
    assert store.connection.execute("SELECT COUNT(*) FROM sessions WHERE id=?", (session["id"],)).fetchone()[0] == 0
