from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

import pytest

from eidos_runtime.application.errors import (
    ApplicationError,
    ApplicationInvalidParamsError,
)
from eidos_runtime.application.runs import RunApplication
from eidos_runtime.application.response_actions import ResponseActionApplication
from eidos_runtime.application.sessions import SessionApplication
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.approval_policy import ApprovalMode
from eidos_runtime.extensions.skills import SkillReadError
from eidos_runtime.model.config import default_profile_snapshot
from eidos_runtime.persistence.response_actions import ResponseActionRepository
from eidos_runtime.protocol.methods import (
    EventListRequestDto,
    RunCancelRequestDto,
    RunStartRequestDto,
    SessionCreateRequestDto,
    SessionDeleteRequestDto,
    SessionListRequestDto,
    SessionReadRequestDto,
    SessionRenameRequestDto,
)
from eidos_runtime.protocol.response_actions import RunReviseRequestDto
from eidos_runtime.sandbox.sensitive import SensitiveContentDenied


def _store(tmp_path: Path) -> SessionStore:
    data = tmp_path / "data"
    data.mkdir(mode=0o700)
    store = SessionStore(data)
    store.initialize()
    assert store.health_state == "ready"
    return store


def test_session_application_owns_current_session_and_event_use_cases(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        application = SessionApplication(store, scan_text=lambda value: value)

        created = application.create(
            SessionCreateRequestDto(workspaceRoot=str(workspace))
        )
        session_id = str(created.root["id"])
        assert created.root["workspaceRoot"] == str(workspace.resolve())

        listed = application.list(SessionListRequestDto())
        assert listed.root["items"] == [created.root]

        snapshot = application.read_snapshot(SessionReadRequestDto(sessionId=session_id))
        assert snapshot.root["session"] == created.root
        assert snapshot.root["runs"] == []

        renamed = application.rename(
            SessionRenameRequestDto(sessionId=session_id, title="  renamed task  ")
        )
        assert renamed.root["title"] == "renamed task"

        events = application.list_events(EventListRequestDto(sessionId=session_id))
        assert events.root["items"]
        assert events.root["throughEventId"] >= 1

        deleted = application.delete(SessionDeleteRequestDto(sessionId=session_id))
        assert deleted.root == {"deletedSessionId": session_id}

        with pytest.raises(ApplicationError) as error:
            application.read_snapshot(SessionReadRequestDto(sessionId=session_id))
        assert error.value.code == "RESOURCE_NOT_FOUND"
    finally:
        store.close()


def test_session_application_supports_projectless_conversations(
    tmp_path: Path,
) -> None:
    store = _store(tmp_path)
    repository_runtime = _RepositoryRuntimePort()
    try:
        application = SessionApplication(
            store,
            scan_text=lambda value: value,
            repository_runtime=repository_runtime,
        )

        created = application.create(SessionCreateRequestDto())
        session_id = str(created.root["id"])

        assert created.root["executionMode"] == "local"
        assert created.root["projectless"] is True
        assert "project" not in created.root
        workspace_root = Path(created.root["workspaceRoot"])
        assert not workspace_root.is_relative_to(store.data_directory)
        assert workspace_root.parent.parent == tmp_path / "Eidos"
        assert workspace_root.name == "新会话"
        assert len(workspace_root.parent.name) == 10
        assert repository_runtime.activated == []
        assert application.list(SessionListRequestDto()).root["items"] == [created.root]
        assert application.read_snapshot(
            SessionReadRequestDto(sessionId=session_id)
        ).root["session"] == created.root
    finally:
        store.close()


def test_session_snapshot_includes_older_run_for_a_paginated_item(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        session_id = str(session["id"])
        assert store.connection is not None
        extension_snapshot_json = json.dumps({
            "schemaVersion": 1,
            "extensionContractVersion": 1,
            "plugins": [],
            "skillCatalogHash": "0" * 64,
            "mcpConfigHash": "0" * 64,
        })
        with store.lock, store.connection:
            for index in range(101):
                run_id = f"run-{index:03}"
                item_id = f"item-{index:03}"
                created_at = index + 1
                store.connection.execute(
                    """
                    INSERT INTO runs (
                        id, session_id, user_input, model_id, model_profile_json,
                        extension_snapshot_json, status, created_at, updated_at
                    ) VALUES (?, ?, ?, 'deepseek-flash', '{}', ?, 'succeeded', ?, ?)
                    """,
                    (
                        run_id,
                        session_id,
                        f"prompt {index}",
                        extension_snapshot_json,
                        created_at,
                        created_at,
                    ),
                )
                store.connection.execute(
                    """
                    INSERT INTO items (
                        id, session_id, run_id, ordinal, kind, status, content,
                        created_at, completed_at
                    ) VALUES (?, ?, ?, 0, 'user_message', 'completed', ?, ?, ?)
                    """,
                    (item_id, session_id, run_id, f"prompt {index}", created_at, created_at),
                )

        snapshot = store.read_session_snapshot(
            session_id,
            item_limit=500,
            before_item_id="item-001",
        )

        assert [item["id"] for item in snapshot["items"]] == ["item-000"]
        assert [item["runId"] for item in snapshot["items"]] == ["run-000"]
        assert snapshot["runs"][0]["id"] == "run-000"
    finally:
        store.close()


def test_session_application_preserves_semantic_invalid_params_and_sensitive_errors(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        application = SessionApplication(store, scan_text=lambda value: value)
        with pytest.raises(ApplicationInvalidParamsError):
            application.list(SessionListRequestDto(cursor="not-a-session-cursor"))

        created = application.create(
            SessionCreateRequestDto(workspaceRoot=str(workspace))
        )
        session_id = str(created.root["id"])
        sensitive = SessionApplication(
            store,
            scan_text=lambda _value: (_ for _ in ()).throw(
                SensitiveContentDenied("fixture-rule")
            ),
        )
        with pytest.raises(ApplicationError) as error:
            sensitive.rename(
                SessionRenameRequestDto(sessionId=session_id, title="rename me")
            )
        assert error.value.code == "SENSITIVE_CONTENT_REJECTED"
    finally:
        store.close()


def test_session_application_uses_the_typed_repository_for_session_writes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)

    def legacy_write_used(*_args: object, **_kwargs: object) -> object:
        raise AssertionError("SessionApplication must use the typed repository")

    try:
        monkeypatch.setattr(store, "create_session", legacy_write_used)
        monkeypatch.setattr(store, "list_sessions", legacy_write_used)
        monkeypatch.setattr(store, "rename_session", legacy_write_used)
        monkeypatch.setattr(store, "delete_session", legacy_write_used)

        application = SessionApplication(store, scan_text=lambda value: value)
        created = application.create(
            SessionCreateRequestDto(workspaceRoot=str(workspace))
        )
        session_id = str(created.root["id"])

        assert application.list(SessionListRequestDto()).root["items"] == [created.root]
        renamed = application.rename(
            SessionRenameRequestDto(sessionId=session_id, title="typed")
        )
        assert renamed.root["title"] == "typed"
        assert application.delete(
            SessionDeleteRequestDto(sessionId=session_id)
        ).root == {"deletedSessionId": session_id}
    finally:
        store.close()


@dataclass(frozen=True)
class _WorkerStart:
    run_id: str


class _RuntimePort:
    def __init__(self, store: SessionStore) -> None:
        self.store = store
        self.prepared: list[_WorkerStart] = []
        self.released: list[_WorkerStart | None] = []
        self.aborted: list[_WorkerStart | None] = []

    def prepare_next(self) -> _WorkerStart | None:
        claimed = self.store.claim_next_run_committed()
        if claimed is None:
            return None
        start = _WorkerStart(str(claimed.value["id"]))
        self.prepared.append(start)
        return start

    def release(self, start: _WorkerStart | None) -> None:
        self.released.append(start)

    def abort(self, start: _WorkerStart | None) -> None:
        self.aborted.append(start)

    def cancel_run(
        self, run_id: str, *, operation_id: str | None = None
    ) -> dict[str, object]:
        return self.store.cancel_run(run_id, operation_id=operation_id)


class _RunStartEnvironment:
    def __init__(self) -> None:
        self.title_requests: list[tuple[str, str, str, str]] = []

    def model_is_configured(self) -> bool:
        return True

    def model_config(self, _model_id: str) -> None:
        return None

    def model_for(self, _model_id: str) -> object:
        return _LegacyModel()

    def freeze_model_config(self, _run_id: str, _config: object) -> None:
        pass

    def discard_model_config(self, _run_id: str) -> None:
        pass

    def extension_snapshot(self, _workspace: object = None) -> dict[str, object]:
        return {
            "schemaVersion": 1,
            "extensionContractVersion": 1,
            "plugins": [],
            "skillCatalogHash": "0" * 64,
            "mcpConfigHash": "0" * 64,
        }

    def schedule_title_generation(
        self, session_id: str, user_input: str, model_id: str, run_id: str
    ) -> None:
        self.title_requests.append((session_id, user_input, model_id, run_id))


class _LegacyModel:
    profile_snapshot = None


class _RepositoryRuntimePort:
    def __init__(self) -> None:
        self.activated: list[Path] = []

    def activate_workspace(self, root: Path) -> object:
        self.activated.append(root.resolve())
        return object()


def _run_application(store: SessionStore, runtime: _RuntimePort) -> RunApplication:
    return RunApplication(
        store=store,
        runtime=runtime,
        environment=_RunStartEnvironment(),
        scan_text=lambda value: value,
    )


def test_session_create_prewarms_repository_runtime_for_execution_workspace(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    repository_runtime = _RepositoryRuntimePort()
    try:
        application = SessionApplication(
            store,
            scan_text=lambda value: value,
            repository_runtime=repository_runtime,
        )

        application.create(SessionCreateRequestDto(workspaceRoot=str(workspace)))
        application.create(SessionCreateRequestDto(workspaceRoot=str(workspace)))

        assert repository_runtime.activated == [
            workspace.resolve(),
            workspace.resolve(),
        ]
    finally:
        store.close()


def test_session_read_snapshot_activates_existing_execution_workspace(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    repository_runtime = _RepositoryRuntimePort()
    try:
        session = store.create_session(str(workspace))
        application = SessionApplication(
            store,
            scan_text=lambda value: value,
            repository_runtime=repository_runtime,
        )

        first = application.read_snapshot(
            SessionReadRequestDto(sessionId=session["id"])
        )
        second = application.read_snapshot(
            SessionReadRequestDto(sessionId=session["id"])
        )

        assert first.root == second.root
        assert repository_runtime.activated == [
            workspace.resolve(),
            workspace.resolve(),
        ]
    finally:
        store.close()


def test_session_read_snapshot_skips_missing_local_repository_prewarm(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    repository_runtime = _RepositoryRuntimePort()
    try:
        session = store.create_session(str(workspace))
        workspace.rmdir()
        application = SessionApplication(
            store,
            scan_text=lambda value: value,
            repository_runtime=repository_runtime,
        )

        snapshot = application.read_snapshot(
            SessionReadRequestDto(sessionId=session["id"])
        )

        assert snapshot.root["session"]["id"] == session["id"]
        assert repository_runtime.activated == []
    finally:
        store.close()


def test_run_admission_ensures_repository_runtime_before_worker_start(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        runtime = _RuntimePort(store)
        repository_runtime = _RepositoryRuntimePort()
        application = RunApplication(
            store=store,
            runtime=runtime,
            environment=_RunStartEnvironment(),
            scan_text=lambda value: value,
            repository_runtime=repository_runtime,
        )

        outcome = application.start(
            RunStartRequestDto(
                sessionId=session["id"],
                userInput="inspect the workspace",
                modelId="deepseek-v4-flash",
            )
        )

        run_id = str(outcome.response.root["id"])
        assert store.read_model_profile(run_id).reasoning_selection == "high"
        assert repository_runtime.activated == [workspace.resolve()]
        assert len(runtime.prepared) == 1
        outcome.mark_response_delivered()
    finally:
        store.close()


def test_run_application_start_defers_worker_release_until_response_delivery(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        runtime = _RuntimePort(store)
        environment = _RunStartEnvironment()
        application = RunApplication(
            store=store,
            runtime=runtime,
            environment=environment,
            scan_text=lambda value: value,
        )
        request = RunStartRequestDto(
            sessionId=session["id"],
            userInput="inspect the workspace",
            modelId="deepseek-v4-flash",
            operationId=str(uuid4()),
        )

        outcome = application.start(request)
        assert outcome.response.root["status"] == "running"
        assert len(runtime.prepared) == 1
        assert runtime.released == []

        outcome.mark_response_delivered()
        assert runtime.released == runtime.prepared
        assert environment.title_requests == [
            (
                str(session["id"]),
                "inspect the workspace",
                "deepseek-v4-flash",
                outcome.response.root["id"],
            )
        ]

        replay = application.start(request)
        replay.mark_response_delivered()
        assert replay.response.root["id"] == outcome.response.root["id"]
        assert len(runtime.prepared) == 1
        assert runtime.released == runtime.prepared
        assert len(environment.title_requests) == 1
    finally:
        store.close()


class _UnavailableSkillCatalogEnvironment(_RunStartEnvironment):
    def extension_snapshot(self, _workspace: object = None) -> dict[str, object]:
        raise SkillReadError("skill_catalog_invalid")


class _WorkspaceRecordingEnvironment(_RunStartEnvironment):
    def __init__(self) -> None:
        super().__init__()
        self.workspaces: list[object] = []

    def extension_snapshot(self, workspace: object = None) -> dict[str, object]:
        self.workspaces.append(workspace)
        return super().extension_snapshot(workspace)


def test_run_start_reads_project_skills_from_the_session_workspace_only(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        project_session = store.create_session(str(workspace))
        projectless = SessionApplication(
            store, scan_text=lambda value: value, repository_runtime=_RepositoryRuntimePort(),
        ).create(SessionCreateRequestDto())
        environment = _WorkspaceRecordingEnvironment()
        application = RunApplication(
            store=store, runtime=_RuntimePort(store), environment=environment,
            scan_text=lambda value: value,
        )

        for session_id in (project_session["id"], str(projectless.root["id"])):
            application.start(RunStartRequestDto(
                sessionId=session_id,
                userInput="inspect the workspace",
                modelId="deepseek-v4-flash",
                operationId=str(uuid4()),
            ))

        assert environment.workspaces == [workspace.resolve(), None]
    finally:
        store.close()


def test_run_start_reports_an_unavailable_skill_catalog_with_a_stable_code(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        runtime = _RuntimePort(store)
        application = RunApplication(
            store=store,
            runtime=runtime,
            environment=_UnavailableSkillCatalogEnvironment(),
            scan_text=lambda value: value,
        )

        with pytest.raises(ApplicationError) as unavailable:
            application.start(RunStartRequestDto(
                sessionId=session["id"],
                userInput="inspect the workspace",
                modelId="deepseek-v4-flash",
                operationId=str(uuid4()),
            ))

        assert unavailable.value.code == "SKILL_CATALOG_UNAVAILABLE"
        assert runtime.prepared == []
    finally:
        store.close()


def test_run_start_persists_resolved_reasoning_selection_and_idempotency_key(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        runtime = _RuntimePort(store)
        application = _run_application(store, runtime)
        operation_id = str(uuid4())
        request = RunStartRequestDto(
            sessionId=session["id"],
            userInput="reason with maximum effort",
            modelId="deepseek-flash",
            operationId=operation_id,
            reasoningSelection="max",
        )

        outcome = application.start(request)
        run_id = str(outcome.response.root["id"])
        assert store.read_model_profile(run_id).reasoning_selection == "max"
        outcome.mark_response_delivered()

        with pytest.raises(ApplicationError) as reused:
            application.start(request.model_copy(update={
                "reasoning_selection": "high"
            }))
        assert reused.value.code == "OPERATION_ID_REUSED"
    finally:
        store.close()


def test_run_start_rejects_selection_not_supported_by_the_chosen_model(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        application = _run_application(store, _RuntimePort(store))

        with pytest.raises(ApplicationError) as invalid:
            application.start(RunStartRequestDto(
                sessionId=session["id"],
                userInput="try to disable this model",
                modelId="kimi-k3",
                reasoningSelection="none",
            ))

        assert invalid.value.code == "INVALID_PARAMS"
    finally:
        store.close()


@pytest.mark.parametrize("selection", ["max", None])
def test_revision_inherits_source_run_reasoning_selection(
    tmp_path: Path,
    selection: str | None,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        model_id = "deepseek-flash"
        source_profile = default_profile_snapshot(model_id).model_copy(update={
            "reasoning_selection": selection
        })
        source, _user_item = store.create_run(
            session["id"],
            "original question",
            model_id=model_id,
            model_profile=source_profile,
        )
        source_run_id = str(source["id"])
        assistant_item_id = str(uuid4())
        assert store.connection is not None
        with store.lock, store.connection:
            store.connection.execute(
                """
                INSERT INTO items (
                    id, session_id, run_id, ordinal, model_step_index,
                    kind, status, content, incomplete, created_at, completed_at
                ) VALUES (?, ?, ?, 2, 1, 'assistant_message', 'completed', ?, 0, 2, 2)
                """,
                (assistant_item_id, session["id"], source_run_id, "original answer"),
            )
            store.connection.execute(
                """
                UPDATE runs
                SET status = 'succeeded', completed_at = 2, updated_at = 2
                WHERE id = ?
                """,
                (source_run_id,),
            )

        runtime = _RuntimePort(store)
        runs = _run_application(store, runtime)
        actions = ResponseActionApplication(
            ResponseActionRepository(store), runs
        )

        outcome = actions.revise(RunReviseRequestDto(
            sourceRunId=source_run_id,
            operationId=str(uuid4()),
        ))
        revised_run_id = str(outcome.response.root["run"]["id"])

        expected_selection = selection or "high"
        assert store.read_model_profile(revised_run_id).reasoning_selection == expected_selection
        outcome.mark_response_delivered()
    finally:
        store.close()


@pytest.mark.parametrize("user_input", [None, "edited question"], ids=["regenerate", "edit"])
@pytest.mark.parametrize(("source_mode", "selected_mode", "expected_mode"), [
    ("manual", None, "manual"),
    ("auto_review", None, "auto_review"),
    ("full_access", None, "manual"),
    ("manual", "auto_review", "auto_review"),
    ("manual", "full_access", "full_access"),
    ("auto_review", "manual", "manual"),
    ("auto_review", "full_access", "full_access"),
    ("full_access", "manual", "manual"),
    ("full_access", "auto_review", "auto_review"),
    ("full_access", "full_access", "full_access"),
])
def test_revision_uses_the_selected_approval_mode_and_freezes_its_permissions(
    tmp_path: Path,
    user_input: str | None,
    source_mode: ApprovalMode,
    selected_mode: ApprovalMode | None,
    expected_mode: ApprovalMode,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        source, _ = store.create_run(
            session["id"], "original question", approval_mode=source_mode,
        )
        assert store.connection is not None
        with store.lock, store.connection:
            store.connection.execute(
                "UPDATE runs SET status='succeeded', completed_at=2 WHERE id=?",
                (source["id"],),
            )
        runtime = _RuntimePort(store)
        actions = ResponseActionApplication(
            ResponseActionRepository(store), _run_application(store, runtime),
        )
        request = RunReviseRequestDto.model_validate({
            "sourceRunId": source["id"],
            **({"userInput": user_input} if user_input is not None else {}),
            **({"approvalMode": selected_mode} if selected_mode is not None else {}),
            **({"fullAccessConfirmation": "full-access-v1"} if selected_mode == "full_access" else {}),
        })

        outcome = actions.revise(request)
        revised = outcome.response.root["run"]
        run_id = str(revised["id"])
        assert revised.get("approvalMode", "manual") == expected_mode
        assert store.read_run(run_id).get("approvalMode", "manual") == expected_mode
        policy = json.loads(store.read_run_resolution_snapshot(run_id).sandbox_policy_json)
        assert policy["approvalMode"] == expected_mode
        assert (policy["sandboxType"] == "none") == (expected_mode == "full_access")
        assert policy.get("fullAccessConfirmation") == (
            "full-access-v1" if expected_mode == "full_access" else None
        )
        assert store.read_run(str(source["id"])).get("approvalMode", "manual") == source_mode
        assert runtime.released == []
        outcome.mark_response_delivered()
        assert runtime.released == runtime.prepared
    finally:
        store.close()


def test_run_start_outcome_aborts_and_interrupts_a_claimed_run_after_response_failure(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        runtime = _RuntimePort(store)
        application = _run_application(store, runtime)

        outcome = application.start(
            RunStartRequestDto(
                sessionId=session["id"],
                userInput="inspect the workspace",
                modelId="deepseek-v4-flash",
            )
        )
        run_id = str(outcome.response.root["id"])
        outcome.mark_response_failed()

        assert runtime.aborted == runtime.prepared
        assert runtime.released == runtime.prepared
        assert store.read_run(run_id)["status"] == "interrupted"
    finally:
        store.close()


def test_run_application_cancel_uses_the_runtime_port_and_preserves_idempotence(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = _store(tmp_path)
    try:
        session = store.create_session(str(workspace))
        run, _item = store.enqueue_run(
            session["id"],
            "inspect the workspace",
        )
        runtime = _RuntimePort(store)
        application = _run_application(store, runtime)

        canceled = application.cancel(RunCancelRequestDto(runId=run["id"]))
        assert canceled.root["status"] == "canceled"

        replay = application.cancel(RunCancelRequestDto(runId=run["id"]))
        assert replay.root == canceled.root
    finally:
        store.close()
