from __future__ import annotations

from collections.abc import Mapping
import json

from pydantic import ValidationError

from eidos_runtime.domain.project_workspace import SessionRoot

from eidos_runtime.domain.session import (
    DeletedSession,
    Session,
    SessionExecutionMode,
    SessionPage,
    SessionProjectProjection,
    SessionProjection,
    SessionWorktreeProjection,
    SessionTaskStatus,
)
from eidos_runtime.domain.worktree import WorktreeState
from eidos_runtime.domain.session_fork import SessionForkSource
from eidos_runtime.domain.automation import Automation, AutomationOrigin
from eidos_runtime.persistence.conversion import (
    RowReader,
    RowValues,
    utc_datetime_from_millis,
    utc_datetime_to_millis,
)
from eidos_runtime.persistence.errors import PersistenceCorruptionError


def session_from_row(row: RowValues | Mapping[str, object]) -> Session:
    values = RowReader(row, record="session")
    # Read scalar columns in the persisted record's stable order.  Apart from
    # making corruption diagnostics deterministic, this ensures a partial row
    # reports its first missing column instead of a later enum conversion.
    session_id = values.text("id")
    workspace_root = values.text("workspace_root")
    worktree_id = (
        values.optional_text("worktree_id")
        if "worktree_id" in row.keys()
        else None
    )
    associated_worktree_id = (
        values.optional_text("associated_worktree_id")
        if "associated_worktree_id" in row.keys()
        else None
    )
    execution_mode_value = (
        values.optional_text("execution_mode")
        if "execution_mode" in row.keys()
        else ("worktree" if worktree_id is not None else "local")
    )
    try:
        execution_mode = SessionExecutionMode(execution_mode_value or "local")
    except ValueError:
        raise PersistenceCorruptionError(
            "persistence_value_invalid",
            record="session",
            field="execution_mode",
        ) from None
    title = values.optional_text("title")
    created_at = utc_datetime_from_millis(
        values.value("created_at"),
        record="session",
        field="created_at",
    )
    updated_at = utc_datetime_from_millis(
        values.value("updated_at"),
        record="session",
        field="updated_at",
    )
    task_status_value = values.text("task_status")
    try:
        task_status = SessionTaskStatus(task_status_value)
    except ValueError:
        raise PersistenceCorruptionError(
            "persistence_value_invalid",
            record="session",
            field="task_status",
        ) from None
    try:
        automation_origin = (
            AutomationOrigin.model_validate_json(values.text("automation_origin_json"))
            if "automation_origin_json" in row.keys() and row["automation_origin_json"] is not None else None
        )
        if automation_origin and "automation_config_json" in row.keys() and row["automation_config_json"] is not None:
            task = Automation.model_validate_json(values.text("automation_config_json"))
            legacy_title = (task.name + " " + automation_origin.scheduled_for[:16])[:40]
            while len(legacy_title.encode("utf-8")) > 120:
                legacy_title = legacy_title[:-1]
            if title == legacy_title:
                title = task.session_title()
        return Session(
            id=session_id,
            project_id=values.optional_text("project_id") if "project_id" in row.keys() else None,
            roots=tuple(SessionRoot.model_validate(root) for root in json.loads(row["workspace_roots_json"])) if "workspace_roots_json" in row.keys() else (),
            automation_origin=automation_origin,
            forked_from=(SessionForkSource.model_validate_json(values.text("fork_source_json"))
                         if "fork_source_json" in row.keys() and row["fork_source_json"] is not None else None),
            workspace_root=workspace_root,
            remote_connection_id=values.optional_text("remote_connection_id") if "remote_connection_id" in row.keys() else None,
            execution_mode=execution_mode,
            worktree_id=worktree_id,
            associated_worktree_id=associated_worktree_id,
            title=title,
            task_status=task_status,
            active_run_status=values.optional_text("active_run_status") if "active_run_status" in row.keys() else None,
            created_at=created_at,
            updated_at=updated_at,
        )
    except ValidationError as error:
        field = _validation_field(error)
        raise PersistenceCorruptionError(
            "persistence_record_invalid",
            record="session",
            field=field,
        ) from None


def session_from_legacy_dict(value: object) -> Session:
    if not isinstance(value, Mapping):
        raise PersistenceCorruptionError(
            "persistence_record_invalid",
            record="session_operation_result",
        )
    reader = RowReader(value, record="session_operation_result")
    worktree_value = value.get("worktree")
    nested_worktree_id = (
        worktree_value.get("worktreeId")
        if isinstance(worktree_value, Mapping)
        else None
    )
    roots_value = value.get("roots", ())
    if not isinstance(roots_value, (list, tuple)):
        raise PersistenceCorruptionError(
            "persistence_record_invalid",
            record="session_operation_result",
            field="roots",
        )
    return session_from_row({
        "id": reader.text("id"),
        "project_id": reader.optional_text("projectId") if "projectId" in value else None,
        "workspace_roots_json": json.dumps(roots_value),
        "workspace_root": reader.text("workspaceRoot"),
        "remote_connection_id": reader.optional_text("remoteConnectionId") if "remoteConnectionId" in value else None,
        "worktree_id": (
            reader.optional_text("worktreeId")
            if "worktreeId" in value
            else (
                str(nested_worktree_id)
                if nested_worktree_id is not None
                else None
            )
        ),
        "associated_worktree_id": (
            reader.optional_text("associatedWorktreeId")
            if "associatedWorktreeId" in value
            else None
        ),
        "execution_mode": (
            reader.optional_text("executionMode")
            if "executionMode" in value
            else None
        ),
        "title": (
            reader.optional_text("title") if "title" in value else None
        ),
        "task_status": reader.text("taskStatus"),
        "active_run_status": reader.optional_text("activeRunStatus") if "activeRunStatus" in value else None,
        "automation_origin_json": json.dumps(value["automationOrigin"]) if value.get("automationOrigin") is not None else None,
        "created_at": reader.value("createdAt"),
        "updated_at": reader.value("updatedAt"),
    })


def session_projection_from_row(
    row: RowValues | Mapping[str, object],
) -> SessionProjection:
    session = session_from_row(row)
    values = RowReader(row, record="session_projection")
    project: SessionProjectProjection | None = None
    projected_project_id = values.optional_text("projection_project_id")
    if projected_project_id is not None:
        try:
            project = SessionProjectProjection(
                id=projected_project_id,
                workspace_root=values.text("projection_workspace_root"),
                git_available=values.boolean("projection_git_available"),
            )
        except ValidationError as error:
            raise PersistenceCorruptionError(
                "persistence_record_invalid",
                record="session_projection",
                field=_validation_field(error),
            ) from None
    projected_worktree_id = values.optional_text("projection_worktree_id")
    worktree: SessionWorktreeProjection | None = None
    if projected_worktree_id is not None:
        state_value = values.text("projection_worktree_state")
        try:
            state = WorktreeState(state_value)
        except ValueError:
            raise PersistenceCorruptionError(
                "persistence_value_invalid",
                record="session_projection",
                field="projection_worktree_state",
            ) from None
        try:
            worktree = SessionWorktreeProjection(
                worktree_id=projected_worktree_id,
                project_id=values.text("projection_project_id"),
                repository_root=values.text("projection_repository_root"),
                worktree_root=values.text("projection_worktree_root"),
                base_ref=values.text("projection_base_ref"),
                base_commit=values.text("projection_base_commit"),
                branch=values.optional_text("projection_branch"),
                state=state,
            )
        except ValidationError as error:
            raise PersistenceCorruptionError(
                "persistence_record_invalid",
                record="session_projection",
                field=_validation_field(error),
            ) from None
    try:
        return SessionProjection(session=session, project=project, worktree=worktree)
    except ValidationError as error:
        raise PersistenceCorruptionError(
            "persistence_record_invalid",
            record="session_projection",
            field=_validation_field(error),
        ) from None


def session_to_legacy_dict(session: Session) -> dict[str, object]:
    value: dict[str, object] = {
        "id": session.id,
        "workspaceRoot": session.workspace_root,
        "taskStatus": session.task_status.value,
        **({"activeRunStatus": session.active_run_status} if session.active_run_status else {}),
        "createdAt": utc_datetime_to_millis(session.created_at),
        "updatedAt": utc_datetime_to_millis(session.updated_at),
    }
    if session.title is not None:
        value["title"] = session.title
    if session.automation_origin is not None:
        value["automationOrigin"] = session.automation_origin.to_wire_dict()
    return value


def session_to_operation_dict(session: Session) -> dict[str, object]:
    """Keep the managed binding in internal operation replay state only."""

    value = session_to_legacy_dict(session)
    if session.project_id is not None:
        value["projectId"] = session.project_id
    if session.roots:
        value["roots"] = [root.model_dump(mode="json") for root in session.roots]
    if session.worktree_id is not None:
        value["worktreeId"] = session.worktree_id
    if session.associated_worktree_id is not None:
        value["associatedWorktreeId"] = session.associated_worktree_id
    value["executionMode"] = session.execution_mode.value
    if session.remote_connection_id is not None:
        value["remoteConnectionId"] = session.remote_connection_id
    return value


def session_page_to_legacy_dict(page: SessionPage) -> dict[str, object]:
    value: dict[str, object] = {
        "items": [session_to_legacy_dict(session) for session in page.items]
    }
    if page.next_cursor is not None:
        value["nextCursor"] = page.next_cursor
    return value


def deleted_session_from_legacy_dict(value: object) -> DeletedSession:
    if not isinstance(value, Mapping):
        raise PersistenceCorruptionError(
            "persistence_record_invalid",
            record="deleted_session_operation_result",
        )
    reader = RowReader(value, record="deleted_session_operation_result")
    try:
        return DeletedSession(
            deleted_session_id=reader.text("deletedSessionId")
        )
    except ValidationError:
        raise PersistenceCorruptionError(
            "persistence_record_invalid",
            record="deleted_session_operation_result",
            field="deletedSessionId",
        ) from None


def deleted_session_to_legacy_dict(value: DeletedSession) -> dict[str, object]:
    return {"deletedSessionId": value.deleted_session_id}


def _validation_field(error: ValidationError) -> str | None:
    location = error.errors(include_url=False)[0].get("loc", ())
    return str(location[0]) if location else None
